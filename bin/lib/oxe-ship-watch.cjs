'use strict';

/**
 * 1.23.2 — oxespace 30/11 (item 6): `ship watch` replaces the tech lead's ad-hoc loops (gh pr view per PR every 2
 * minutes to spot ejects; a loop per PR that waits for CI and then runs pr:ready).
 *   - the PRs: `--prs` as given, else every open PR carrying the queue label (one gh pr list per tick) plus the ones
 *     seen before that left the list (viewed again to tell merged from ejected);
 *   - each tick prints one line per event: merged, closed, ejected (with the reason from the "merge-train: left the
 *     queue:" comment and, when there is one, the failed job and first error line of `gh run view --log-failed`),
 *     head changed, CI red/green on the head, label added/removed;
 *   - `--auto-ready`: a queued or ejected PR whose head moved and whose CI on the new head is all green is re-marked
 *     pr:ready through `ship queue`'s path (ready step + marker gate; an ejected one through `ship requeue`). Once per
 *     head. Without the flag nothing is relabeled nor re-marked.
 * `diffSnapshots` is pure (previous state + new snapshots → events + next state); the rest does the gh calls.
 */

const { spawnSync } = require('child_process');
const q = require('./oxe-ship-queue.cjs');

const LIST_LIMIT = 100;

/** The parts of a gh PR document the watch compares. */
function snapshotOf(pr, tc) {
  const labels = (pr.labels || []).map((l) => String((l && l.name) || l)).sort();
  const ci = q.ciOnHead(pr);
  const merged = String(pr.state || '').toUpperCase() === 'MERGED' || Boolean(pr.mergedAt);
  let leftCount = 0;
  let leftReason = null;
  for (const c of pr.comments || []) {
    const m = q.LEFT_RE.exec(String((c && (c.body || c)) || ''));
    if (m) { leftCount += 1; leftReason = m[1].trim(); }
  }
  const failedRuns = [];
  for (const c of pr.statusCheckRollup || []) {
    const conclusion = String(c.conclusion || c.state || '').toUpperCase();
    if (!['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR'].includes(conclusion)) continue;
    const m = /\/actions\/runs\/(\d+)/.exec(String(c.detailsUrl || c.targetUrl || ''));
    failedRuns.push({ name: c.name || c.context || '?', run_id: m ? m[1] : null });
  }
  return {
    number: pr.number,
    state: merged ? 'MERGED' : String(pr.state || 'OPEN').toUpperCase(),
    branch: pr.headRefName || null,
    head: pr.headRefOid || null,
    labels,
    queued: labels.includes(tc.queue_label),
    ci: ci.ok ? 'green' : ci.red.length ? 'red' : ci.none ? 'none' : 'pending',
    red: ci.red.map((c) => c.name),
    failed_runs: failedRuns,
    left_count: leftCount,
    left_reason: leftReason,
  };
}

const emptyState = () => ({ prs: {}, ready_head: {}, ejected: {}, batches: {} });

/**
 * oxespace 30/11: the batch events. First tick: one `batch` status line per batch, nothing else. Later: a new branch
 * is `batch_started`; a changed signature prints `batch` again; the run turning green or red is `batch_green` /
 * `batch_failed`; a branch gone is `batch_deleted` with the last outcome seen.
 */
function diffBatches(prevBatches, batches, first) {
  const events = [];
  const old = prevBatches || {};
  const byNumber = (a, b) => (Number(batches[a] ? batches[a].number : old[a].number) || 0) - (Number(batches[b] ? batches[b].number : old[b].number) || 0) || a.localeCompare(b);
  for (const name of Object.keys(batches).sort(byNumber)) {
    const b = batches[name];
    const p = old[name];
    const ev = (type, extra) => events.push({ type, batch: b.number, branch: name, prs: b.members.map((m) => m.pr), ...extra });
    if (!p && !first) ev('batch_started', { info: b });
    if (!p || batchSig(p) !== batchSig(b)) ev('batch', { info: b });
    const out = batchOutcome(b);
    if ((p ? batchOutcome(p) !== out : !first)) {
      if (out === 'green') ev('batch_green', { run: b.run });
      if (out === 'failed') ev('batch_failed', { run: b.run, failed: b.failed });
    }
  }
  for (const name of Object.keys(old).sort(byNumber)) {
    if (batches[name]) continue;
    const p = old[name];
    events.push({ type: 'batch_deleted', batch: p.number, branch: name, prs: p.members.map((m) => m.pr), outcome: batchOutcome(p) });
  }
  return events;
}

/**
 * Pure: `prev` state (null on the first tick) + `snaps` (number → snapshot) → `{ events, state }`.
 * `opts.autoReady` adds `ready_due` events (once per head). `opts.batches` (name → batch, from collectBatches) adds
 * the batch events and marks each watching PR `no lote N` or `esperando`; absent (not read, or no batch support),
 * the previous batches are kept and nothing about batches is printed.
 */
function diffSnapshots(prev, snaps, opts = {}) {
  const base = prev || emptyState();
  const state = { prs: { ...base.prs }, ready_head: { ...base.ready_head }, ejected: { ...base.ejected }, batches: { ...(base.batches || {}) } };
  const events = [];
  const batches = opts.batches || null;
  if (batches) {
    events.push(...diffBatches(base.batches, batches, !prev));
    state.batches = { ...batches };
  }
  const anyBatch = batches && Object.keys(batches).length > 0;
  const inBatch = (n) => Object.values(batches || {}).find((b) => b.members.some((m) => m.pr === n));
  const nums = Object.keys(snaps).map(Number).sort((a, b) => a - b);
  for (const n of nums) {
    const s = snaps[n];
    const p = base.prs[n];
    const ev = (type, extra) => events.push({ type, pr: n, head: s.head, ...extra });
    state.prs[n] = s;
    if (!p) {
      const b = anyBatch ? inBatch(n) : null;
      const mark = b ? { batch: b.number, batch_mark: `no lote ${b.number}` } : anyBatch && s.queued ? { batch: null, batch_mark: 'esperando' } : {};
      ev('watching', { state: s.state, queued: s.queued, ci: s.ci, labels: s.labels, ...mark });
      // the head seen first is taken as already marked: only a later head is re-marked
      if (!(n in state.ready_head)) state.ready_head[n] = s.head;
      continue;
    }
    if (s.state !== p.state) {
      if (s.state === 'MERGED') ev('merged');
      else if (s.state === 'CLOSED') ev('closed');
      else ev('reopened');
    }
    for (const l of s.labels) if (!p.labels.includes(l)) ev('label_added', { label: l });
    for (const l of p.labels) if (!s.labels.includes(l)) ev('label_removed', { label: l });
    const open = s.state === 'OPEN';
    const leftQueue = p.queued && !s.queued;
    const newLeft = s.left_count > p.left_count;
    // the train may post its "left the queue" comment a tick after taking the label off: the reason then comes as a
    // second eject line, once
    const reason = newLeft ? s.left_reason : null;
    const known = state.ejected[n];
    if (open && (leftQueue || (newLeft && !s.queued && !(known && known.reason === reason)))) {
      ev('ejected', { reason, failed_runs: s.failed_runs });
      state.ejected[n] = { reason };
    }
    if (s.queued) delete state.ejected[n];
    if (s.head !== p.head) ev('head_changed', { from: p.head, to: s.head });
    if ((s.head !== p.head || s.ci !== p.ci) && (s.ci === 'green' || s.ci === 'red')) {
      ev(s.ci === 'green' ? 'ci_green' : 'ci_red', { red: s.red });
    }
    if (opts.autoReady && open && s.ci === 'green' && (s.queued || state.ejected[n]) && s.head && state.ready_head[n] !== s.head) {
      ev('ready_due', { mode: s.queued ? 'queued' : 'ejected' });
      state.ready_head[n] = s.head;
    }
  }
  return { events, state };
}

function ghRun(spawn, root, args, timeout = 60_000) {
  const r = spawn('gh', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } });
  return { ok: Boolean(r && !r.error && r.status === 0), stdout: String((r && r.stdout) || ''), stderr: String((r && (r.stderr || (r.error && r.error.message))) || '') };
}

/** The failed job and its first error line, from `gh run view <id> --log-failed` (job \t step \t time line). */
function failedJobOf(spawn, root, runId) {
  if (!runId) return null;
  const r = ghRun(spawn, root, ['run', 'view', String(runId), '--log-failed']);
  if (!r.ok) return null;
  const rows = r.stdout.split(/\r?\n/).filter((l) => l.trim()).map((l) => {
    const [job, step, ...rest] = l.split('\t');
    const msg = rest.join('\t').replace(/^﻿?\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, '').trim();
    return { job: (job || '').trim(), step: (step || '').trim(), msg };
  }).filter((x) => x.msg);
  if (!rows.length) return null;
  const hit = rows.find((x) => /(^|\W)(error|fail(ed|ure)?|not ok|assert|✗|✖)(\W|$)/i.test(x.msg)) || rows[0];
  return { job: hit.job || null, step: hit.step || null, line: hit.msg.slice(0, 300) };
}

// oxespace 30/11: the train builds batches (train/batch-N cut from main, one merge commit per member whose message is
// "merge-train batch N: #<pr> <40-hex sha>[ code]", CI on that branch, no batch PR). The watch reads them through gh,
// so no fetch is needed: matching-refs for the branches, the commits API walking first parents for the members, gh run
// list/view for the CI. No branch with the prefix: no batch line at all.
const DEFAULT_BATCH_PREFIX = 'train/batch-';
const DEFAULT_BATCH_MESSAGE_RE = '^merge-train batch (\\d+): #(\\d+) ([0-9a-f]{40})( code)?$';
// at most this many commits walked from a batch head (BATCH_MAX = 5 members, plus the base)
const BATCH_WALK_MAX = 6;
const RUN_FIELDS = 'databaseId,name,status,conclusion,createdAt,url';

/**
 * `ship.merge_train.batch_prefix` (false or '' turns batches off) and `ship.merge_train.batch_message_re` (a JSON
 * string; groups: 1 batch number, 2 PR, 3 head sha, 4 the code marker). An invalid regex falls back to the default.
 */
function batchConfig(cfg) {
  const ship = (cfg && cfg.ship) || {};
  const mt = ship.merge_train && typeof ship.merge_train === 'object' ? ship.merge_train : {};
  const prefix = mt.batch_prefix === false || mt.batch_prefix === '' ? null : (mt.batch_prefix ? String(mt.batch_prefix) : DEFAULT_BATCH_PREFIX);
  let re = null;
  let error = null;
  try { re = new RegExp(mt.batch_message_re ? String(mt.batch_message_re) : DEFAULT_BATCH_MESSAGE_RE); } catch (err) {
    error = `ship.merge_train.batch_message_re inválida (${err.message}); usando a padrão`;
    re = new RegExp(DEFAULT_BATCH_MESSAGE_RE);
  }
  return { prefix, re, error };
}

const ghJsonOrNull = (spawn, root, args) => {
  const r = ghRun(spawn, root, args);
  if (!r.ok) return { error: r.stderr.trim().split('\n')[0] || 'falhou' };
  if (!r.stdout.trim()) return { value: null };
  try { return { value: JSON.parse(r.stdout) }; } catch { return { error: 'resposta ilegível' }; }
};

/** The members of a batch from its head: first parents while the message matches, at most BATCH_WALK_MAX commits. */
function batchMembers(spawn, root, head, number, re) {
  const members = [];
  let sha = head;
  let createdAt = null;
  for (let i = 0; i < BATCH_WALK_MAX && sha; i += 1) {
    const r = ghJsonOrNull(spawn, root, ['api', `repos/{owner}/{repo}/commits/${sha}`]);
    if (r.error || !r.value) return { members, created_at: createdAt, error: r.error || 'commit sem resposta' };
    const c = r.value;
    const message = String((c.commit && c.commit.message) || c.message || '').split('\n')[0];
    if (createdAt == null) createdAt = (c.commit && ((c.commit.committer && c.commit.committer.date) || (c.commit.author && c.commit.author.date))) || c.date || null;
    const m = re.exec(message);
    if (!m || (number != null && m[1] != null && /^\d+$/.test(m[1]) && Number(m[1]) !== number)) break;
    members.push({ pr: Number(m[2]), sha: m[3] || null, code: Boolean(m[4]) });
    const parents = (c.parents || []).map((p) => (p && p.sha) || p);
    sha = parents[0] || null;
  }
  return { members: members.reverse(), created_at: createdAt, error: null };
}

/**
 * The batches on the remote, as `{ name → batch }`, or `batches: null` when they could not be read (the diff then
 * keeps the previous ones: an unreadable tick is not a deletion). Members are walked again only when a head moved;
 * the jobs are read only for a run still going or failed. Per tick: 1 call, plus per batch 1 run list and at most 1
 * run view (and the walk, once per head).
 */
function collectBatches(spawn, root, bc, prevBatches) {
  const errors = [];
  if (!bc.prefix) return { batches: null, errors };
  if (bc.error) errors.push({ pr: null, message: bc.error });
  const refs = ghJsonOrNull(spawn, root, ['api', `repos/{owner}/{repo}/git/matching-refs/heads/${bc.prefix}`]);
  if (refs.error) { errors.push({ pr: null, message: `lotes do trem: ${refs.error}` }); return { batches: null, errors }; }
  const batches = {};
  for (const ref of Array.isArray(refs.value) ? refs.value : []) {
    const name = String((ref && ref.ref) || '').replace(/^refs\/heads\//, '');
    const head = ref && ref.object && ref.object.sha;
    if (!name.startsWith(bc.prefix) || !head) continue;
    const suffix = name.slice(bc.prefix.length);
    const number = /^\d+$/.test(suffix) ? Number(suffix) : null;
    const p = prevBatches && prevBatches[name];
    let walk;
    if (p && p.head === head && !p.walk_error) walk = { members: p.members, created_at: p.created_at, error: null };
    else walk = batchMembers(spawn, root, head, number, bc.re);
    if (walk.error) errors.push({ pr: null, message: `${name}: ${walk.error}` });
    const b = { name, number: number != null ? number : suffix, head, created_at: walk.created_at, members: walk.members, walk_error: walk.error || null, run: null, pending: [], failed: [], jobs_total: 0 };
    const runs = ghJsonOrNull(spawn, root, ['run', 'list', '--branch', name, '--json', RUN_FIELDS, '--limit', '3']);
    if (runs.error) errors.push({ pr: null, message: `${name}: gh run list: ${runs.error}` });
    const latest = (Array.isArray(runs.value) ? runs.value : []).slice().sort((x, y) => String(y.createdAt || '').localeCompare(String(x.createdAt || '')))[0];
    if (latest) {
      b.run = { id: latest.databaseId, name: latest.name || null, status: String(latest.status || '').toLowerCase(), conclusion: latest.conclusion ? String(latest.conclusion).toLowerCase() : null, created_at: latest.createdAt || null, url: latest.url || null };
      const done = p && p.run && p.run.id === b.run.id && p.run.status === 'completed';
      if (done) Object.assign(b, { pending: p.pending, failed: p.failed, jobs_total: p.jobs_total });
      else if (batchOutcome(b) !== 'green') {
        const jobs = ghJsonOrNull(spawn, root, ['run', 'view', String(b.run.id), '--json', 'jobs']);
        if (jobs.error) errors.push({ pr: null, message: `${name}: gh run view: ${jobs.error}` });
        const list = (jobs.value && Array.isArray(jobs.value.jobs)) ? jobs.value.jobs : [];
        b.jobs_total = list.length;
        b.pending = list.filter((j) => String(j.status || '').toLowerCase() !== 'completed').map((j) => j.name);
        b.failed = list.filter((j) => String(j.status || '').toLowerCase() === 'completed' && FAILED_CONCLUSIONS.has(String(j.conclusion || '').toLowerCase())).map((j) => j.name);
      }
    }
    batches[name] = b;
  }
  return { batches, errors };
}

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'error']);

/** none (no run yet) · running · green · failed. */
function batchOutcome(b) {
  if (!b || !b.run) return 'none';
  if (b.run.status !== 'completed') return 'running';
  return b.run.conclusion === 'success' ? 'green' : 'failed';
}

/** What makes a new status line: members, run, outcome, pending and failed jobs (never the elapsed time). */
const batchSig = (b) => JSON.stringify([b.head, b.members.map((m) => m.pr), b.run && b.run.id, b.run && b.run.status, b.run && b.run.conclusion, b.pending, b.failed]);

/** The snapshots of this tick: `prs` as given, or the queue's open PRs plus the ones seen before. */
function collect(root, opts, prevState, tc) {
  const spawn = opts.spawn || spawnSync;
  const snaps = {};
  const errors = [];
  const view = (n) => {
    try { snaps[n] = snapshotOf(q.viewPr(spawn, root, n), tc); } catch (err) { errors.push({ pr: n, message: err.message }); }
  };
  if (opts.prs && opts.prs.length) {
    for (const n of opts.prs) view(n);
    return { snaps, errors };
  }
  const r = ghRun(spawn, root, ['pr', 'list', '--label', tc.queue_label, '--state', 'open', '--limit', String(LIST_LIMIT), '--json', q.PR_FIELDS]);
  if (!r.ok) { errors.push({ pr: null, message: `gh pr list: ${r.stderr.trim().split('\n')[0] || 'falhou'}` }); }
  else {
    try { for (const pr of JSON.parse(r.stdout)) snaps[pr.number] = snapshotOf(pr, tc); } catch { errors.push({ pr: null, message: 'gh pr list: resposta ilegível' }); }
  }
  // the ones that left the list: merged, closed or ejected — viewed once more; an ejected one stays watched only
  // with --auto-ready (its new head is what gets re-marked)
  if (r.ok && prevState) {
    for (const [k, p] of Object.entries(prevState.prs)) {
      const n = Number(k);
      if (snaps[n] || p.state !== 'OPEN') continue;
      if (!p.queued && !(opts.autoReady && prevState.ejected[n])) continue;
      view(n);
    }
  }
  return { snaps, errors };
}

/** Which PRs are still watched after this tick (`--once` and the loop stop when none is left). */
function stillWatched(state, opts) {
  return Object.values(state.prs).filter((s) => s.state === 'OPEN' && (opts.prs && opts.prs.length ? true : s.queued || (opts.autoReady && state.ejected[s.number])));
}

/** One tick: collect, diff, enrich ejects, run the due re-marks. Returns `{ events, state, errors, open }`. */
function tick(root, prevState, opts = {}) {
  const spawn = opts.spawn || spawnSync;
  const cfg = opts.config || q.readConfig(root);
  const tc = q.trainConfig(cfg);
  const { snaps, errors } = collect(root, opts, prevState, tc);
  const bt = collectBatches(spawn, root, batchConfig(cfg), prevState && prevState.batches);
  errors.push(...bt.errors);
  const { events, state } = diffSnapshots(prevState, snaps, { autoReady: Boolean(opts.autoReady), batches: bt.batches });
  for (const e of events) {
    if (e.type === 'ejected') {
      const run = (e.failed_runs || []).find((x) => x.run_id);
      if (run) {
        const fj = failedJobOf(spawn, root, run.run_id);
        if (fj) e.failed_job = { ...fj, check: run.name, run_id: run.run_id };
      }
    }
    if (e.type === 'ready_due') {
      try {
        const r = e.mode === 'queued'
          ? q.reReady(root, e.pr, { ...opts, spawn })
          : q.requeue(root, e.pr, { ...opts, spawn, apply: true });
        e.ok = Boolean(r.ok);
        e.result = { refused: r.refused || null, steps: (r.steps || []).map((s) => ({ step: s.step, ok: s.ok, skipped: Boolean(s.skipped || s.skip), error: s.error || null })) };
      } catch (err) { e.ok = false; e.result = { refused: { reason: 'error', message: err.message }, steps: [] }; }
    }
  }
  return { events, state, errors, open: stillWatched(state, opts).map((s) => s.number) };
}

const hhmm = (d) => d.toISOString().slice(11, 19);
const short = (sha) => String(sha || '?').slice(0, 9);

/** "40 s", "12 min", "1 h 05 min" since `iso`; null when unknown. */
function elapsed(iso, at) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return null;
  const s = Math.max(0, Math.round((at.getTime() - t) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

const prList = (prs) => (prs && prs.length ? prs.map((n) => `#${n}`).join(' ') : 'membros não lidos');

/** oxespace 30/11: the batch lines (Portuguese, user-facing). */
function formatBatchEvent(e, at) {
  const t = `${hhmm(at)} lote ${e.batch} (${e.branch})`;
  const runRef = (r) => (r ? `${r.name || 'CI'} ${r.id}` : 'CI');
  switch (e.type) {
    case 'batch': {
      const b = e.info;
      const parts = [`${t} · ${prList(e.prs)}`];
      const r = b.run;
      if (!r) {
        const age = elapsed(b.created_at, at);
        parts.push(`sem CI ainda${age ? ` · montado há ${age}` : ''}`);
      } else {
        const out = batchOutcome(b);
        const age = elapsed(r.created_at, at) || elapsed(b.created_at, at);
        const word = out === 'green' ? 'verde' : out === 'failed' ? `vermelho (${r.conclusion || 'falhou'})` : r.status === 'queued' || r.status === 'waiting' || r.status === 'pending' ? 'na fila do Actions' : 'rodando';
        parts.push(`${runRef(r)} ${word}${out === 'running' && age ? ` há ${age}` : ''}`);
        if (b.pending.length) parts.push(`pendentes (${b.pending.length}/${b.jobs_total}): ${b.pending.join(', ')}`);
        if (b.failed.length) parts.push(`falharam: ${b.failed.join(', ')}`);
        if (r.url) parts.push(r.url);
      }
      return parts.join(' · ');
    }
    case 'batch_started': return `${t} montado com ${prList(e.prs)}`;
    case 'batch_green': return `${t} CI verde (${runRef(e.run)}): o trem mergeia ${prList(e.prs)} em ordem`;
    case 'batch_failed': return `${t} CI vermelho (${runRef(e.run)})${e.failed && e.failed.length ? `: ${e.failed.join(', ')}` : ''} — o trem apaga o lote e ${prList(e.prs)} seguem sozinhos (no-batch)`;
    case 'batch_deleted': {
      const why = e.outcome === 'green' ? 'depois do CI verde' : e.outcome === 'failed' ? 'depois da falha: os membros seguem sozinhos (no-batch)' : 'sem resultado de CI: os membros seguem sozinhos';
      return `${t} apagado ${why} · ${prList(e.prs)}`;
    }
    default: return `${t} ${e.type}`;
  }
}

/** The line printed for an event (Portuguese, user-facing). */
function formatEvent(e, at = new Date()) {
  if (String(e.type).startsWith('batch')) return formatBatchEvent(e, at);
  const t = `${hhmm(at)} #${e.pr}`;
  switch (e.type) {
    case 'watching': return `${t} vigiando · ${e.state.toLowerCase()}${e.queued ? ' · na fila' : ''}${e.batch_mark ? ` · ${e.batch_mark}` : ''} · head ${short(e.head)} · CI ${e.ci}`;
    case 'merged': return `${t} mergeado`;
    case 'closed': return `${t} fechado sem merge`;
    case 'reopened': return `${t} reaberto`;
    case 'label_added': return `${t} rótulo +${e.label}`;
    case 'label_removed': return `${t} rótulo -${e.label}`;
    case 'head_changed': return `${t} head novo ${short(e.from)} → ${short(e.to)}`;
    case 'ci_green': return `${t} CI verde no head ${short(e.head)}`;
    case 'ci_red': return `${t} CI vermelho no head ${short(e.head)}${e.red && e.red.length ? `: ${e.red.join(', ')}` : ''}`;
    case 'ejected': {
      const fj = e.failed_job;
      return `${t} ejetado do trem${e.reason ? `: ${e.reason}` : ''}${fj ? ` · job ${fj.job || fj.check}: ${fj.line}` : ''} — oxe-cc ship requeue ${e.pr}`;
    }
    case 'ready_due': {
      const why = e.result && e.result.refused ? e.result.refused.message : (e.result && e.result.steps.find((s) => s.error) || {}).error;
      return `${t} pr:ready no head ${short(e.head)} (${e.mode === 'queued' ? 'continua na fila' : 'volta para a fila'}): ${e.ok ? 'ok' : `falhou — ${why || 'sem detalhe'}`}`;
    }
    default: return `${t} ${e.type}`;
  }
}

function syncSleep(ms) {
  if (!ms || ms <= 0) return;
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no-op */ }
}

/**
 * The loop: ticks every `intervalSec` (60) until no watched PR is open; `once` does one tick. `log(line, event)`
 * prints; `sleep`, `now` and `maxTicks` are for tests. Returns the last tick's result plus every event.
 */
function watch(root, opts = {}) {
  const log = opts.log || ((line) => console.log(line));
  const sleep = opts.sleep || syncSleep;
  const now = opts.now || (() => new Date());
  const intervalMs = Math.max(1, Number(opts.intervalSec || 60)) * 1000;
  let state = opts.state || null;
  const all = [];
  let last = null;
  for (let i = 0; ; i += 1) {
    last = tick(root, state, opts);
    state = last.state;
    for (const err of last.errors) log(`${hhmm(now())} ${err.pr ? `#${err.pr} ` : ''}sem leitura: ${err.message}`, { type: 'error', ...err });
    for (const e of last.events) { all.push(e); log(formatEvent(e, now()), e); }
    if (opts.once || !last.open.length || (opts.maxTicks && i + 1 >= opts.maxTicks)) break;
    sleep(intervalMs);
  }
  if (!last.open.length) log(`${hhmm(now())} nenhum PR vigiado aberto — fim`, { type: 'done' });
  return { ...last, all_events: all };
}

module.exports = { diffSnapshots, diffBatches, snapshotOf, tick, watch, collect, collectBatches, batchConfig, batchOutcome, failedJobOf, formatEvent, emptyState, DEFAULT_BATCH_PREFIX, DEFAULT_BATCH_MESSAGE_RE };
