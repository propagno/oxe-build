'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const quick = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-quick.cjs'));
const op = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-operational.cjs'));

// oxespace 29/11: CI-only policy (local test runs are forbidden), so `quick done --verify` left nearly every quick
// open. `quick done --ci <run|#PR|url>` takes the GitHub Actions result on the branch HEAD as the evidence.
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const git = (dir, ...args) => { const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };

function repoWithQuick(key = 'OXE-700') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-ci-'));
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
  git(dir, 'switch', '-q', '-c', 'feat');
  const rec = quick.start(dir, { key, objective: 'provar o quick pelo CI do PR' });
  fs.writeFileSync(path.join(dir, 'x.txt'), 'x\n');
  quick.commit(dir, { message: `fix: x (${key})`, all: true });
  return { dir, rec, head: git(dir, 'rev-parse', 'HEAD') };
}

/** a fake gh: answers `run view` and `pr view` with the given JSON, records the calls */
function fakeGh(answers) {
  const calls = [];
  const fn = (cmd, args) => {
    calls.push([cmd, ...args]);
    const key = `${args[0]} ${args[1]}`;
    if (!(key in answers)) return { status: 1, stdout: '', stderr: `unexpected gh ${key}` };
    return { status: 0, stdout: JSON.stringify(answers[key]), stderr: '' };
  };
  fn.calls = calls;
  return fn;
}
const job = (name, conclusion, status = 'completed') => ({ name, status, conclusion });

describe('quick done --ci', () => {
  it('run verde no HEAD: fecha e grava verify { kind: ci, run, url, head, ok, jobs }; o comentário do card cita o CI', () => {
    const { dir, rec, head } = repoWithQuick();
    const gh = fakeGh({ 'run view': { headSha: head, status: 'completed', conclusion: 'success', url: 'https://github.com/o/r/actions/runs/4242', jobs: [job('test', 'success'), job('lint', 'skipped'), job('docs', 'neutral')] } });
    const out = quick.done(dir, { ci: '4242', ghSpawn: gh });
    assert.equal(out.closed, true);
    assert.deepEqual(out.verify, { kind: 'ci', run: '4242', url: 'https://github.com/o/r/actions/runs/4242', head, ok: true, jobs: 3 });
    assert.deepEqual(gh.calls[0], ['gh', 'run', 'view', '4242', '--json', 'headSha,status,conclusion,jobs,url']);
    assert.deepEqual(quick.read(dir, rec.id).verify, out.verify);
    assert.match(quick.cardComment(quick.read(dir, rec.id), 'done'), new RegExp(`verificado pelo CI: https://github\\.com/o/r/actions/runs/4242 em ${head.slice(0, 7)}`));
  });

  it('URL do run passa --repo; job vermelho recusa com o nome do job, e o quick continua aberto', () => {
    const { dir, rec, head } = repoWithQuick();
    const gh = fakeGh({ 'run view': { headSha: head, status: 'completed', conclusion: 'failure', url: 'u', jobs: [job('test', 'success'), job('e2e', 'failure'), job('build', 'cancelled')] } });
    assert.throws(() => quick.done(dir, { ci: 'https://github.com/o/r/actions/runs/99', ghSpawn: gh }), /não está verde: e2e \(failure\), build \(cancelled\)/);
    assert.deepEqual(gh.calls[0].slice(-2), ['--repo', 'o/r']);
    assert.equal(quick.read(dir, rec.id).status, 'open');
  });

  it('HEAD diferente: recusa mostrando os dois SHAs', () => {
    const { dir, head } = repoWithQuick();
    const other = 'a'.repeat(40);
    const gh = fakeGh({ 'run view': { headSha: other, status: 'completed', conclusion: 'success', url: 'u', jobs: [job('test', 'success')] } });
    assert.throws(() => quick.done(dir, { ci: '7', ghSpawn: gh }), new RegExp(`rodou em ${other.slice(0, 9)}, mas o HEAD da branch é ${head.slice(0, 9)}`));
  });

  it('run em andamento: recusa como pendente', () => {
    const { dir, head } = repoWithQuick();
    const gh = fakeGh({ 'run view': { headSha: head, status: 'in_progress', conclusion: '', url: 'u', jobs: [job('test', 'success'), job('e2e', '', 'in_progress')] } });
    assert.throws(() => quick.done(dir, { ci: '8', ghSpawn: gh }), /ainda não terminou \(e2e\)/);
  });

  it('#PR: todos os checks do head do PR; pendente e vermelho recusam, verde fecha', () => {
    const { dir, head } = repoWithQuick();
    const pr = (rollup, sha = head) => fakeGh({ 'pr view': { headRefOid: sha, url: 'https://github.com/o/r/pull/12', statusCheckRollup: rollup } });
    const check = (name, conclusion, status = 'COMPLETED') => ({ __typename: 'CheckRun', name, status, conclusion });
    assert.throws(() => quick.done(dir, { ci: '#12', ghSpawn: pr([check('test', 'SUCCESS'), check('e2e', '', 'IN_PROGRESS')]) }), /PR #12 ainda não terminou \(e2e\)/);
    assert.throws(() => quick.done(dir, { ci: '#12', ghSpawn: pr([check('test', 'FAILURE'), { __typename: 'StatusContext', context: 'ci/legacy', state: 'SUCCESS' }]) }), /não está verde: test \(failure\)/);
    assert.throws(() => quick.done(dir, { ci: '#12', ghSpawn: pr([{ __typename: 'StatusContext', context: 'ci/legacy', state: 'PENDING' }]) }), /ainda não terminou \(ci\/legacy\)/);
    assert.throws(() => quick.done(dir, { ci: '#12', ghSpawn: pr([]) }), /não tem nenhum check/);
    const gh = pr([check('test', 'SUCCESS'), check('lint', 'SKIPPED'), { __typename: 'StatusContext', context: 'ci/legacy', state: 'SUCCESS' }]);
    const out = quick.done(dir, { ci: 'https://github.com/o/r/pull/12', ghSpawn: gh });
    assert.deepEqual(gh.calls[0], ['gh', 'pr', 'view', '12', '--json', 'headRefOid,statusCheckRollup,url', '--repo', 'o/r']);
    assert.equal(out.closed, true);
    assert.equal(out.verify.run, '#12');
    assert.equal(out.verify.jobs, 3);
  });

  it('--verify e --ci juntos: as duas evidências; referência inválida recusa antes de chamar o gh', async () => {
    const { dir, head } = repoWithQuick();
    const gh = fakeGh({ 'run view': { headSha: head, status: 'completed', conclusion: 'success', url: 'https://ci/run/5', jobs: [job('test', 'success')] } });
    assert.throws(() => quick.done(dir, { ci: 'ontem', ghSpawn: gh }), /--ci espera/);
    assert.equal(gh.calls.length, 0);
    const out = await op.runtimeQuick(dir, null, { action: 'done', verify: 'node -e "process.exit(0)"', ci: '5', ghSpawn: gh, noAlm: true });
    assert.equal(out.closed, true);
    assert.equal(out.verify.ok, true);
    assert.equal(out.verify.command, 'node -e "process.exit(0)"');
    assert.deepEqual(out.verify.ci, { kind: 'ci', run: '5', url: 'https://ci/run/5', head, ok: true, jobs: 1 });
    assert.match(quick.cardComment(out, 'done'), /passou · verificado pelo CI: https:\/\/ci\/run\/5 em /);
  });
});
