'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const op = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-operational.cjs'));

// oxespace 30/11: (1) `alm intake --version 1.6.4 --apply` ended in Jira's raw "HTTP 400: Version name '1.6.4' is
// not valid"; (5) `--type bug` on a project without a Bug type became a Task without saying so in a field.
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't' };

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1232-aiv-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify({ alm: { provider: 'jira', dry_run: false, jira: { site: 'https://example.atlassian.net', project: 'OXE' } } }));
  return dir;
}

function jira(options = {}) {
  const calls = [];
  const versions = [{ id: '10', name: '1.6.3', released: true }];
  const issues = new Map();
  let n = 600;
  const http = async (method, url, headers, body) => {
    calls.push({ method, url, body });
    const p = new URL(url).pathname;
    if (p === '/rest/api/3/project/OXE' && method === 'GET') return { status: 200, json: { id: '100', key: 'OXE', name: 'Oxe', issueTypes: [{ name: 'Task' }, { name: 'Story' }, ...(options.bug ? [{ name: 'Bug' }] : [])] } };
    if (p === '/rest/api/3/project/OXE/versions') return { status: 200, json: versions };
    if (p === '/rest/api/3/version' && method === 'POST') { versions.push({ id: '11', name: body.name, released: false }); return { status: 201, json: { id: '11' } }; }
    if (p === '/rest/api/3/search/jql') return { status: 200, json: { issues: [] } };
    if (p === '/rest/api/3/issue' && method === 'POST') {
      const names = (body.fields.fixVersions || []).map((v) => v.name);
      if (names.some((v) => !versions.find((x) => x.name === v))) return { status: 400, json: null, text: `{"errors":{"fixVersions":"Version name '${names[0]}' is not valid"}}` };
      n += 1;
      const key = `OXE-${n}`;
      issues.set(key, { key, fields: { ...body.fields, status: { name: 'Backlog' }, fixVersions: body.fields.fixVersions || [] } });
      return { status: 201, json: { key } };
    }
    const m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)$/.exec(p);
    if (m && method === 'GET') return issues.has(m[1]) ? { status: 200, json: issues.get(m[1]) } : { status: 404, json: null, text: 'nf' };
    return { status: 404, json: null, text: `no route ${method} ${p}` };
  };
  return { http, calls, versions, issues };
}

const writes = (j) => j.calls.filter((c) => c.method !== 'GET');

describe('1.23.2 — alm intake --version confere a versão antes do POST', () => {
  it('versão inexistente: falha antes de qualquer escrita, com o comando que resolve', async () => {
    const dir = project();
    const j = jira();
    await assert.rejects(
      op.runtimeAlmAdmin(dir, null, { action: 'intake', type: 'story', summary: 'Uma história nova', version: '1.6.4', ref: 'IN-V1', http: j.http, env: ENV }),
      (err) => {
        assert.equal(err.message, 'versão 1.6.4 não existe no projeto OXE — rode oxe-cc alm version ensure 1.6.4 ou use --ensure-version');
        return true;
      },
    );
    assert.equal(writes(j).length, 0, 'nenhuma escrita');
    assert.ok(!fs.existsSync(path.join(dir, '.oxe', 'program', 'alm-links.ndjson')) || !fs.readFileSync(path.join(dir, '.oxe', 'program', 'alm-links.ndjson'), 'utf8').includes('IN-V1'));
  });

  it('--ensure-version cria a versão e depois o card, com a versão', async () => {
    const dir = project();
    const j = jira();
    const out = await op.runtimeAlmAdmin(dir, null, { action: 'intake', type: 'story', summary: 'Uma história nova', version: '1.6.4', ensureVersion: true, ref: 'IN-V2', http: j.http, env: ENV });
    assert.equal(out.created, true);
    assert.equal(out.version_created, '1.6.4');
    const w = writes(j).map((c) => new URL(c.url).pathname);
    assert.deepEqual(w, ['/rest/api/3/version', '/rest/api/3/issue'], 'a versão antes do card');
    assert.deepEqual(j.issues.get(out.key).fields.fixVersions.map((v) => v.name), ['1.6.4']);
  });

  it('versão que já existe: segue direto, sem criar versão', async () => {
    const dir = project();
    const j = jira();
    const out = await op.runtimeAlmAdmin(dir, null, { action: 'intake', type: 'task', summary: 'Uma tarefa nova', version: '1.6.3', ensureVersion: true, ref: 'IN-V3', http: j.http, env: ENV });
    assert.equal(out.created, true);
    assert.equal(out.version_created, undefined);
    assert.equal(writes(j).filter((c) => /\/version$/.test(c.url)).length, 0);
  });

  it('--dry-run diz que a versão falta (e o que --ensure-version faria), sem gravar', async () => {
    const dir = project();
    const j = jira();
    const dry = await op.runtimeAlmAdmin(dir, null, { action: 'intake', type: 'story', summary: 'Uma história nova', version: '1.6.4', dryRun: true, http: j.http, env: ENV });
    assert.equal(dry.planned.version_exists, false);
    assert.match(dry.planned.version_note, /versão 1\.6\.4 não existe no projeto OXE — rode oxe-cc alm version ensure 1\.6\.4 ou use --ensure-version/);
    const dry2 = await op.runtimeAlmAdmin(dir, null, { action: 'intake', type: 'story', summary: 'Uma história nova', version: '1.6.4', ensureVersion: true, dryRun: true, http: j.http, env: ENV });
    assert.match(dry2.planned.version_note, /--ensure-version a criaria antes do card/);
    assert.equal(writes(j).length, 0);
  });
});

describe('1.23.2 — --type bug num projeto sem tipo Bug', () => {
  it('o resultado diz "criado como Task + rótulo bug" e traz type_fallback', async () => {
    const dir = project();
    const j = jira({ bug: false });
    const out = await op.runtimeAlmAdmin(dir, null, { action: 'intake', type: 'bug', summary: 'A lateral pisca', ref: 'IN-B1', http: j.http, env: ENV });
    assert.equal(out.type, 'Task');
    assert.match(out.type_note, /^projeto OXE sem tipo Bug: criado como Task \+ rótulo bug/);
    assert.deepEqual(out.type_fallback, { requested: 'Bug', used: 'Task', label: 'bug' });
    const dry = await op.runtimeAlmAdmin(dir, null, { action: 'intake', type: 'bug', summary: 'A lateral pisca', ref: 'IN-B2', dryRun: true, http: j.http, env: ENV });
    assert.deepEqual(dry.planned.type_fallback, { requested: 'Bug', used: 'Task', label: 'bug' });
  });

  it('com o tipo Bug no projeto, sem type_fallback', async () => {
    const dir = project();
    const j = jira({ bug: true });
    const out = await op.runtimeAlmAdmin(dir, null, { action: 'intake', type: 'bug', summary: 'A lateral pisca', ref: 'IN-B3', http: j.http, env: ENV });
    assert.equal(out.type, 'Bug');
    assert.equal(out.type_fallback, undefined);
  });
});
