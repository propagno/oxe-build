'use strict';

/**
 * 1.23.1: Extracted task checkpoint runtime (interrupted-task work, first baselines, own leftovers, failed-checkpoint
 * retry, exact-content commit with index.lock retry, checkpoint checks, related tests/reds, commit worktree,
 * rollback) from `bin/lib/oxe-operational.cjs` with explicit dependency injection and zero circular require.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

/**
 * OXB-177: the tree a task saw at the start of its FIRST attempt (dirty paths → blob), kept on disk until the task is
 * done. In a file another task also has edits in, the task's commit is HEAD + (this base → now), never the whole file.
 */
const firstBaselineFile = (projectRoot, taskId) => path.join(projectRoot, '.oxe', 'task-baselines', `${String(taskId).replace(/[^\w.-]/g, '_')}.json`);

const INDEX_LOCK_RE = /index\.lock|Unable to create ['"]?[^'"]*\.lock['"]?|File exists/i;

function createCheckpointRuntime(deps = {}) {
  const {
    appendEvent,
    gitLines,
    gitOut,
    isPathInScope,
    loadRuntimeModule,
    readEvents,
    readPlanJsonDoc,
    readProjectConfig,
    readRunState,
    resolveRuntimeArtifactPaths,
    runChildCommandFull,
    taskPhaseContext,
    taskScopeFiles,
  } = deps;

  /**
   * OXB-170: work an interrupted task left in the tree (a run killed while T8 was in progress). The last run's tasks with
   * an AttemptStarted and no completion/block after it, and the dirty paths in their scope. Reported before any
   * checkpoint retry, and those paths are never folded into another task's commit.
   * @returns {Array<{ task: string, run_id: string|null, files: string[] }>}
   */
  function interruptedTaskWork(projectRoot, activeSession) {
    let events = [];
    try { events = readEvents(projectRoot, activeSession); } catch { events = []; }
    const lastRun = [...events].reverse().find((e) => e && e.run_id && e.type === 'AttemptStarted');
    if (!lastRun) return [];
    const runId = lastRun.run_id;
    // OXB-177: in ANY run — R6 was interrupted runs before CR37 ran. The last AttemptStarted of an item with nothing
    // ending it afterwards (a later run's own start of the item re-opens it; a later end closes it).
    const state = new Map();
    const runOf = new Map();
    for (const e of events) {
      if (!e || !e.work_item_id) continue;
      if (e.type === 'AttemptStarted') { state.set(e.work_item_id, 'running'); runOf.set(e.work_item_id, e.run_id || null); }
      // an end counts only in the run the item started in (a run that never started it — out of --wave, a dependency
      // blocked — does not end an interruption from an earlier run)
      else if (['WorkItemCompleted', 'WorkItemBlocked', 'WorkItemFailed', 'RetryScheduled'].includes(e.type) && (!e.run_id || !runOf.has(e.work_item_id) || runOf.get(e.work_item_id) === e.run_id)) state.set(e.work_item_id, 'ended');
    }
    const running = [...state].filter(([, s]) => s === 'running').map(([id]) => id);
    if (!running.length) return [];
    let doc = null;
    try { doc = readPlanJsonDoc(projectRoot, activeSession).doc; } catch { doc = null; }
    // OXB-173: ids are positional — inserting a task mid-chain renumbers the later ones. The title the interrupted run
    // compiled for the id decides which task of the CURRENT plan owns the leftovers (F2: CR36 landed as T8 while T8 = R4
    // had interrupted work in the tree).
    let runTitles = {};
    try {
      const rs = readRunState(projectRoot, activeSession);
      const nodes = rs && rs.run_id === runId && rs.compiled_graph && rs.compiled_graph.nodes;
      for (const n of nodes ? (Array.isArray(nodes) ? nodes : Object.values(nodes)) : []) if (n && n.id) runTitles[n.id] = n.title || null;
    } catch { runTitles = {}; }
    const norm = (x) => String(x || '').trim().toLowerCase();
    const out = [];
    for (const runningId of running) {
      const tasks = doc && Array.isArray(doc.tasks) ? doc.tasks.filter(Boolean) : [];
      let t = tasks.find((x) => x.id === runningId) || null;
      const was = runOf.get(runningId) === runId ? runTitles[runningId] : null;
      let renumbered = null;
      if (was && t && norm(t.title) !== norm(was)) {
        const same = tasks.filter((x) => norm(x.title) === norm(was));
        renumbered = { from: runningId, title: was, to: same.length === 1 ? same[0].id : null };
        t = same.length === 1 ? same[0] : null;
      }
      if (!t || t.done === true) {
        if (renumbered && !renumbered.to) out.push({ task: null, run_id: runId, files: [], renumbered, unattributed: true });
        continue;
      }
      const id = t.id;
      const scope = (t.files || []).map((p) => String(p).replace(/\\/g, '/')).filter((p) => p && !p.includes('*'));
      const files = scope.length ? changedPathsUnder(projectRoot, scope) : [];
      if (files.length) out.push({ task: id, run_id: runOf.get(runningId) || runId, files, ...(renumbered ? { renumbered } : {}) });
    }
    return out;
  }

  function readFirstBaseline(projectRoot, taskId, title) {
    try {
      const b = JSON.parse(fs.readFileSync(firstBaselineFile(projectRoot, taskId), 'utf8'));
      if (title && b.title && String(b.title).trim().toLowerCase() !== String(title).trim().toLowerCase()) return null; // renumbered id
      return b;
    } catch { return null; }
  }

  function writeFirstBaseline(projectRoot, taskId, title, snap) {
    if (readFirstBaseline(projectRoot, taskId, title)) return;
    try {
      fs.mkdirSync(path.dirname(firstBaselineFile(projectRoot, taskId)), { recursive: true });
      fs.writeFileSync(firstBaselineFile(projectRoot, taskId), JSON.stringify({ task: taskId, title: title || null, at: new Date().toISOString(), paths: Object.fromEntries(snap) }, null, 2));
    } catch { /* auxiliar */ }
  }

  function dropFirstBaseline(projectRoot, taskId) {
    try { fs.rmSync(firstBaselineFile(projectRoot, taskId), { force: true }); } catch { /* */ }
  }

  /**
   * OXB-174: a task's OWN leftovers from its earlier attempts that never completed (failed 3× and left its edits, or
   * interrupted), in any run. At its next start those in-scope dirty paths are its work, not "dirty before it": F10's T3
   * failed 3× on rc.30, the relaunch completed it without touching desktop.ts / filters.ts again, and its checkpoint left
   * them out. A path counts when the task wrote it in those attempts (ExecutorUsage.writes) or no other pending task's
   * scope claims it — never a path another task's interrupted work holds (OXB-170).
   * @returns {Map<string, string[]>}
   */
  function ownLeftoversByTask(projectRoot, activeSession, interrupted = []) {
    const out = new Map();
    let events = [];
    try { events = readEvents(projectRoot, activeSession); } catch { events = []; }
    let doc = null;
    try { doc = readPlanJsonDoc(projectRoot, activeSession).doc; } catch { doc = null; }
    const tasks = doc && Array.isArray(doc.tasks) ? doc.tasks.filter(Boolean) : [];
    if (!tasks.length || !events.length) return out;
    const lastStart = new Map();
    const lastDone = new Map();
    const writes = new Map();
    events.forEach((e, i) => {
      if (!e || !e.work_item_id) return;
      if (e.type === 'AttemptStarted') lastStart.set(e.work_item_id, i);
      if (e.type === 'WorkItemCompleted') lastDone.set(e.work_item_id, i);
      if (e.type === 'ExecutorUsage' && e.payload && Array.isArray(e.payload.writes)) {
        if (!writes.has(e.work_item_id)) writes.set(e.work_item_id, new Set());
        for (const w of e.payload.writes) writes.get(e.work_item_id).add(String(w).replace(/\\/g, '/').replace(/^\.\//, ''));
      }
    });
    const claimed = new Map();
    for (const w of interrupted || []) for (const f of w.files || []) claimed.set(f, w.task);
    const scopes = new Map(tasks.filter((t) => t.done !== true).map((t) => [t.id, (t.files || []).map((p) => String(p).replace(/\\/g, '/')).filter((p) => p && !p.includes('*'))]));
    const inScope = (scope, p) => scope.some((e) => e === p || p.startsWith(`${e.replace(/\/$/, '')}/`));
    for (const t of tasks) {
      if (t.done === true) continue;
      // OXB-176: PLAN.json is the authority — a task that ran before and is not done now (failed, interrupted, or
      // completed and then reopened: F4's T4 on rc.32) owns its in-scope leftovers.
      const started = lastStart.get(t.id);
      if (started == null) continue; // never ran
      void lastDone;
      const scope = scopes.get(t.id) || [];
      if (!scope.length) continue;
      const dirty = changedPathsUnder(projectRoot, scope);
      const wrote = writes.get(t.id) || new Set();
      const first = readFirstBaseline(projectRoot, t.id, t.title);
      const own = [];
      const bases = {};
      const unseparable = {};
      for (const p of dirty) {
        const holder = claimed.get(p);
        const others = [...scopes].filter(([id, sc]) => id !== t.id && lastStart.get(id) != null && inScope(sc, p)).map(([id]) => id);
        const shared = (holder && holder !== t.id) || others.length > 0;
        if (!shared) { own.push(p); continue; }
        // OXB-177: shared with another pending/interrupted task — never the whole file.
        // (1) its first-attempt base has the path: commit HEAD + (that base → now)
        if (first && first.paths && Object.prototype.hasOwnProperty.call(first.paths, p)) { bases[p] = first.paths[p]; continue; }
        // (2) another task's interrupted work holds it: this task's only if it also wrote it — then it cannot be split
        if (holder && holder !== t.id) {
          if (wrote.has(p)) unseparable[p] = [...new Set([holder, ...others])];
          continue; // otherwise the edits are the other task's: they stay out (the normal baseline keeps them foreign)
        }
        // (3) only in another pending task's scope: this task's when it wrote it
        if (wrote.has(p)) own.push(p);
      }
      if (own.length || Object.keys(bases).length || Object.keys(unseparable).length) {
        out.set(t.id, own);
        if (!out.extra) out.extra = new Map();
        out.extra.set(t.id, { bases, unseparable });
      }
    }
    return out;
  }

  /** OXB-167/170: retries the checkpoint of tasks marked `checkpoint_failed` in PLAN.json. */
  function retryFailedCheckpoints(projectRoot, activeSession, options = {}) {
    const out = [];
    let doc = null;
    try { doc = readPlanJsonDoc(projectRoot, activeSession).doc; } catch { doc = null; }
    // OXB-172: a related-tests red is work for the task (or a scope gap), not a commit to retry.
    // cross-review 15/11: a dom_hooks red is work too — re-committing the same snapshot fails the same way
    const pending = doc && Array.isArray(doc.tasks) ? doc.tasks.filter((t) => t && t.done !== true && t.checkpoint_failed && !t.checkpoint_failed.related_red && !['dom_hooks', 'generated_file', 'integration'].includes(t.checkpoint_failed.kind)) : [];
    // OXB-170: an interrupted task's leftovers are attributed first (event), whatever is retried.
    const interrupted = interruptedTaskWork(projectRoot, activeSession).filter((w) => !pending.some((t) => t.id === w.task));
    if (interrupted.length) appendEvent(projectRoot, activeSession, { type: 'InterruptedWorkFound', payload: { tasks: interrupted } });
    out.interrupted = interrupted;
    if (!pending.length) return out;
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const ctx = taskPhaseContext(projectRoot, activeSession);
    const planJsonLib = require('../oxe-plan-json.cjs');
    const foreign = new Map();
    for (const w of interrupted) for (const f of w.files) foreign.set(f, w.task || 'tarefa interrompida');
    // the scope of every other pending task: with no snapshot, a path shared with one of them is not ours to commit
    const otherScopes = (id) => new Map((doc.tasks || []).filter((t) => t && t.id !== id && t.done !== true)
      .flatMap((t) => (t.files || []).map((f) => [String(f).replace(/\\/g, '/'), t.id])));
    for (const task of pending) {
      let cp = null;
      const snapshot = task.checkpoint_failed.snapshot || null;
      // OXB-173: the snapshot belongs to the task with that TITLE; a renumbered id must not commit another task's work.
      if (task.checkpoint_failed.title && String(task.checkpoint_failed.title).trim().toLowerCase() !== String(task.title || '').trim().toLowerCase()) {
        out.push({ task: task.id, ok: false, reason: `id renumerado: o checkpoint pendente era de "${task.checkpoint_failed.title}", e ${task.id} agora é "${task.title}" — não commitado; mova o checkpoint_failed para a tarefa certa ou rode plan reopen` });
        continue;
      }
      try {
        if (snapshot) {
          // the task's OWN content, saved when its checkpoint failed — whatever the tree holds now
          cp = commitExactContent(projectRoot, snapshot, checkpointMessageFor(projectRoot, { run_id: task.checkpoint_failed.run_id || null }, task.id, task, ctx.phase), { task, scope: task.files || [], activeSession });
        } else {
          // legacy record (rc ≤ 29, no snapshot): refuse paths another task may own (interrupted, or in its scope)
          const scope = (task.files || []).map((p) => String(p).replace(/\\/g, '/')).filter((p) => p && !p.includes('*'));
          const changed = changedPathsUnder(projectRoot, scope);
          const others = otherScopes(task.id);
          const shared = changed.filter((p) => foreign.has(p) || others.has(p) || [...others.keys()].some((k) => p.startsWith(`${k.replace(/\/$/, '')}/`)));
          if (shared.length) {
            cp = { committed: false, failed: true, reason: `retry recusado: ${shared.slice(0, 6).map((p) => `${p} (${foreign.get(p) || others.get(p) || 'outra tarefa'})`).join(', ')} também ${shared.length > 1 ? 'são' : 'é'} de outra tarefa pendente/interrompida — o commit misturaria o trabalho dela (OXB-170); revise e rode oxe-cc plan done ${task.id} --commit <sha> depois de commitar à mão` };
          } else {
            cp = commitTaskCheckpoint(projectRoot, { run_id: task.checkpoint_failed.run_id || null }, task.id, { task, phase: ctx.phase, activeSession });
          }
        }
      } catch (err) { cp = { committed: false, failed: true, reason: String(err && err.message || err) }; }
      const earlier = task.checkpoint_failed.commit || null;
      if (cp.committed && !(cp.leftover && cp.leftover.length)) {
        planJsonLib.markPlanTaskDone(paths.plan, task.id, { commit: cp.commit });
        out.push({ task: task.id, commit: cp.commit, ok: true });
      } else if (!cp.committed && !cp.failed && earlier) {
        planJsonLib.markPlanTaskDone(paths.plan, task.id, { commit: earlier });
        out.push({ task: task.id, commit: earlier, ok: true });
      } else {
        out.push({ task: task.id, ok: false, reason: cp.reason || 'checkpoint incompleto' });
      }
    }
    if (out.length) appendEvent(projectRoot, activeSession, { type: 'CheckpointRetried', payload: { results: out, interrupted } });
    if (typeof options.onCheckpointRetry === 'function') options.onCheckpointRetry(out, interrupted);
    return out;
  }

  /**
   * OXB-168: paths changed under `files` (git status -z: new, modified, deleted, both sides of a rename). git status
   * accepts pathspecs that match nothing; `git add`/`git commit -- <path>` do not.
   */
  function changedPathsUnder(projectRoot, files) {
    return [...new Set(changedEntriesUnder(projectRoot, files).map((e) => e.path))];
  }

  /** OXB-168: the same, with each path's two-letter status (`D ` = deletion already staged). */
  function changedEntriesUnder(projectRoot, files) {
    const res = spawnSync('git', ['status', '--porcelain=v1', '-z', '-uall', '--', ...files], { cwd: projectRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    const parts = String(res.stdout || '').split('\0');
    const out = [];
    for (let i = 0; i < parts.length; i += 1) {
      const entry = parts[i];
      if (!entry || entry.length < 4) continue;
      const code = entry.slice(0, 2);
      out.push({ path: entry.slice(3), code });
      if (/[RC]/.test(code) && parts[i + 1]) { out.push({ path: parts[i + 1], code: 'D ' }); i += 1; } // rename/copy: the source follows
    }
    return out;
  }

  function sleepSyncMs(ms) {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Number(ms) || 1));
    } catch {
      const end = Date.now() + (Number(ms) || 1);
      while (Date.now() < end) { /* short backoff fallback */ }
    }
  }

  /**
   * OXB-222-06: Runs a git command retrying briefly on transient Windows `.git/index.lock` contention.
   */
  function gitOutRetry(projectRoot, args, input, maxAttempts = 5) {
    let res = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      res = gitOut(projectRoot, args, input);
      if (res.status === 0) return res;
      const errText = `${res.stderr || ''}\n${res.stdout || ''}`;
      if (!INDEX_LOCK_RE.test(errText) || attempt === maxAttempts) return res;
      sleepSyncMs(60 * attempt);
    }
    return res;
  }

  /** A blob for the current file content (stored), or null when the file does not exist. */
  function storeBlob(projectRoot, rel) {
    if (!fs.existsSync(path.join(projectRoot, rel))) return null;
    const r = gitOut(projectRoot, ['hash-object', '-w', '--', rel]);
    return r.status === 0 ? r.stdout.trim() : null;
  }

  /**
   * OXB-170: what THIS task wrote, per changed path: `{ path: blob | 'deleted' }`. A path that was clean when the task
   * started is the task's as it is now. A path that was already dirty (another task's interrupted edits) carries only
   * the task's own diff: HEAD + (content at task start → content now), by git merge-file. A path the task did not touch
   * after its start is not the task's. A merge conflict there is an error — never folded.
   */
  function taskOwnContent(projectRoot, changed, baseline) {
    const entries = {};
    const problems = [];
    for (const rel of changed) {
      const before = baseline && baseline.has(rel) ? baseline.get(rel) : undefined;
      const nowBlob = storeBlob(projectRoot, rel);
      if (before === undefined) { entries[rel] = nowBlob || 'deleted'; continue; }
      // dirty before the task started
      if ((before === 'deleted' && !nowBlob) || (nowBlob && before === nowBlob)) continue; // untouched by the task
      if (!nowBlob) { entries[rel] = 'deleted'; continue; }
      if (before === 'deleted' || before === 'unknown') { problems.push(`${rel}: estava apagado/ilegível antes da tarefa e foi recriado — não dá para separar`); continue; }
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-own-'));
      try {
        const headFile = path.join(tmp, 'head');
        const baseFile = path.join(tmp, 'base');
        const nowFile = path.join(tmp, 'now');
        const head = spawnSync('git', ['show', `HEAD:${rel}`], { cwd: projectRoot, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
        fs.writeFileSync(headFile, head.status === 0 ? head.stdout : Buffer.alloc(0));
        fs.writeFileSync(baseFile, spawnSync('git', ['cat-file', 'blob', before], { cwd: projectRoot, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }).stdout || Buffer.alloc(0));
        fs.copyFileSync(path.join(projectRoot, rel), nowFile);
        const merged = spawnSync('git', ['merge-file', '-p', headFile, baseFile, nowFile], { cwd: projectRoot, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
        if (merged.status !== 0) { problems.push(`${rel}: a mudança da tarefa sobrepõe edições de outra tarefa que já estavam na árvore — não dá para separar`); continue; }
        const blob = gitOut(projectRoot, ['hash-object', '-w', '--stdin'], merged.stdout);
        entries[rel] = blob.stdout.trim();
      } finally {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
      }
    }
    return { entries, problems };
  }

  function modeFor(projectRoot, rel) {
    const ls = gitOut(projectRoot, ['ls-tree', 'HEAD', '--', rel]).stdout.trim();
    if (ls) return ls.split(/\s+/)[0];
    try { if (process.platform !== 'win32' && (fs.statSync(path.join(projectRoot, rel)).mode & 0o111)) return '100755'; } catch { /* */ }
    return '100644';
  }

  /** OXB-170: the checkpoint message (convention + phase/run trailers). */
  function checkpointMessageFor(projectRoot, runState, taskId, planTask, phase, config = null) {
    const node = (runState && runState.compiled_graph && runState.compiled_graph.nodes && runState.compiled_graph.nodes[taskId]) || {};
    const t = planTask || {};
    const cfg0 = config || readProjectConfig(projectRoot);
    // ALM: the item key goes in the commit subject ("… (OXE-12)") so the provider links commit ↔ item.
    let almKey = null;
    try {
      const almLib = require('../oxe-alm.cjs');
      const almCfg = almLib.almConfig(cfg0 || {});
      if (almCfg) almKey = almLib.keyFor(resolveRuntimeArtifactPaths(projectRoot, null).programDir || path.join(projectRoot, '.oxe', 'program'), almCfg, phase || null, taskId);
    } catch { almKey = null; }
    return require('../oxe-commit-convention.cjs').checkpointMessage({
      id: taskId,
      title: t.title || node.title || taskId,
      commit: t.meta && t.meta.commit ? t.meta.commit : t.commit,
      phase: phase || null,
      run_id: (runState && runState.run_id) || null,
      alm_key: almKey,
      // a redo of a task reopened by open CRs names them (OXE-CR trailer): the commit says why the task came back
      crs: (() => { try { return require('../oxe-change.cjs').listChanges(resolveRuntimeArtifactPaths(projectRoot, null).programDir || path.join(projectRoot, '.oxe', 'program')).filter((c) => c.status === 'open' && (c.tasks || []).includes(taskId)).map((c) => c.id); } catch { return []; } })(),
    }, cfg0);
  }

  /**
   * OXB-170: commits EXACTLY `entries` ({ path: blob | 'deleted' }) on top of HEAD, through the index — the working tree
   * is never touched (another task's partial edits stay there for its retry). The person's staged changes on other
   * paths are kept. Hooks run (a plain `git commit`). With config `checkpoint_check`, the command runs on the new
   * commit's own tree (a temporary worktree); red → the commit is undone and the checkpoint fails.
   */
  function commitExactContent(projectRoot, entries, message, options = {}) {
    const paths = Object.keys(entries || {});
    if (!paths.length) return { committed: false, reason: 'nada da tarefa para commitar' };
    const oldHead = gitOut(projectRoot, ['rev-parse', 'HEAD']).stdout.trim();
    const saved = gitOutRetry(projectRoot, ['write-tree']);
    if (saved.status !== 0) return { committed: false, failed: true, reason: `índice com conflito: ${saved.stderr.trim()}` };
    const restore = () => {
      gitOutRetry(projectRoot, ['read-tree', saved.stdout.trim()]);
      // these paths in the index follow the (new) HEAD, so nothing appears staged/reverted
      const known = paths.filter((p) => gitOut(projectRoot, ['ls-files', '--error-unmatch', '--', p]).status === 0 || gitOut(projectRoot, ['cat-file', '-e', `HEAD:${p}`]).status === 0);
      if (known.length) gitOutRetry(projectRoot, ['reset', '-q', 'HEAD', '--', ...known]);
    };
    const rt = gitOutRetry(projectRoot, ['read-tree', 'HEAD']);
    if (rt.status !== 0) return { committed: false, failed: true, reason: `read-tree falhou: ${rt.stderr.trim()}` };
    // OXB-222-06: batch all path updates into a single `git update-index --index-info` call (avoids per-file index.lock races on Windows).
    const indexInfoLines = paths.map((p) => {
      const v = entries[p];
      const cleanPath = String(p).replace(/\\/g, '/');
      if (v === 'deleted') return `0 0000000000000000000000000000000000000000\t${cleanPath}`;
      return `${modeFor(projectRoot, cleanPath)} ${v}\t${cleanPath}`;
    }).join('\n') + '\n';
    const ui = gitOutRetry(projectRoot, ['update-index', '--index-info'], indexInfoLines);
    if (ui.status !== 0) { restore(); return { committed: false, failed: true, reason: `update-index --index-info: ${ui.stderr.trim()}` }; }
    const commit = gitOutRetry(projectRoot, ['commit', '-q', '-F', '-'], message);
    if (commit.status !== 0) {
      restore();
      return { committed: false, failed: true, reason: `git commit falhou: ${String(commit.stderr || commit.stdout).trim().split(/\r?\n/).slice(-8).join(' · ')}`, snapshot: entries };
    }
    const head = gitOut(projectRoot, ['rev-parse', 'HEAD']).stdout.trim();
    const changedCodeOrAssets = paths.filter((p) => entries[p] !== 'deleted');
    let check = checkpointCheck(projectRoot, head, { ...options, changedFiles: changedCodeOrAssets });
    // OXB-175 + OXB-C3: a related red is the task's only when (1) G38 does not prune it as a frozen/acceptance test of a
    // pending later task, another phase, superseded_tests or parked folder, and (2) it was green on the parent commit.
    if (check && !check.ok && check.kind === 'related' && Array.isArray(check.failing_tests) && check.failing_tests.length) {
      const flakyReds = [];
      const laterOwnedReds = [];
      const preexistingReds = [];
      const otherIgnoredReds = [];
      const own = relatedRedsOfTask(projectRoot, oldHead, check.failing_tests, {
        ...options,
        changedFiles: changedCodeOrAssets,
        commitSha: head,
        relatedOutput: check.output || check.tail || '',
        flakyReds,
        laterOwnedReds,
        preexistingReds,
        otherIgnoredReds,
      });
      const compactLater = laterOwnedReds.map(({ file, owner, owner_wave, criterion }) => ({
        file,
        owner,
        ...(owner_wave != null ? { owner_wave } : {}),
        ...(criterion ? { criterion } : {}),
      }));
      if (!own.length) {
        check = {
          ...check,
          ok: true,
          ignored_reds: check.failing_tests.map((t) => t.file),
          ...(compactLater.length ? { later_owned_reds: compactLater } : {}),
          ...(preexistingReds.length ? { preexisting_reds: preexistingReds } : {}),
          ...(flakyReds.length ? { flaky_reds: flakyReds } : {}),
        };
      } else {
        check = {
          ...check,
          failing_tests: own,
          real_regressions: own.map((t) => t.file),
          ignored_reds: check.failing_tests.filter((t) => !own.some((o) => o.file === t.file)).map((t) => t.file),
          ...(compactLater.length ? { later_owned_reds: compactLater } : {}),
          ...(preexistingReds.length ? { preexisting_reds: preexistingReds } : {}),
          ...(flakyReds.length ? { flaky_reds: flakyReds } : {}),
        };
      }
    }
    // OxeSpace 15/11 (OxeCode F6 T30 → #852): a DOM hook the commit removes from markup (data-* / cmdk-*) that is gone
    // from the product but still read by e2e/tests — static, no e2e run. config checkpoint_dom_hooks: false | "warn".
    let domHooks = null;
    // OxeSpace 15/11 (Celular F3 #856): a GENERATED file edited without its source (config generated_files)
    if (!check || check.ok) {
      try {
        const pcfg = readProjectConfig(projectRoot) || {};
        if (Array.isArray(pcfg.generated_files) && pcfg.generated_files.length) {
          const dh = require('../oxe-dom-hooks.cjs');
          // what the commit REALLY changed (a snapshot entry can equal the parent)
          const realChanged = (gitOut(projectRoot, ['diff', '--name-only', oldHead, head]).stdout || '').split(/\r?\n/).filter(Boolean);
          const asList = (v) => (Array.isArray(v) ? v : [v]);
          const lastSha = (globs) => (gitOut(projectRoot, ['log', '-1', '--format=%H', oldHead, '--', ...asList(globs).map((g) => `:(glob)${g}`)]).stdout || '').trim() || null;
          // regeneration after an earlier task changed the source: the source's last commit comes AFTER the generated
          // file's (by ancestry, not by clock — two commits in the same second tie on %ct; cross-review 15/11)
          const regenerated = (r) => {
            const src = lastSha(r.source);
            if (!src) return false;
            const gen = lastSha(r.file);
            if (!gen) return true;
            return src !== gen && gitOut(projectRoot, ['merge-base', '--is-ancestor', gen, src]).status === 0;
          };
          const gen = dh.generatedEdits(realChanged, pcfg.generated_files, { scope: options.scope || null, regenerated });
          if (gen.length) check = { ok: false, kind: gen.some((g) => g.source_outside_scope) ? 'scope_insufficient' : 'generated_file', command: 'generated_files (estático)', tail: dh.generatedMessage(gen), generated: gen };
        }
      } catch { /* auxiliar */ }
    }
    if (!check || check.ok) {
      try {
        const raw = (readProjectConfig(projectRoot) || {}).checkpoint_dom_hooks;
        // false | "warn" | { mode, locale } (locale: the JSON whose texts the aria-label i18n keys resolve to)
        const opt = raw && typeof raw === 'object' ? raw : { mode: raw };
        if (opt.mode !== false && opt.mode !== 'off') {
          const dh = require('../oxe-dom-hooks.cjs');
          const foundHooks = dh.hooksStillRead(projectRoot, oldHead, head, { locale: opt.locale || null });
          const foundCss = dh.orphanCssClasses(projectRoot, oldHead, head);
          const found = [...foundHooks, ...foundCss];
          if (found.length) {
            domHooks = { mode: opt.mode === 'warn' ? 'warn' : 'error', findings: found, message: dh.message(found) };
            if (domHooks.mode === 'error') check = { ok: false, kind: 'dom_hooks', command: foundCss.length && !foundHooks.length ? 'guarda de classes CSS (estático)' : 'dom hooks (estático)', tail: domHooks.message, dom_hooks: found };
          }
        }
      } catch { /* auxiliar */ }
    }
    if (check && !check.ok && check.generated) {
      gitOut(projectRoot, ['update-ref', '-m', 'oxe: checkpoint generated file', 'HEAD', oldHead, head]);
      restore();
      const outside = check.kind === 'scope_insufficient';
      return {
        committed: false,
        failed: true,
        kind: check.kind,
        generated: check.generated,
        // the sources named in blocked_by ("scope_insufficient: shared/locales/*/mobile.json")
        ...(outside ? { related_red: [...new Set(check.generated.flatMap((g) => g.source))] } : {}),
        reason: outside
          ? `scope_insufficient: a tarefa editou arquivo gerado, e a fonte dele está fora dos files dela — ${check.tail}. Inclua a fonte nos files (ou abra um CR/tarefa), depois rode oxe-cc plan reopen`
          : `a tarefa editou arquivo gerado: ${check.tail}`,
        snapshot: entries,
      };
    }
    if (check && !check.ok && check.kind === 'dom_hooks') {
      gitOut(projectRoot, ['update-ref', '-m', 'oxe: checkpoint dom hooks', 'HEAD', oldHead, head]);
      restore();
      const isCssFinding = (f) => Boolean(f && (f.className || (typeof f.hook === 'string' && f.hook.startsWith('.'))));
      const hasCss = (check.dom_hooks || []).some(isCssFinding);
      const hasHooks = (check.dom_hooks || []).some((f) => !isCssFinding(f));
      const reason = hasCss && !hasHooks
        ? `a mudança remove classe(s) CSS ainda em uso: ${check.tail}. Mantenha a regra CSS ou migre os consumidores/testes no escopo da tarefa`
        : hasCss && hasHooks
          ? `a mudança remove marcação e classe(s) CSS ainda em uso: ${check.tail}. Mantenha os atributos/classes ou ajuste os consumidores e testes no escopo da tarefa`
          : `a mudança remove marcação que testes ainda leem: ${check.tail}. Mantenha esses atributos (data-*/cmdk-*) na nova marcação, ou ajuste os testes/helpers no escopo da tarefa`;
      return {
        committed: false,
        failed: true,
        kind: 'dom_hooks',
        dom_hooks: check.dom_hooks,
        reason,
        snapshot: entries,
      };
    }
    if (check && !check.ok) {
      gitOut(projectRoot, ['update-ref', '-m', 'oxe: checkpoint_check vermelho', 'HEAD', oldHead, head]);
      restore();
      if (check.kind === 'related') {
        // OXB-172 + OXB-C3: tests that import the task's changed files went red. Later-owned frozen tests were already
        // pruned by G38 into check.later_owned_reds; report real regressions separately from later-owned frozen tests.
        const scope = (options.scope || []).map((p) => String(p).replace(/\\/g, '/'));
        const failing = check.failing_tests || [];
        const outside = failing.filter((t) => !isPathInScope(t.file, scope));
        const named = failing.map((t) => `${t.file}${t.names.length ? ` (${t.names.slice(0, 2).join('; ')})` : ''}`).join(', ') || check.tail;
        const laterOwnedList = Array.isArray(check.later_owned_reds) ? check.later_owned_reds : [];
        const preexistingList = Array.isArray(check.preexisting_reds) ? check.preexisting_reds : [];
        const sepParts = [];
        if (laterOwnedList.length) {
          sepParts.push(`congelado de tarefa posterior (ignorado por G38): ${laterOwnedList.map((x) => `${x.file} → ${x.owner}${x.owner_wave != null ? ` (onda ${x.owner_wave})` : ''}`).join(', ')}`);
        }
        if (preexistingList.length) {
          sepParts.push(`pré-existente/ambiente (ignorado): ${preexistingList.join(', ')}`);
        }
        const sepSuffix = sepParts.length ? ` · ${sepParts.join(' · ')}` : '';
        const frozenSet = (() => {
          try {
            const { doc: pjDoc } = readPlanJsonDoc(projectRoot, options.activeSession || null);
            return new Set(((pjDoc && pjDoc.acceptance_tests) || []).flatMap((a) => (a && a.files) || []).map((f) => String(typeof f === 'string' ? f : f.path).replace(/\\/g, '/')));
          } catch { return new Set(); }
        })();
        const isFrozenPath = (p) => frozenSet.has(String(p).replace(/\\/g, '/')) || /(?:^|\/)(?:tests\/acceptance|e2e\/acceptance|tests\/oxe\d+)\//i.test(String(p).replace(/\\/g, '/'));
        const frozenOutside = outside.filter((t) => isFrozenPath(t.file));
        const mutableOutside = outside.filter((t) => !isFrozenPath(t.file));
        const outsideGuidance = frozenOutside.length && !mutableOutside.length
          ? `teste(s) congelado(s) (${frozenOutside.map((t) => t.file).join(', ')}) NUNCA entram em files da tarefa — libere/atualize por CR de constraint (oxe-cc plan amend-test ${frozenOutside[0].file} --reason CR-<n> --by <papel>, ou oxe-cc spec freeze --from <sha|#PR> --cr CR-<n>), depois rode oxe-cc plan reopen`
          : frozenOutside.length
            ? `inclua os mutáveis (${mutableOutside.map((t) => t.file).join(', ')}) nos files e libere os testes congelados (${frozenOutside.map((t) => t.file).join(', ')}) por CR (plan amend-test / spec freeze --cr, nunca plan scope add), depois rode oxe-cc plan reopen`
            : `Inclua ${outside.map((t) => t.file).join(', ')} nos files (ou abra um CR/tarefa), depois rode oxe-cc plan reopen`;
        const reasonText = outside.length
          ? `scope_insufficient: regressão real em testes que importam os arquivos da tarefa fora do escopo dela — ${named}. ${outsideGuidance}${sepSuffix}`
          : check.timedOut
            ? `timeout em testes relacionados (\`${check.command.slice(0, 120)}\`): ${check.tail}${sepSuffix}`
            : !failing.length
              ? `falha no runner de testes relacionados sem suíte identificada (\`${check.command.slice(0, 120)}\`): ${check.tail}${sepSuffix}`
              : `testes relacionados vermelhos — regressão real (\`${check.command.slice(0, 120)}\`${check.related_set_size != null ? `, ${check.related_set_size} arquivo(s) no conjunto` : ''}): ${named} — vermelhos também sozinhos (--maxWorkers=1) no commit e na árvore do projeto — entram no verify da tarefa no próximo execute${sepSuffix}`;
        return {
          committed: false,
          failed: true,
          kind: outside.length ? 'scope_insufficient' : 'related_tests',
          related_red: failing.map((t) => t.file),
          real_regressions: failing.map((t) => t.file),
          ...(laterOwnedList.length ? { later_owned_reds: laterOwnedList } : {}),
          ...(preexistingList.length ? { preexisting_reds: preexistingList } : {}),
          ...(check.related_set_size != null ? { related_set_size: check.related_set_size } : {}),
          ...(check.flaky_reds && check.flaky_reds.length ? { flaky_reds: check.flaky_reds } : {}),
          reason: reasonText,
          snapshot: entries,
        };
      }
      if (check.kind === 'integration') {
        if (check.timedOut) {
          const secs = Math.round((Number(check.timeoutMs) || 900_000) / 1000);
          return { committed: false, failed: true, kind: 'integration', timed_out: true, reason: `check de integração timeout: passou de ${secs}s (\`${check.command}\`) — aumente checkpoint_check_timeout_ms em .oxe/config.json${check.tail ? `: ${check.tail}` : ''}`, snapshot: entries };
        }
        return { committed: false, failed: true, kind: 'integration', reason: `check de integração vermelho na árvore do commit (\`${check.command}\`) — o promote recusaria esta tarefa: ${check.tail}`, snapshot: entries };
      }
      if (check.timedOut) {
        const secs = Math.round((Number(check.timeoutMs) || 900_000) / 1000);
        return { committed: false, failed: true, timed_out: true, reason: `checkpoint_check timeout: passou de ${secs}s (\`${check.command}\`) — aumente checkpoint_check_timeout_ms em .oxe/config.json${check.tail ? `: ${check.tail}` : ''}`, snapshot: entries };
      }
      return { committed: false, failed: true, reason: `checkpoint_check vermelho na árvore do commit (\`${check.command}\`): ${check.tail}`, snapshot: entries };
    }
    restore();
    // what went in is what was meant to
    const leftover = paths.filter((p) => {
      const inCommit = gitOut(projectRoot, ['rev-parse', '-q', '--verify', `HEAD:${p}`]).stdout.trim();
      return entries[p] === 'deleted' ? Boolean(inCommit) : inCommit !== entries[p];
    });
    const committedFiles = (gitOut(projectRoot, ['show', '--name-only', '--format=', 'HEAD']).stdout || '').split(/\r?\n/).filter(Boolean);
    return { committed: true, commit: head, files: committedFiles, leftover, ...(domHooks ? { dom_hooks_warning: domHooks.message } : {}), ...(check ? { check: { command: check.command, ok: true, ...(check.integration_preexisting ? { integration_preexisting: check.integration_preexisting } : {}), ...(check.ignored_reds && check.ignored_reds.length ? { ignored_reds: check.ignored_reds } : {}), ...(check.later_owned_reds && check.later_owned_reds.length ? { later_owned_reds: check.later_owned_reds } : {}), ...(check.preexisting_reds && check.preexisting_reds.length ? { preexisting_reds: check.preexisting_reds } : {}), ...(check.flaky_reds && check.flaky_reds.length ? { flaky_reds: check.flaky_reds } : {}), ...(check.related_set_size != null ? { related_set_size: check.related_set_size } : {}) } } : {}) };
  }

  /**
   * OxeSpace 14/11: a check killed mid-run (a restart, a kill for memory) never reaches its `finally`, and the
   * workspace keeps its node_modules junction inside .oxe/checkpoint-ws — a plain `cp -r .oxe` then followed it into
   * ~118k files. At the start of each check, leftovers older than 2 h lose the link first, then the worktree goes.
   */
  function sweepCheckpointWorkspaces(projectRoot, { maxAgeMs = 2 * 3600_000, now = Date.now() } = {}) {
    const root = path.join(projectRoot, '.oxe', 'checkpoint-ws');
    let names = [];
    try { names = fs.readdirSync(root); } catch { return { swept: [] }; }
    const swept = [];
    for (const name of names) {
      const wt = path.join(root, name);
      let st;
      try { st = fs.lstatSync(wt); } catch { continue; }
      if (!st.isDirectory() || now - st.mtimeMs < maxAgeMs) continue;
      const nm = path.join(wt, 'node_modules');
      try { if (fs.lstatSync(nm).isSymbolicLink()) fs.unlinkSync(nm); } catch { /* no link */ }
      let linkLeft = false;
      try { linkLeft = fs.lstatSync(nm).isSymbolicLink(); } catch { linkLeft = false; }
      if (linkLeft) continue; // never remove with the link in place: it would delete the real node_modules
      gitOut(projectRoot, ['worktree', 'remove', '--force', wt]);
      try { fs.rmSync(wt, { recursive: true, force: true }); } catch { /* */ }
      swept.push(name);
    }
    if (swept.length) gitOut(projectRoot, ['worktree', 'prune']);
    return { swept };
  }

  /**
   * Cross-review 15/11 (R29): an integration check red on the commit is the task's only when the task brought it — red
   * on the parent commit too, with no changed file named in the output (and, for an npm script, no package.json /
   * lockfile changed), it was already red. The workspace goes to the parent and back to the commit.
   */
  function integrationRedIsPreexisting(projectRoot, wt, sha, check, result, changedFiles) {
    const norm = (p) => String(p).replace(/\\/g, '/');
    const output = norm(`${result.output || ''}\n${result.tail || ''}`);
    const changed = (changedFiles || []).map(norm).filter(Boolean);
    if (changed.some((f) => output.includes(f) || output.includes(path.posix.basename(f)))) return false;
    // the task changed the check itself (its script, or the package.json / lockfile behind it) — R32
    const command = norm(check.command);
    if (changed.some((f) => command.includes(f))) return false;
    if (changed.some((f) => /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(f))) return false;
    const parent = gitOut(projectRoot, ['rev-parse', '-q', '--verify', `${sha}^`]).stdout.trim();
    if (!parent) return false;
    if (gitOut(wt, ['checkout', '-q', '--detach', '-f', parent]).status !== 0) return false;
    let parentRed = false;
    let back = false;
    try {
      // the check must exist on the parent: a script the commit brought fails there with MODULE_NOT_FOUND, not "red" (R32)
      let existed = false;
      try { existed = require('../oxe-integration-checks.cjs').integrationCommands(wt, readProjectConfig(projectRoot) || {}).includes(check.command); } catch { existed = false; }
      if (existed) parentRed = !runChildCommandFull(wt, check.command, check.timeout).ok;
    } finally {
      back = gitOut(wt, ['checkout', '-q', '--detach', '-f', sha]).status === 0;
    }
    // never go on with the workspace on the parent: the next checks would judge the wrong tree
    if (!back) throw new Error(`checkpoint: o workspace não voltou ao commit ${String(sha).slice(0, 8)} depois de conferir o pai`);
    return parentRed;
  }

  /**
   * OXB-170: config `checkpoint_check` (e.g. "npm run typecheck"): runs on the commit's own tree — a temporary detached
   * worktree with a junction to node_modules (unlinked before removal, never a forced removal with it in place).
   */
  function checkpointCheck(projectRoot, sha, options = {}) {
    try { sweepCheckpointWorkspaces(projectRoot); } catch { /* auxiliar */ }
    const cfg = readProjectConfig(projectRoot) || {};
    const typecheck = options.checkpointCheck != null ? options.checkpointCheck : cfg.checkpoint_check;
    // OXB-172 + OXB-C3: the tests that import the task's OWN changed files (vitest related), with G38 later-owned excluded.
    const related = relatedTestsCommand(cfg, options.changedFiles || [], projectRoot, options);
    // OxeSpace 15/11 (OxeQuery polish T2): the integration checks promote runs (check-file-size, notices:check) run at
    // the checkpoint too — a task never passes its checkpoint to fail promote. Off with checkpoint_integration_checks: false.
    const integrationOn = cfg.checkpoint_integration_checks !== false && options.integrationChecks !== false;
    const integrationOf = (root) => {
      if (!integrationOn) return [];
      try { return require('../oxe-integration-checks.cjs').integrationCommands(root, cfg).map((command) => ({ kind: 'integration', command, timeout: 15 * 60_000 })); } catch { return []; }
    };
    const typecheckCmd = typecheck && typeof typecheck === 'string' ? [{ kind: 'check', command: typecheck, timeout: Number(cfg.checkpoint_check_timeout_ms) > 0 ? Number(cfg.checkpoint_check_timeout_ms) : 900_000 }] : [];
    // the live tree only decides whether a workspace is needed; the commands come from the commit's own tree (R29)
    let commands = [...typecheckCmd, ...integrationOf(projectRoot), ...(related ? [related] : [])];
    if (!commands.length && !integrationOn) return null;
    if (!commands.length) {
      // the commit may bring the check script the live tree does not have yet
      const inCommit = (p) => gitOut(projectRoot, ['cat-file', '-e', `${sha}:${p}`]).status === 0;
      const pkgHasNotices = /"notices:check"\s*:/.test(gitOut(projectRoot, ['show', `${sha}:package.json`]).stdout || '');
      if (!inCommit('scripts/check-file-size.mjs') && !pkgHasNotices) return null;
    }
    const wt = path.join(projectRoot, '.oxe', 'checkpoint-ws', `${String(sha).slice(0, 10)}-${Date.now().toString(36)}`);
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    const add = gitOut(projectRoot, ['worktree', 'add', '-q', '--detach', wt, sha]);
    if (add.status !== 0) return { ok: false, command: commands.map((c) => c.command).join(' ; '), tail: `worktree add falhou: ${add.stderr.trim()}` };
    commands = [...typecheckCmd, ...integrationOf(wt), ...(related ? [related] : [])];
    const command = commands.map((c) => c.command).join(' ; ');
    let res = null;
    const preexisting = [];
    try {
      if (!commands.length) return null;
      const nm = path.join(projectRoot, 'node_modules');
      if (fs.existsSync(nm)) fs.symlinkSync(fs.realpathSync(nm), path.join(wt, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      try { require('../oxe-local-config.cjs').copyLocalFiles(projectRoot, wt); } catch { /* */ }
      for (const c of commands) {
        // OxeSpace 14/11: minutes of silence after WorkItemCompleted looked like a hang — say what runs, and for how long
        try { process.stderr.write(`\n  [checkpoint ${String(sha).slice(0, 8)}] ${c.kind === 'related' ? 'testes relacionados' : c.kind === 'integration' ? 'check de integração' : 'checkpoint_check'}: ${String(c.command).slice(0, 160)} (até ${Math.round((c.timeout || 0) / 60000)} min)\n`); } catch { /* */ }
        const r = runChildCommandFull(wt, c.command, c.timeout);
        res = { ok: r.ok, timedOut: Boolean(r.timedOut), timeoutMs: c.timeout, tail: r.tail, kind: c.kind, command: c.command, output: r.output, skipped: c.skipped || [], excluded_later_owned: c.excluded_later_owned || [] };
        if (!r.ok && c.kind === 'integration' && integrationRedIsPreexisting(projectRoot, wt, sha, c, r, options.changedFiles || [])) {
          // cross-review 15/11 (R29): red on the parent too, and nothing the task changed is named — not this task's to
          // fix (it could not, without a scope violation); recorded, the checkpoint goes on
          preexisting.push({ command: c.command, tail: String(r.tail || '').split(/\r?\n/).slice(-4).join(' · ') });
          res = { ok: true, kind: c.kind, command: c.command, output: r.output, skipped: [] };
          continue;
        }
        if (!r.ok) break;
      }
    } finally {
      try {
        const rt = loadRuntimeModule();
        if (rt && typeof rt.unlinkExternalLinks === 'function') rt.unlinkExternalLinks(wt);
        else if (fs.existsSync(path.join(wt, 'node_modules'))) fs.unlinkSync(path.join(wt, 'node_modules'));
      } catch { /* */ }
      let linkLeft = false;
      try { linkLeft = fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(); } catch { linkLeft = false; }
      if (!linkLeft) gitOut(projectRoot, ['worktree', 'remove', '--force', wt]);
      gitOut(projectRoot, ['worktree', 'prune']);
    }
    const rawOut = String((res && (res.output || res.tail)) || '');
    const out = {
      ok: Boolean(res && res.ok),
      ...(res && res.timedOut ? { timedOut: true } : {}),
      command: (res && res.command) || command,
      kind: res && res.kind,
      tail: String((res && res.tail) || '').split(/\r?\n/).slice(-6).join(' · '),
      ...(res && !res.ok && res.kind === 'related' ? { output: rawOut } : {}),
      ...(res && Array.isArray(res.excluded_later_owned) && res.excluded_later_owned.length ? { excluded_later_owned: res.excluded_later_owned } : {}),
      ...(preexisting.length ? { integration_preexisting: preexisting } : {}),
    };
    if (res && !res.ok && res.kind === 'related') out.failing_tests = failingTestFiles(rawOut, { projectRoot });
    // OXB-189: the size of the related set vitest ran (Test Files … (N)), so an oversized related run is visible.
    if (res && res.kind === 'related') { const m = /Test Files\s+[^\n(]*\((\d+)\)/.exec(stripRunnerNoise(rawOut)); if (m) out.related_set_size = Number(m[1]); }
    if (res && res.skipped && res.skipped.length) out.related_skipped = res.skipped;
    return out;
  }

  /**
   * OXB-172: config `checkpoint_related_tests`: true | { command, max_files, timeout_ms }. The command gets the task's own
   * changed code files ({files}); default `npx vitest related --run {files}`; at most max_files (40) files.
   */
  function relatedTestsCommand(cfg, changedFiles, root, options = {}) {
    const opt = cfg && cfg.checkpoint_related_tests;
    if (!opt) return null;
    const o = typeof opt === 'object' ? opt : {};
    // OXB-189: only FILES go to `vitest related` (a directory pulls a huge related set and runs it under load), and never
    // e2e / Playwright specs, which vitest cannot run.
    const isDir = (f) => f.endsWith('/') || (root ? (() => { try { return fs.statSync(path.join(root, f)).isDirectory(); } catch { return false; } })() : false);
    const isE2e = (f) => /(^|\/)(e2e|playwright)\//i.test(f) || /\.e2e\.[cm]?[jt]sx?$/.test(f);
    const code = [...new Set((changedFiles || []).map((f) => String(f).replace(/\\/g, '/')).filter((f) => /\.(c|m)?[jt]sx?$/.test(f) && !isDir(f) && !isE2e(f)))];
    if (!code.length) return null;
    const max = Number(o.max_files) > 0 ? Number(o.max_files) : 40;
    const files = code.slice(0, max);
    const template = typeof o.command === 'string' && o.command.includes('{files}') ? o.command : 'npx vitest related --run {files}';
    const quote = (f) => (/[\s"']/.test(f) ? JSON.stringify(f) : f);
    let cmd = template.replace('{files}', files.map(quote).join(' '));
    let excludedLaterOwned = [];
    if (o.prune_later_owned !== false && /\bvitest\b/.test(template) && (options.planDoc || (root && options.task && options.task.id))) {
      try {
        const planDoc = options.planDoc || readPlanJsonDoc(root, options.activeSession || null).doc;
        const taskId = options.task && options.task.id ? options.task.id : null;
        const excludes = require('../oxe-suite-impact.cjs').laterOwnedExcludesForTask(planDoc, taskId).slice(0, 80);
        if (excludes.length) {
          excludedLaterOwned = excludes;
          cmd = `${cmd} ${excludes.map((f) => `--exclude ${quote(f)}`).join(' ')}`;
        }
      } catch { /* best-effort proactive prune */ }
    }
    const defaultTimeout = /(?:^|[\s/\\"'])remote-verify(?:\.[cm]?js|\b)/i.test(cmd) ? 30 * 60_000 : 600_000;
    return {
      kind: 'related',
      command: cmd,
      timeout: Number(o.timeout_ms) > 0 ? Number(o.timeout_ms) : defaultTimeout,
      skipped: code.slice(max),
      ...(excludedLaterOwned.length ? { excluded_later_owned: excludedLaterOwned } : {}),
    };
  }

  /**
   * OXB-175 + OXB-C3: of the related tests that failed on the task's commit, the ones that are the task's real
   * regressions: G38 prunes frozen/acceptance tests owned by pending later tasks, superseded_tests, other phases and
   * parked folders first; native Node ABI mismatches on .native. suites and tests already red on the parent commit go
   * to preexistingReds; one-off parallel flakes go to flakyReds.
   */
  function relatedRedsOfTask(projectRoot, parentSha, failing, options = {}) {
    let doc = null;
    try { doc = readPlanJsonDoc(projectRoot, options.activeSession || null).doc; } catch { doc = null; }
    const taskId = options.task && options.task.id;
    const classified = require('../oxe-suite-impact.cjs').classifyRelatedTestFiles(doc, taskId, failing, { projectRoot });
    if (Array.isArray(options.laterOwnedReds)) options.laterOwnedReds.push(...classified.later_owned);
    if (Array.isArray(options.otherIgnoredReds)) options.otherIgnoredReds.push(...classified.other_ignored);
    if (classified.later_owned.length) {
      try {
        process.stderr.write(`\n  [checkpoint] congelado(s) de tarefa posterior ignorado(s) (G38): ${classified.later_owned.map((x) => `${x.file} → ${x.owner}${x.owner_wave != null ? ` (onda ${x.owner_wave})` : ''}`).join(', ')}\n`);
      } catch { /* */ }
    }
    let candidates = classified.candidates;
    if (!candidates.length) return [];

    // Native addon ABI mismatch (e.g. `db-replay.native.test.ts` or `policy-tool-use-enforcement.test.ts` importing
    // Electron's `better-sqlite3` under plain Node `vitest related`) when the task touched no package/lockfile/build script
    const changedNorm = (options.changedFiles || []).map((f) => String(f || '').replace(/\\/g, '/'));
    const touchedNativeDeps = changedNorm.some((f) => /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|\.npmrc)|\.node$|(^|\/)scripts\//i.test(f));
    const NATIVE_ABI_RE = /NODE_MODULE_VERSION|ERR_DLOPEN_FAILED|was compiled against a different Node\.js version/i;
    if (!touchedNativeDeps && options.relatedOutput && NATIVE_ABI_RE.test(String(options.relatedOutput))) {
      const cleanLines = stripRunnerNoise(options.relatedOutput).split(/\r?\n/);
      const suiteFailedByNativeAbi = (filePath) => {
        const base = path.posix.basename(filePath);
        if (/\.native\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(filePath) && cleanLines.some((l) => l.includes(base))) return true;
        for (let i = 0; i < cleanLines.length; i += 1) {
          if (!cleanLines[i].includes(filePath) && !cleanLines[i].includes(base)) continue;
          const window = [];
          for (let j = i + 1; j < Math.min(cleanLines.length, i + 25); j += 1) {
            if (/^\s*(?:FAIL|⎯⎯⎯⎯)\b/.test(cleanLines[j]) && !cleanLines[j].includes(base)) break;
            window.push(cleanLines[j]);
          }
          if (NATIVE_ABI_RE.test(window.join('\n'))) return true;
        }
        return false;
      };
      const keptAfterNative = [];
      for (const t of candidates) {
        if (suiteFailedByNativeAbi(t.file)) {
          if (Array.isArray(options.preexistingReds) && !options.preexistingReds.includes(t.file)) options.preexistingReds.push(t.file);
          continue;
        }
        keptAfterNative.push(t);
      }
      candidates = keptAfterNative;
      if (!candidates.length) return [];
    }

    const cfg = readProjectConfig(projectRoot) || {};
    const rt0 = cfg.checkpoint_related_tests;
    const runTpl = rt0 && typeof rt0 === 'object' && typeof rt0.run_command === 'string' && rt0.run_command.includes('{files}') ? rt0.run_command : 'npx vitest run {files} --maxWorkers=1';
    const timeoutMs = Number(rt0 && rt0.timeout_ms) > 0 ? Number(rt0.timeout_ms) : 600_000;
    const quoteArg = (f) => (/[\s"']/.test(f) ? JSON.stringify(f) : f);
    // OXB-178: a one-off red (memory pressure on a busy machine, a timing test) never undoes a good commit — each failing
    // file reruns ONCE, alone, on the commit's tree; it counts only if red again. Both results go in check.flaky_reds.
    if (options.commitSha) {
      const confirmed = [];
      for (const t of candidates) {
        const again = runInCommitWorktree(projectRoot, options.commitSha, runTpl.replace('{files}', quoteArg(t.file)), timeoutMs);
        if (again && again.ok) { if (Array.isArray(options.flakyReds)) options.flakyReds.push({ file: t.file, first: 'red', rerun: 'green', where: 'commit_worktree' }); continue; }
        // OXB-189: still red in the temporary worktree → run it alone in the project's own tree (where the task's verify
        // ran green). Green there = the red is the environment of the check, not the task: flaky, the commit stays.
        try { process.stderr.write(`\n  [checkpoint] reconfere ${t.file} na árvore do projeto (até ${Math.round(timeoutMs / 60000)} min)\n`); } catch { /* */ }
        const inTree = runChildCommandFull(projectRoot, runTpl.replace('{files}', quoteArg(t.file)), timeoutMs);
        if (inTree && inTree.ok) { if (Array.isArray(options.flakyReds)) options.flakyReds.push({ file: t.file, first: 'red', rerun: 'red', project_tree: 'green', where: 'project_tree' }); continue; }
        confirmed.push(t);
      }
      candidates = confirmed;
      if (!candidates.length) return [];
    }
    if (!parentSha) return candidates;
    // red on the parent too → not this task's (run inside a single shared parent worktree; if a combined run crashes early
    // on one native/broken suite, verify remaining candidates individually in the same worktree so none is masked).
    const CRASHED_RUNNER_RE = /NODE_MODULE_VERSION|ERR_DLOPEN_FAILED|was compiled against a different Node\.js version|Worker exited unexpectedly|Segmentation fault|Failed Suites|Test Files\s+\d+\s+failed/i;
    const parentCheck = withCommitWorktree(projectRoot, parentSha, (wt) => {
      const cmd = runTpl.replace('{files}', candidates.map((t) => quoteArg(t.file)).join(' '));
      try { process.stderr.write(`\n  [checkpoint] reconfere vermelho em ${String(parentSha).slice(0, 8)}: ${String(cmd).slice(0, 160)} (até ${Math.round((timeoutMs || 0) / 60000)} min)\n`); } catch { /* */ }
      const before = runChildCommandFull(wt, cmd, timeoutMs);
      if (!before || before.ok) return { allGreen: Boolean(before && before.ok), redBefore: new Set() };
      const combinedOut = `${before.output || ''}\n${before.tail || ''}`;
      const redSet = new Set(failingTestFiles(combinedOut, { projectRoot }).map((t) => t.file));
      const matchesRed = (file) => redSet.has(file) || [...redSet].some((rb) => file.endsWith(`/${rb}`) || rb.endsWith(`/${file}`));
      if (candidates.length === 1 && !before.timedOut && !matchesRed(candidates[0].file) && CRASHED_RUNNER_RE.test(stripRunnerNoise(combinedOut))) {
        redSet.add(candidates[0].file);
      } else if (candidates.length > 1) {
        for (const c of candidates) {
          if (matchesRed(c.file)) continue;
          const single = runChildCommandFull(wt, runTpl.replace('{files}', quoteArg(c.file)), timeoutMs);
          if (single && !single.ok && !single.timedOut) {
            const singleOut = `${single.output || ''}\n${single.tail || ''}`;
            const sf = failingTestFiles(singleOut, { projectRoot });
            if (sf.length > 0 || CRASHED_RUNNER_RE.test(stripRunnerNoise(singleOut))) {
              redSet.add(c.file);
            }
          }
        }
      }
      return { allGreen: false, redBefore: redSet };
    });
    if (!parentCheck || parentCheck.allGreen) return candidates;
    const redBefore = parentCheck.redBefore;
    const isRedOnParent = (file) => redBefore.has(file) || [...redBefore].some((rb) => file.endsWith(`/${rb}`) || rb.endsWith(`/${file}`));
    const regressions = [];
    for (const t of candidates) {
      if (isRedOnParent(t.file)) {
        if (Array.isArray(options.preexistingReds) && !options.preexistingReds.includes(t.file)) options.preexistingReds.push(t.file);
      } else {
        regressions.push(t);
      }
    }
    return regressions;
  }

  function withCommitWorktree(projectRoot, sha, fn) {
    try { sweepCheckpointWorkspaces(projectRoot); } catch { /* auxiliar */ }
    const wt = path.join(projectRoot, '.oxe', 'checkpoint-ws', `p-${String(sha).slice(0, 10)}-${Date.now().toString(36)}`);
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    const add = gitOut(projectRoot, ['worktree', 'add', '-q', '--detach', wt, sha]);
    if (add.status !== 0) return null;
    try {
      const nm = path.join(projectRoot, 'node_modules');
      if (fs.existsSync(nm)) fs.symlinkSync(fs.realpathSync(nm), path.join(wt, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      try { require('../oxe-local-config.cjs').copyLocalFiles(projectRoot, wt); } catch { /* */ }
      return fn(wt);
    } finally {
      try {
        const rt = loadRuntimeModule();
        if (rt && typeof rt.unlinkExternalLinks === 'function') rt.unlinkExternalLinks(wt);
        else if (fs.existsSync(path.join(wt, 'node_modules'))) fs.unlinkSync(path.join(wt, 'node_modules'));
      } catch { /* */ }
      let linkLeft = false;
      try { linkLeft = fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(); } catch { linkLeft = false; }
      if (!linkLeft) gitOut(projectRoot, ['worktree', 'remove', '--force', wt]);
      gitOut(projectRoot, ['worktree', 'prune']);
    }
  }

  /** OXB-175: runs a command on a commit's own tree (temporary detached worktree; junction unlinked before removal). */
  function runInCommitWorktree(projectRoot, sha, command, timeoutMs) {
    try { process.stderr.write(`\n  [checkpoint] reconfere vermelho em ${String(sha).slice(0, 8)}: ${String(command).slice(0, 160)} (até ${Math.round((timeoutMs || 0) / 60000)} min)\n`); } catch { /* */ }
    return withCommitWorktree(projectRoot, sha, (wt) => runChildCommandFull(wt, command, timeoutMs));
  }

  function stripRunnerNoise(text) {
    return String(text || '')
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      .replace(/^[^\t\r\n]+\t[^\t\r\n]+\t\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/gm, '')
      .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+/gm, '');
  }

  /** OXB-172 + OXB-C3: the test files a vitest/jest/node-test run reports as failing (local or remote-verify / GH Actions). */
  function failingTestFiles(output, options = {}) {
    const cleaned = stripRunnerNoise(output);
    const projectRoot = options && options.projectRoot ? String(options.projectRoot) : null;
    const normCandidatePath = (raw) => {
      let f = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (projectRoot) {
        const rootSlash = projectRoot.replace(/\\/g, '/').replace(/\/+$/, '');
        if (f.toLowerCase().startsWith(`${rootSlash.toLowerCase()}/`)) {
          f = f.slice(rootSlash.length + 1);
        } else if (f.startsWith('/') && f.includes('/')) {
          const parts = f.split('/').filter(Boolean);
          for (let i = 1; i < parts.length - 1; i += 1) {
            const suffix = parts.slice(i).join('/');
            if (fs.existsSync(path.join(projectRoot, suffix))) { f = suffix; break; }
          }
        }
      }
      return f;
    };
    const out = new Map();
    const LINE_RE = /^\s*(?:FAIL|×|✗|✖|❯|❌)\s+(?:\|[^|\r\n]+\|\s+|\[[^\]\r\n]+\]\s+)?([\w./\\@+$()[\]-]+\.(?:test|spec)\.[cm]?[jt]sx?)(?::\d+(?::\d+)?)?(?:\s*(?:>|›)\s*([^\r\n]+))?/gm;
    for (const m of cleaned.matchAll(LINE_RE)) {
      const file = normCandidatePath(m[1]);
      if (!out.has(file)) out.set(file, []);
      if (m[2] && !/\(\d+ tests?/.test(m[2]) && !/^\[.*\]$/.test(m[2].trim())) out.get(file).push(m[2].trim().slice(0, 120));
    }
    return [...out].map(([file, names]) => ({ file, names: [...new Set(names)].slice(0, 5) }));
  }

  function commitTaskCheckpoint(projectRoot, runState, taskId, options = {}) {
    // OXB-052: the scope is the graph's AND the current plan's (a CR may have added files after the compile).
    const planFiles = options.task && Array.isArray(options.task.files) ? options.task.files.map((p) => String(p).replace(/\\/g, '/')).filter(Boolean) : [];
    const baseFiles = [...new Set([...taskScopeFiles(runState, taskId), ...planFiles])];
    let coupled = [];
    try {
      const coupledRules = require('../oxe-plan-build.cjs').loadCoupledScope(projectRoot);
      coupled = require('../oxe-plan-build.cjs').applyCoupledScope(coupledRules, { files: baseFiles, created: [], edited: [], deleted: [] });
    } catch { /* ignore */ }
    const files = [...new Set([...baseFiles, ...coupled])];
    if (!files.length) return { committed: false, reason: 'tarefa sem escopo declarado' };
    if (!gitLines(projectRoot, ['rev-parse', '--is-inside-work-tree'])) return { committed: false, reason: 'sem repositório git' };
    // OxeSpace 15/11 (F6 T34/T35): a declared ratchet whose file is in the scope comes down to the real count in this
    // task's own commit (never up), so the suites that require cap <= count do not fail the checkpoint.
    let ratchetsLowered = [];
    const ratchetBackups = new Map();
    if (options.ratchets !== false) {
      try {
        const ratchetsLib = require('../oxe-ratchets.cjs');
        const cfg = options.config || readProjectConfig(projectRoot) || {};
        for (const r of ratchetsLib.ratchetsOf(cfg)) {
          if (!ratchetBackups.has(r.file)) {
            try { ratchetBackups.set(r.file, fs.readFileSync(path.join(projectRoot, r.file), 'utf8')); } catch { /* */ }
          }
        }
        ratchetsLowered = ratchetsLib.lowerRatchets(projectRoot, cfg, files);
      } catch { ratchetsLowered = []; }
    }
    const restoreRatchetsIfNeeded = () => {
      if (!ratchetsLowered.length) return;
      for (const r of ratchetsLowered) {
        if (ratchetBackups.has(r.file)) {
          try { fs.writeFileSync(path.join(projectRoot, r.file), ratchetBackups.get(r.file), 'utf8'); } catch { /* */ }
        }
      }
    };
    // OXB-168: built from what CHANGED under the scope, never from the scope as pathspecs (a path another task already
    // removed made git reject the whole commit).
    const changed = changedPathsUnder(projectRoot, files);
    const scopeAbsent = files.filter((p) => !fs.existsSync(path.join(projectRoot, p)) && !(gitLines(projectRoot, ['ls-files', '--', p]) || []).length && !changed.some((c) => isPathInScope(c, [p])));
    if (!changed.length) { restoreRatchetsIfNeeded(); return { committed: false, reason: 'nada mudou no escopo da tarefa', scope_absent: scopeAbsent }; }
    // OXB-170: only what THIS task wrote — paths already dirty when it started carry only its own diff.
    // OXB-C17: any dirty path in task.files already present from prior attempts/reopens (before === nowBlob) is still
    // part of this task's checkpoint unless another pending/interrupted task holds it.
    const own = taskOwnContent(projectRoot, changed, options.baseline || null);
    if (options.baseline) {
      const failedPaths = new Set(own.problems.map((pr) => String(pr).split(':')[0].trim()));
      const foreign = options.foreignDirty instanceof Set ? options.foreignDirty : null;
      for (const rel of changed) {
        if (Object.prototype.hasOwnProperty.call(own.entries, rel) || failedPaths.has(rel)) continue;
        if (foreign && foreign.has(rel)) continue;
        own.entries[rel] = storeBlob(projectRoot, rel) || 'deleted';
      }
    }
    if (own.problems.length) { restoreRatchetsIfNeeded(); return { committed: false, failed: true, reason: own.problems.join(' · '), snapshot: own.entries, scope_absent: scopeAbsent }; }
    if (!Object.keys(own.entries).length) { restoreRatchetsIfNeeded(); return { committed: false, reason: 'nada mudou no escopo da tarefa (o que está sujo já estava antes dela)', scope_absent: scopeAbsent }; }
    // OXB-188: a done checkpoint never carries an added stub marker (BLOCKED / TODO() / not implemented …).
    if (options.stubGuard !== false) {
      try {
        const stub = require('../oxe-stub-check.cjs');
        const found = stub.stubFindings(projectRoot, { levels: ['substantive'], since: 'HEAD', scope: Object.keys(own.entries) });
        if (found.length) {
          restoreRatchetsIfNeeded();
          const bl = stub.blockedLine(found);
          return { committed: false, failed: true, stub_markers: found.map((f) => ({ file: f.file, line: f.line, why: f.why, needs: f.needs || [] })), reason: `${bl ? `${bl} · ` : ''}checkpoint recusado: ${found.length} marcador(es) de stub adicionados (${found.slice(0, 3).map((f) => `${f.file}:${f.line} ${f.why}`).join('; ')}) — uma tarefa done não leva stub`, snapshot: own.entries, scope_absent: scopeAbsent };
        }
      } catch { /* o guard nunca derruba o checkpoint por erro próprio */ }
    }
    const message = options.message || checkpointMessageFor(projectRoot, runState, taskId, options.task || {}, options.phase, options.config || null);
    const res = commitExactContent(projectRoot, own.entries, message, { ...options, scope: files });
    if (!res.committed) restoreRatchetsIfNeeded();
    return { ...res, scope: files, ...(scopeAbsent.length ? { scope_absent: scopeAbsent } : {}), ...(res.committed && ratchetsLowered.length ? { ratchets_lowered: ratchetsLowered } : {}), snapshot: res.committed ? undefined : own.entries };
  }

  /**
   * `oxe-cc runtime rollback --task T3 [--yes]`: devolve os arquivos da tarefa ao último checkpoint (HEAD) e remove
   * os criados por ela. Só o escopo declarado; dry-run por padrão.
   */
  function runtimeRollback(projectRoot, activeSession, options = {}) {
    const taskId = String(options.task || '').trim();
    if (!/^T\d+$/.test(taskId)) throw new Error('Informe --task T<n>.');
    const run = readRunState(projectRoot, activeSession);
    const files = taskScopeFiles(run, taskId);
    if (!files.length) throw new Error(`Tarefa ${taskId} sem escopo declarado — rollback recusado (não sei o que é dela).`);
    const status = gitLines(projectRoot, ['status', '--porcelain', '-uall', '--', ...files]) || [];
    const actions = status.map((line) => {
      const code = line.slice(0, 2);
      const file = line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop();
      return { file, action: code === '??' ? 'delete' : 'restore' };
    });
    if (!options.yes) return { dry_run: true, task: taskId, actions };
    for (const a of actions) {
      if (a.action === 'delete') fs.rmSync(path.join(projectRoot, a.file), { force: true });
      else spawnSync('git', ['checkout', 'HEAD', '--', a.file], { cwd: projectRoot, encoding: 'utf8', windowsHide: true });
    }
    appendEvent(projectRoot, activeSession, { type: 'RollbackExecuted', run_id: run && run.run_id, work_item_id: taskId, payload: { actions } });
    return { dry_run: false, task: taskId, actions };
  }

  return {
    interruptedTaskWork,
    readFirstBaseline,
    writeFirstBaseline,
    dropFirstBaseline,
    ownLeftoversByTask,
    retryFailedCheckpoints,
    changedPathsUnder,
    changedEntriesUnder,
    sleepSyncMs,
    gitOutRetry,
    storeBlob,
    taskOwnContent,
    modeFor,
    checkpointMessageFor,
    commitExactContent,
    sweepCheckpointWorkspaces,
    integrationRedIsPreexisting,
    checkpointCheck,
    relatedTestsCommand,
    relatedRedsOfTask,
    withCommitWorktree,
    runInCommitWorktree,
    stripRunnerNoise,
    failingTestFiles,
    commitTaskCheckpoint,
    runtimeRollback,
  };
}

module.exports = { createCheckpointRuntime };
