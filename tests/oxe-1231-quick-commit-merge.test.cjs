'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const quick = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-quick.cjs'));

// oxespace-00, 28/11: the merge train pushed its own "Merge branch 'main' into <car>" onto a car that already had main.
// Merging it locally brings no file change, and `quick commit` refused it ("nada para commitar"), so the push was not
// fast-forward and force-push is not allowed. With MERGE_HEAD set the merge commit itself is the change.
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const git = (dir, ...args) => { const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-merge-'));
  dirs.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Dev');
  git(dir, 'config', 'user.email', 'dev@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), '{}');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.oxe/\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# app\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

/** car has main merged; the train's merge of main into the car (same tree) comes from origin */
function emptyMergeInProgress(dir) {
  git(dir, 'switch', '-q', '-c', 'car');
  fs.writeFileSync(path.join(dir, 'car.txt'), 'car\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'car work');
  git(dir, 'switch', '-q', 'main');
  fs.writeFileSync(path.join(dir, 'main.txt'), 'main\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'main moves');
  // the train's commit: main merged into the car
  git(dir, 'switch', '-q', '-c', 'train', 'car');
  git(dir, 'merge', '-q', '--no-edit', 'main');
  // the local car merges main too (its own merge, same content)
  git(dir, 'switch', '-q', 'car');
  git(dir, 'merge', '-q', '--no-edit', 'main');
  // now bring the train's merge: a content-free merge left in progress
  git(dir, 'merge', '--no-ff', '--no-commit', 'train');
  assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: dir }).status, 0);
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '');
}

describe('quick commit — merge em andamento', () => {
  it('grava o merge sem mudança de arquivo, com dois pais e os trailers do quick', () => {
    const dir = repo();
    emptyMergeInProgress(dir);
    const rec = quick.start(dir, { key: 'OXE-500', objective: 'trazer o merge do trem para o carro' });
    const r = quick.commit(dir, { message: "Merge branch 'train' into car", all: true });
    assert.equal(r.merge, true);
    assert.deepEqual(r.files, []);
    assert.equal(git(dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3, 'merge commit com dois pais');
    assert.match(git(dir, 'log', '-1', '--format=%B'), new RegExp(`OXE-Quick: ${rec.id}`));
    assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: dir }).status, 1, 'merge concluído');
    assert.equal(git(dir, 'merge-base', '--is-ancestor', 'train', 'HEAD'), '', 'o push do carro passa a ser fast-forward sobre o trem');
  });

  it('com caminhos explícitos, o merge é gravado inteiro (git recusa commit parcial durante merge)', () => {
    const dir = repo();
    emptyMergeInProgress(dir);
    quick.start(dir, { key: 'OXE-501', objective: 'trazer o merge do trem para o carro' });
    const r = quick.commit(dir, { message: "Merge branch 'train' into car", paths: ['car.txt'] });
    assert.equal(r.merge, true);
    assert.equal(git(dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3);
  });

  it('sem merge em andamento, diff vazio continua recusado', () => {
    const dir = repo();
    quick.start(dir, { key: 'OXE-502', objective: 'nada para gravar neste quick' });
    assert.throws(() => quick.commit(dir, { message: 'vazio', all: true }), /nada para commitar/);
  });
});
