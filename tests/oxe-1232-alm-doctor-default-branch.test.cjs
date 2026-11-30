'use strict';

// oxespace-00 30/11 (live check on f518ffd): `alm doctor` printed "OK jira-sync: sem .github/workflows/jira-sync.yml
// neste repositório: não conferido". The workflow exists on origin/main; the main checkout sat on an old branch that
// predates it, and doctor read the working tree. The file now comes from the default branch first, and "not checked"
// is a warning, never an OK.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const op = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-operational.cjs'));
const admin = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-alm-admin.cjs'));

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 'tok' };
const WF = 'name: jira-sync\non: push\njobs:\n  sync:\n    runs-on: ubuntu-latest\n    env:\n      JIRA_API_TOKEN: ${{ secrets.JIRA_API_TOKEN }}\n    steps:\n      - run: node scripts/jira-sync.cjs\n';
const git = (dir, ...args) => { const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1232-dbr-'));
  dirs.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Dev');
  git(dir, 'config', 'user.email', 'dev@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.oxe/\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# app\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify({ alm: { provider: 'jira', jira: { project: 'OXE' }, states: { intake: 'To Do', in_progress: 'In Progress', integrated: 'Done' }, track: ['in_progress'] } }));
  return dir;
}

/** origin/main has the workflow; the checkout is on "old", a branch from before it. */
function repoOnOldBranch() {
  const dir = repo();
  git(dir, 'checkout', '-q', '-b', 'old');
  git(dir, 'checkout', '-q', 'main');
  fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.github', 'workflows', 'jira-sync.yml'), WF);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'jira-sync');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(dir, 'checkout', '-q', 'old');
  assert.equal(fs.existsSync(path.join(dir, '.github', 'workflows', 'jira-sync.yml')), false);
  return dir;
}

function jira() {
  const statuses = [{ id: '1', name: 'To Do' }, { id: '2', name: 'In Progress' }, { id: '3', name: 'Done', statusCategory: { key: 'done' } }];
  return async (method, url) => {
    const p = new URL(url).pathname;
    if (p === '/rest/api/3/myself') return { status: 200, json: { accountType: 'atlassian' } };
    if (p === '/rest/api/3/project/OXE') return { status: 200, json: { id: '1', key: 'OXE', name: 'Oxe', issueTypes: [] } };
    if (p === '/rest/api/3/project/OXE/statuses') return { status: 200, json: [{ name: 'Task', statuses }] };
    if (p === '/rest/agile/1.0/board') return { status: 200, json: { values: [{ id: 7, name: 'b' }] } };
    if (p === '/rest/agile/1.0/board/7/configuration') return { status: 200, json: { columnConfig: { columns: statuses.map((s) => ({ name: s.name, statuses: [{ id: s.id }] })) } } };
    return { status: 404, json: null, text: 'no route' };
  };
}
const RUNS = JSON.stringify([{ databaseId: 5, conclusion: 'success', createdAt: '2026-11-30T08:00:00Z', status: 'completed' }]);
function fakeGh(script) {
  const calls = [];
  return { calls, spawn: (cmd, args, opts) => { calls.push(args); return script(args, opts); } };
}
const okGh = () => fakeGh((args) => (args[1] === 'list' ? { status: 0, stdout: RUNS } : args[1] === 'view' ? { status: 0, stdout: 'all good' } : { status: 1, stdout: '', stderr: 'unexpected' }));
const byName = (out, name) => out.checks.find((c) => c.name === name);

describe('alm doctor — o workflow vem do branch padrão', () => {
  it('working tree num branch antigo sem o arquivo; origin/main tem: confere o último run e lembra do secret', async () => {
    const dir = repoOnOldBranch();
    assert.equal(admin.defaultBranchRef(dir), 'origin/main');
    const gh = okGh();
    const out = await op.runtimeAlmAdmin(dir, null, { action: 'doctor', http: jira(), env: ENV, ghSpawn: gh.spawn });
    const c = byName(out, 'jira-sync');
    assert.equal(c.ok, true, c.detail);
    assert.equal(c.info, undefined);
    assert.match(c.detail, /último jira-sync\.yml \(2026-11-30 08:00, success\): nenhuma resposta 401\/403\/404 do Jira no log \(workflow lido de origin\/main\)/);
    assert.ok(gh.calls.some((a) => a[0] === 'run' && a[1] === 'list'));
    assert.ok(!gh.calls.some((a) => a[0] === 'api'), 'found on origin/main: gh api not needed');
    assert.match(byName(out, 'secret do repositório').detail, /\.github\/workflows\/jira-sync\.yml usa o secret JIRA_API_TOKEN/);
  });

  it('origin/HEAD manda quando existe', () => {
    const dir = repoOnOldBranch();
    git(dir, 'update-ref', 'refs/remotes/origin/trunk', 'refs/remotes/origin/main');
    git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    assert.equal(admin.defaultBranchRef(dir), 'origin/trunk');
    const f = admin.resolveWorkflowFile(dir, 'jira-sync.yml');
    assert.equal(f.where, 'origin/trunk');
    assert.match(f.text, /secrets\.JIRA_API_TOKEN/);
  });

  it('sem o arquivo em lugar nenhum: aviso (!), não OK, com o motivo; o gh run não roda', async () => {
    const dir = repo();
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'remote', 'add', 'origin', 'https://github.com/example/app.git');
    const gh = fakeGh((args) => (args[0] === 'api' ? { status: 1, stdout: '', stderr: 'HTTP 404: Not Found' } : (() => { throw new Error('gh run must not run'); })()));
    const out = await op.runtimeAlmAdmin(dir, null, { action: 'doctor', http: jira(), env: ENV, ghSpawn: gh.spawn });
    const c = byName(out, 'jira-sync');
    assert.equal(c.ok, false);
    assert.equal(c.info, true);
    assert.equal(c.detail, 'sem .github/workflows/jira-sync.yml em origin/main, working tree, gh api: não conferido (alm.sync_workflow muda o nome)');
    assert.equal(out.ok, true, 'a warning never fails the doctor');
    assert.deepEqual(gh.calls, [['api', 'repos/{owner}/{repo}/contents/.github/workflows/jira-sync.yml']]);
    assert.equal(byName(out, 'secret do repositório'), undefined);
  });

  it('pelo gh api quando nem o branch padrão nem a working tree têm o arquivo', () => {
    const dir = repo();
    git(dir, 'remote', 'add', 'origin', 'https://github.com/example/app.git');
    const gh = fakeGh(() => ({ status: 0, stdout: JSON.stringify({ content: Buffer.from(WF).toString('base64'), encoding: 'base64' }) }));
    const f = admin.resolveWorkflowFile(dir, 'jira-sync.yml', { ghSpawn: gh.spawn });
    assert.equal(f.where, 'gh api');
    assert.equal(f.text, WF);
  });
});
