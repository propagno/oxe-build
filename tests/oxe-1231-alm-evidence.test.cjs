'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const op = require('../bin/lib/oxe-operational.cjs');
const ev = require('../bin/lib/oxe-alm-evidence.cjs');
const refine = require('../bin/lib/oxe-alm-refine.cjs');

// 1.23.1 (OxeSpace 29/11, release v1.6.3): the lanes attached before/after performance tables to the cards by hand.
// `oxe-cc alm evidence <KEY> --file …` keeps one "Evidência de desempenho (OXE)" section per card, replaced in place.

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't' };
function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-ev-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify({ alm: { provider: 'jira', dry_run: false, jira: { site: 'https://example.atlassian.net', project: 'OXE' } } }));
  return dir;
}
/** A fake Jira with a comment store per issue (GET list, POST, PUT). */
function jira() {
  const calls = [];
  const comments = new Map();
  let n = 100;
  const http = async (method, url, headers, body) => {
    calls.push({ method, url, body });
    const p = new URL(url).pathname;
    let m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/comment$/.exec(p);
    if (m && method === 'GET') return { status: 200, json: { comments: comments.get(m[1]) || [] } };
    if (m && method === 'POST') { n += 1; const c = { id: String(n), body: body.body }; comments.set(m[1], [...(comments.get(m[1]) || []), c]); return { status: 201, json: c }; }
    m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/comment\/(\d+)$/.exec(p);
    if (m && method === 'PUT') { const list = comments.get(m[1]) || []; const c = list.find((x) => x.id === m[2]); c.body = body.body; return { status: 200, json: c }; }
    return { status: 404, json: null, text: `no route ${method} ${p}` };
  };
  return { http, calls, comments };
}
const write = (dir, name, content) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content), 'utf8'); return f; };

describe('1.23.1 — oxe-cc alm evidence', () => {
  it('json vira tabela Markdown com Antes/Depois/Δ e as execuções como links', () => {
    const md = ev.renderReport('perf.json', JSON.stringify({
      rows: [{ metric: 'cold start (ms)', before: 1200, after: 900 }, { metric: 'RSS (MB)', antes: '310 MB', depois: '280 MB' }],
      runs: ['https://github.com/o/r/actions/runs/42', { id: 'run-7', url: 'https://ci.example/run/7' }, 'local-3'],
    }));
    const lines = md.split('\n');
    assert.equal(lines[0], '| metric | Antes | Depois | Δ |');
    assert.equal(lines[2], '| cold start (ms) | 1200 | 900 | -25.0% |');
    assert.match(md, /\| RSS \(MB\) \| 310 MB \| 280 MB \| -9\.7% \|/);
    assert.match(md, /- \[https:\/\/github\.com\/o\/r\/actions\/runs\/42\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/42\)/);
    assert.match(md, /- \[run-7\]\(https:\/\/ci\.example\/run\/7\)/);
    assert.match(md, /- local-3$/m);
    assert.equal(ev.renderReport('rows.json', '[{"cenário":"A","p95":"12ms"}]'), '| cenário | p95 |\n|---|---|\n| A | 12ms |');
    assert.throws(() => ev.renderReport('x.json', '{"a":1}'), /rows/);
  });

  it('md vai como está; sem --apply é simulação e o Jira não recebe escrita', async () => {
    const dir = project();
    const j = jira();
    const file = write(dir, 'perf.md', '| cenário | antes | depois |\n|---|---|---|\n| boot | 2s | 1s |\n');
    const dry = await op.runtimeAlm(dir, null, { action: 'evidence', ref: 'OXE-561', file, http: j.http, env: ENV });
    assert.equal(dry.dry_run, true);
    assert.ok(dry.text.startsWith('Evidência de desempenho (OXE)'));
    assert.match(dry.text, /\| boot \| 2s \| 1s \|/);
    assert.equal(j.calls.length, 0);

    const out = await op.runtimeAlm(dir, null, { action: 'evidence', ref: 'OXE-561', file, apply: true, http: j.http, env: ENV });
    assert.equal(out.created, true);
    assert.equal(j.comments.get('OXE-561').length, 1);
    assert.ok(refine.adfToText(j.comments.get('OXE-561')[0].body).trim().startsWith('Evidência de desempenho (OXE)'));
  });

  it('uma segunda publicação substitui a seção (PUT, sem comentário novo); --title faz subseções mescladas por título', async () => {
    const dir = project();
    const j = jira();
    const a = write(dir, 'a.json', [{ metric: 'boot', before: 10, after: 8 }]);
    const b = write(dir, 'b.json', { rows: [{ metric: 'RSS', before: 300, after: 250 }], runs: ['https://ci.example/9'] });
    const c = write(dir, 'c.json', [{ metric: 'RSS', before: 300, after: 240 }]);
    await op.runtimeAlm(dir, null, { action: 'evidence', ref: 'OXE-527', file: a, title: 'Boot', apply: true, http: j.http, env: ENV });
    const second = await op.runtimeAlm(dir, null, { action: 'evidence', ref: 'OXE-527', file: b, title: 'Memória', apply: true, http: j.http, env: ENV });
    assert.equal(second.replaced, true);
    assert.equal(second.sections, 2);
    const third = await op.runtimeAlm(dir, null, { action: 'evidence', ref: 'OXE-527', file: c, title: 'Memória', apply: true, http: j.http, env: ENV });
    assert.equal(third.replaced, true);
    assert.equal(third.sections, 2, 'mesmo título substitui a subseção');
    const list = j.comments.get('OXE-527');
    assert.equal(list.length, 1, 'um único comentário no card');
    assert.equal(j.calls.filter((x) => x.method === 'POST').length, 1);
    assert.equal(j.calls.filter((x) => x.method === 'PUT').length, 2);
    const text = refine.adfToText(list[0].body);
    assert.match(text, /### Boot/);
    assert.match(text, /### Memória/);
    assert.match(text, /RSS — 300 — 240 — -20\.0%/, 'a tabela nova da Memória');
    assert.doesNotMatch(text, /RSS — 300 — 250/, 'a antiga foi substituída');
    assert.match(third.text, /\| boot \| 10 \| 8 \| -20\.0% \|/, 'a subseção Boot continua');
  });

  it('transporte MCP: vai para a fila com upsert_marker', async () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify({ alm: { provider: 'jira', transport: 'mcp', dry_run: false, jira: { site: 'https://example.atlassian.net', project: 'OXE' } } }));
    const f = write(dir, 'p.md', 'boot 2s → 1s');
    const out = await op.runtimeAlm(dir, null, { action: 'evidence', ref: 'OXE-5', file: f, apply: true, env: ENV });
    assert.equal(out.queued, true);
    const ops = op.runtimeAlm ? (await op.runtimeAlm(dir, null, { action: 'queue' })).ops : [];
    assert.ok(ops.some((o) => o.op === 'comment' && o.upsert_marker === 'Evidência de desempenho (OXE)' && o.key === 'OXE-5'));
  });
});
