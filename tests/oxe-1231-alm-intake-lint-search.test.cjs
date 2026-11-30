'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const op = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-operational.cjs'));

// oxespace-00 QA, 29/11: (1) the intake dry run reported a lint failure and --apply created OXE-565 anyway;
// (3) no read-only search for a duplicate before an intake.
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't' };
function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-ais-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify({ alm: { provider: 'jira', dry_run: false, jira: { site: 'https://example.atlassian.net', project: 'OXE' } } }));
  return dir;
}
function jira() {
  const calls = [];
  let n = 560;
  const http = async (method, url, headers, body) => {
    calls.push({ method, url, body });
    const p = new URL(url).pathname;
    if (p === '/rest/api/3/project/OXE') return { status: 200, json: { key: 'OXE', issueTypes: [{ name: 'Task' }, { name: 'Story' }] } };
    if (p === '/rest/api/3/search/jql') return { status: 200, json: { issues: /labels = "ref-/.test(new URL(url).searchParams.get('jql') || '') ? [] : [{ key: 'OXE-12', fields: { summary: 'A lateral pisca', status: { name: 'Backlog' }, labels: ['bug'], issuetype: { name: 'Task' } } }], isLast: true } };
    if (p === '/rest/api/3/issue' && method === 'POST') { n += 1; return { status: 201, json: { key: `OXE-${n}` } }; }
    if (/^\/rest\/api\/3\/issue\/OXE-\d+$/.test(p)) return { status: 200, json: { key: 'x', fields: { status: { name: 'Backlog' }, fixVersions: [], labels: [] } } };
    return { status: 404, json: null, text: `no route ${method} ${p}` };
  };
  return { http, calls };
}

describe('1.23.1 — alm intake --apply respeita o lint; alm search', () => {
  it('um arquivo de spec que reprova no lint não vira card no --apply; --force-lint cria; texto livre (estudo) segue aceito', async () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'spec.md'), '## Objetivo\n\nO limite é A confirmar.\n\n## Critérios de aceite\n\n- CA1: algo\n');
    const j = jira();
    const base = { action: 'intake', type: 'story', summary: 'História com pendência', from: 'spec.md', http: j.http, env: ENV };
    await assert.rejects(op.runtimeAlmAdmin(dir, null, { ...base, ref: 'IN-1' }), /não passa no lint do refine[\s\S]*--force-lint/);
    assert.equal(j.calls.filter((c) => c.method === 'POST').length, 0, 'nada criado');
    const forced = await op.runtimeAlmAdmin(dir, null, { ...base, ref: 'IN-2', forceLint: true });
    assert.equal(forced.created, true);
    fs.writeFileSync(path.join(dir, 'estudo.md'), '## Objetivo\n\nMedir o boot frio.\n');
    const study = await op.runtimeAlmAdmin(dir, null, { action: 'intake', type: 'task', summary: 'Estudo: boot frio', from: 'estudo.md', ref: 'IN-3', http: j.http, env: ENV });
    assert.equal(study.created, true);
  });

  it('alm search: texto livre vira text ~ no projeto; JQL fica restrita ao projeto; só GET', async () => {
    const dir = project();
    const j = jira();
    const t = await op.runtimeAlm(dir, null, { action: 'search', query: 'lateral pisca', http: j.http, env: ENV });
    assert.equal(t.count, 1);
    assert.equal(t.cards[0].key, 'OXE-12');
    assert.match(t.jql, /^project = "OXE" AND text ~ "lateral pisca" ORDER BY updated DESC$/);
    const q = await op.runtimeAlm(dir, null, { action: 'search', query: 'labels = bug ORDER BY created DESC', http: j.http, env: ENV });
    assert.equal(q.jql, 'project = "OXE" AND (labels = bug) ORDER BY created DESC');
    assert.ok(j.calls.every((c) => c.method === 'GET'));
    await assert.rejects(op.runtimeAlm(dir, null, { action: 'search', query: '', http: j.http, env: ENV }), /uso: oxe-cc alm search/);
  });
});
