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

const emptyState = () => ({ prs: {}, ready_head: {}, ejected: {} });

/**
 * Pure: `prev` state (null on the first tick) + `snaps` (number → snapshot) → `{ events, state }`.
 * `opts.autoReady` adds `ready_due` events (once per head).
 */
function diffSnapshots(prev, snaps, opts = {}) {
  const base = prev || emptyState();
  const state = { prs: { ...base.prs }, ready_head: { ...base.ready_head }, ejected: { ...base.ejected } };
  const events = [];
  const nums = Object.keys(snaps).map(Number).sort((a, b) => a - b);
  for (const n of nums) {
    const s = snaps[n];
    const p = base.prs[n];
    const ev = (type, extra) => events.push({ type, pr: n, head: s.head, ...extra });
    state.prs[n] = s;
    if (!p) {
      ev('watching', { state: s.state, queued: s.queued, ci: s.ci, labels: s.labels });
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
  const tc = q.trainConfig(opts.config || q.readConfig(root));
  const { snaps, errors } = collect(root, opts, prevState, tc);
  const { events, state } = diffSnapshots(prevState, snaps, { autoReady: Boolean(opts.autoReady) });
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

/** The line printed for an event (Portuguese, user-facing). */
function formatEvent(e, at = new Date()) {
  const t = `${hhmm(at)} #${e.pr}`;
  switch (e.type) {
    case 'watching': return `${t} vigiando · ${e.state.toLowerCase()}${e.queued ? ' · na fila' : ''} · head ${short(e.head)} · CI ${e.ci}`;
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

module.exports = { diffSnapshots, snapshotOf, tick, watch, collect, failedJobOf, formatEvent, emptyState };
