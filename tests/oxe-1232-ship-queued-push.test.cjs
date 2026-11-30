'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const qp = require('../bin/lib/oxe-queued-push.cjs');
const q = require('../bin/lib/oxe-ship-queue.cjs');

// 1.23.2 — oxespace 30/11 (item 4): the pre-push hook refuses a push onto a PR already in the train's queue, unless
// OXE_ALLOW_QUEUED_PUSH=1 with a reason (recorded); `ship requeue` then re-marks pr:ready on the new head once its
// CI is green. gh is a fake; git is real (a temp repo, no remote). Nothing reaches the network.

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.oxe-no-hooks', '-c', 'init.defaultBranch=main'];
const git = (cwd, ...args) => {
  const r = spawnSync('git', [...GIT, ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A real repo on feat/q with origin/feat/q at the same commit (aligned: the pusher's push is the head). */
function repo(cfg) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1232-qp-')));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify(cfg || { ship: { train_labels: ['na-fila'] } }));
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'switch', '-q', '-c', 'feat/q');
  const sha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'update-ref', 'refs/remotes/origin/feat/q', sha);
  const common = path.resolve(dir, git(dir, 'rev-parse', '--git-common-dir'));
  return { dir, sha, log: path.join(common, 'oxe', 'queued-pushes.ndjson') };
}

const stdin = (sha, branch = 'feat/q') => `refs/heads/${branch} ${sha} refs/heads/${branch} ${'1'.repeat(40)}\n`;

/** gh for the hook: `pr view <branch> --json number,labels,state`. */
function hookGh(answer) {
  const calls = [];
  const spawn = (cmd, args, o) => {
    calls.push({ cmd, args: [...args], o });
    return typeof answer === 'function' ? answer(cmd, args) : answer;
  };
  return { spawn, calls };
}
const queuedAnswer = { status: 0, stdout: JSON.stringify({ number: 1311, state: 'OPEN', labels: [{ name: 'na-fila' }, { name: 'area:x' }] }), stderr: '' };

describe('1.23.2 pre-push: a push onto a queued PR', () => {
  it('reads the pushed branches from the hook stdin (deletions and tags left out)', () => {
    const z = '0'.repeat(40);
    const text = [`refs/heads/a ${'a'.repeat(40)} refs/heads/a ${z}`, `refs/heads/b ${z} refs/heads/b ${'b'.repeat(40)}`, `refs/tags/v1 ${'c'.repeat(40)} refs/tags/v1 ${z}`].join('\n');
    assert.deepEqual(qp.pushedBranches(text), [{ branch: 'a', local_sha: 'a'.repeat(40), remote_sha: null }]);
  });

  it('the queue label on the PR refuses the push, with one short gh call and no prompt', () => {
    const { dir, sha, log } = repo();
    const gh = hookGh(queuedAnswer);
    const out = qp.checkQueuedPush(dir, stdin(sha), { spawn: gh.spawn, env: {} });
    assert.equal(out.ok, false);
    assert.equal(out.message, 'PR #1311 está na fila do trem (na-fila): um push agora invalida o pr:ready. Tire da fila antes, ou rode com OXE_ALLOW_QUEUED_PUSH=1 OXE_QUEUED_PUSH_REASON="…"');
    assert.equal(gh.calls.length, 1);
    assert.deepEqual(gh.calls[0].args, ['pr', 'view', 'feat/q', '--json', 'number,labels,state']);
    assert.ok(gh.calls[0].o.timeout > 0 && gh.calls[0].o.timeout <= 10_000);
    assert.equal(gh.calls[0].o.env.GH_PROMPT_DISABLED, '1');
    assert.equal(fs.existsSync(log), false);
  });

  it('the label comes from config (ship.merge_train.queue_label)', () => {
    const { dir, sha } = repo({ ship: { merge_train: { queue_label: 'trem' } } });
    const gh = hookGh({ status: 0, stdout: JSON.stringify({ number: 7, state: 'OPEN', labels: [{ name: 'na-fila' }] }), stderr: '' });
    assert.equal(qp.checkQueuedPush(dir, stdin(sha), { spawn: gh.spawn, env: {} }).ok, true);
    const gh2 = hookGh({ status: 0, stdout: JSON.stringify({ number: 7, state: 'OPEN', labels: [{ name: 'trem' }] }), stderr: '' });
    assert.match(qp.checkQueuedPush(dir, stdin(sha), { spawn: gh2.spawn, env: {} }).message, /^PR #7 está na fila do trem \(trem\)/);
  });

  it('OXE_ALLOW_QUEUED_PUSH=1 needs a non-empty reason; with one the push goes and the reason is recorded in the git common dir', () => {
    const { dir, sha, log } = repo();
    const noReason = qp.checkQueuedPush(dir, stdin(sha), { spawn: hookGh(queuedAnswer).spawn, env: { OXE_ALLOW_QUEUED_PUSH: '1', OXE_QUEUED_PUSH_REASON: '   ' } });
    assert.equal(noReason.ok, false);
    assert.match(noReason.message, /exige um motivo/);
    assert.equal(fs.existsSync(log), false);

    const ok = qp.checkQueuedPush(dir, stdin(sha), { spawn: hookGh(queuedAnswer).spawn, env: { OXE_ALLOW_QUEUED_PUSH: '1', OXE_QUEUED_PUSH_REASON: 'conserto do teste flaky pedido pelo TL' } });
    assert.equal(ok.ok, true);
    assert.equal(ok.allowed_by_override.length, 1);
    const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].pr, 1311);
    assert.equal(rows[0].sha, sha);
    assert.equal(rows[0].branch, 'feat/q');
    assert.equal(rows[0].reason, 'conserto do teste flaky pedido pelo TL');
    assert.deepEqual(qp.readLog(dir, { pr: 1311 }).map((r) => r.sha), [sha]);
  });

  it('no gh, gh failing, a timeout, no PR or a PR not queued: the push goes', () => {
    const { dir, sha } = repo();
    const answers = [
      { error: Object.assign(new Error('spawnSync gh ENOENT'), { code: 'ENOENT' }), status: null },
      { status: 1, stdout: '', stderr: 'error connecting to api.github.com' },
      { error: Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null, signal: 'SIGTERM' },
      { status: 1, stdout: '', stderr: 'no pull requests found for branch "feat/q"' },
      { status: 0, stdout: 'not json', stderr: '' },
      { status: 0, stdout: JSON.stringify({ number: 9, state: 'OPEN', labels: [{ name: 'pr:ready' }] }), stderr: '' },
      { status: 0, stdout: JSON.stringify({ number: 9, state: 'MERGED', labels: [{ name: 'na-fila' }] }), stderr: '' },
    ];
    for (const a of answers) assert.equal(qp.checkQueuedPush(dir, stdin(sha), { spawn: hookGh(a).spawn, env: {} }).ok, true, JSON.stringify(a));
    const thrower = hookGh(() => { throw new Error('boom'); });
    assert.equal(qp.checkQueuedPush(dir, stdin(sha), { spawn: thrower.spawn, env: {} }).ok, true);
  });

  it('nothing pushed to a branch (empty stdin, a tag): gh is not called', () => {
    const { dir, sha } = repo();
    const gh = hookGh(queuedAnswer);
    assert.equal(qp.checkQueuedPush(dir, '', { spawn: gh.spawn, env: {} }).ok, true);
    assert.equal(qp.checkQueuedPush(dir, `refs/tags/v1 ${sha} refs/tags/v1 ${'0'.repeat(40)}`, { spawn: gh.spawn, env: {} }).ok, true);
    assert.equal(gh.calls.length, 0);
  });
});

const green = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SKIPPED' }];
const pending = [{ __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS', conclusion: '' }];
const red = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }];

/** gh for the requeue: each `pr view 1311` answers the next rollup of `rollups` (the last one repeats). */
function trainGh(sha, rollups, labels = ['na-fila']) {
  const calls = [];
  let i = 0;
  const spawn = (cmd, args, o) => {
    if (args && !Array.isArray(args)) { o = args; args = []; }
    calls.push({ cmd, args: [...(args || [])] });
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'view') {
      const rollup = rollups[Math.min(i, rollups.length - 1)];
      i += 1;
      return { status: 0, stdout: JSON.stringify({ number: 1311, state: 'OPEN', isDraft: false, headRefName: 'feat/q', headRefOid: sha, baseRefName: 'main', labels: labels.map((name) => ({ name })), comments: [], statusCheckRollup: rollup }), stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  return { spawn, calls, writes: () => calls.filter((c) => !(c.cmd === 'gh' && c.args[1] === 'view')) };
}
const record = (r, extra) => qp.appendLog(r.dir, { at: new Date().toISOString(), pr: 1311, branch: 'feat/q', sha: r.sha, reason: 'hotfix', label: 'na-fila', ...extra });

describe('1.23.2 ship requeue after an authorized push', () => {
  it('still queued, CI running: the plan waits for CI and keeps the label; --apply waits, then re-marks pr:ready only', () => {
    const r = repo();
    record(r);
    const dry = q.requeue(r.dir, '1311', { spawn: trainGh(r.sha, [pending]).spawn, fetch: false });
    assert.equal(dry.ok, true, JSON.stringify(dry.refused));
    assert.equal(dry.queued_push.reason, 'hotfix');
    assert.deepEqual(dry.steps.map((s) => s.step), ['ff', 'ci', 'ready', 'queue', 'wake']);
    assert.ok(dry.steps.find((s) => s.step === 'queue').skip);

    const gh = trainGh(r.sha, [pending, pending, pending, green]);
    let slept = 0;
    const out = q.requeue(r.dir, '1311', { spawn: gh.spawn, fetch: false, apply: true, sleep: () => { slept += 1; }, waitIntervalMs: 1 });
    assert.equal(out.ok, true, JSON.stringify(out.refused || out.steps));
    assert.equal(slept, 2);
    assert.equal(out.ci.ok, true);
    assert.deepEqual(gh.writes().map((c) => c.args.join(' ')), ['pr edit 1311 --add-label pr:ready']);
  });

  it('CI turns red while waiting: refused, nothing marked', () => {
    const r = repo();
    record(r);
    const gh = trainGh(r.sha, [pending, red]);
    const out = q.requeue(r.dir, '1311', { spawn: gh.spawn, fetch: false, apply: true, sleep: () => {}, waitIntervalMs: 1 });
    assert.equal(out.ok, false);
    assert.equal(out.refused.reason, 'ci_not_green');
    assert.equal(gh.writes().length, 0);
  });

  it('the wait has a deadline', () => {
    const r = repo();
    record(r);
    let t = 0;
    const out = q.requeue(r.dir, '1311', { spawn: trainGh(r.sha, [pending]).spawn, fetch: false, apply: true, sleep: () => { t += 1000; }, now: () => t, waitIntervalMs: 1000, waitTimeoutMs: 3000 });
    assert.equal(out.refused.reason, 'ci_wait_timeout');
  });

  it('no record for this head: CI still running is refused as before', () => {
    const r = repo();
    record(r, { sha: 'f'.repeat(40) });
    const out = q.requeue(r.dir, '1311', { spawn: trainGh(r.sha, [pending]).spawn, fetch: false });
    assert.equal(out.ok, false);
    assert.equal(out.refused.reason, 'ci_not_green');
    assert.equal(out.queued_push, undefined);
  });

  it('out of the queue already: the authorized head goes back the usual way (ready, label, wake)', () => {
    const r = repo();
    record(r);
    const gh = trainGh(r.sha, [green], []);
    const out = q.requeue(r.dir, '1311', { spawn: gh.spawn, fetch: false, apply: true });
    assert.equal(out.ok, true, JSON.stringify(out.refused));
    assert.deepEqual(gh.writes().map((c) => c.args.join(' ')), ['pr edit 1311 --add-label pr:ready', 'pr edit 1311 --add-label na-fila']);
  });
});
