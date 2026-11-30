'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const lanes = require('../bin/lib/oxe-lanes.cjs');

// 1.23.1 — OxeSpace 29/11 (backlog item 5): lane coordination over real temp repos and worktrees. No remote.

const CLI = path.join(__dirname, '..', 'bin', 'oxe-cc.js');
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.oxe-no-hooks', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false'];
const git = (cwd, ...args) => {
  const r = spawnSync('git', [...GIT, ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const cli = (cwd, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, OXE_NO_PROMPT: '1', OXE_PLAIN: '1' } });

const BASE = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8'].join('\n') + '\n';

/** A repo on main with app.txt and other.txt, plus one worktree per lane (each lane edits through `edit`). */
function setup(laneEdits, cfg) {
  const root = tmp('oxe-1231-lanes-');
  const main = path.join(root, 'main');
  fs.mkdirSync(main);
  git(main, 'init', '-q');
  fs.writeFileSync(path.join(main, 'app.txt'), BASE);
  fs.writeFileSync(path.join(main, 'other.txt'), 'x\n');
  if (cfg) { fs.mkdirSync(path.join(main, '.oxe')); fs.writeFileSync(path.join(main, '.oxe', 'config.json'), JSON.stringify(cfg)); }
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');
  const wts = {};
  for (const [name, edit] of Object.entries(laneEdits)) {
    const wt = path.join(root, `wt-${name}`);
    git(main, 'worktree', 'add', '-q', '-b', `lane/${name}`, wt);
    if (edit) {
      edit(wt);
      git(wt, 'add', '-A');
      git(wt, 'commit', '-qm', `edit ${name}`);
    }
    wts[name] = wt;
  }
  return { root, main, wts };
}

const replaceLine = (n, text) => (wt) => {
  const f = path.join(wt, 'app.txt');
  const ls = fs.readFileSync(f, 'utf8').split('\n');
  ls[n - 1] = text;
  fs.writeFileSync(f, ls.join('\n'));
};

describe('1.23.1 lanes', () => {
  it('two lanes editing the same line conflict (exit 1, the path reported)', () => {
    const { main, wts } = setup({ a: replaceLine(2, 'A'), b: replaceLine(2, 'B') });
    lanes.register(wts.a, { base: 'main' });
    lanes.register(wts.b, { base: 'main' });
    const out = lanes.conflicts(main, { base: 'main' });
    assert.equal(out.lanes, 2);
    assert.equal(out.conflicts, 1);
    assert.equal(out.ok, false);
    const pair = out.pairs[0];
    assert.equal(pair.kind, 'conflict');
    assert.deepEqual(pair.paths, ['app.txt']);
    assert.deepEqual([pair.a.branch, pair.b.branch].sort(), ['lane/a', 'lane/b']);
    const r = cli(wts.a, 'lanes', 'conflicts', '--base', 'main', '--json');
    assert.equal(r.status, 1, r.stderr);
    assert.equal(JSON.parse(r.stdout).conflicts, 1);
  });

  it('the same file on different lines merges clean and is a "touches the same files" note (exit 0)', () => {
    const { main, wts } = setup({ a: replaceLine(1, 'A'), b: replaceLine(8, 'B'), c: (wt) => fs.writeFileSync(path.join(wt, 'other.txt'), 'y\n') });
    lanes.register(wts.a, { base: 'main' });
    lanes.register(wts.b, { base: 'main' });
    lanes.register(wts.c, { base: 'main' });
    const out = lanes.conflicts(main, { base: 'main' });
    assert.equal(out.conflicts, 0);
    assert.equal(out.ok, true);
    assert.equal(out.pairs.length, 1, JSON.stringify(out.pairs));
    assert.equal(out.pairs[0].kind, 'overlap');
    assert.deepEqual(out.pairs[0].paths, ['app.txt']);
    const r = cli(main, 'lanes', 'conflicts', '--base', 'main');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /tocam os mesmos arquivos/);
  });

  it('a declared glob overlaps the other lane\'s file even before that lane commits it', () => {
    const { main, wts } = setup({ a: replaceLine(1, 'A'), b: null });
    lanes.register(wts.a, { base: 'main' });
    lanes.register(wts.b, { files: '*.txt,docs/**' });
    const out = lanes.conflicts(main, { base: 'main' });
    assert.equal(out.pairs.length, 1);
    assert.equal(out.pairs[0].kind, 'overlap');
    assert.deepEqual(out.pairs[0].paths, ['app.txt']);
  });

  it('the legacy merge-tree output (git < 2.38) yields the conflicting paths', () => {
    const { main } = setup({ a: replaceLine(3, 'A'), b: replaceLine(3, 'B'), c: replaceLine(7, 'C') });
    const mb = git(main, 'merge-base', 'lane/a', 'lane/b');
    const conflicted = spawnSync('git', ['merge-tree', mb, 'lane/a', 'lane/b'], { cwd: main, encoding: 'utf8' }).stdout;
    assert.deepEqual(lanes.parseLegacyMergeTree(conflicted), ['app.txt']);
    const clean = spawnSync('git', ['merge-tree', mb, 'lane/a', 'lane/c'], { cwd: main, encoding: 'utf8' }).stdout;
    assert.deepEqual(lanes.parseLegacyMergeTree(clean), []);
    // a git that refuses --write-tree falls back to the legacy form
    const oldGit = (cmd, args, o) => (args[0] === 'merge-tree' && args[1] === '--write-tree'
      ? { status: 129, stdout: '', stderr: "error: unknown option `write-tree'" }
      : spawnSync(cmd, args, o));
    const m = lanes.mergePair(main, 'lane/a', 'lane/b', { gitSpawn: oldGit });
    assert.equal(m.mode, 'legacy');
    assert.equal(m.clean, false);
    assert.deepEqual(m.paths, ['app.txt']);
  });

  it('register (diff default, card from the branch or --card), list, and prune of a removed worktree', () => {
    const { main, wts } = setup({ 'OXS-41-login': replaceLine(1, 'A'), b: null });
    fs.writeFileSync(path.join(wts.b, 'new.txt'), 'n\n'); // untracked
    fs.writeFileSync(path.join(wts.b, 'other.txt'), 'changed\n'); // unstaged
    const ra = lanes.register(wts['OXS-41-login'], { base: 'main' });
    assert.deepEqual(ra.lane.files, ['app.txt']);
    assert.deepEqual(ra.lane.cards, ['OXS-41']);
    assert.equal(ra.lane.files_source, 'diff');
    assert.ok(ra.file.replace(/\\/g, '/').endsWith('.git/oxe/lanes.json'), ra.file);
    const rb = lanes.register(wts.b, { base: 'main', card: 'oxs-7,OXS-8' });
    assert.deepEqual(rb.lane.files, ['new.txt', 'other.txt']);
    assert.deepEqual(rb.lane.cards, ['OXS-7', 'OXS-8']);
    // every worktree reads the same registry
    const fromMain = lanes.list(main);
    assert.equal(fromMain.lanes.length, 2);
    assert.deepEqual(fromMain.lanes.map((l) => l.branch).sort(), ['lane/OXS-41-login', 'lane/b']);
    const r = cli(main, 'lanes', 'list');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /lane\/b\s+OXS-7,OXS-8\s+2 arquivo/);
    // the worktree goes away → pruned on the next list
    git(main, 'worktree', 'remove', '--force', wts.b);
    const after1 = lanes.list(main);
    assert.equal(after1.lanes.length, 1);
    assert.equal(after1.pruned.length, 1);
    assert.equal(after1.pruned[0].branch, 'lane/b');
    assert.equal(lanes.list(main).pruned.length, 0);
    // re-register keeps the cards and refreshes the files
    const again = lanes.register(wts['OXS-41-login'], { files: 'src/**' });
    assert.deepEqual(again.lane.cards, ['OXS-41']);
    assert.deepEqual(again.lane.files, ['src/**']);
    assert.equal(again.lane.registered_at, ra.lane.registered_at);
  });

  it('the CI budget: config default, per-lane --set, ci-dispatched exit 3 over the limit', () => {
    const { main, wts } = setup({ a: null, b: null }, { lanes: { ci_budget: 2 } });
    // the worktrees share the committed config
    lanes.register(wts.a, {});
    assert.equal(lanes.ciDispatched(wts.a).over, false);
    const second = lanes.ciDispatched(wts.a);
    assert.equal(second.used, 2);
    assert.equal(second.limit, 2);
    assert.equal(second.over, false);
    const r = cli(wts.a, 'lanes', 'ci-dispatched');
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stderr, /passou do orçamento de CI \(3 de 2\)/);
    // a lane that never registered is created on its first dispatch
    const b1 = lanes.ciDispatched(wts.b);
    assert.equal(b1.used, 1);
    assert.equal(b1.branch, 'lane/b');
    // per-lane limit wins over the config; --all sets the shared default
    lanes.budget(wts.b, { set: '5' });
    const board = lanes.budget(main);
    const row = (br) => board.rows.find((x) => x.branch === br);
    assert.deepEqual([row('lane/a').used, row('lane/a').limit, row('lane/a').over], [3, 2, true]);
    assert.deepEqual([row('lane/b').used, row('lane/b').limit, row('lane/b').over], [1, 5, false]);
    lanes.budget(main, { set: '10', all: true });
    assert.equal(lanes.budget(main).rows.find((x) => x.branch === 'lane/a').limit, 10);
    const used = cli(wts.a, 'lanes', 'budget', '--used');
    assert.equal(used.status, 0, used.stderr);
    assert.equal(used.stdout.trim(), '3');
    assert.throws(() => lanes.budget(main, { set: '-1' }), /inteiro/);
  });

  it('no lanes.ci_budget and no --set: no limit, never exit 3', () => {
    const { wts } = setup({ a: null });
    for (let i = 0; i < 4; i += 1) assert.equal(lanes.ciDispatched(wts.a).over, false);
    assert.equal(lanes.budget(wts.a).current.limit, null);
    assert.equal(cli(wts.a, 'lanes', 'ci-dispatched').status, 0);
  });
});
