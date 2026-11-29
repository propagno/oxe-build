'use strict';

/**
 * 1.23.1 — OxeSpace 29/11 (backlog item 4): the serial merge train, from the PR side.
 *   - `ship queue <pr> [--after <base>] [--apply]`: CI green on the PR's exact head → mark ready (pr:ready, its own
 *     invocation: the repo's hook scans the whole command line, so the queue label never rides with it) → queue label
 *     → wake the train. Without --apply only the plan is printed.
 *   - eject recovery: the train pushes "Merge branch 'main' into <branch>" onto an ejected PR; `ship status` reports
 *     it and `ship requeue <pr> [--apply]` fast-forwards the local branch (`git merge --ff-only`, never a force),
 *     re-checks CI on the new head and queues again. Local commits the remote lacks → refused (no rebase, no force).
 *   - stacked PRs: `ship stack <pr> --after <base>` records the dependency in `<git common dir>/oxe/pr-stack.json`
 *     (every worktree of the clone sees it; `.oxe/program/` outside git); `ship queue` waits for the base to merge.
 * Config: `ship.merge_train` (queue_label, ready_label, ready_cmd, wake_cmd, workflow, merge_pattern) and the first of
 * `ship.train_labels` as the queue label. `spawn` (gh and the configured commands) and `gitSpawn` are injectable.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const mergeTrain = require('./oxe-merge-train.cjs');

const PR_FIELDS = 'number,state,isDraft,headRefName,headRefOid,baseRefName,statusCheckRollup,labels,comments,mergedAt,url';
const DEFAULT_READY_LABEL = 'pr:ready';

function readConfig(root) {
  let merged = {};
  for (const rel of ['oxe.config.json', path.join('.oxe', 'config.json')]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
      if (parsed && typeof parsed === 'object') merged = { ...merged, ...parsed };
    } catch { /* optional */ }
  }
  return merged;
}

/** The train settings: `ship.merge_train.*`, the queue label falling back to `ship.train_labels[0]`, then na-fila. */
function trainConfig(cfg) {
  const ship = (cfg && cfg.ship) || {};
  const mt = ship.merge_train && typeof ship.merge_train === 'object' ? ship.merge_train : {};
  const firstTrain = Array.isArray(ship.train_labels) && ship.train_labels.length ? String(ship.train_labels[0]) : null;
  return {
    queue_label: mt.queue_label ? String(mt.queue_label) : firstTrain || require('./oxe-ship-pr.cjs').DEFAULT_TRAIN[0],
    ready_label: mt.ready_label ? String(mt.ready_label) : DEFAULT_READY_LABEL,
    ready_cmd: mt.ready_cmd ? String(mt.ready_cmd) : null,
    wake_cmd: mt.wake_cmd ? String(mt.wake_cmd) : null,
    workflow: mt.workflow ? String(mt.workflow) : null,
    merge_pattern: mt.merge_pattern ? String(mt.merge_pattern) : null,
  };
}

const num = (pr) => {
  const m = /(\d+)\s*$/.exec(String(pr == null ? '' : pr).replace(/^#/, ''));
  return m ? Number(m[1]) : null;
};

function ghJson(spawn, root, args) {
  const r = spawn('gh', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  if (!r || r.error || r.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(' ')}: ${String((r && (r.stderr || (r.error && r.error.message))) || 'sem resposta').trim().split('\n')[0]}`);
  try { return JSON.parse(String(r.stdout || '')); } catch { throw new Error(`gh ${args.slice(0, 3).join(' ')}: resposta ilegível`); }
}

function viewPr(spawn, root, pr) { return ghJson(spawn, root, ['pr', 'view', String(pr), '--json', PR_FIELDS]); }

/**
 * (a) The CI of the PR's head commit (`statusCheckRollup` is the head's): every check completed and successful;
 * skipped and neutral count as passing. No check at all is not evidence: refused too.
 */
function ciOnHead(pr) {
  const red = [];
  const pending = [];
  const passed = [];
  for (const c of pr.statusCheckRollup || []) {
    const name = c.name || c.context || c.workflowName || '?';
    if (c.__typename === 'StatusContext' || (c.context && !c.status)) {
      const st = String(c.state || '').toUpperCase();
      if (st === 'SUCCESS') passed.push(name);
      else if (st === 'PENDING' || st === 'EXPECTED' || !st) pending.push({ name, state: st || 'PENDING' });
      else red.push({ name, state: st });
      continue;
    }
    const status = String(c.status || '').toUpperCase();
    const conclusion = String(c.conclusion || '').toUpperCase();
    if (status !== 'COMPLETED') pending.push({ name, state: status || 'PENDING' });
    else if (['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(conclusion)) passed.push(name);
    else red.push({ name, state: conclusion || 'UNKNOWN' });
  }
  const none = !passed.length && !red.length && !pending.length;
  return { ok: !none && !red.length && !pending.length, head: pr.headRefOid || null, passed: passed.length, red, pending, none };
}

// ---------- stack ----------

function stackFile(root, options = {}) {
  let repo = null;
  try { repo = require('./oxe-known-failures.cjs').repoDir(root, options.gitSpawn || spawnSync); } catch { repo = null; }
  return repo ? path.join(repo, 'pr-stack.json') : path.join(root, '.oxe', 'program', 'pr-stack.json');
}

function readStack(root, options = {}) {
  try {
    const doc = JSON.parse(fs.readFileSync(stackFile(root, options), 'utf8'));
    return doc && doc.stack && typeof doc.stack === 'object' ? doc.stack : {};
  } catch { return {}; }
}

function writeStack(root, stack, options = {}) {
  const file = stackFile(root, options);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ oxePrStackSchema: 1, stack }, null, 2)}\n`);
  return file;
}

/** Records `<pr>` as stacked on `<base>` (local file only — no remote write). */
function recordStack(root, pr, base, options = {}) {
  const p = num(pr);
  const b = num(base);
  if (!p || !b) throw new Error('use: oxe-cc ship stack <pr> --after <pr-base>');
  if (p === b) throw new Error(`#${p} não pode esperar por ele mesmo`);
  const stack = readStack(root, options);
  // a cycle (#b already waits on #p, directly or not) would never leave the queue
  for (let cur = b, seen = 0; cur && seen < 100; seen += 1) {
    if (cur === p) throw new Error(`ciclo: #${b} já espera por #${p}`);
    cur = stack[String(cur)] ? stack[String(cur)].after : null;
  }
  stack[String(p)] = { after: b, at: new Date().toISOString() };
  return { pr: p, after: b, file: writeStack(root, stack, options) };
}

function dropStack(root, pr, options = {}) {
  const p = num(pr);
  const stack = readStack(root, options);
  const had = Boolean(stack[String(p)]);
  delete stack[String(p)];
  return { pr: p, removed: had, file: writeStack(root, stack, options) };
}

/** The base this PR waits for, when it is not merged yet (null: free to queue). */
function waitingBase(root, pr, options = {}) {
  const entry = readStack(root, options)[String(num(pr))];
  if (!entry) return null;
  const spawn = options.spawn || spawnSync;
  let base;
  try { base = ghJson(spawn, root, ['pr', 'view', String(entry.after), '--json', 'state,mergedAt']); } catch (err) {
    return { after: entry.after, state: 'unknown', why: err.message };
  }
  const merged = String(base.state || '').toUpperCase() === 'MERGED' || Boolean(base.mergedAt);
  return merged ? null : { after: entry.after, state: String(base.state || 'OPEN').toUpperCase() };
}

/** The recorded stack, each entry with its base's state (asked to gh unless offline). */
function stackStatus(root, options = {}) {
  const stack = readStack(root, options);
  const spawn = options.spawn || spawnSync;
  return Object.entries(stack).map(([pr, e]) => {
    let baseState = null;
    if (options.refresh !== false) {
      try { const b = ghJson(spawn, root, ['pr', 'view', String(e.after), '--json', 'state,mergedAt']); baseState = b.mergedAt ? 'MERGED' : String(b.state || '').toUpperCase() || null; } catch { baseState = null; }
    }
    return { pr: Number(pr), after: e.after, base_state: baseState, waiting: baseState !== 'MERGED', at: e.at || null };
  }).sort((a, b) => a.pr - b.pr);
}

// ---------- the steps ----------

function readyStep(root, prNo, tc) {
  if (tc.ready_cmd) {
    const shell = /\{pr\}/.test(tc.ready_cmd) ? tc.ready_cmd.replace(/\{pr\}/g, String(prNo)) : `${tc.ready_cmd} ${prNo}`;
    return { step: 'ready', via: 'ready_cmd', shell, display: shell };
  }
  if (fs.existsSync(path.join(root, 'scripts', 'pr-ready.mjs'))) {
    return { step: 'ready', via: 'scripts/pr-ready.mjs', cmd: 'node', args: ['scripts/pr-ready.mjs', String(prNo)], display: `node scripts/pr-ready.mjs ${prNo}` };
  }
  return { step: 'ready', via: 'label', cmd: 'gh', args: ['pr', 'edit', String(prNo), '--add-label', tc.ready_label], display: `gh pr edit ${prNo} --add-label ${tc.ready_label}`, gh: true };
}

function queueSteps(prNo, tc, labels, requeue) {
  const has = labels.includes(tc.queue_label);
  const add = { step: 'queue', cmd: 'gh', args: ['pr', 'edit', String(prNo), '--add-label', tc.queue_label], display: `gh pr edit ${prNo} --add-label ${tc.queue_label}`, gh: true };
  if (!has) return [add];
  // on a requeue a stale label is taken off first so the train sees a fresh "labeled" event; on a plain queue it is
  // already there and nothing is redone
  if (requeue) return [{ step: 'unqueue', cmd: 'gh', args: ['pr', 'edit', String(prNo), '--remove-label', tc.queue_label], display: `gh pr edit ${prNo} --remove-label ${tc.queue_label}`, gh: true }, add];
  return [{ ...add, skip: `já tem o rótulo ${tc.queue_label}` }];
}

function wakeStep(tc) {
  if (tc.wake_cmd) return { step: 'wake', via: 'wake_cmd', shell: tc.wake_cmd, display: tc.wake_cmd };
  if (tc.workflow) return { step: 'wake', via: 'workflow', cmd: 'gh', args: ['workflow', 'run', tc.workflow], display: `gh workflow run ${tc.workflow}`, gh: true };
  return { step: 'wake', skip: 'sem ship.merge_train.wake_cmd nem workflow: o trem acorda sozinho com o rótulo', display: '—' };
}

function runSteps(root, steps, options) {
  const spawn = options.spawn || spawnSync;
  for (const s of steps) {
    if (s.skip) { s.ok = true; s.skipped = true; continue; }
    const once = () => (s.shell
      ? spawn(s.shell, { cwd: root, shell: true, encoding: 'utf8', windowsHide: true, timeout: 30 * 60_000, maxBuffer: 16 * 1024 * 1024 })
      : spawn(s.cmd, s.args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: s.gh ? 60_000 : 30 * 60_000, maxBuffer: 16 * 1024 * 1024 }));
    const r = s.gh ? mergeTrain.runWithInfraRetry(once, { backoffMs: options.backoffMs, sleep: options.sleep }) : (() => { const x = once(); return { ok: Boolean(x && !x.error && x.status === 0), result: x }; })();
    s.ok = r.ok;
    if (!r.ok) {
      const x = r.result || {};
      s.error = String(x.stderr || (x.error && x.error.message) || x.stdout || `saída ${x.status}`).trim().split('\n').slice(-3).join(' ').slice(0, 300);
      return false;
    }
  }
  return true;
}

/** The refusals shared by queue and requeue: state, draft, stack, CI. Null when it may go. */
function gate(root, pr, options) {
  if (String(pr.state || '').toUpperCase() !== 'OPEN') return { reason: 'not_open', message: `#${pr.number} está ${String(pr.state || '?').toLowerCase()}: só um PR aberto entra no trem` };
  if (pr.isDraft) return { reason: 'draft', message: `#${pr.number} é rascunho: marque como pronto para revisão (gh pr ready ${pr.number}) antes da fila` };
  const wait = waitingBase(root, pr.number, options);
  if (wait) return { reason: 'waiting_base', after: wait.after, message: `#${pr.number} espera #${wait.after} (${wait.state === 'unknown' ? `estado desconhecido: ${wait.why}` : String(wait.state).toLowerCase()}): só entra na fila depois do merge de #${wait.after}` };
  const ci = ciOnHead(pr);
  if (!ci.ok) {
    const lines = [...ci.red.map((c) => `vermelho: ${c.name} (${c.state.toLowerCase()})`), ...ci.pending.map((c) => `pendente: ${c.name} (${c.state.toLowerCase()})`)];
    return { reason: ci.none ? 'no_checks' : 'ci_not_green', ci, message: ci.none ? `#${pr.number}: nenhum check no head ${String(ci.head || '').slice(0, 12)} — sem evidência de CI não entra na fila` : `#${pr.number}: CI do head ${String(ci.head || '').slice(0, 12)} não está verde — ${lines.join('; ')}` };
  }
  return null;
}

/** `ship queue <pr> [--after <base>] [--apply]`. */
function queue(root, prRef, options = {}) {
  const spawn = options.spawn || spawnSync;
  const prNo = num(prRef);
  if (!prNo) throw new Error('use: oxe-cc ship queue <pr> [--after <pr-base>] [--apply]');
  const tc = trainConfig(options.config || readConfig(root));
  const out = { pr: prNo, applied: Boolean(options.apply), config: tc, steps: [] };
  if (options.after) out.stacked = recordStack(root, prNo, options.after, options);
  const pr = viewPr(spawn, root, prNo);
  out.head = pr.headRefOid || null;
  out.branch = pr.headRefName || null;
  const refused = gate(root, pr, { ...options, spawn });
  if (refused) return { ...out, ok: false, refused };
  out.ci = ciOnHead(pr);
  const labels = (pr.labels || []).map((l) => String(l.name || l));
  out.steps = [readyStep(root, prNo, tc), ...queueSteps(prNo, tc, labels, Boolean(options.requeue)), wakeStep(tc)];
  if (!options.apply) return { ...out, ok: true, dry_run: true };
  out.ok = runSteps(root, out.steps, { ...options, spawn });
  return out;
}

// ---------- eject ----------

const gitOf = (options) => (cwd, args) => {
  const r = (options.gitSpawn || spawnSync)('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return { ok: Boolean(r && r.status === 0), stdout: String((r && r.stdout) || ''), stderr: String((r && r.stderr) || '').trim() };
};

function mergeRe(tc, base) {
  if (tc.merge_pattern) { try { return new RegExp(tc.merge_pattern); } catch { /* invalid: default */ } }
  const b = String(base || 'main').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^Merge (?:remote-tracking )?branch '(?:origin/)?${b}' into `);
}

/**
 * Where the local branch stands against its remote: `ejected` (the remote is ahead only by train merge commits),
 * `local_ahead` (local commits the remote lacks), `remote_ahead` (other commits on the remote), `aligned`, or
 * `no_local` / `no_remote`. `fetch: false` reads the remote-tracking ref as it is.
 */
function branchState(root, branch, base, tc, options = {}) {
  const git = gitOf(options);
  const remote = options.remote || 'origin';
  if (!branch) return { state: 'no_local' };
  if (!git(root, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]).ok) return { state: 'no_local' };
  if (options.fetch !== false) git(root, ['fetch', '-q', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
  const rref = `refs/remotes/${remote}/${branch}`;
  if (!git(root, ['rev-parse', '--verify', '-q', rref]).ok) return { state: 'no_remote' };
  const local = git(root, ['rev-parse', `refs/heads/${branch}`]).stdout.trim();
  const remoteSha = git(root, ['rev-parse', rref]).stdout.trim();
  const localOnly = git(root, ['rev-list', `${rref}..refs/heads/${branch}`]).stdout.split(/\r?\n/).filter(Boolean);
  // first parent only: the train's merge brings main's own commits along, which are not "on the branch"
  const ahead = git(root, ['log', '--first-parent', '--format=%H%x09%P%x09%s', `refs/heads/${branch}..${rref}`]).stdout.split(/\r?\n/).filter(Boolean)
    .map((l) => { const [sha, parents, ...s] = l.split('\t'); return { sha, parents: String(parents || '').split(' ').filter(Boolean).length, subject: s.join('\t') }; });
  const base0 = { branch, local, remote: remoteSha, remote_ref: rref, local_only: localOnly.length, ahead: ahead.length };
  if (localOnly.length) return { ...base0, state: 'local_ahead' };
  if (!ahead.length) return { ...base0, state: 'aligned' };
  const re = mergeRe(tc, base);
  const foreign = ahead.filter((c) => !(c.parents >= 2 && re.test(c.subject)));
  if (foreign.length) return { ...base0, state: 'remote_ahead', foreign: foreign.map((c) => `${c.sha.slice(0, 9)} ${c.subject}`) };
  return { ...base0, state: 'ejected', merges: ahead.map((c) => `${c.sha.slice(0, 9)} ${c.subject}`) };
}

function ejectReason(pr) {
  const st = mergeTrain.trainState(pr);
  return st && st.note ? String(st.note) : null;
}

/** `ship status` extras: the ejected PRs (among these numbers, with a local branch) and the recorded stack. */
function statusExtras(root, prRefs, options = {}) {
  const spawn = options.spawn || spawnSync;
  const tc = trainConfig(options.config || readConfig(root));
  const ejected = [];
  if (options.refresh !== false) {
    for (const ref of [...new Set((prRefs || []).map(num).filter(Boolean))]) {
      let pr;
      try { pr = viewPr(spawn, root, ref); } catch { continue; }
      if (String(pr.state || '').toUpperCase() !== 'OPEN') continue;
      const bs = branchState(root, pr.headRefName, pr.baseRefName, tc, options);
      if (bs.state === 'ejected') ejected.push({ pr: pr.number, branch: pr.headRefName, reason: ejectReason(pr), merges: bs.merges });
    }
  }
  let stack = [];
  try { stack = stackStatus(root, { ...options, spawn }); } catch { stack = []; }
  return { ejected, stack };
}

/** The worktree that has `branch` checked out (null: none). */
function worktreeOf(root, branch, options) {
  const lines = gitOf(options)(root, ['worktree', 'list', '--porcelain']).stdout.split(/\r?\n/);
  let cur = null;
  for (const l of lines) {
    if (l.startsWith('worktree ')) cur = l.slice(9).trim();
    else if (l.trim() === `branch refs/heads/${branch}`) return cur;
  }
  return null;
}

/** `ship requeue <pr> [--apply]`: fast-forward to what the train pushed, CI green on the new head, ready + queue. */
function requeue(root, prRef, options = {}) {
  const spawn = options.spawn || spawnSync;
  const git = gitOf(options);
  const prNo = num(prRef);
  if (!prNo) throw new Error('use: oxe-cc ship requeue <pr> [--apply]');
  const tc = trainConfig(options.config || readConfig(root));
  const pr = viewPr(spawn, root, prNo);
  const out = { pr: prNo, applied: Boolean(options.apply), branch: pr.headRefName || null, head: pr.headRefOid || null, reason: ejectReason(pr), steps: [] };
  const bs = branchState(root, pr.headRefName, pr.baseRefName, tc, options);
  out.branch_state = bs;
  if (bs.state === 'local_ahead') {
    return { ...out, ok: false, refused: { reason: 'local_ahead', message: `${pr.headRefName} tem ${bs.local_only} commit(s) local(is) que o remoto não tem: o requeue só avança (ff) para o que o trem empurrou. Envie os seus (git push, sem force) ou descarte-os você mesmo; nada de rebase nem force aqui.` } };
  }
  if (bs.state === 'remote_ahead') {
    return { ...out, ok: false, refused: { reason: 'remote_ahead', message: `o remoto de ${pr.headRefName} tem commits que não são merge do trem (${bs.foreign.join('; ')}): confira antes de reenfileirar` } };
  }
  if (bs.state === 'ejected' || bs.state === 'aligned') {
    if (bs.state === 'ejected' && bs.remote !== pr.headRefOid) {
      return { ...out, ok: false, refused: { reason: 'head_mismatch', message: `o remoto (${bs.remote.slice(0, 12)}) não é o head do PR (${String(pr.headRefOid).slice(0, 12)}): rode de novo` } };
    }
    const wt = bs.state === 'ejected' ? worktreeOf(root, pr.headRefName, options) : null;
    out.steps.push(bs.state === 'aligned'
      ? { step: 'ff', skip: 'branch local já está no head do remoto', display: '—' }
      : { step: 'ff', local: true, cwd: wt, display: wt ? `git merge --ff-only ${bs.remote_ref.replace(/^refs\/remotes\//, '')} (em ${wt})` : `git fetch . ${bs.remote_ref}:refs/heads/${pr.headRefName} (só fast-forward)`, merges: bs.merges });
  } else {
    out.steps.push({ step: 'ff', skip: bs.state === 'no_local' ? `sem branch local ${pr.headRefName}: nada a avançar` : 'sem branch remota', display: '—' });
  }
  const refused = gate(root, pr, { ...options, spawn });
  if (refused) return { ...out, ok: false, refused };
  out.ci = ciOnHead(pr);
  const labels = (pr.labels || []).map((l) => String(l.name || l));
  out.steps.push(readyStep(root, prNo, tc), ...queueSteps(prNo, tc, labels, true), wakeStep(tc));
  if (!options.apply) return { ...out, ok: true, dry_run: true };
  // the fast-forward first (local, never a force); then the remote steps
  const ff = out.steps[0];
  if (!ff.skip) {
    const r = ff.cwd
      ? git(ff.cwd, ['merge', '--ff-only', bs.remote_ref])
      : git(root, ['fetch', '.', `${bs.remote_ref}:refs/heads/${pr.headRefName}`]);
    ff.ok = r.ok;
    if (!r.ok) { ff.error = r.stderr.split('\n').slice(-2).join(' '); return { ...out, ok: false }; }
    const now = git(root, ['rev-parse', `refs/heads/${pr.headRefName}`]).stdout.trim();
    if (now !== pr.headRefOid) { ff.ok = false; ff.error = `depois do ff o local está em ${now.slice(0, 12)}, o PR em ${String(pr.headRefOid).slice(0, 12)}`; return { ...out, ok: false }; }
  } else { ff.ok = true; ff.skipped = true; }
  out.ok = runSteps(root, out.steps.slice(1), { ...options, spawn });
  return out;
}

module.exports = { trainConfig, ciOnHead, queue, requeue, branchState, statusExtras, stackStatus, recordStack, dropStack, readStack, stackFile, waitingBase, PR_FIELDS, DEFAULT_READY_LABEL };
