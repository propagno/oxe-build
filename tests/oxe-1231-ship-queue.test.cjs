'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const q = require('../bin/lib/oxe-ship-queue.cjs');

// 1.23.1 — OxeSpace 29/11 (backlog item 4): ship queue / requeue / stack against the serial merge train.
// gh (and the configured commands) are a fake; git is real for the fast-forward case. Nothing reaches a remote.

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.oxe-no-hooks', '-c', 'init.defaultBranch=main'];
const git = (cwd, ...args) => {
  const r = spawnSync('git', [...GIT, ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

const green = [
  { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { __typename: 'CheckRun', name: 'deploy-preview', status: 'COMPLETED', conclusion: 'SKIPPED' },
  { __typename: 'StatusContext', context: 'marca/conformidade', state: 'SUCCESS' },
];

/** A fake gh: `prs` by number; records every invocation (gh, node, shell). */
function fakeGh(prs, opts = {}) {
  const calls = [];
  const spawn = (cmd, args, o) => {
    if (args && !Array.isArray(args)) { o = args; args = []; }
    calls.push({ cmd, args: [...(args || [])], shell: Boolean(o && o.shell) });
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'view') {
      const pr = prs[Number(args[2])];
      if (!pr) return { status: 1, stdout: '', stderr: 'no pull requests found' };
      return { status: 0, stdout: JSON.stringify({ comments: [], labels: [], state: 'OPEN', isDraft: false, baseRefName: 'main', ...pr }), stderr: '' };
    }
    if (opts.fail && opts.fail(cmd, args)) return { status: 1, stdout: '', stderr: 'falhou' };
    return { status: 0, stdout: '', stderr: '' };
  };
  return { spawn, calls, writes: () => calls.filter((c) => !(c.cmd === 'gh' && c.args[1] === 'view')) };
}

function project(cfg) {
  const dir = tmp('oxe-1231-sq-');
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify(cfg || {}));
  return dir;
}

describe('1.23.1 ship queue', () => {
  it('green CI: dry run prints the plan; --apply runs ready and queue as two separate invocations, then wakes', () => {
    const dir = project({ ship: { train_labels: ['na-fila', 'no-batch'], merge_train: { workflow: 'merge-train.yml' } } });
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts', 'pr-ready.mjs'), '');
    const gh = fakeGh({ 1306: { number: 1306, headRefName: 'feat/q', headRefOid: 'abc123', statusCheckRollup: green } });

    const dry = q.queue(dir, '#1306', { spawn: gh.spawn });
    assert.equal(dry.ok, true, JSON.stringify(dry.refused));
    assert.equal(dry.dry_run, true);
    assert.deepEqual(dry.steps.map((s) => s.step), ['ready', 'queue', 'wake']);
    assert.equal(dry.steps[0].display, 'node scripts/pr-ready.mjs 1306');
    assert.equal(dry.steps[1].display, 'gh pr edit 1306 --add-label na-fila');
    assert.equal(dry.steps[2].display, 'gh workflow run merge-train.yml');
    assert.equal(gh.writes().length, 0, 'the dry run changes nothing');

    const out = q.queue(dir, '1306', { spawn: gh.spawn, apply: true });
    assert.equal(out.ok, true, JSON.stringify(out.steps));
    const w = gh.writes();
    assert.deepEqual(w.map((c) => [c.cmd, ...c.args].join(' ')), [
      'node scripts/pr-ready.mjs 1306',
      'gh pr edit 1306 --add-label na-fila',
      'gh workflow run merge-train.yml',
    ]);
    // the readiness mark and the queue label never share one command line
    for (const c of w) assert.ok(!(c.args.join(' ').includes('na-fila') && c.args.join(' ').includes('pr-ready')));
  });

  it('without the script: the ready label is its own gh call; ready_cmd and wake_cmd take {pr}', () => {
    const dir = project({ ship: { merge_train: { queue_label: 'merge-queue' } } });
    const gh = fakeGh({ 7: { number: 7, headRefOid: 'h', statusCheckRollup: green } });
    const out = q.queue(dir, '7', { spawn: gh.spawn, apply: true });
    assert.equal(out.ok, true);
    assert.deepEqual(gh.writes().map((c) => [c.cmd, ...c.args].join(' ')), ['gh pr edit 7 --add-label pr:ready', 'gh pr edit 7 --add-label merge-queue']);
    assert.equal(out.steps[2].skipped, true, 'no wake configured: nothing');

    const dir2 = project({ ship: { merge_train: { ready_cmd: 'npm run -s mark-ready -- {pr}', wake_cmd: 'node scripts/wake.mjs' } } });
    const gh2 = fakeGh({ 7: { number: 7, headRefOid: 'h', statusCheckRollup: green } });
    q.queue(dir2, '7', { spawn: gh2.spawn, apply: true });
    const w = gh2.writes();
    assert.equal(w[0].cmd, 'npm run -s mark-ready -- 7');
    assert.equal(w[0].shell, true);
    assert.equal(w[2].cmd, 'node scripts/wake.mjs');
  });

  it('red or pending CI on the head: refused, with the checks listed; nothing written', () => {
    const dir = project({});
    const gh = fakeGh({
      5: { number: 5, headRefOid: 'aaa', statusCheckRollup: [...green, { __typename: 'CheckRun', name: 'e2e', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS', conclusion: '' }] },
      6: { number: 6, headRefOid: 'bbb', statusCheckRollup: [{ __typename: 'StatusContext', context: 'ci/x', state: 'PENDING' }] },
      8: { number: 8, headRefOid: 'ccc', statusCheckRollup: [] },
    });
    const red = q.queue(dir, '5', { spawn: gh.spawn, apply: true });
    assert.equal(red.ok, false);
    assert.equal(red.refused.reason, 'ci_not_green');
    assert.match(red.refused.message, /vermelho: e2e/);
    assert.match(red.refused.message, /pendente: lint/);
    assert.equal(q.queue(dir, '6', { spawn: gh.spawn, apply: true }).refused.reason, 'ci_not_green');
    assert.equal(q.queue(dir, '8', { spawn: gh.spawn, apply: true }).refused.reason, 'no_checks');
    assert.equal(gh.writes().length, 0);
  });

  it('a stacked PR waits for its base: refused while #1293 is open, proceeds once merged', () => {
    const dir = project({});
    const prs = {
      1306: { number: 1306, headRefOid: 'q1', statusCheckRollup: green },
      1293: { number: 1293, state: 'OPEN', mergedAt: null },
    };
    const gh = fakeGh(prs);
    const out = q.queue(dir, '1306', { spawn: gh.spawn, apply: true, after: '1293' });
    assert.equal(out.stacked.after, 1293);
    assert.equal(out.ok, false);
    assert.equal(out.refused.reason, 'waiting_base');
    assert.match(out.refused.message, /#1306 espera #1293/);
    assert.equal(gh.writes().length, 0);
    assert.deepEqual(q.stackStatus(dir, { spawn: gh.spawn }).map((s) => [s.pr, s.after, s.waiting]), [[1306, 1293, true]]);

    prs[1293] = { number: 1293, state: 'MERGED', mergedAt: '2026-11-29T12:00:00Z' };
    const go = q.queue(dir, '1306', { spawn: gh.spawn, apply: true });
    assert.equal(go.ok, true, JSON.stringify(go.refused));
    assert.equal(gh.writes().length, 2);
    assert.equal(q.stackStatus(dir, { spawn: gh.spawn })[0].waiting, false);
  });

  it('stack: a cycle is refused; --drop removes the record', () => {
    const dir = project({});
    q.recordStack(dir, 1306, 1293);
    assert.throws(() => q.recordStack(dir, 1293, 1306), /ciclo/);
    assert.equal(q.dropStack(dir, 1306).removed, true);
    assert.deepEqual(q.readStack(dir), {});
  });
});

describe('1.23.1 ship requeue (real git, bare remote)', () => {
  function setup() {
    const root = tmp('oxe-1231-rq-');
    const remote = path.join(root, 'remote.git');
    const local = path.join(root, 'local');
    const other = path.join(root, 'train');
    git(root, 'init', '-q', '--bare', remote);
    git(root, 'clone', '-q', remote, local);
    fs.writeFileSync(path.join(local, 'a.txt'), 'a\n');
    git(local, 'add', '.');
    git(local, 'commit', '-q', '-m', 'init');
    git(local, 'push', '-q', 'origin', 'HEAD:main');
    git(local, 'switch', '-q', '-c', 'feat/q');
    fs.writeFileSync(path.join(local, 'b.txt'), 'b\n');
    git(local, 'add', '.');
    git(local, 'commit', '-q', '-m', 'feat: b');
    git(local, 'push', '-q', '-u', 'origin', 'feat/q');
    // the train: main moves, then "Merge branch 'main' into feat/q" is pushed onto the PR branch
    git(root, 'clone', '-q', remote, other);
    fs.writeFileSync(path.join(other, 'c.txt'), 'c\n');
    git(other, 'add', '.');
    git(other, 'commit', '-q', '-m', 'fix: c on main');
    git(other, 'push', '-q', 'origin', 'main');
    git(other, 'switch', '-q', 'feat/q');
    git(other, 'merge', '-q', '--no-ff', '-m', "Merge branch 'main' into feat/q", 'main');
    git(other, 'push', '-q', 'origin', 'feat/q');
    const head = git(other, 'rev-parse', 'HEAD');
    fs.mkdirSync(path.join(local, '.oxe'), { recursive: true });
    fs.writeFileSync(path.join(local, '.oxe', 'config.json'), JSON.stringify({ ship: { train_labels: ['na-fila'] } }));
    return { root, local, other, head };
  }

  it('the ejected branch is detected; requeue fast-forwards (no force) and re-marks on the new head', () => {
    const { local, head } = setup();
    const gh = fakeGh({ 1306: { number: 1306, headRefName: 'feat/q', headRefOid: head, statusCheckRollup: green, labels: [], comments: [{ body: 'merge-train: removed (conflito com #1301)' }] } });

    const extras = q.statusExtras(local, ['https://github.com/o/r/pull/1306'], { spawn: gh.spawn });
    assert.equal(extras.ejected.length, 1);
    assert.equal(extras.ejected[0].pr, 1306);
    assert.match(extras.ejected[0].reason, /conflito com #1301/);

    const dry = q.requeue(local, '1306', { spawn: gh.spawn });
    assert.equal(dry.ok, true, JSON.stringify(dry.refused));
    assert.deepEqual(dry.steps.map((s) => s.step), ['ff', 'ready', 'queue', 'wake']);
    assert.notEqual(git(local, 'rev-parse', 'HEAD'), head, 'the dry run does not move the branch');

    const out = q.requeue(local, '1306', { spawn: gh.spawn, apply: true });
    assert.equal(out.ok, true, JSON.stringify(out.steps));
    assert.equal(git(local, 'rev-parse', 'HEAD'), head, 'fast-forwarded to what the train pushed');
    assert.ok(fs.existsSync(path.join(local, 'c.txt')));
    assert.deepEqual(gh.writes().map((c) => [c.cmd, ...c.args].join(' ')), ['gh pr edit 1306 --add-label pr:ready', 'gh pr edit 1306 --add-label na-fila']);
    assert.equal(q.statusExtras(local, [1306], { spawn: gh.spawn }).ejected.length, 0, 'aligned now');
  });

  it('local commits not on the remote: requeue refuses, nothing moved or written', () => {
    const { local, head } = setup();
    fs.writeFileSync(path.join(local, 'd.txt'), 'd\n');
    git(local, 'add', '.');
    git(local, 'commit', '-q', '-m', 'feat: d (local only)');
    const before = git(local, 'rev-parse', 'HEAD');
    const gh = fakeGh({ 1306: { number: 1306, headRefName: 'feat/q', headRefOid: head, statusCheckRollup: green } });
    const out = q.requeue(local, '1306', { spawn: gh.spawn, apply: true });
    assert.equal(out.ok, false);
    assert.equal(out.refused.reason, 'local_ahead');
    assert.match(out.refused.message, /nada de rebase nem force/);
    assert.equal(git(local, 'rev-parse', 'HEAD'), before);
    assert.equal(gh.writes().length, 0);
  });
});
