'use strict';

/**
 * 1.23.1: Extracted task lifecycle runtime (change sets, task scope and tree snapshots, failed-task isolation, task
 * phase context and commits, verify freshness, frozen-acceptance tamper check, start/resume, plan amend-test,
 * commit task(s), reuse attempt, failure cost, plan done) from `bin/lib/oxe-operational.cjs` with explicit
 * dependency injection and zero circular require.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function createTaskRuntime(deps = {}) {
  const {
    almAutoSync,
    appendEvent,
    applyRuntimeAction,
    autoExportProgram,
    changedEntriesUnder,
    commitTaskCheckpoint,
    ensureDirForFile,
    gitLines,
    gitRun,
    planSourceHash,
    readEvents,
    readPlanJsonDoc,
    readProjectConfig,
    readRunState,
    resolveConfigVerifyTimeoutMs,
    resolveRuntimeArtifactPaths,
    runVerifyCommandSegments,
    touchProgramPhase,
    writeRunState,
  } = deps;

  /** A task whose work was delivered outside this repo's executor (another PR, a check only). */
  function isExternallyDelivered(rawTask, parsedTask) {
    const raw = rawTask || {};
    const meta = (parsedTask && parsedTask.meta) || {};
    if (raw.kind === 'external_delivery' || raw.kind === 'verify_only') return true;
    // OXB-085: only string entries mean "delivered by another path"; a precondition object is a wait, not a delivery.
    if (require('../oxe-plan-json.cjs').externalRefs(raw).length) return true;
    const pendingLabels = new Set(meta.precondition_pending || []);
    // cross-review 15/11 (R31): the runtime's own waits (scope_insufficient, waiting_shared_files) are not a delivery
    const ownWait = (ref) => /^(scope_insufficient|waiting_shared_files):/.test(String(ref));
    if (Array.isArray(meta.blocked_by) && meta.blocked_by.some((ref) => !pendingLabels.has(ref) && !ownWait(ref))) return true;
    if (Array.isArray(meta.external_resolved) && meta.external_resolved.length) return true;
    const policy = raw.policy || {};
    return Boolean(policy.verify_only || (Array.isArray(policy.external_dependency) && policy.external_dependency.length));
  }

  /**
   * OXB-061: which done tasks a CR reopens. Explicit `--tasks` wins; otherwise the closer of each criterion (or, when a
   * criterion has no single closer, its sink tasks). External deliveries are filtered out in both cases.
   * @returns {{ targets: string[], external: string[], unknown: string[] }}
   */
  function selectTasksToReopen(planMdPath, parsedPlan, changeResult, requested) {
    const planJsonLib = require('../oxe-plan-json.cjs');
    let rawTasks = [];
    const jsonPath = planJsonLib.planJsonPathFor(planMdPath);
    if (jsonPath && fs.existsSync(jsonPath)) {
      try { rawTasks = JSON.parse(fs.readFileSync(jsonPath, 'utf8')).tasks || []; } catch { rawTasks = []; }
    }
    const rawById = new Map(rawTasks.filter(Boolean).map((t) => [t.id, t]));
    const parsedTasks = (parsedPlan && Array.isArray(parsedPlan.tasks)) ? parsedPlan.tasks : [];
    const parsedById = new Map(parsedTasks.map((t) => [t.id, t]));
    const explicit = (Array.isArray(requested) ? requested : String(requested || '').split(','))
      .map((t) => String(t).trim().toUpperCase()).filter((t) => /^T\d+$/.test(t));
    let candidates;
    const unknown = [];
    if (explicit.length) {
      candidates = explicit.filter((id) => {
        const known = rawById.has(id) || parsedById.has(id);
        if (!known) unknown.push(id);
        return known;
      });
    } else {
      const closers = planJsonLib.criterionClosers(rawTasks.length ? rawTasks : parsedTasks);
      const set = new Set();
      for (const criterion of (changeResult.cr && changeResult.cr.criteria) || []) {
        const entry = closers.get(criterion);
        if (!entry) continue;
        if (entry.closer) set.add(entry.closer);
        else for (const id of entry.sinks || []) set.add(id);
      }
      candidates = [...set];
    }
    const external = [];
    const targets = [];
    const impactedExternal = new Set();
    for (const id of new Set([...candidates, ...((changeResult.impacted) || [])])) {
      if (isExternallyDelivered(rawById.get(id), parsedById.get(id))) impactedExternal.add(id);
    }
    for (const id of candidates) {
      if (impactedExternal.has(id)) continue;
      targets.push(id);
    }
    for (const id of impactedExternal) external.push(id);
    return { targets, external, unknown };
  }

  /**
   * OXB-078: `oxe-cc runtime feedback resolve|withdraw CR-n --by <papel> --reason "…"` — for a CR that can no longer
   * close by evidence (its gate was removed, its scope dropped). Logged like every status change (who, why, when).
   */
  function runtimeChangeSetStatus(projectRoot, activeSession, options = {}) {
    const changeLib = require('../oxe-change.cjs');
    const id = String(options.id || '').trim().toUpperCase();
    if (!require('../oxe-criteria-ids.cjs').CR_ID_RE.test(id)) throw new Error('informe o CR: oxe-cc runtime feedback resolve|withdraw CR-<n> --by <papel> --reason "…"');
    const status = options.status === 'resolved' ? 'resolved' : 'withdrawn';
    const by = String(options.by || '').trim();
    const reason = String(options.reason || '').trim();
    // OxeSpace 15/11 (Celular F4): name every required flag at once
    if (!by || reason.length < 8) throw new Error(`faltam: ${[!by ? '--by <papel>' : null, reason.length < 8 ? '--reason "<o motivo em uma frase>"' : null].filter(Boolean).join(' e ')} — use: oxe-cc runtime feedback ${status === 'resolved' ? 'resolve' : 'withdraw'} ${id} --by <papel> --reason "…"`);
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const programDir = paths.programDir || path.join(projectRoot, '.oxe', 'program');
    const cr = changeLib.listChanges(programDir).find((c) => c.id === id);
    if (!cr) throw new Error(`${id} não existe`);
    // --no-amendment: a spec_gap that ended without amending the criterion (a scope gap; OxeSpace 14/11, Celular F2
    // CR-01): its criteria do not go to v2 and the frozen tests stay valid. Allowed on an already resolved spec_gap too.
    const noAmendment = Boolean(options.noAmendment);
    if (noAmendment && cr.class !== 'spec_gap') throw new Error(`${id} é ${cr.class}: --no-amendment vale só para spec_gap`);
    if (cr.status !== 'open' && !(noAmendment && cr.status === 'resolved')) throw new Error(`${id} já está ${cr.status}`);
    const finalStatus = cr.status === 'resolved' ? 'resolved' : status;
    changeLib.setChangeStatus(programDir, id, finalStatus, { resolution: `${finalStatus === 'resolved' ? 'resolvido' : 'retirado'} manualmente: ${reason}${noAmendment ? ' (sem emenda da SPEC)' : ''}`, by, manual: true, ...(noAmendment ? { no_amendment: true } : {}) });
    appendEvent(projectRoot, activeSession, { type: 'ChangeResolved', payload: { id, status: finalStatus, by, manual: true, ...(noAmendment ? { no_amendment: true } : {}) } });
    return { id, status: finalStatus, by, reason, ...(noAmendment ? { no_amendment: true } : {}), export: autoExportProgram(projectRoot, activeSession) };
  }

  function runtimeChanges(projectRoot, activeSession) {
    const changeLib = require('../oxe-change.cjs');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    return changeLib.listChanges(paths.programDir || path.join(projectRoot, '.oxe', 'program'));
  }

  // ─── Checkpoint por tarefa e rollback (1.20c) ─────────────────────────────────

  /** Arquivos declarados de uma tarefa: mutation_scope do nó compilado (sem curingas). */
  function taskScopeFiles(runState, taskId) {
    const nodes = runState && runState.compiled_graph && runState.compiled_graph.nodes;
    const node = nodes ? (Array.isArray(nodes) ? nodes.find((n) => n && n.id === taskId) : nodes[taskId]) : null;
    const scope = node && Array.isArray(node.mutation_scope) ? node.mutation_scope : [];
    return scope.map((p) => String(p).replace(/\\/g, '/')).filter((p) => p && !p.includes('*'));
  }

  /**
   * Commit local só dos arquivos da tarefa concluída (`oxe(T3): título`), nunca `add -A`. Um checkpoint de filesystem
   * por passo: a tentativa seguinte (ou outra tarefa) pode ser revertida sem perder o que já foi entregue.
   */
  /**
   * OXB-051: saves a failed task's changes (tracked diff as a patch, new files as copies) under
   * `.oxe/runs/<run>/attempts/<task>-failed/` and restores its scope, inplace only. `preDirty` files are left alone.
   */
  /**
   * 1.21.2 (OXB-067/068): working-tree snapshot (path → content hash) of every changed path, `.oxe/` excluded. Taken when
   * a task starts and when each attempt starts, so the runtime knows exactly which paths an attempt touched — including
   * those outside the task's `files` (oxespace 1.5.0 T13 left ThreadView.tsx edited after its rollback).
   */
  /**
   * Changed paths under the project directory only, relative to it. `git status` prints paths relative to the
   * repository root and, without a pathspec, scans the whole repository: a project inside a big repository (a monorepo,
   * or a home directory under git) made every snapshot scan all of it — minutes per event.
   */
  /**
   * Changes in the working tree against HEAD, by CONTENT (project-scoped, paths relative to the project).
   * `git status` compares stat data: with core.autocrlf=true a file restored by `git checkout` (CRLF) and rewritten
   * with LF shows "M" with an empty diff — a phantom change that the dossier read as architecture drift and that
   * blocked the phase close. `git diff HEAD` normalizes EOL; untracked files come from `ls-files --others`.
   * @returns {Array<{ path: string, status: string }>}
   */
  function workingTreeChanges(projectRoot) {
    const out = new Map();
    const hasHead = Boolean(gitLines(projectRoot, ['rev-parse', '--verify', '-q', 'HEAD']));
    if (!hasHead) {
      const prefix = ((gitLines(projectRoot, ['rev-parse', '--show-prefix']) || [])[0] || '').replace(/\\/g, '/');
      for (const line of gitLines(projectRoot, ['status', '--porcelain', '-uall', '--', '.']) || []) {
        const status = line.slice(0, 2).trim() || 'M';
        let file = line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop().replace(/\\/g, '/');
        if (prefix && file.startsWith(prefix)) file = file.slice(prefix.length);
        out.set(file, status === '??' ? 'A' : status.charAt(0));
      }
      return [...out.entries()].map(([p, st]) => ({ path: p, status: st }));
    }
    for (const line of gitLines(projectRoot, ['diff', '--relative', '--name-status', 'HEAD', '--', '.']) || []) {
      const [status, ...rest] = line.split('\t');
      out.set(rest[rest.length - 1].replace(/\\/g, '/'), status.charAt(0));
    }
    for (const file of gitLines(projectRoot, ['ls-files', '--others', '--exclude-standard', '--', '.']) || []) {
      const rel = file.replace(/^"|"$/g, '').replace(/\\/g, '/');
      if (!out.has(rel)) out.set(rel, 'A');
    }
    return [...out.entries()].map(([p, st]) => ({ path: p, status: st }));
  }

  function projectStatusPaths(projectRoot) {
    return workingTreeChanges(projectRoot).map((c) => c.path);
  }

  function treeSnapshot(projectRoot) {
    const snapshot = new Map();
    const files = projectStatusPaths(projectRoot).filter((f) => f && !f.startsWith('.oxe/'));
    const present = [];
    for (const f of files) {
      let isFile = false;
      try { isFile = fs.statSync(path.join(projectRoot, f)).isFile(); } catch { isFile = false; }
      if (isFile) present.push(f);
      else snapshot.set(f, 'deleted');
    }
    for (let i = 0; i < present.length; i += 200) {
      const chunk = present.slice(i, i + 200);
      const res = spawnSync('git', ['hash-object', '-w', '--', ...chunk], { cwd: projectRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
      const hashes = String(res.stdout || '').split(/\r?\n/).filter(Boolean);
      chunk.forEach((f, k) => snapshot.set(f, hashes[k] || 'unknown'));
    }
    return snapshot;
  }

  /** Paths whose state differs from `before` (new changes, further edits, or reverted to HEAD). */
  function changedSinceSnapshot(projectRoot, before) {
    const now = treeSnapshot(projectRoot);
    const changed = new Set();
    for (const [f, h] of now) if (!before || before.get(f) !== h) changed.add(f);
    if (before) for (const f of before.keys()) if (!now.has(f)) changed.add(f);
    return [...changed].sort();
  }

  function isPathInScope(filePath, scope) {
    return require('../oxe-resume.cjs').isPathInScope(filePath, scope);
  }

  function isolateFailedTask(projectRoot, runState, taskId, options = {}) {
    const nodes = runState && runState.compiled_graph && runState.compiled_graph.nodes;
    const node = nodes ? (Array.isArray(nodes) ? nodes.find((n) => n && n.id === taskId) : nodes[taskId]) : null;
    // Only where the attempt ran in the shared checkout (the execute's real workspace, not the node's nominal strategy).
    if (options.inplace === false) return { files: [], savedTo: null, notRestored: [] };
    void node;
    if (!gitLines(projectRoot, ['rev-parse', '--is-inside-work-tree'])) return { files: [], savedTo: null, notRestored: [] };
    const planFiles = options.task && Array.isArray(options.task.files) ? options.task.files.map((p) => String(p).replace(/\\/g, '/')) : [];
    // OXB-067: paths the task changed OUTSIDE its files (clean before the task) are saved and restored as well.
    const extra = Array.isArray(options.extraPaths) ? options.extraPaths : [];
    const scope = [...new Set([...taskScopeFiles(runState, taskId), ...planFiles, ...extra])].filter((p) => p && !p.includes('*'));
    if (!scope.length) return { files: [], savedTo: null, notRestored: [] };
    const preDirty = options.preDirty || new Set();
    const changed = (gitLines(projectRoot, ['status', '--porcelain', '-uall', '--', ...scope]) || [])
      .map((line) => ({ code: line.slice(0, 2), file: line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop() }))
      .filter((c) => !preDirty.has(c.file));
    if (!changed.length) return { files: [], savedTo: null, notRestored: [] };
    const dir = path.join(projectRoot, '.oxe', 'runs', runState.run_id || 'run', 'attempts', `${taskId}-failed`);
    fs.mkdirSync(dir, { recursive: true });
    const tracked = changed.filter((c) => c.code !== '??').map((c) => c.file);
    const untracked = changed.filter((c) => c.code === '??').map((c) => c.file);
    if (tracked.length) {
      const diff = spawnSync('git', ['diff', 'HEAD', '--', ...tracked], { cwd: projectRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
      fs.writeFileSync(path.join(dir, 'changes.patch'), diff.stdout || '', 'utf8');
      spawnSync('git', ['checkout', 'HEAD', '--', ...tracked], { cwd: projectRoot, encoding: 'utf8', windowsHide: true });
    }
    for (const rel of untracked) {
      const from = path.join(projectRoot, rel);
      try {
        ensureDirForFile(path.join(dir, 'new', rel));
        fs.copyFileSync(from, path.join(dir, 'new', rel));
        fs.rmSync(from, { force: true });
      } catch { /* best effort */ }
    }
    // Paths the task touched that were already dirty before it: copied for review, never reverted (they hold other work).
    const notRestored = (Array.isArray(options.dirtyBefore) ? options.dirtyBefore : []).filter((rel) => {
      try {
        ensureDirForFile(path.join(dir, 'dirty-before', rel));
        fs.copyFileSync(path.join(projectRoot, rel), path.join(dir, 'dirty-before', rel));
        return true;
      } catch {
        return true;
      }
    });
    return { files: changed.map((c) => c.file), savedTo: path.relative(projectRoot, dir).replace(/\\/g, '/'), notRestored };
  }

  /**
   * OXB-166: the phase whose tasks the commits belong to — PLAN.json `phase` or the program's active phase — and when
   * that phase started (its runs). T-ids restart per phase: F1's T4 and F2's T4 are different tasks.
   */
  function taskPhaseContext(projectRoot, activeSession) {
    let phase = null;
    let since = null;
    try {
      const { doc } = readPlanJsonDoc(projectRoot, activeSession);
      if (doc && typeof doc.phase === 'string' && /^F\d+$/.test(doc.phase)) phase = doc.phase;
    } catch { /* sem PLAN.json */ }
    try {
      const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
      const program = require('../oxe-program.cjs').readProgram(paths.programDir || path.join(projectRoot, '.oxe', 'program'));
      if (program) {
        phase = phase || program.active_phase || null;
        const p = phase ? (program.phases || []).find((x) => x.id === phase) : null;
        if (p) since = p.started_at || null;
      }
    } catch { /* sem programa */ }
    return { phase, since };
  }

  /**
   * OXB-166: commits of a task in `range` (default: the whole history). The phase-qualified trailer
   * (`OXE-Task: F2/T4`) always counts; a phase-less one (`OXE-Task: T4`, rc ≤ 26, or the legacy `oxe(T4):` subject)
   * counts only with no phase in play, or when committed after the phase started (its own runs) — F2's promote of T4
   * picked F1's T4 of 2026-11-04 and conflicted.
   * @returns {string[]} newest first
   */
  function taskCommitShas(projectRoot, taskId, range, ctx = {}) {
    const log = (grep) => (gitLines(projectRoot, ['log', '--format=%H %ct', '-E', `--grep=${grep}`, ...(range ? [range] : [])]) || [])
      .map((l) => l.split(' ')).filter((x) => x[0]);
    const out = [];
    if (ctx.phase) for (const [sha] of log(`^OXE-Task: ${ctx.phase}/${taskId}$`)) out.push(sha);
    const sinceMs = ctx.since ? Date.parse(ctx.since) : NaN;
    if (!ctx.phase || Number.isFinite(sinceMs)) {
      for (const grep of [`^OXE-Task: ${taskId}$`, ...(ctx.legacySubject ? [`^oxe\\(${taskId}\\):`] : [])]) {
        for (const [sha, ct] of log(grep)) {
          if (ctx.phase && Number(ct) * 1000 + 1000 < sinceMs) continue;
          if (!out.includes(sha)) out.push(sha);
        }
      }
    }
    return out;
  }

  /** Latest checkpoint commit of a task: the `OXE-Task` trailer (1.21; with the phase from OXB-166) or the legacy `oxe(Tn):` subject. */
  function findTaskCheckpoint(projectRoot, taskId, ctx = null) {
    if (!/^T\d+$/.test(String(taskId || ''))) return null;
    const c = ctx || taskPhaseContext(projectRoot, null);
    const shas = taskCommitShas(projectRoot, taskId, null, { ...c, legacySubject: true });
    if (!shas.length) return null;
    // newest of all candidates
    const order = gitLines(projectRoot, ['rev-list', '--no-walk=sorted', ...shas]) || shas;
    return order[0] || null;
  }

  function sha256BufferOrFile(filePath) {
    try {
      if (!fs.existsSync(filePath)) return null;
      const crypto = require('crypto');
      return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    } catch {
      return null;
    }
  }

  function computeScopeFingerprint(projectRoot, relPaths) {
    const crypto = require('crypto');
    const h = crypto.createHash('sha256');
    for (const rel of [...new Set((relPaths || []).map((p) => String(p).replace(/\\/g, '/')))].sort()) {
      const abs = path.join(projectRoot, rel);
      const sha = sha256BufferOrFile(abs) || 'DELETED';
      h.update(`${rel}:${sha}\n`);
    }
    return h.digest('hex');
  }

  function writeTaskVerifyFresh(projectRoot, taskId, info = {}) {
    const freshPath = path.join(projectRoot, '.oxe', 'tmp', taskId, 'verify-fresh.json');
    fs.mkdirSync(path.dirname(freshPath), { recursive: true });
    const record = {
      task: taskId,
      scope_hash: info.scopeHash || null,
      commands: info.commands || [],
      verified_at: info.verifiedAt || new Date().toISOString(),
      ok: info.ok !== false,
    };
    fs.writeFileSync(freshPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    return record;
  }

  function isTaskVerifyFresh(projectRoot, taskId, changedInScope, scopeHash, maxAgeMs = 30 * 60_000) {
    const tmpDir = path.join(projectRoot, '.oxe', 'tmp', taskId);
    const freshFile = path.join(tmpDir, 'verify-fresh.json');
    const now = Date.now();
    if (fs.existsSync(freshFile)) {
      try {
        const stamp = JSON.parse(fs.readFileSync(freshFile, 'utf8'));
        const age = now - Date.parse(stamp.verified_at || '');
        if (stamp && stamp.ok === true && Number.isFinite(age) && age >= 0 && age <= maxAgeMs) {
          if (!stamp.scope_hash || stamp.scope_hash === scopeHash) return true;
        }
      } catch { /* check log files */ }
    }
    if (!fs.existsSync(tmpDir)) return false;
    let latestCodeMtime = 0;
    for (const rel of changedInScope || []) {
      try {
        const st = fs.statSync(path.join(projectRoot, rel));
        if (st.mtimeMs > latestCodeMtime) latestCodeMtime = st.mtimeMs;
      } catch { /* deleted file */ }
    }
    try {
      const entries = fs.readdirSync(tmpDir).filter((n) => /\.(log|txt)$/i.test(n));
      for (const name of entries) {
        const full = path.join(tmpDir, name);
        const st = fs.statSync(full);
        if (now - st.mtimeMs > maxAgeMs) continue;
        if (latestCodeMtime > 0 && st.mtimeMs + 50 < latestCodeMtime) continue;
        const body = fs.readFileSync(full, 'utf8');
        if (!body.trim()) continue;
        if (/\bFAIL\b|ERR_TEST_FAILURE|AssertionError|exit code [1-9]/i.test(body)) continue;
        if (/\b(pass|passed|ok|✓|0 failed)\b/i.test(body)) return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  /** A frozen test that git calls dirty only for its line endings (CRLF working copy, LF blob) did not change. */
  function frozenContentChanged(projectRoot, rel) {
    let work = null;
    try { work = fs.readFileSync(path.join(projectRoot, rel), 'utf8'); } catch { return true; }
    const head = spawnSync('git', ['show', `HEAD:${rel}`], { cwd: projectRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    if (head.status !== 0) return true;
    return work.replace(/\r\n/g, '\n') !== String(head.stdout).replace(/\r\n/g, '\n');
  }

  /**
   * 1.23.1 (OxeSpace 29/11): a frozen test changed under an APPROVED test CR (`oxe-cc cr approve`) is a legitimate
   * change: it is recorded through the same path as `plan amend-test` (new sha in PLAN.json + `amended`, lock, the
   * FrozenTestAmended event), with the CR id as the reason and the approver as `by`. A CR keeps covering its file
   * until HEAD holds the content last applied under it; an edit after that is tampering again.
   * @returns {{ touched: boolean, applied: object[] }} touched = some approved CR names a frozen file of this plan
   */
  function runtimeApplyTestCrs(projectRoot, activeSession, options = {}) {
    const out = { touched: false, applied: [] };
    let testCr;
    let programDir;
    try {
      testCr = require('../oxe-test-cr.cjs');
      const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
      programDir = paths.programDir || path.join(projectRoot, '.oxe', 'program');
      if (!testCr.list(programDir).some((c) => c.status === 'approved')) return out;
    } catch { return out; }
    const doc = options.doc || readPlanJsonDoc(projectRoot, activeSession).doc;
    const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const frozen = new Set();
    for (const entry of (doc && Array.isArray(doc.acceptance_tests) ? doc.acceptance_tests : [])) {
      for (const f of (entry && entry.files) || []) frozen.add(norm(typeof f === 'string' ? f : f && (f.path || f.file)));
    }
    for (const rel of frozen) {
      const crs = testCr.approvedFor(programDir, rel).filter((c) => !options.id || String(c.id).toUpperCase() === String(options.id).toUpperCase());
      if (!crs.length) continue;
      out.touched = true;
      let buf;
      try { buf = fs.readFileSync(path.join(projectRoot, rel)); } catch { continue; }
      const curLf = testCr.shaLf(buf.toString('utf8'));
      const head = spawnSync('git', ['show', `HEAD:${rel}`], { cwd: projectRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
      const headLf = head.status === 0 ? testCr.shaLf(head.stdout) : null;
      if (headLf === curLf) continue; // nothing changed against HEAD
      // the CR that may still cover this file: not landed yet (HEAD is not its last applied content)
      const cr = crs.find((c) => {
        const mine = (c.applied || []).filter((a) => a.file === rel);
        const last = mine[mine.length - 1];
        return !last || !last.sha_lf || last.sha_lf !== headLf;
      });
      if (!cr) continue;
      const mine = (cr.applied || []).filter((a) => a.file === rel);
      const last = mine[mine.length - 1];
      if (last && last.sha_lf === curLf) continue; // already recorded, unchanged since
      try {
        runtimePlanAmendTest(projectRoot, activeSession, { file: rel, reason: cr.id, by: cr.approved_by || 'tl' });
      } catch (err) {
        throw new Error(`${cr.id} (CR de teste aprovado) não pôde registrar a mudança de ${rel}: ${err && err.message ? err.message : err}`);
      }
      out.applied.push({ ...testCr.recordApplied(programDir, cr.id, rel, buf), by: cr.approved_by || null });
    }
    return out;
  }

  function verifyFrozenAcceptanceUntampered(projectRoot, activeSession, doc, runState) {
    const crypto = require('crypto');
    // approved test CRs (oxe-cc cr approve) amend their files first; PLAN.json and the lock are then read again
    if (runtimeApplyTestCrs(projectRoot, activeSession, { doc }).touched) {
      doc = readPlanJsonDoc(projectRoot, activeSession).doc || doc;
      runState = readRunState(projectRoot, activeSession) || runState;
    }
    const expectedByPath = new Map();
    const amendedPaths = new Set();
    const frozenPaths = new Set();

    for (const entry of (doc && Array.isArray(doc.acceptance_tests) ? doc.acceptance_tests : [])) {
      const entryFiles = (entry && entry.files) || [];
      for (const f of entryFiles) {
        if (typeof f === 'string') {
          const p = f.replace(/\\/g, '/').replace(/^\.\//, '');
          frozenPaths.add(p);
          const explicitSha = (entry.hashes && entry.hashes[p])
            || (entryFiles.length === 1 && typeof entry.sha256 === 'string' ? entry.sha256 : null);
          if (explicitSha) expectedByPath.set(p, explicitSha);
          if (explicitSha && Array.isArray(entry.amended) && entry.amended.some((a) => a && String(a.file || '').replace(/\\/g, '/').replace(/^\.\//, '') === p && a.sha256 === explicitSha)) {
            amendedPaths.add(p);
          }
        } else if (f && f.path) {
          const p = String(f.path).replace(/\\/g, '/').replace(/^\.\//, '');
          frozenPaths.add(p);
          if (f.sha256) expectedByPath.set(p, f.sha256);
        }
      }
    }
    const lockTests = (runState && runState.acceptance_lock && Array.isArray(runState.acceptance_lock.tests))
      ? runState.acceptance_lock.tests
      : [];
    for (const t of lockTests) {
      for (const f of (t && t.files) || []) {
        if (f && f.path) {
          const p = String(f.path).replace(/\\/g, '/').replace(/^\.\//, '');
          frozenPaths.add(p);
          if (f.sha256 && !expectedByPath.has(p)) expectedByPath.set(p, f.sha256);
        }
      }
    }
    try {
      const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
      const programLib = require('../oxe-program.cjs');
      const state = paths.programDir ? programLib.readProgram(paths.programDir) : null;
      for (const check of state ? programLib.loadRegressionChecks(paths.programDir, state, state.active_phase) : []) {
        for (const f of check.frozen_files || []) {
          if (f && f.path) {
            const p = String(f.path).replace(/\\/g, '/').replace(/^\.\//, '');
            frozenPaths.add(p);
            if (f.sha256 && !expectedByPath.has(p)) expectedByPath.set(p, f.sha256);
          }
        }
      }
    } catch { /* best-effort program checks */ }

    // line endings are not content (core.autocrlf: the working copy is CRLF, the HEAD blob LF — OxeSpace 14/11, F3
    // joint commit refused "esperado 650162c67eb4, atual 650162c67eb4"): a hash matches in raw, LF or CRLF form, and
    // the HEAD comparison is made on LF-normalized bytes. The message names the comparison that failed.
    const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const forms = (buf) => {
      const lf = Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
      return { raw: sha(buf), lf: sha(lf), crlf: sha(Buffer.from(lf.toString('utf8').replace(/\n/g, '\r\n'), 'utf8')) };
    };
    for (const rel of frozenPaths) {
      const abs = path.join(projectRoot, rel);
      let buf = null;
      try { buf = fs.readFileSync(abs); } catch { buf = null; }
      const actual = buf ? forms(buf) : null;
      const actualSha = actual ? actual.raw : null;
      let head = null;
      const headShow = spawnSync('git', ['show', `HEAD:${rel}`], { cwd: projectRoot, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
      if (headShow.status === 0 && headShow.stdout) head = forms(headShow.stdout);
      const locked = expectedByPath.get(rel) || null;
      const lockMismatch = Boolean(actual && locked && ![actual.raw, actual.lf, actual.crlf].includes(locked));
      const headMismatch = Boolean(actual && !amendedPaths.has(rel) && head && actual.lf !== head.lf);
      if (!actual || lockMismatch || headMismatch) {
        const why = !actual ? 'ausente' : lockMismatch ? `difere do hash congelado (esperado ${String(locked).slice(0, 12)}, atual ${actual.raw.slice(0, 12)})` : `difere do HEAD (HEAD ${head.lf.slice(0, 12)}, atual ${actual.lf.slice(0, 12)}, finais de linha normalizados)`;
        appendEvent(projectRoot, activeSession, {
          type: 'ScopeViolation',
          payload: { reason: 'acceptance_tampered', file: rel, expected: locked || (head && head.lf) || 'frozen', actual: actualSha || 'missing', why },
        });
        throw new Error(`acceptance_tampered: teste de aceite congelado foi adulterado (${rel}: ${why})`);
      }
    }
    frozenPaths._amended = amendedPaths;
    return frozenPaths;
  }

  /**
   * OXB-204: `oxe-cc runtime start-task <Tn> [--by <executor>]`
   * Records `TaskStarted` (with Tn, executor, base_sha) in OXE-EVENTS.ndjson and marks `Tn.status = "in_progress"` in PLAN.json.
   */
  function runtimeStartTask(projectRoot, activeSession, options = {}) {
    const taskId = String(options.task || '').trim().toUpperCase();
    if (!/^T\d+$/.test(taskId)) {
      throw new Error('Use: oxe-cc runtime start-task T<n> [--by <executor>]');
    }
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const planJsonLib = require('../oxe-plan-json.cjs');
    const jsonPath = planJsonLib.planJsonPathFor(paths.plan);
    if (!jsonPath || !fs.existsSync(jsonPath)) {
      throw new Error('runtime start-task exige PLAN.json.');
    }
    const { doc } = readPlanJsonDoc(projectRoot, activeSession);
    const task = (doc && Array.isArray(doc.tasks) ? doc.tasks : []).find((t) => t && t.id === taskId);
    if (!task) {
      throw new Error(`Tarefa ${taskId} não encontrada em PLAN.json.`);
    }
    if (task.done === true || task.status === 'done') {
      throw new Error(`Tarefa ${taskId} já está concluída (done).`);
    }
    const baseSha = (gitLines(projectRoot, ['rev-parse', 'HEAD']) || [])[0] || null;
    const executor = String(options.by || options.executor || 'subagent');
    const at = new Date().toISOString();
    planJsonLib.markPlanTaskStarted(paths.plan, taskId, { executor, base_sha: baseSha, at });
    const runState = readRunState(projectRoot, activeSession);
    appendEvent(projectRoot, activeSession, {
      type: 'TaskStarted',
      run_id: (runState && runState.run_id) || null,
      work_item_id: taskId,
      payload: { task: taskId, executor, base_sha: baseSha },
    });
    almAutoSync(projectRoot, activeSession);
    return { ok: true, task: taskId, status: 'in_progress', executor, base_sha: baseSha, started_at: at };
  }

  /**
   * OXB-204: `oxe-cc runtime resume [--continue | --reset-task]`
   * Detects `in_progress` task + dirty working tree, validates JSON/TS syntax of touched files,
   * lists per-file diffs of `Tn.files` vs out-of-scope, and offers `continue` (keep) or `reset-task`
   * (discard only `Tn`'s files). Falls back to standard `applyRuntimeAction(..., 'resume')` when clean.
   */
  function runtimeResume(projectRoot, activeSession, options = {}) {
    const resumeLib = require('../oxe-resume.cjs');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const { doc } = readPlanJsonDoc(projectRoot, activeSession);
    const events = readEvents(projectRoot, activeSession);
    const inspection = resumeLib.inspectDirtyResume(projectRoot, doc, events, isPathInScope);
    const decision = options.decision || options.resumeDecision || null;

    if (!inspection.has_dirty_in_progress && !decision) {
      return applyRuntimeAction(projectRoot, activeSession, {
        action: 'resume',
        wave: options.wave,
        task: options.task,
        mode: options.mode,
        reason: options.reason,
      });
    }

    if (!inspection.has_dirty_in_progress && decision) {
      // Nothing dirty/in-progress left; clear stale in_progress if requested and resume run if present.
      if (decision === 'reset-task' && inspection.active_task) {
        require('../oxe-plan-json.cjs').clearPlanTaskInProgress(paths.plan, inspection.active_task.id);
      }
      const current = readRunState(projectRoot, activeSession);
      const resumed = current
        ? applyRuntimeAction(projectRoot, activeSession, { action: 'resume', wave: options.wave, task: options.task, mode: options.mode, reason: options.reason })
        : null;
      return {
        ok: true,
        decision,
        dirty_resume: false,
        task: inspection.active_task ? inspection.active_task.id : null,
        run: resumed ? resumed.run : null,
      };
    }

    const activeTask = inspection.active_task;
    if (decision !== 'continue' && decision !== 'reset-task') {
      return {
        ok: false,
        needs_decision: true,
        dirty_resume: true,
        task: activeTask.id,
        title: activeTask.title,
        executor: activeTask.executor,
        base_sha: activeTask.base_sha,
        started_at: activeTask.started_at,
        in_scope: inspection.in_scope,
        out_of_scope: inspection.out_of_scope,
        validation: inspection.validation,
        invalid_files: inspection.invalid_files,
        choices: ['continue', 'reset-task'],
      };
    }

    const current = readRunState(projectRoot, activeSession);
    if (decision === 'continue') {
      appendEvent(projectRoot, activeSession, {
        type: 'TaskResumed',
        run_id: (current && current.run_id) || null,
        work_item_id: activeTask.id,
        payload: {
          task: activeTask.id,
          decision: 'continue',
          executor: activeTask.executor,
          base_sha: activeTask.base_sha,
          in_scope: inspection.in_scope.map((f) => f.path),
          out_of_scope: inspection.out_of_scope.map((f) => f.path),
          invalid_files: inspection.invalid_files.map((f) => ({ path: f.path, error: f.error })),
        },
      });
      const resumed = current
        ? applyRuntimeAction(projectRoot, activeSession, {
          action: 'resume',
          wave: options.wave,
          task: options.task || activeTask.id,
          mode: options.mode,
          reason: options.reason || `continue dirty task ${activeTask.id}`,
        })
        : null;
      return {
        ok: true,
        needs_decision: false,
        dirty_resume: true,
        decision: 'continue',
        task: activeTask.id,
        kept: inspection.in_scope.map((f) => f.path),
        out_of_scope: inspection.out_of_scope.map((f) => f.path),
        invalid_files: inspection.invalid_files,
        run: resumed ? resumed.run : null,
      };
    }

    // decision === 'reset-task': discard ONLY Tn's in-scope files; preserve out_of_scope untouched.
    const discarded = resumeLib.resetTaskFiles(projectRoot, activeTask.base_sha, inspection.in_scope);
    require('../oxe-plan-json.cjs').clearPlanTaskInProgress(paths.plan, activeTask.id);
    appendEvent(projectRoot, activeSession, {
      type: 'TaskReset',
      run_id: (current && current.run_id) || null,
      work_item_id: activeTask.id,
      payload: {
        task: activeTask.id,
        decision: 'reset-task',
        base_sha: activeTask.base_sha,
        discarded,
        kept_out_of_scope: inspection.out_of_scope.map((f) => f.path),
      },
    });
    const resumed = current
      ? applyRuntimeAction(projectRoot, activeSession, {
        action: 'resume',
        wave: options.wave,
        task: options.task || activeTask.id,
        mode: options.mode,
        reason: options.reason || `reset-task ${activeTask.id}`,
      })
      : null;
    return {
      ok: true,
      needs_decision: false,
      dirty_resume: true,
      decision: 'reset-task',
      task: activeTask.id,
      discarded,
      kept_out_of_scope: inspection.out_of_scope.map((f) => f.path),
      run: resumed ? resumed.run : null,
    };
  }

  /**
   * OXB-205: `oxe-cc plan amend-test <path> --reason "<CR-id>" [--by <papel>] [--force]`
   * Recalculates ONLY the `sha256` of `<path>` in `.oxe/PLAN.json` (and active run `acceptance_lock` if present),
   * preserves `done: true` / `status: "done"` of completed tasks, validates static regex rules on `<path>`,
   * and appends an auditable `FrozenTestAmended` event to `OXE-EVENTS.ndjson`.
   */
  function runtimePlanAmendTest(projectRoot, activeSession, options = {}) {
    const rawFile = String(options.file || '').trim();
    const reason = String(options.reason || '').trim();
    if (!rawFile || !reason) {
      throw new Error('Use: oxe-cc plan amend-test <path> --reason "<CR-id>" [--by <papel>]');
    }
    const absFile = path.isAbsolute(rawFile) ? rawFile : path.resolve(projectRoot, rawFile);
    if (!fs.existsSync(absFile)) {
      throw new Error(`Arquivo de teste não encontrado: ${rawFile}`);
    }
    const relPath = path.relative(projectRoot, absFile).replace(/\\/g, '/').replace(/^\.\//, '');
    if (relPath.startsWith('..')) {
      throw new Error(`O arquivo precisa estar dentro do projeto (${rawFile}).`);
    }

    // OXB-C28-7 (ACC-FIX / OXE-58): the frozen test may belong to ANOTHER program (a closed sibling worktree). The file
    // (as edited here) gives the new hash; the owner's PLAN.json — `--program <nome>`, or the one sibling whose
    // acceptance_tests list the file — is the one amended. No need to reopen the owner's worktree on a new branch.
    const fileRoot = projectRoot;
    let owner = null;
    {
      const refine = require('../oxe-alm-refine.cjs');
      const normRel = (x) => String(typeof x === 'string' ? x : (x && (x.path || x.file)) || '').replace(/\\/g, '/').replace(/^\.\//, '');
      const lists = (doc) => Boolean(doc && Array.isArray(doc.acceptance_tests) && doc.acceptance_tests.some((a) => a && (a.files || []).map(normRel).includes(relPath)));
      if (options.program) {
        const e = refine.resolveProgramSpec(projectRoot, activeSession, String(options.program));
        if (!e) {
          const names = refine.discoverProgramCatalog(projectRoot, { activeSession }).filter((x) => !x.ephemeral).map((x) => x.slug);
          throw new Error(`--program ${options.program}: programa não encontrado (disponíveis: ${names.join(', ') || 'nenhum'})`);
        }
        if (path.resolve(e.root) !== path.resolve(projectRoot)) owner = e;
      } else {
        let localLists = false;
        try { localLists = lists(readPlanJsonDoc(projectRoot, activeSession).doc); } catch { localLists = false; }
        if (!localLists) {
          const owners = refine.discoverProgramCatalog(projectRoot, { activeSession }).filter((x) => path.resolve(x.root) !== path.resolve(projectRoot) && lists(x.planDoc));
          if (owners.length > 1) throw new Error(`${relPath} está congelado em ${owners.length} programas (${owners.map((x) => x.slug).join(', ')}) — diga qual: --program <nome>`);
          if (owners.length === 1) owner = owners[0];
        }
      }
      if (owner) { projectRoot = owner.root; activeSession = null; }
    }

    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const planJsonLib = require('../oxe-plan-json.cjs');
    const jsonPath = planJsonLib.planJsonPathFor(paths.plan);
    if (!jsonPath || !fs.existsSync(jsonPath)) {
      throw new Error('plan amend-test exige PLAN.json.');
    }

    if (!options.force) {
      const rigor = require('../oxe-test-rigor.cjs');
      const regexFindings = rigor.suspiciousRegexFindings(fileRoot, [relPath]);
      if (regexFindings.length) {
        throw new Error(`plan amend-test recusado por lint de regex suspeita:\n  - ${rigor.suspiciousRegexMessages(regexFindings).join('\n  - ')}`);
      }
      const socketFindings = rigor.pausedSocketFindings(fileRoot, [relPath]);
      if (socketFindings.length) {
        throw new Error(`plan amend-test recusado por lint de socket pausado:\n  - ${rigor.pausedSocketMessages(socketFindings).join('\n  - ')}`);
      }
    }

    const currentRun = readRunState(projectRoot, activeSession);
    let lockPrevSha = null;
    if (currentRun && currentRun.acceptance_lock && Array.isArray(currentRun.acceptance_lock.tests)) {
      for (const t of currentRun.acceptance_lock.tests) {
        for (const f of (t && t.files) || []) {
          if (f && String(f.path || '').replace(/\\/g, '/').replace(/^\.\//, '') === relPath && f.sha256) {
            lockPrevSha = f.sha256;
          }
        }
      }
    }

    const newSha = sha256BufferOrFile(absFile);
    // Bench B29: an amendment before any compile (no lock) and a PLAN.json without hashes logged previous_sha256: null.
    // The committed version of the file is the baseline: HEAD's, or the commit before when HEAD already has the edit.
    if (!lockPrevSha) {
      try {
        const crypto = require('crypto');
        const gitRoot = typeof fileRoot === 'string' ? fileRoot : projectRoot;
        const shaAt = (rev) => {
          const r = spawnSync('git', ['show', `${rev}:${relPath}`], { cwd: gitRoot, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
          return r.status === 0 && r.stdout ? crypto.createHash('sha256').update(r.stdout).digest('hex') : null;
        };
        let base = shaAt('HEAD');
        if (base === newSha) {
          const revs = String(spawnSync('git', ['log', '-2', '--format=%H', '--', relPath], { cwd: gitRoot, encoding: 'utf8', windowsHide: true }).stdout || '').trim().split(/\s+/);
          base = revs[1] ? shaAt(revs[1]) : null;
        }
        if (base && base !== newSha) lockPrevSha = base;
      } catch { /* the baseline is auxiliary */ }
    }
    const by = String(options.by || 'tech-lead').trim();
    const at = new Date().toISOString();
    let amendReqs = new Map();
    try {
      const programDir = paths.programDir || path.join(projectRoot, '.oxe', 'program');
      amendReqs = require('../oxe-change.cjs').amendmentRequirements(programDir);
    } catch { /* sem programa */ }
    const amended = planJsonLib.amendFrozenTestInPlanJson(paths.plan, relPath, newSha, {
      reason,
      by,
      at,
      previous_sha256: lockPrevSha,
      amendments: amendReqs,
    });
    if (!amended.ok) {
      throw new Error(amended.error || `Falha ao emendar ${relPath} em PLAN.json`);
    }

    const previousSha = amended.previous_sha256 || lockPrevSha || null;
    if (currentRun && currentRun.acceptance_lock && Array.isArray(currentRun.acceptance_lock.tests)) {
      let updatedLock = false;
      const nextTests = currentRun.acceptance_lock.tests.map((t) => {
        if (!t || !Array.isArray(t.files)) return t;
        let hit = false;
        const nextFiles = t.files.map((f) => {
          if (f && String(f.path || '').replace(/\\/g, '/').replace(/^\.\//, '') === relPath) {
            hit = true;
            updatedLock = true;
            return { ...f, sha256: newSha };
          }
          return f;
        });
        return hit ? { ...t, files: nextFiles } : t;
      });
      if (updatedLock) {
        writeRunState(projectRoot, activeSession, {
          ...currentRun,
          source_hash: planSourceHash(projectRoot, activeSession),
          acceptance_lock: { ...currentRun.acceptance_lock, tests: nextTests },
          verification_suite: null,
        });
      }
    }

    const { doc: afterDoc } = readPlanJsonDoc(projectRoot, activeSession);
    const doneCount = afterDoc && Array.isArray(afterDoc.tasks)
      ? afterDoc.tasks.filter((t) => t && (t.done === true || t.status === 'done')).length
      : 0;

    appendEvent(projectRoot, activeSession, {
      type: 'FrozenTestAmended',
      run_id: (currentRun && currentRun.run_id) || null,
      payload: {
        file: relPath,
        previous_sha256: previousSha,
        sha256: newSha,
        reason,
        by,
        criteria: (amended.matched || []).map((m) => m.criterion).filter(Boolean),
        preserved_done_tasks: doneCount,
        ...(owner ? { owner_program: owner.slug, amended_from: fileRoot } : {}),
      },
    });

    return {
      ok: true,
      ...(owner ? { owner_program: owner.slug, owner_root: owner.root, owner_plan: path.relative(owner.root, jsonPath).replace(/\\/g, '/') } : {}),
      file: relPath,
      previous_sha256: previousSha,
      sha256: newSha,
      reason,
      by,
      amended_at: at,
      criteria: (amended.matched || []).map((m) => m.criterion).filter(Boolean),
      preserved_done_tasks: doneCount,
    };
  }

  /**
   * OXB-200: `oxe-cc runtime commit-task <Tn> [--by <agent|role>] [--skip-verify-if-fresh]`
   * Atomic commit & ledger closure for external subagents / fallback execution:
   *   1. Validates frozen `acceptance_tests` sha256 integrity and ensures no file outside `Tn.files` is committed;
   *   2. Runs `oxe-stub-check` on added hunks;
   *   3. Runs (or validates fresh log of) `Tn.verify.commands`;
   *   4. Commits ONLY `Tn`'s scope changes with trailer `OXE-Task: <Phase>/<Tn>`;
   *   5. Marks `Tn` as `done` in `PLAN.json` and writes `CheckpointCreated` + `TaskCompleted` (+ `WorkItemCompleted` / `GateResolved`) in `OXE-EVENTS.ndjson`.
   */
  /**
   * `oxe-cc runtime commit-task T11,T12,T13 --together`: ONE commit for tasks done without commits whose changes are
   * mixed in shared files (OxeSpace 14/11, OxeCode F3: an execute without --checkpoint-commits; tool-handlers.ts held
   * T12, T14 and T16 hunks). The scope is the union of the tasks' files; anything dirty outside it is refused; every
   * task's verify runs; the commit carries one OXE-Task per task (+ OXE-Run, OXE-CR), and each task gets that commit as
   * its done_commit. Attribution is by task list, not by hunk — honest about what it is.
   */
  function runtimeCommitTasksTogether(projectRoot, activeSession, options = {}) {
    const ids = [...new Set((options.tasks || []).map((t) => String(t).trim().toUpperCase()).filter(Boolean))];
    if (ids.length < 2) throw new Error('use: oxe-cc runtime commit-task T11,T12[,…] --together (duas tarefas ou mais)');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const planJsonLib = require('../oxe-plan-json.cjs');
    const { doc } = readPlanJsonDoc(projectRoot, activeSession);
    if (!doc) throw new Error('runtime commit-task exige PLAN.json.');
    const tasks = ids.map((id) => {
      const t = (doc.tasks || []).find((x) => x && String(x.id).toUpperCase() === id);
      if (!t) throw new Error(`Tarefa ${id} não encontrada em PLAN.json.`);
      if (t.done === true && t.done_commit && !options.force) throw new Error(`Tarefa ${id} já está concluída (${String(t.done_commit).slice(0, 8)}): tire-a da lista`);
      return t;
    });
    const runState = readRunState(projectRoot, activeSession);
    const runId = (runState && runState.run_id) || null;
    const phaseCtx = taskPhaseContext(projectRoot, activeSession);
    const phase = options.phase || doc.phase || (phaseCtx && phaseCtx.phase) || null;
    const actor = String(options.by || 'external_agent').trim();
    const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const frozenPaths = verifyFrozenAcceptanceUntampered(projectRoot, activeSession, doc, runState);
    const scope = [...new Set(tasks.flatMap((t) => [...(t.files || []), ...(t.removed_paths || []), ...taskScopeFiles(runState, t.id)]).map(normPath).filter(Boolean))].filter((p) => !frozenPaths.has(p));
    // a frozen test dirty only by its line endings is not a change at all (neither tampered nor out of scope)
    const dirty = [...new Set(changedEntriesUnder(projectRoot, ['.']).map((e) => normPath(e.path)).filter((p) => p && !p.startsWith('.oxe/')))]
      .filter((p) => !(frozenPaths.has(p) && !frozenContentChanged(projectRoot, p)));
    const amended = frozenPaths._amended || new Set();
    const tampered = dirty.filter((p) => frozenPaths.has(p) && !amended.has(p) && frozenContentChanged(projectRoot, p));
    if (tampered.length) throw new Error(`acceptance_tampered: teste congelado modificado (${tampered.join(', ')})`);
    const outside = dirty.filter((p) => !isPathInScope(p, scope));
    if (outside.length) {
      appendEvent(projectRoot, activeSession, { type: 'ScopeViolation', run_id: runId, work_item_id: ids.join(','), payload: { tasks: ids, paths: outside } });
      throw new Error(`ScopeViolation: arquivos modificados fora de ${ids.join(', ')} (${outside.join(', ')})`);
    }
    // the project's verify_timeout_ms, as the execute reads it (OxeSpace 15/11, OQ T18: killed at 10 min while the
    // remote run went on); --verify-timeout-ms still wins
    const verifyTimeoutMs = Number(options.verifyTimeoutMs) > 0 ? Number(options.verifyTimeoutMs) : resolveConfigVerifyTimeoutMs(projectRoot, readProjectConfig(projectRoot));
    const commands = [...new Set(tasks.flatMap((t) => {
      const v = t.verify;
      return (Array.isArray(v) ? v : v && Array.isArray(v.commands) ? v.commands : typeof v === 'string' ? [v] : t.verifyCommand ? [t.verifyCommand] : []).map((c) => String(c || '').trim()).filter(Boolean);
    }))];
    if (!options.skipVerify) {
      const cfgTogether = readProjectConfig(projectRoot) || {};
      if (options.fileSizeCheck !== false && cfgTogether.verify_file_size !== false) {
        const fsCheck = require('../oxe-file-size-guard.cjs').verifyTaskFileSize(projectRoot, {
          config: cfgTogether,
          scope,
          dirtyPaths: dirty,
          task: { id: ids.join(','), files: scope },
        });
        if (!fsCheck.ok) throw new Error(`verify conjunto (${ids.join(',')}) reprovado — ${fsCheck.message}`);
      }
      const allSegs = options.failFast ? false : (options.allSegments != null ? Boolean(options.allSegments) : (((cfgTogether.verify || {}).all_segments) !== false));
      runVerifyCommandSegments(projectRoot, options, commands, verifyTimeoutMs, 'verify', { allSegments: allSegs });
    }
    const programDir = paths.programDir || path.join(projectRoot, '.oxe', 'program');
    const crs = (() => { try { return [...new Set(require('../oxe-change.cjs').listChanges(programDir).filter((c) => c.status === 'open' && (c.tasks || []).some((t) => ids.includes(String(t).toUpperCase()))).map((c) => c.id))]; } catch { return []; } })();
    const ref = (id) => (phase ? `${phase}/${id}` : id);
    const message = [
      `${phase ? `${phase}: ` : ''}${ids.join(', ')} — commit conjunto (arquivos compartilhados)`,
      tasks.map((t) => `- ${t.id}: ${t.title || ''}`).join('\n'),
      [...ids.map((id) => `OXE-Task: ${ref(id)}`), ...(runId ? [`OXE-Run: ${runId}`] : []), ...crs.map((c) => `OXE-CR: ${c}`)].join('\n'),
    ].join('\n\n');
    const cp = commitTaskCheckpoint(projectRoot, runState || { run_id: runId }, ids[0], { task: { id: ids[0], files: scope }, phase, config: readProjectConfig(projectRoot), message });
    if (!cp.committed || !cp.commit) throw new Error(cp.reason || `falha ao criar o commit conjunto de ${ids.join(', ')}`);
    for (const id of ids) {
      planJsonLib.markPlanTaskDone(paths.plan, id, { commit: cp.commit });
      appendEvent(projectRoot, activeSession, { type: 'CheckpointCreated', run_id: runId, work_item_id: id, payload: { task: id, phase, commit: cp.commit, files: cp.files, by: actor, together: ids } });
    }
    touchProgramPhase(projectRoot, activeSession, 'executing');
    return { ok: true, tasks: ids, commit: cp.commit, files: cp.files, verified: !options.skipVerify, crs };
  }

  /**
   * G36 (OxeSpace 14/11, OxeChat F2 T5/T6, ~US$ 25 each): an attempt rolled back only because its frozen test was wrong
   * had the right code; after the CR fixed the test, the next attempt rebuilt the same code. `oxe-cc runtime retry T<n>
   * --reuse-attempt [--run <id>]` re-applies that attempt's saved changes (`.oxe/runs/<run>/attempts/<Tn>-failed/`),
   * runs the task's verify against the fixed test and, green, commits it as the task's checkpoint (commit-task: frozen
   * tests checked, OXE-Task/OXE-Run) — no model turns. Red: everything it applied is undone, and the task goes to a
   * normal attempt.
   */
  function runtimeReuseAttempt(projectRoot, activeSession, options = {}) {
    const taskId = String(options.task || '').trim().toUpperCase();
    if (!/^T\d+$/.test(taskId)) throw new Error('use: oxe-cc runtime retry T<n> --reuse-attempt [--run <id>]');
    const runsDir = path.join(projectRoot, '.oxe', 'runs');
    const candidates = (() => {
      try {
        return fs.readdirSync(runsDir).filter((r) => !options.run || r === options.run)
          .map((r) => path.join(runsDir, r, 'attempts', `${taskId}-failed`))
          .filter((d) => fs.existsSync(d))
          .map((d) => ({ dir: d, at: fs.statSync(d).mtimeMs }))
          .sort((a, b) => b.at - a.at);
      } catch { return []; }
    })();
    if (!candidates.length) throw new Error(`nenhuma tentativa revertida de ${taskId} guardada em .oxe/runs/*/attempts/${taskId}-failed${options.run ? ` (run ${options.run})` : ''}`);
    const dir = candidates[0].dir;
    const patch = path.join(dir, 'changes.patch');
    const hasPatch = fs.existsSync(patch) && fs.statSync(patch).size > 0;
    const newRoot = path.join(dir, 'new');
    const newFiles = [];
    const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const full = path.join(d, e.name); if (e.isDirectory()) walk(full); else newFiles.push(path.relative(newRoot, full).replace(/\\/g, '/')); } };
    walk(newRoot);
    if (!hasPatch && !newFiles.length) throw new Error(`${path.relative(projectRoot, dir)} está vazio: nada a reaplicar`);
    const patched = hasPatch ? (gitLines(projectRoot, ['apply', '--numstat', patch]) || []).map((l) => l.split('\t').pop().replace(/\\/g, '/')).filter(Boolean) : [];
    const touched = [...new Set([...patched, ...newFiles])];
    const dirty = new Set(workingTreeChanges(projectRoot).map((c) => c.path));
    const busy = touched.filter((p) => dirty.has(p));
    if (busy.length) throw new Error(`arquivos da tentativa com mudanças na árvore: ${busy.slice(0, 5).join(', ')} — commite ou descarte antes de reaplicar`);
    const undo = () => {
      if (patched.length) gitRun(projectRoot, ['checkout', 'HEAD', '--', ...patched]);
      for (const f of newFiles) { try { fs.rmSync(path.join(projectRoot, f), { force: true }); } catch { /* */ } }
    };
    if (hasPatch) {
      const ap = gitRun(projectRoot, ['apply', '--3way', '--whitespace=nowarn', patch]);
      if (!ap.ok) { undo(); throw new Error(`o patch da tentativa não aplica no HEAD atual (${String(ap.stderr || '').trim().split(/\r?\n/).pop()}) — siga com uma tentativa normal (runtime execute)`); }
    }
    for (const f of newFiles) { ensureDirForFile(path.join(projectRoot, f)); fs.copyFileSync(path.join(newRoot, f), path.join(projectRoot, f)); }
    try {
      const out = runtimeCommitTask(projectRoot, activeSession, { task: taskId, by: options.by || 'reuse-attempt', force: true, ...(Number(options.verifyTimeoutMs) > 0 ? { verifyTimeoutMs: Number(options.verifyTimeoutMs) } : {}) });
      appendEvent(projectRoot, activeSession, { type: 'AttemptReused', work_item_id: taskId, payload: { task: taskId, from: path.relative(projectRoot, dir).replace(/\\/g, '/'), files: touched, commit: out.commit || out.done_commit || null } });
      return { task: taskId, reused_from: path.relative(projectRoot, dir).replace(/\\/g, '/'), files: touched, ...out };
    } catch (err) {
      undo();
      appendEvent(projectRoot, activeSession, { type: 'AttemptReuseFailed', work_item_id: taskId, payload: { task: taskId, from: path.relative(projectRoot, dir).replace(/\\/g, '/'), reason: String(err.message || err).slice(0, 400) } });
      throw new Error(`a tentativa reaproveitada não passou: ${err.message} — nada ficou na árvore; siga com uma tentativa normal (runtime execute)`);
    }
  }

  /** `oxe-cc report failure-cost [--since …]`: the cost of failure from the project's events and CRs (oxe-failure-cost). */
  function runtimeFailureCost(projectRoot, activeSession, options = {}) {
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const programDir = paths.programDir || path.join(projectRoot, '.oxe', 'program');
    let crs = [];
    try { crs = require('../oxe-change.cjs').listChanges(programDir); } catch { crs = []; }
    const cfg = (readProjectConfig(projectRoot) || {}).failure_cost || {};
    return require('../oxe-failure-cost.cjs').report(readEvents(projectRoot, activeSession), crs, { since: options.since, gapMinutes: options.gapMinutes, fixes: cfg.fixes });
  }

  function runtimeCommitTask(projectRoot, activeSession, options = {}) {
    const taskId = String(options.task || '').trim().toUpperCase();
    if (!/^T\d+$/.test(taskId)) {
      throw new Error('Use: oxe-cc runtime commit-task T<n> [--by <agent|role>] [--skip-verify-if-fresh]');
    }
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const planJsonLib = require('../oxe-plan-json.cjs');
    const jsonPath = planJsonLib.planJsonPathFor(paths.plan);
    if (!jsonPath || !fs.existsSync(jsonPath)) {
      throw new Error('runtime commit-task exige PLAN.json.');
    }
    const { doc } = readPlanJsonDoc(projectRoot, activeSession);
    const task = (doc && Array.isArray(doc.tasks) ? doc.tasks : []).find((t) => t && t.id === taskId);
    if (!task) {
      throw new Error(`Tarefa ${taskId} não encontrada em PLAN.json.`);
    }
    // done WITH its commit: nothing to do. Done without one (an execute with checkpoint commits off, a CR redo): the
    // commit is what is missing, and this command makes it (OxeSpace 14/11, Celular F2 CR-02 / T3).
    if (task.done === true && task.done_commit && !options.force) {
      throw new Error(`Tarefa ${taskId} já está concluída (done) em PLAN.json (${String(task.done_commit).slice(0, 8)}).`);
    }

    const runState = readRunState(projectRoot, activeSession);
    const runId = (runState && runState.run_id) || null;
    const phaseCtx = taskPhaseContext(projectRoot, activeSession);
    const phase = options.phase || task.phase || (doc && doc.phase) || (phaseCtx && phaseCtx.phase) || null;
    const actor = String(options.by || 'external_agent').trim();

    // 1. Frozen acceptance test sha256 integrity check
    const frozenPaths = verifyFrozenAcceptanceUntampered(projectRoot, activeSession, doc, runState);

    // 2. Scope calculation & out-of-scope check
    const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const planFiles = (Array.isArray(task.files) ? task.files : []).map(normPath).filter(Boolean);
    const removedPaths = (Array.isArray(task.removed_paths) ? task.removed_paths : []).map(normPath).filter(Boolean);
    const runFiles = taskScopeFiles(runState, taskId);
    let packFiles = [];
    let packRemoved = [];
    let packTask = null;
    try {
      const packPath = paths.implementationPack || path.join(path.dirname(jsonPath), 'IMPLEMENTATION-PACK.json');
      if (fs.existsSync(packPath)) {
        const packDoc = JSON.parse(fs.readFileSync(packPath, 'utf8'));
        packTask = (packDoc && Array.isArray(packDoc.tasks) ? packDoc.tasks : []).find((x) => x && (x.id === taskId || x.task === taskId)) || null;
        if (packTask) {
          packFiles = (packTask.exact_paths || []).map(normPath);
          packRemoved = (packTask.removed_paths || []).map(normPath);
        }
      }
    } catch { /* ignore missing/invalid pack */ }
    let coupled = [];
    try {
      const pb = require('../oxe-plan-build.cjs');
      const rules = pb.loadCoupledScope(projectRoot);
      coupled = pb.applyCoupledScope(rules, { files: [...planFiles, ...packFiles], created: [], edited: [], deleted: [...removedPaths, ...packRemoved] });
    } catch { /* ignore */ }

    const allowedScope = [...new Set([...planFiles, ...removedPaths, ...runFiles, ...packFiles, ...packRemoved, ...coupled])].filter((p) => p && !frozenPaths.has(p));
    if (!allowedScope.length) {
      throw new Error(`Tarefa ${taskId} não possui arquivos declarados em files.`);
    }
    const coord = require('../oxe-agent-coord.cjs');
    const taskLeaseId = `task:${taskId}`;
    coord.tryAutoLease(projectRoot, 'heartbeat', {
      agent_id: taskLeaseId,
      provider: actor || 'oxe-runtime',
      role: 'executor',
      task: taskId,
      write_set: allowedScope,
    });

    const allEntries = changedEntriesUnder(projectRoot, ['.'])
      .map((e) => ({ path: normPath(e.path), code: e.code }))
      .filter((e) => e.path && !e.path.startsWith('.oxe/'));
    // a frozen test dirty only by its line endings (autocrlf) is no change: neither tampered nor out of scope
    const allDirtyPaths = [...new Set(allEntries.map((e) => e.path))].filter((p) => !(frozenPaths.has(p) && !frozenContentChanged(projectRoot, p)));

    const amendedFrozen = frozenPaths._amended || new Set();
    for (const p of allDirtyPaths) {
      if (frozenPaths.has(p) && !amendedFrozen.has(p) && frozenContentChanged(projectRoot, p)) {
        appendEvent(projectRoot, activeSession, { type: 'ScopeViolation', run_id: runId, work_item_id: taskId, payload: { reason: 'acceptance_tampered', file: p } });
        throw new Error(`acceptance_tampered: teste congelado modificado (${p})`);
      }
    }

    const inScopeDirty = allDirtyPaths.filter((p) => isPathInScope(p, allowedScope));
    const outOfScopeDirty = allDirtyPaths.filter((p) => !isPathInScope(p, allowedScope) && !amendedFrozen.has(p));

    if (options.strictScope && outOfScopeDirty.length > 0) {
      appendEvent(projectRoot, activeSession, { type: 'ScopeViolation', run_id: runId, work_item_id: taskId, payload: { task: taskId, paths: outOfScopeDirty } });
      throw new Error(`ScopeViolation: arquivos modificados fora de ${taskId}.files (${outOfScopeDirty.join(', ')})`);
    }
    if (!inScopeDirty.length) {
      if (outOfScopeDirty.length > 0) {
        appendEvent(projectRoot, activeSession, { type: 'ScopeViolation', run_id: runId, work_item_id: taskId, payload: { task: taskId, paths: outOfScopeDirty } });
        throw new Error(`ScopeViolation: nenhuma alteração em ${taskId}.files, mas há arquivos sujos fora do escopo (${outOfScopeDirty.join(', ')})`);
      }
      throw new Error(`Nada mudou no escopo de ${taskId} (${allowedScope.slice(0, 5).join(', ')}).`);
    }

    // 3. Run oxe-stub-check on added hunks (and pack exists symbols)
    if (options.stubCheck !== false) {
      const stub = require('../oxe-stub-check.cjs');
      const found = stub.stubFindings(projectRoot, { task: taskId, levels: ['exists', 'substantive'], since: 'HEAD', scope: inScopeDirty });
      if (found.length) {
        const bl = stub.blockedLine(found);
        throw new Error(`${bl ? `${bl} · ` : ''}stub-check reprovou ${taskId}: ${found.slice(0, 5).map((f) => `${f.file}:${f.line} (${f.why})`).join('; ')}`);
      }
    }

    // Verify removed_paths are actually absent on disk
    const mustBeRemoved = [...new Set([...removedPaths, ...packRemoved])].filter((p) => !/[*?[{]/.test(p));
    for (const rem of mustBeRemoved) {
      if (fs.existsSync(path.join(projectRoot, rem))) {
        throw new Error(`verify de ${taskId} reprovado: caminho declarado em removed_paths ainda existe (${rem})`);
      }
    }

    // OXB-C1 Adendo 2: run checkpoint file-size rule before spending time on Tn.verify.commands
    if (options.fileSizeCheck !== false) {
      const cfgFs = readProjectConfig(projectRoot) || {};
      if (cfgFs.verify_file_size !== false) {
        const fsCheck = require('../oxe-file-size-guard.cjs').verifyTaskFileSize(projectRoot, {
          config: cfgFs,
          scope: allowedScope,
          dirtyPaths: inScopeDirty,
          task,
          packTask,
        });
        if (!fsCheck.ok) {
          throw new Error(`verify de ${taskId} reprovado — ${fsCheck.message}`);
        }
      }
    }

    // OXB-C1 Adendo 2 (G14, OQ T13 / OXE-223): check orphan CSS classes removed from .css/.scss before slow verify commands
    if (options.cssGuard !== false) {
      const cfgCss = readProjectConfig(projectRoot) || {};
      const domOpt = cfgCss.checkpoint_dom_hooks;
      if (domOpt !== false && !(domOpt && typeof domOpt === 'object' && domOpt.mode === false) && !(domOpt && typeof domOpt === 'object' && domOpt.mode === 'off')) {
        const dh = require('../oxe-dom-hooks.cjs');
        const orphanCss = dh.orphanCssClassesInWorkingTree(projectRoot, inScopeDirty);
        if (orphanCss.length) {
          throw new Error(`verify de ${taskId} reprovado — guarda de classes CSS: ${dh.message(orphanCss)} (migre os consumidores ou mantenha a regra CSS)`);
        }
      }
    }

    // 4. Run (or validate fresh log of) Tn.verify.commands
    const rawVerify = task.verify;
    const commands = (Array.isArray(rawVerify)
      ? rawVerify
      : (rawVerify && Array.isArray(rawVerify.commands)
        ? rawVerify.commands
        : (typeof rawVerify === 'string' ? [rawVerify] : (task.verifyCommand ? [task.verifyCommand] : []))))
      .map((c) => String(c || '').trim())
      .filter(Boolean);

    // Lower declared ratchets before running Tn.verify.commands so suites checking `cap <= count` pass on commit-task too (R54)
    const projectConfigForCommit = readProjectConfig(projectRoot) || {};
    const ratchetBackups = new Map();
    let preRatchetsLowered = [];
    try {
      const ratchetsLib = require('../oxe-ratchets.cjs');
      for (const r of ratchetsLib.ratchetsOf(projectConfigForCommit)) {
        if (isPathInScope(r.file, allowedScope) && !ratchetBackups.has(r.file)) {
          try { ratchetBackups.set(r.file, fs.readFileSync(path.join(projectRoot, r.file), 'utf8')); } catch { /* */ }
        }
      }
      preRatchetsLowered = ratchetsLib.lowerRatchets(projectRoot, projectConfigForCommit, allowedScope);
    } catch { preRatchetsLowered = []; }
    const restorePreRatchets = () => {
      if (!preRatchetsLowered.length) return;
      for (const [rel, content] of ratchetBackups) {
        try { fs.writeFileSync(path.join(projectRoot, rel), content, 'utf8'); } catch { /* */ }
      }
    };
    const effectiveDirty = preRatchetsLowered.length
      ? [...new Set([...inScopeDirty, ...preRatchetsLowered.map((r) => r.file)])]
      : inScopeDirty;

    const scopeHash = computeScopeFingerprint(projectRoot, effectiveDirty);
    // the project's verify_timeout_ms, as the execute reads it (OxeSpace 15/11, OQ T18: killed at 10 min while the
    // remote run went on); --verify-timeout-ms still wins
    const verifyTimeoutMs = Number(options.verifyTimeoutMs) > 0 ? Number(options.verifyTimeoutMs) : resolveConfigVerifyTimeoutMs(projectRoot, projectConfigForCommit);
    let verifySkipped = false;

    try {
      if (commands.length > 0) {
        // lean 1.1: `phase close` has just run the whole phase verify green on these very files
        if (options.verifiedByPhase || (options.skipVerifyIfFresh && isTaskVerifyFresh(projectRoot, taskId, effectiveDirty, scopeHash, options.freshMaxAgeMs))) {
          verifySkipped = true;
        } else {
          const allSegs = options.failFast ? false : (options.allSegments != null ? Boolean(options.allSegments) : (((projectConfigForCommit.verify || {}).all_segments) !== false));
          runVerifyCommandSegments(projectRoot, options, commands, verifyTimeoutMs, `verify de ${taskId}`, { allSegments: allSegs });
          writeTaskVerifyFresh(projectRoot, taskId, { scopeHash, commands, ok: true });
        }
      }

      // Re-verify frozen acceptance tests were not touched by a verify command
      verifyFrozenAcceptanceUntampered(projectRoot, activeSession, doc, runState);
    } catch (err) {
      restorePreRatchets();
      throw err;
    }

    // 5. Create isolated commit with only Tn.files and trailer `OXE-Task: <Phase>/<Tn>`
    const cp = commitTaskCheckpoint(projectRoot, runState || { run_id: runId }, taskId, {
      task: { ...task, files: allowedScope },
      phase,
      config: projectConfigForCommit,
      ratchets: false,
      activeSession,
    });
    if (!cp.committed || !cp.commit) {
      restorePreRatchets();
      throw new Error(cp.reason || `Falha ao criar checkpoint de ${taskId}.`);
    }
    if (preRatchetsLowered.length) {
      appendEvent(projectRoot, activeSession, { type: 'RatchetLowered', run_id: runId, work_item_id: taskId, payload: { task: taskId, ratchets: preRatchetsLowered } });
    }

    const leakedOutOfScope = (cp.files || []).filter((f) => !isPathInScope(f, allowedScope));
    if (leakedOutOfScope.length > 0) {
      throw new Error(`ScopeViolation crítica no commit de ${taskId}: ${leakedOutOfScope.join(', ')}`);
    }

    // 6. Mark Tn as done in PLAN.json and record CheckpointCreated + TaskCompleted (+ WorkItemCompleted / GateResolved) in OXE-EVENTS.ndjson
    planJsonLib.markPlanTaskDone(paths.plan, taskId, { commit: cp.commit });
    touchProgramPhase(projectRoot, activeSession, 'executing'); // bench B27: the manual path moves the phase too
    try {
      require('../oxe-deferred.cjs').closeTask(paths.programDir || path.join(projectRoot, '.oxe', 'program'), taskId, phase, 'resolved');
    } catch { /* auxiliary */ }

    appendEvent(projectRoot, activeSession, {
      type: 'GateResolved',
      run_id: runId,
      work_item_id: taskId,
      payload: { gate: 'checkpoint', commit: cp.commit, files: cp.files, leftover: cp.leftover || [], actor, ...(cp.check ? { check: cp.check } : {}) },
    });
    appendEvent(projectRoot, activeSession, {
      type: 'CheckpointCreated',
      run_id: runId,
      work_item_id: taskId,
      payload: { task: taskId, phase, commit: cp.commit, files: cp.files, by: actor },
    });
    appendEvent(projectRoot, activeSession, {
      type: 'WorkItemCompleted',
      run_id: runId,
      work_item_id: taskId,
      payload: { work_item_id: taskId, attempt_number: 1, completed_by: 'commit_task', by: actor, commit: cp.commit, phase },
    });
    appendEvent(projectRoot, activeSession, {
      type: 'TaskCompleted',
      run_id: runId,
      work_item_id: taskId,
      payload: { task: taskId, phase, commit: cp.commit, files: cp.files, by: actor, verify_skipped: verifySkipped },
    });

    const autoLeaseRelease = coord.tryAutoLease(projectRoot, 'release', {
      agent_id: taskLeaseId,
      task: taskId,
    });

    return {
      ok: true,
      task: taskId,
      phase,
      commit: cp.commit,
      files: cp.files,
      ignored_out_of_scope: outOfScopeDirty,
      verify_skipped: verifySkipped,
      by: actor,
      auto_lease: {
        enabled: Boolean(autoLeaseRelease && autoLeaseRelease.enabled),
        released: Boolean(autoLeaseRelease && autoLeaseRelease.released),
        agent_id: taskLeaseId,
      },
      ...(cp.check ? { check: cp.check } : {}),
    };
  }

  /** `oxe-cc plan done Tn [--commit sha]`: marks a finished task in PLAN.json (default commit: its checkpoint). */
  function runtimePlanDone(projectRoot, activeSession, options = {}) {
    const taskId = String(options.task || '').trim();
    if (!/^T\d+$/.test(taskId)) throw new Error('Informe a tarefa: oxe-cc plan done T<n>');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const planJsonLib = require('../oxe-plan-json.cjs');
    const jsonPath = planJsonLib.planJsonPathFor(paths.plan);
    if (!jsonPath || !fs.existsSync(jsonPath)) throw new Error('plan done exige PLAN.json (o PLAN.md não guarda done por tarefa).');
    // Bench B16/B35: `plan done` marked a task done with nothing implemented. It now needs evidence — a real commit
    // (the task's OXE-Task checkpoint, or --commit <sha> that exists) — or an audited --force --reason.
    const isCommit = (sha) => {
      const r = spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: projectRoot, encoding: 'utf8', windowsHide: true });
      return r.status === 0;
    };
    const forced = Boolean(options.force);
    const reason = String(options.reason || '').trim();
    if (forced && reason.length < 8) throw new Error('plan done --force exige --reason "<por que não há commit da tarefa>" (8+ caracteres).');
    let commit = options.commit || findTaskCheckpoint(projectRoot, taskId);
    if (commit && !isCommit(commit) && !forced) {
      throw new Error(`--commit ${commit}: não é um commit deste repositório.`);
    }
    if (!commit && !forced) {
      throw new Error(`${taskId} sem commit com "OXE-Task: ${taskId}" — rode oxe-cc runtime commit-task ${taskId} (roda o verify da tarefa e commita com o trailer), ou --commit <sha>, ou --force --reason "…".`);
    }
    if (commit && !isCommit(commit)) commit = null;
    const changed = planJsonLib.markPlanTaskDone(paths.plan, taskId, { commit });
    // the scorecard counts it as a manual intervention on the flow
    if (changed) {
      appendEvent(projectRoot, activeSession, {
        type: 'PlanTaskMarkedDone',
        work_item_id: taskId,
        payload: { task: taskId, commit: commit || null, manual: true, ...(forced ? { forced: true, reason, by: options.by || 'agente' } : {}) },
      });
      touchProgramPhase(projectRoot, activeSession, 'executing');
    }
    return { task: taskId, commit: commit || null, changed, forced };
  }

  /**
   * 1.21.2 (OXB-064): splits the scheduler's `blocked` into what really blocked this execute and what was never its
   * job — tasks outside `--wave N` (`out_of_scope`) and tasks waiting on external work (`external_pending`). `--wave 2`
   * ended "Completados: 1 · Bloqueados: 3 — T1, T3, T12" with exit 1 although everything runnable had completed.
   */
  function classifyBlockedResult(result, graph) {
    if (!result || !Array.isArray(result.blocked)) return result;
    const selected = new Set((graph && Array.isArray(graph.waves) ? graph.waves : []).flatMap((w) => w.node_ids || []));
    const nodeOf = (id) => (graph && graph.nodes && typeof graph.nodes.get === 'function' ? graph.nodes.get(id) : graph && graph.nodes ? graph.nodes[id] : null);
    const outOfScope = [];
    const external = [];
    const real = [];
    for (const id of result.blocked) {
      const node = nodeOf(id);
      const policy = node && node.policy ? node.policy : {};
      const realExtDeps = Array.isArray(policy.external_dependency)
        ? policy.external_dependency.filter((d) => !/^(?:scope_insufficient|waiting_shared_files):/.test(String(d)))
        : [];
      if (selected.size && !selected.has(id)) outOfScope.push(id);
      else if (policy.verify_only || realExtDeps.length) external.push(id);
      else real.push(id);
    }
    result.blocked = real;
    result.external_pending = external;
    result.out_of_scope = outOfScope;
    if (!real.length && !(result.failed || []).length && result.status === 'blocked') result.status = external.length ? 'completed_with_external_pending' : 'completed';
    return result;
  }

  return {
    isExternallyDelivered,
    selectTasksToReopen,
    runtimeChangeSetStatus,
    runtimeChanges,
    taskScopeFiles,
    workingTreeChanges,
    projectStatusPaths,
    treeSnapshot,
    changedSinceSnapshot,
    isPathInScope,
    isolateFailedTask,
    taskPhaseContext,
    taskCommitShas,
    findTaskCheckpoint,
    sha256BufferOrFile,
    computeScopeFingerprint,
    writeTaskVerifyFresh,
    isTaskVerifyFresh,
    frozenContentChanged,
    verifyFrozenAcceptanceUntampered,
    runtimeApplyTestCrs,
    runtimeStartTask,
    runtimeResume,
    runtimePlanAmendTest,
    runtimeCommitTasksTogether,
    runtimeReuseAttempt,
    runtimeFailureCost,
    runtimeCommitTask,
    runtimePlanDone,
    classifyBlockedResult,
  };
}

module.exports = { createTaskRuntime };
