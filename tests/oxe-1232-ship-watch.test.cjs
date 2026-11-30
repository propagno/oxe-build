'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const w = require('../bin/lib/oxe-ship-watch.cjs');

// 1.23.2 — oxespace 30/11 (item 6): `ship watch`. The diff is pure (snapshots in, events out); the tick runs
// against a fake gh whose PRs change between calls. Nothing reaches the network.

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const tc = { queue_label: 'na-fila' };
const green = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'CheckRun', name: 'e2e', status: 'COMPLETED', conclusion: 'NEUTRAL' }];
const pending = [{ __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS', conclusion: '' }];
const red = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/777/job/1' }];
const pr = (n, extra = {}) => ({ number: n, state: 'OPEN', isDraft: false, headRefName: `feat/${n}`, headRefOid: `${n}`.padEnd(40, 'a'), baseRefName: 'main', labels: [{ name: 'na-fila' }], comments: [], statusCheckRollup: green, ...extra });
const snap = (p) => w.snapshotOf(p, tc);
const types = (events) => events.map((e) => `${e.pr}:${e.type}${e.label ? `:${e.label}` : ''}`);

describe('1.23.2 ship watch — the pure diff', () => {
  it('first tick: one watching line per PR, no other event', () => {
    const { events, state } = w.diffSnapshots(null, { 1306: snap(pr(1306)), 1310: snap(pr(1310, { statusCheckRollup: pending })) });
    assert.deepEqual(types(events), ['1306:watching', '1310:watching']);
    assert.equal(events[1].ci, 'pending');
    assert.equal(state.ready_head[1306], pr(1306).headRefOid);
  });

  it('merged, label changes, head change, CI red/green on the new head', () => {
    const s0 = w.diffSnapshots(null, { 1: snap(pr(1)), 2: snap(pr(2)), 3: snap(pr(3)) }).state;
    const next = {
      1: snap(pr(1, { state: 'MERGED', mergedAt: '2026-11-30T10:00:00Z', labels: [] })),
      2: snap(pr(2, { labels: [{ name: 'na-fila' }, { name: 'no-batch' }] })),
      3: snap(pr(3, { headRefOid: 'b'.repeat(40), statusCheckRollup: pending })),
    };
    const t1 = w.diffSnapshots(s0, next);
    assert.deepEqual(types(t1.events), ['1:merged', '1:label_removed:na-fila', '2:label_added:no-batch', '3:head_changed']);
    const t2 = w.diffSnapshots(t1.state, { ...next, 3: snap(pr(3, { headRefOid: 'b'.repeat(40), statusCheckRollup: red })) });
    assert.deepEqual(types(t2.events), ['3:ci_red']);
    const t3 = w.diffSnapshots(t2.state, { ...next, 3: snap(pr(3, { headRefOid: 'b'.repeat(40), statusCheckRollup: green })) });
    assert.deepEqual(types(t3.events), ['3:ci_green']);
    // nothing changed: nothing printed
    assert.deepEqual(w.diffSnapshots(t3.state, { ...next, 3: snap(pr(3, { headRefOid: 'b'.repeat(40) })) }).events, []);
  });

  it('eject: the label leaves an open PR; the reason comes from the train comment, once even when it arrives late', () => {
    const s0 = w.diffSnapshots(null, { 9: snap(pr(9)) }).state;
    const t1 = w.diffSnapshots(s0, { 9: snap(pr(9, { labels: [], statusCheckRollup: red, comments: [{ body: 'merge-train: left the queue: e2e falhou no lote' }] })) });
    const ej = t1.events.find((e) => e.type === 'ejected');
    assert.equal(ej.reason, 'e2e falhou no lote');
    assert.deepEqual(ej.failed_runs, [{ name: 'test', run_id: '777' }]);
    assert.deepEqual(w.diffSnapshots(t1.state, { 9: snap(pr(9, { labels: [], statusCheckRollup: red, comments: [{ body: 'merge-train: left the queue: e2e falhou no lote' }] })) }).events, []);

    const late1 = w.diffSnapshots(s0, { 9: snap(pr(9, { labels: [] })) });
    assert.equal(late1.events.find((e) => e.type === 'ejected').reason, null);
    const late2 = w.diffSnapshots(late1.state, { 9: snap(pr(9, { labels: [], comments: [{ body: 'merge-train: left the queue: conflito com main' }] })) });
    assert.deepEqual(types(late2.events), ['9:ejected']);
    assert.equal(late2.events[0].reason, 'conflito com main');
  });

  it('--auto-ready: a queued PR whose head moved is due once its CI on that head is green, and only once per head', () => {
    const s0 = w.diffSnapshots(null, { 5: snap(pr(5)) }, { autoReady: true }).state;
    const moved = { headRefOid: 'c'.repeat(40) };
    const t1 = w.diffSnapshots(s0, { 5: snap(pr(5, { ...moved, statusCheckRollup: pending })) }, { autoReady: true });
    assert.ok(!t1.events.some((e) => e.type === 'ready_due'));
    const t2 = w.diffSnapshots(t1.state, { 5: snap(pr(5, moved)) }, { autoReady: true });
    assert.deepEqual(types(t2.events), ['5:ci_green', '5:ready_due']);
    assert.equal(t2.events[1].mode, 'queued');
    assert.deepEqual(w.diffSnapshots(t2.state, { 5: snap(pr(5, moved)) }, { autoReady: true }).events, []);
    // without the flag: never due
    assert.ok(!w.diffSnapshots(t1.state, { 5: snap(pr(5, moved)) }).events.some((e) => e.type === 'ready_due'));
  });

  it('--auto-ready: an ejected PR with the train merge on top and green CI is due as ejected; an unmoved head is not', () => {
    const s0 = w.diffSnapshots(null, { 7: snap(pr(7)) }, { autoReady: true }).state;
    const t1 = w.diffSnapshots(s0, { 7: snap(pr(7, { labels: [] })) }, { autoReady: true });
    assert.ok(!t1.events.some((e) => e.type === 'ready_due'));
    const t2 = w.diffSnapshots(t1.state, { 7: snap(pr(7, { labels: [], headRefOid: 'd'.repeat(40) })) }, { autoReady: true });
    const due = t2.events.find((e) => e.type === 'ready_due');
    assert.equal(due.mode, 'ejected');
    // not open any more: never due
    const closed = w.diffSnapshots(t1.state, { 7: snap(pr(7, { labels: [], state: 'CLOSED', headRefOid: 'd'.repeat(40) })) }, { autoReady: true });
    assert.ok(!closed.events.some((e) => e.type === 'ready_due'));
  });
});

/** A fake gh with a mutable world: `world.prs[n]` and `world.log` for `gh run view --log-failed`. */
function fakeGh(world) {
  const calls = [];
  const spawn = (cmd, args, o) => {
    if (args && !Array.isArray(args)) { o = args; args = []; }
    calls.push({ cmd, args: [...(args || [])] });
    if (cmd !== 'gh') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'view') {
      const p = world.prs[Number(args[2])];
      return p ? { status: 0, stdout: JSON.stringify(p), stderr: '' } : { status: 1, stdout: '', stderr: 'no pull requests found' };
    }
    if (args[0] === 'pr' && args[1] === 'list') {
      const label = args[args.indexOf('--label') + 1];
      const open = Object.values(world.prs).filter((p) => p.state === 'OPEN' && p.labels.some((l) => l.name === label));
      return { status: 0, stdout: JSON.stringify(open), stderr: '' };
    }
    // oxespace 30/11: the batch reads — world.refs (branch → head), world.commits (sha → commit), world.runs
    // (branch → gh run list rows), world.jobs (run id → jobs)
    if (args[0] === 'api') {
      const refs = /git\/matching-refs\/heads\/(.*)$/.exec(args[1]);
      if (refs) {
        if (world.refsFail) return { status: 1, stdout: '', stderr: 'HTTP 502' };
        const rows = Object.entries(world.refs || {}).filter(([name]) => name.startsWith(refs[1])).map(([name, sha]) => ({ ref: `refs/heads/${name}`, object: { sha, type: 'commit' } }));
        return { status: 0, stdout: JSON.stringify(rows), stderr: '' };
      }
      const commit = /\/commits\/([0-9a-z]+)$/.exec(args[1]);
      if (commit) {
        const c = (world.commits || {})[commit[1]];
        return c ? { status: 0, stdout: JSON.stringify(c), stderr: '' } : { status: 1, stdout: '', stderr: 'HTTP 404' };
      }
    }
    if (args[0] === 'run' && args[1] === 'list') {
      const branch = args[args.indexOf('--branch') + 1];
      return { status: 0, stdout: JSON.stringify((world.runs || {})[branch] || []), stderr: '' };
    }
    if (args[0] === 'run' && args[1] === 'view' && args.includes('jobs')) {
      return { status: 0, stdout: JSON.stringify({ jobs: (world.jobs || {})[args[2]] || [] }), stderr: '' };
    }
    if (args[0] === 'run' && args[1] === 'view') return { status: 0, stdout: world.log || '', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  return { spawn, calls, writes: () => calls.filter((c) => c.cmd !== 'gh' || (c.args[0] !== 'api' && !['view', 'list'].includes(c.args[1]))) };
}

/** A batch the way oxespace's merge-train builds it: one merge commit per member on top of main's `base`. */
function batchWorld(world, number, prs, { base = 'f'.repeat(40), code = false, date = '2026-11-30T10:00:00Z' } = {}) {
  world.commits = world.commits || {};
  let parent = base;
  world.commits[base] = { sha: base, commit: { message: 'docs: something on main', committer: { date: '2026-11-30T09:00:00Z' } }, parents: [{ sha: '0'.repeat(40) }] };
  prs.forEach((n, i) => {
    const sha = `${number}${i}`.padEnd(40, 'c');
    const head = pr(n).headRefOid;
    world.commits[sha] = { sha, commit: { message: `merge-train batch ${number}: #${n} ${head}${code ? ' code' : ''}`, committer: { date } }, parents: [{ sha: parent }, { sha: head }] };
    parent = sha;
  });
  world.refs = { ...(world.refs || {}), [`train/batch-${number}`]: parent };
  return parent;
}

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1232-sw-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify({ ship: { train_labels: ['na-fila'] } }));
  return dir;
}

describe('1.23.2 ship watch — ticks against a fake gh', () => {
  it('without --prs: the queue\'s open PRs; an eject prints the reason, the failed job and the first error line', () => {
    const dir = project();
    const world = { prs: { 1306: pr(1306), 1310: pr(1310), 1200: pr(1200, { labels: [] }) } };
    const gh = fakeGh(world);
    const t0 = w.tick(dir, null, { spawn: gh.spawn });
    assert.deepEqual(types(t0.events), ['1306:watching', '1310:watching']);

    world.prs[1310] = pr(1310, { labels: [], statusCheckRollup: red, comments: [{ body: 'merge-train: left the queue: CI vermelho no lote' }] });
    world.log = [
      'test\tSet up job\t2026-11-30T10:00:00.0000000Z Runner 2.300',
      'test\tRun npm test\t2026-11-30T10:01:00.0000000Z not ok 3 - pre-push recusa',
      'test\tRun npm test\t2026-11-30T10:01:01.0000000Z Error: expected true',
    ].join('\n');
    const t1 = w.tick(dir, t0.state, { spawn: gh.spawn });
    const ej = t1.events.find((e) => e.type === 'ejected');
    assert.equal(ej.pr, 1310);
    assert.deepEqual({ job: ej.failed_job.job, line: ej.failed_job.line, run: ej.failed_job.run_id }, { job: 'test', line: 'not ok 3 - pre-push recusa', run: '777' });
    const line = w.formatEvent(ej, new Date('2026-11-30T10:02:03Z'));
    assert.equal(line, '10:02:03 #1310 ejetado do trem: CI vermelho no lote · job test: not ok 3 - pre-push recusa — oxe-cc ship requeue 1310');
    assert.deepEqual(t1.open, [1306]);
    // watching never writes without --auto-ready
    assert.deepEqual(gh.writes(), []);
  });

  it('--once with --prs: one tick; the loop ends when no watched PR is open', () => {
    const dir = project();
    const world = { prs: { 1: pr(1), 2: pr(2) } };
    const gh = fakeGh(world);
    const lines = [];
    let slept = 0;
    w.watch(dir, { spawn: gh.spawn, prs: [1, 2], once: true, log: (l) => lines.push(l), sleep: () => { slept += 1; } });
    assert.equal(slept, 0);
    assert.equal(lines.length, 2);

    let tickNo = 0;
    const lines2 = [];
    const out = w.watch(dir, {
      spawn: (cmd, args, o) => {
        if (cmd === 'gh' && args[1] === 'view' && args[2] === '1') tickNo += 1;
        if (tickNo >= 2) { world.prs[1] = pr(1, { state: 'MERGED', mergedAt: 'x', labels: [] }); world.prs[2] = pr(2, { state: 'MERGED', mergedAt: 'x', labels: [] }); }
        return gh.spawn(cmd, args, o);
      },
      prs: [1, 2], intervalSec: 60, log: (l) => lines2.push(l), sleep: (ms) => { assert.equal(ms, 60_000); }, maxTicks: 10,
    });
    assert.deepEqual(out.open, []);
    assert.ok(lines2.some((l) => /#1 mergeado/.test(l)));
    assert.match(lines2[lines2.length - 1], /nenhum PR vigiado aberto/);
  });

  it('--auto-ready re-marks pr:ready through the queue path (ready + label), and never relabels the queue when still queued', () => {
    const dir = project();
    const world = { prs: { 1306: pr(1306) } };
    const gh = fakeGh(world);
    const t0 = w.tick(dir, null, { spawn: gh.spawn, autoReady: true });
    world.prs[1306] = pr(1306, { headRefOid: 'e'.repeat(40) });
    const t1 = w.tick(dir, t0.state, { spawn: gh.spawn, autoReady: true });
    const due = t1.events.find((e) => e.type === 'ready_due');
    assert.equal(due.ok, true, JSON.stringify(due.result));
    assert.deepEqual(gh.writes().map((c) => c.args.join(' ')), ['pr edit 1306 --add-label pr:ready']);
    assert.match(w.formatEvent(due), /pr:ready no head eeeeeeeee \(continua na fila\): ok/);
    w.tick(dir, t1.state, { spawn: gh.spawn, autoReady: true });
    assert.equal(gh.writes().length, 1);
  });

  it('--auto-ready on an ejected PR with a new green head: back through ship requeue (pr:ready, then the queue label)', () => {
    const dir = project();
    const world = { prs: { 1311: pr(1311) } };
    const gh = fakeGh(world);
    const opts = { spawn: gh.spawn, autoReady: true, fetch: false };
    const t0 = w.tick(dir, null, opts);
    world.prs[1311] = pr(1311, { labels: [], comments: [{ body: 'merge-train: left the queue: conflito' }] });
    const t1 = w.tick(dir, t0.state, opts);
    assert.deepEqual(t1.open, [1311]);
    world.prs[1311] = pr(1311, { labels: [], headRefOid: 'f'.repeat(40), comments: [{ body: 'merge-train: left the queue: conflito' }] });
    const t2 = w.tick(dir, t1.state, opts);
    const due = t2.events.find((e) => e.type === 'ready_due');
    assert.equal(due.mode, 'ejected');
    assert.equal(due.ok, true, JSON.stringify(due.result));
    assert.deepEqual(gh.writes().map((c) => c.args.join(' ')), ['pr edit 1311 --add-label pr:ready', 'pr edit 1311 --add-label na-fila']);
  });

  // oxespace 30/11: the live report — train/batch-1 with #1306/#1309/#1312, "Full check" 46348181606 in progress with
  // E2E linux 3/4 pending, and every PR only said "vigiando".
  const RUN = { databaseId: 46348181606, name: 'Full check', status: 'in_progress', conclusion: '', createdAt: '2026-11-30T10:02:00Z', url: 'https://github.com/o/r/actions/runs/46348181606' };
  const JOBS = [
    { name: 'unit', status: 'completed', conclusion: 'success' },
    { name: 'E2E linux 1/4', status: 'completed', conclusion: 'success' },
    { name: 'E2E linux 2/4', status: 'completed', conclusion: 'success' },
    { name: 'E2E linux 3/4', status: 'in_progress', conclusion: null },
  ];
  const liveWorld = () => {
    const world = { prs: { 1306: pr(1306), 1309: pr(1309), 1312: pr(1312), 1315: pr(1315) } };
    batchWorld(world, 1, [1306, 1309, 1312]);
    world.runs = { 'train/batch-1': [RUN, { ...RUN, databaseId: 46340000000, status: 'completed', conclusion: 'cancelled', createdAt: '2026-11-30T09:30:00Z' }] };
    world.jobs = { 46348181606: JOBS };
    return world;
  };

  it('a batch of 3 with its run in progress: one batch line (PRs, run, elapsed, pending job) and each PR marked', () => {
    const dir = project();
    const world = liveWorld();
    const gh = fakeGh(world);
    const lines = [];
    w.watch(dir, { spawn: gh.spawn, once: true, log: (l) => lines.push(l), now: () => new Date('2026-11-30T10:14:30Z') });
    assert.equal(lines[0], '10:14:30 lote 1 (train/batch-1) · #1306 #1309 #1312 · Full check 46348181606 rodando há 12 min · pendentes (1/4): E2E linux 3/4 · https://github.com/o/r/actions/runs/46348181606');
    assert.match(lines.find((l) => /#1306 vigiando/.test(l)), /vigiando · open · na fila · no lote 1 · head/);
    assert.match(lines.find((l) => /#1312 vigiando/.test(l)), / no lote 1 /);
    assert.match(lines.find((l) => /#1315 vigiando/.test(l)), /vigiando · open · na fila · esperando · head/);
    assert.equal(lines.length, 5);
    // few gh calls: 1 pr list, 1 matching-refs, 4 commits (3 members + the base), 1 run list, 1 run view --json jobs
    assert.equal(gh.calls.length, 8);
    assert.deepEqual(gh.writes(), []);

    // a second tick with nothing new: the members are not walked again, and nothing is printed
    const t0 = w.tick(dir, null, { spawn: gh.spawn });
    const before = gh.calls.length;
    const t1 = w.tick(dir, t0.state, { spawn: gh.spawn });
    assert.deepEqual(t1.events, []);
    assert.equal(gh.calls.length - before, 4);
  });

  it('batch events: started, failed (with the failed job), deleted after the failure; green then deleted', () => {
    const dir = project();
    const world = { prs: { 1306: pr(1306), 1309: pr(1309), 1312: pr(1312) } };
    const gh = fakeGh(world);
    const at = new Date('2026-11-30T10:20:00Z');
    const t0 = w.tick(dir, null, { spawn: gh.spawn });
    assert.ok(!t0.events.some((e) => e.type.startsWith('batch')));

    Object.assign(world, liveWorld());
    delete world.prs[1315];
    const t1 = w.tick(dir, t0.state, { spawn: gh.spawn });
    assert.deepEqual(t1.events.map((e) => e.type), ['batch_started', 'batch']);
    assert.equal(w.formatEvent(t1.events[0], at), '10:20:00 lote 1 (train/batch-1) montado com #1306 #1309 #1312');

    world.runs['train/batch-1'][0] = { ...RUN, status: 'completed', conclusion: 'failure' };
    world.jobs[46348181606] = [...JOBS.slice(0, 3), { name: 'E2E linux 3/4', status: 'completed', conclusion: 'failure' }];
    const t2 = w.tick(dir, t1.state, { spawn: gh.spawn });
    assert.deepEqual(t2.events.map((e) => e.type), ['batch', 'batch_failed']);
    assert.match(w.formatEvent(t2.events[0], at), /Full check 46348181606 vermelho \(failure\) · falharam: E2E linux 3\/4/);
    assert.equal(w.formatEvent(t2.events[1], at), '10:20:00 lote 1 (train/batch-1) CI vermelho (Full check 46348181606): E2E linux 3/4 — o trem apaga o lote e #1306 #1309 #1312 seguem sozinhos (no-batch)');

    // the train deletes the branch
    world.refs = {};
    const t3 = w.tick(dir, t2.state, { spawn: gh.spawn });
    assert.deepEqual(t3.events.map((e) => `${e.type}:${e.outcome}`), ['batch_deleted:failed']);
    assert.match(w.formatEvent(t3.events[0], at), /lote 1 \(train\/batch-1\) apagado depois da falha: os membros seguem sozinhos \(no-batch\) · #1306 #1309 #1312/);

    // the pure diff: a green run, then the branch gone after it
    const b = t1.state.batches['train/batch-1'];
    const greenB = { ...b, run: { ...b.run, status: 'completed', conclusion: 'success' }, pending: [], failed: [] };
    const g = w.diffSnapshots(t1.state, {}, { batches: { 'train/batch-1': greenB } });
    assert.deepEqual(g.events.map((e) => e.type), ['batch', 'batch_green']);
    assert.match(w.formatEvent(g.events[1], at), /CI verde \(Full check 46348181606\): o trem mergeia #1306 #1309 #1312 em ordem/);
    const d = w.diffSnapshots(g.state, {}, { batches: {} });
    assert.deepEqual(d.events.map((e) => `${e.type}:${e.outcome}`), ['batch_deleted:green']);
    // a tick whose batches could not be read is not a deletion
    assert.deepEqual(w.diffSnapshots(g.state, {}, {}).events, []);
    world.refsFail = true;
    const t4 = w.tick(dir, t2.state, { spawn: gh.spawn });
    assert.ok(!t4.events.some((e) => e.type === 'batch_deleted'));
    assert.match(t4.errors.map((e) => e.message).join('\n'), /lotes do trem: HTTP 502/);
  });

  it('no batch branch: the output is unchanged (no batch line, no mark); the prefix and regex come from config', () => {
    const dir = project();
    const world = { prs: { 1306: pr(1306), 1310: pr(1310) } };
    const lines = [];
    w.watch(dir, { spawn: fakeGh(world).spawn, once: true, log: (l) => lines.push(l), now: () => new Date('2026-11-30T10:00:00Z') });
    assert.deepEqual(lines, [
      `10:00:00 #1306 vigiando · open · na fila · head ${pr(1306).headRefOid.slice(0, 9)} · CI green`,
      `10:00:00 #1310 vigiando · open · na fila · head ${pr(1310).headRefOid.slice(0, 9)} · CI green`,
    ]);

    // another train: its own prefix and message
    const world2 = { prs: { 7: pr(7), 8: pr(8) }, commits: {
      h2: { sha: 'h2', commit: { message: 'lote 4 #8', committer: { date: '2026-11-30T09:55:00Z' } }, parents: [{ sha: 'h1' }] },
      h1: { sha: 'h1', commit: { message: 'lote 4 #7', committer: { date: '2026-11-30T09:55:00Z' } }, parents: [{ sha: 'h0' }] },
      h0: { sha: 'h0', commit: { message: 'main', committer: { date: '2026-11-30T09:00:00Z' } }, parents: [] },
    }, refs: { 'merge/lote-4': 'h2', 'train/batch-9': 'h0' } };
    const config = { ship: { train_labels: ['na-fila'], merge_train: { batch_prefix: 'merge/lote-', batch_message_re: '^lote (\\d+) #(\\d+)()()$' } } };
    const lines2 = [];
    w.watch(dir, { spawn: fakeGh(world2).spawn, config, once: true, log: (l) => lines2.push(l), now: () => new Date('2026-11-30T10:00:00Z') });
    assert.equal(lines2[0], '10:00:00 lote 4 (merge/lote-4) · #7 #8 · sem CI ainda · montado há 5 min');
    assert.match(lines2[1], /#7 vigiando · open · na fila · no lote 4/);
    // batch_prefix false: off
    const lines3 = [];
    w.watch(dir, { spawn: fakeGh(world2).spawn, config: { ship: { train_labels: ['na-fila'], merge_train: { batch_prefix: false } } }, once: true, log: (l) => lines3.push(l) });
    assert.equal(lines3.length, 2);
    assert.ok(lines3.every((l) => !/lote/.test(l)));
  });

  it('the CLI: ship watch --help and --once against no gh answer prints and exits', () => {
    const CLI = path.join(__dirname, '..', 'bin', 'oxe-cc.js');
    const r = spawnSync(process.execPath, [CLI, 'ship', 'watch', '--help'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ship watch \[--prs 1306,1310\] \[--interval 60\] \[--once\] \[--auto-ready\]/);
    const bad = spawnSync(process.execPath, [CLI, 'ship', 'watch', '--nope'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    assert.equal(bad.status, 1);
    const help = spawnSync(process.execPath, [CLI, 'ship', '--help'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    assert.match(help.stdout, /OXE_ALLOW_QUEUED_PUSH=1 OXE_QUEUED_PUSH_REASON/);
  });
});
