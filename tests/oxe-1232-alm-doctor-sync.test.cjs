'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const op = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-operational.cjs'));
const admin = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-alm-admin.cjs'));

// oxespace 30/11 (item 3): the repo secret JIRA_API_TOKEN of jira-sync.yml held a revoked token; every run logged
// "Jira GET /rest/api/3/issue/OXE-n: 404" as warnings and finished SUCCESS for two days. (5) the doctor lists the
// project's issue types.
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 'tok-SECRET-123' };
const WF = 'name: jira-sync\non: push\njobs:\n  sync:\n    runs-on: ubuntu-latest\n    env:\n      JIRA_API_TOKEN: ${{ secrets.JIRA_API_TOKEN }}\n    steps:\n      - run: node scripts/jira-sync.cjs\n';

function project(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1232-ads-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify({ alm: { provider: 'jira', jira: { site: 'https://example.atlassian.net', project: 'OXE' }, track: ['in_progress'], ...(options.syncWorkflow ? { sync_workflow: options.syncWorkflow } : {}) } }));
  if (options.workflow !== false) {
    fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.github', 'workflows', options.workflow || 'jira-sync.yml'), WF);
  }
  return dir;
}

function jira(options = {}) {
  const statuses = [{ id: '1', name: 'To Do' }, { id: '2', name: 'In Progress' }, { id: '3', name: 'In Review' }, { id: '4', name: 'Done', statusCategory: { key: 'done' } }];
  return async (method, url) => {
    const p = new URL(url).pathname;
    if (p === '/rest/api/3/myself') return options.revoked ? { status: 401, json: null, text: 'unauthorized' } : { status: 200, json: { accountType: 'atlassian' } };
    if (p === '/rest/api/3/project/OXE') return { status: 200, json: { id: '100', key: 'OXE', name: 'Oxe', issueTypes: [{ name: 'Epic' }, { name: 'Story' }, { name: 'Task' }, { name: 'Subtarefa', subtask: true }] } };
    if (p === '/rest/api/3/project/OXE/statuses') return { status: 200, json: [{ name: 'Task', statuses }] };
    if (p === '/rest/agile/1.0/board') return { status: 200, json: { values: [{ id: 7, name: 'OXE board' }] } };
    if (p === '/rest/agile/1.0/board/7/configuration') return { status: 200, json: { columnConfig: { columns: statuses.map((s) => ({ name: s.name, statuses: [{ id: s.id }] })) } } };
    return { status: 404, json: null, text: `no route ${method} ${p}` };
  };
}

/** A fake spawnSync for gh: records each call; `script(args)` answers it. */
function fakeGh(script) {
  const calls = [];
  const spawn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return script(args, opts); };
  return { spawn, calls };
}
const RUNS = JSON.stringify([{ databaseId: 991, conclusion: 'success', createdAt: '2026-11-28T09:15:00Z', status: 'completed' }]);
const BAD_LOG = [
  'sync\tRun node scripts/jira-sync.cjs\t2026-11-28T09:15:10Z ##[warning]Jira GET /rest/api/3/issue/OXE-501: 404',
  'sync\tRun node scripts/jira-sync.cjs\t2026-11-28T09:15:11Z ##[warning]Jira GET /rest/api/3/issue/OXE-502: 404',
  'sync\tRun node scripts/jira-sync.cjs\t2026-11-28T09:15:12Z ##[warning]Jira POST /rest/api/3/issue/OXE-503/transitions: 401',
  'sync\tRun node scripts/jira-sync.cjs\t2026-11-28T09:15:13Z done, 404 bytes written to cache',
].join('\n');
const ghWith = (log) => fakeGh((args) => {
  if (args[0] === 'run' && args[1] === 'list') return { status: 0, stdout: RUNS, stderr: '' };
  if (args[0] === 'run' && args[1] === 'view') return { status: 0, stdout: log, stderr: '' };
  if (args[0] === 'secret') return { status: 0, stdout: '', stderr: '' };
  return { status: 1, stdout: '', stderr: 'unexpected' };
});
const byName = (out, name) => out.checks.find((c) => c.name === name);

describe('1.23.2 — alm doctor lê o último jira-sync pelo gh', () => {
  it('401/404 do Jira no log reprovam o doctor e apontam o secret do repositório', async () => {
    const dir = project();
    const gh = ghWith(BAD_LOG);
    const out = await op.runtimeAlmAdmin(dir, null, { action: 'doctor', http: jira(), env: ENV, ghSpawn: gh.spawn });
    assert.equal(out.ok, false);
    const c = byName(out, 'jira-sync');
    assert.equal(c.ok, false);
    assert.equal(c.detail, 'o último jira-sync (2026-11-28 09:15) teve 3 respostas 401/404 do Jira — o secret do repositório (JIRA_API_TOKEN) provavelmente está vencido ou revogado; atualize com gh secret set JIRA_API_TOKEN');
    assert.deepEqual(gh.calls.map((x) => x.args.slice(0, 3)), [['run', 'list', '--workflow'], ['run', 'view', '991']]);
    assert.deepEqual(gh.calls[0].args, ['run', 'list', '--workflow', 'jira-sync.yml', '--limit', '1', '--json', 'databaseId,conclusion,createdAt,status']);
    assert.ok(gh.calls[1].args.includes('--log'));
    assert.equal(path.resolve(gh.calls[0].opts.cwd), path.resolve(dir));
  });

  it('um log limpo passa; alm.sync_workflow muda o workflow lido', async () => {
    const dir = project({ syncWorkflow: 'board-sync.yml', workflow: 'board-sync.yml' });
    const gh = ghWith('sync\tok\tJira GET /rest/api/3/issue/OXE-5: 200\nall good');
    const out = await op.runtimeAlmAdmin(dir, null, { action: 'doctor', http: jira(), env: ENV, ghSpawn: gh.spawn });
    assert.equal(out.ok, true, JSON.stringify(out.checks));
    assert.match(byName(out, 'jira-sync').detail, /último board-sync\.yml \(2026-11-28 09:15, success\): nenhuma resposta/);
    assert.equal(gh.calls[0].args[3], 'board-sync.yml');
  });

  it('sem gh, sem execução, sem repositório ou sem o workflow: só nota, nunca reprova', async () => {
    const cases = [
      fakeGh(() => ({ status: null, error: Object.assign(new Error('spawnSync gh ENOENT'), { code: 'ENOENT' }) })),
      fakeGh(() => ({ status: 1, stdout: '', stderr: 'failed to run git: fatal: not a git repository' })),
      fakeGh(() => ({ status: 1, stdout: '', stderr: 'could not find any workflows named jira-sync.yml' })),
      fakeGh(() => ({ status: 0, stdout: '[]', stderr: '' })),
    ];
    for (const gh of cases) {
      const out = await op.runtimeAlmAdmin(project(), null, { action: 'doctor', http: jira(), env: ENV, ghSpawn: gh.spawn });
      const c = byName(out, 'jira-sync');
      assert.equal(c.info, true, c.detail);
      // oxespace-00 30/11: "não conferido" is a warning (!), never an OK
      assert.equal(c.ok, false, c.detail);
      assert.equal(out.ok, true, c.detail);
    }
    const none = fakeGh(() => { throw new Error('gh must not run'); });
    const out = await op.runtimeAlmAdmin(project({ workflow: false }), null, { action: 'doctor', http: jira(), env: ENV, ghSpawn: none.spawn });
    assert.match(byName(out, 'jira-sync').detail, /sem \.github\/workflows\/jira-sync\.yml/);
    assert.equal(none.calls.length, 0);
    assert.equal(byName(out, 'secret do repositório'), undefined, 'no workflow uses the secret: no reminder');
  });

  it('a credencial local recusada ainda confere o jira-sync', async () => {
    const out = await op.runtimeAlmAdmin(project(), null, { action: 'doctor', http: jira({ revoked: true }), env: ENV, ghSpawn: ghWith(BAD_LOG).spawn, sleep: async () => {} });
    assert.equal(byName(out, 'credenciais').ok, false);
    assert.equal(byName(out, 'jira-sync').ok, false);
  });

  it('jiraRefusals conta só as linhas do Jira REST com 401/403/404', () => {
    const r = admin.jiraRefusals(`${BAD_LOG}\nHTTP 403 from https://x.atlassian.net/rest/agile/1.0/board\nnpm ERR! 404 Not Found - GET https://registry.npmjs.org/x`);
    assert.equal(r.count, 4);
    assert.deepEqual(r.codes, ['401', '403', '404']);
  });
});

describe('1.23.2 — o lembrete do secret e --update-secret', () => {
  it('com um workflow que usa secrets.JIRA_API_TOKEN, o doctor lembra de atualizar o secret ao renovar o token', async () => {
    const out = await op.runtimeAlmAdmin(project(), null, { action: 'doctor', http: jira(), env: ENV, ghSpawn: ghWith('ok').spawn });
    const c = byName(out, 'secret do repositório');
    assert.equal(c.info, true);
    assert.match(c.detail, /\.github\/workflows\/jira-sync\.yml usa o secret JIRA_API_TOKEN: ao renovar o token local, atualize também o do repositório \(gh secret set JIRA_API_TOKEN/);
  });

  it('--update-secret manda o token por stdin, nunca na linha de comando nem na saída', async () => {
    const gh = ghWith('ok');
    const out = await op.runtimeAlmAdmin(project(), null, { action: 'doctor', updateSecret: true, http: jira(), env: ENV, ghSpawn: gh.spawn });
    const set = gh.calls.find((x) => x.args[0] === 'secret');
    assert.deepEqual(set.args, ['secret', 'set', 'JIRA_API_TOKEN']);
    assert.equal(set.opts.input, 'tok-SECRET-123');
    assert.ok(gh.calls.every((x) => !x.args.join(' ').includes('tok-SECRET-123')));
    assert.ok(!JSON.stringify(out).includes('tok-SECRET-123'));
    assert.equal(byName(out, 'secret do repositório').ok, true);
  });

  it('sem --update-secret, gh secret set nunca roda; com a credencial local recusada, também não', async () => {
    const gh = ghWith('ok');
    await op.runtimeAlmAdmin(project(), null, { action: 'doctor', http: jira(), env: ENV, ghSpawn: gh.spawn });
    assert.equal(gh.calls.filter((x) => x.args[0] === 'secret').length, 0);
    const gh2 = ghWith('ok');
    await op.runtimeAlmAdmin(project(), null, { action: 'doctor', updateSecret: true, http: jira({ revoked: true }), env: ENV, ghSpawn: gh2.spawn, sleep: async () => {} });
    assert.equal(gh2.calls.filter((x) => x.args[0] === 'secret').length, 0);
  });

  it('uma falha do gh secret set reprova sem ecoar o token', async () => {
    const gh = fakeGh((args) => (args[0] === 'secret' ? { status: 1, stdout: '', stderr: 'HTTP 403: Resource not accessible (tok-SECRET-123)' } : args[1] === 'list' ? { status: 0, stdout: '[]' } : { status: 0, stdout: '' }));
    const out = await op.runtimeAlmAdmin(project(), null, { action: 'doctor', updateSecret: true, http: jira(), env: ENV, ghSpawn: gh.spawn });
    assert.equal(out.ok, false);
    assert.match(byName(out, 'secret do repositório').detail, /gh secret set JIRA_API_TOKEN falhou: HTTP 403/);
    assert.ok(!JSON.stringify(out).includes('tok-SECRET-123'));
  });
});

describe('1.23.2 — alm doctor lista os tipos de item do projeto', () => {
  it('os tipos (sem subtarefas) aparecem num check informativo e no resultado', async () => {
    const out = await op.runtimeAlmAdmin(project({ workflow: false }), null, { action: 'doctor', http: jira(), env: ENV });
    assert.deepEqual(out.issue_types, ['Epic', 'Story', 'Task']);
    const c = byName(out, 'tipos de item');
    assert.equal(c.info, true);
    assert.equal(c.detail, 'Epic, Story, Task');
  });
});
