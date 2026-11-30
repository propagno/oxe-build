'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LIB = path.join(__dirname, '..', 'bin', 'lib');
const CLI = path.join(__dirname, '..', 'bin', 'oxe-cc.js');
const op = require(path.join(LIB, 'oxe-operational.cjs'));
const refine = require(path.join(LIB, 'oxe-alm-refine.cjs'));

// oxespace 30/11 (item 2): the intake lint hid errors behind "…", had no skeleton to start from, and refused
// "… . Teste: file › name" for wanting "· Teste:".
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't' };

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1232-ail-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify({ alm: { provider: 'jira', dry_run: false, jira: { site: 'https://example.atlassian.net', project: 'OXE' } } }));
  return dir;
}
function jira() {
  const calls = [];
  let n = 700;
  const http = async (method, url, headers, body) => {
    calls.push({ method, url, body });
    const p = new URL(url).pathname;
    if (p === '/rest/api/3/project/OXE') return { status: 200, json: { key: 'OXE', issueTypes: [{ name: 'Task' }, { name: 'Story' }] } };
    if (p === '/rest/api/3/search/jql') return { status: 200, json: { issues: [] } };
    if (p === '/rest/api/3/issue' && method === 'POST') { n += 1; return { status: 201, json: { key: `OXE-${n}` } }; }
    if (/^\/rest\/api\/3\/issue\/OXE-\d+$/.test(p)) return { status: 200, json: { fields: { status: { name: 'Backlog' }, fixVersions: [], labels: [] } } };
    return { status: 404, json: null, text: `no route ${method} ${p}` };
  };
  return { http, calls };
}

const storyWith = (caLines) => [
  '## História', '', 'Como dev, quero exportar, para analisar.', '',
  '## Critérios de aceite', '', ...caLines, '',
  '## Regras de negócio', '', '- **RN-1** — só o dono exporta', '',
  '## Regras técnicas', '', '- **RT-1** — reaproveita o serviço de relatórios', '',
  '## Fora de escopo', '', '- XLSX', '',
  '## Definição de pronto', '', '- CI verde', '',
].join('\n');

describe('1.23.2 — o lint do intake', () => {
  it('(a) o --apply lista TODOS os erros, por inteiro, sem "…"', async () => {
    const dir = project();
    // a spec missing every required section but one, and with a CA without a test: more than 3 errors
    fs.writeFileSync(path.join(dir, 'card.md'), '## Critérios de aceite\n\n1. **CA-1** — Dado x, quando y, então z\n');
    const j = jira();
    await assert.rejects(op.runtimeAlmAdmin(dir, null, { action: 'intake', type: 'story', summary: 'História incompleta', from: 'card.md', ref: 'IN-L1', http: j.http, env: ENV }), (err) => {
      const lint = refine.lintSpec(fs.readFileSync(path.join(dir, 'card.md'), 'utf8'), 'story');
      assert.ok(lint.errors.length > 3, 'the case has more than 3 errors');
      for (const e of lint.errors) assert.ok(err.message.includes(e), `missing in the message: ${e}`);
      assert.ok(!err.message.includes('…'), 'nothing truncated');
      assert.match(err.message, /--template story/);
      return true;
    });
    assert.equal(j.calls.filter((c) => c.method === 'POST').length, 0);
  });

  it('(c) "Teste:" vale depois de · . — - ; | ou na linha seguinte', () => {
    for (const sep of ['·', '.', '—', '-', ';', '|']) {
      const md = storyWith([`1. **CA-1** — Dado um relatório com 3 linhas, quando exporto, então o CSV tem 3 linhas ${sep} Teste: tests/export.test.cjs › exporta 3 linhas`]);
      const lint = refine.lintSpec(md, 'story');
      assert.equal(lint.ok, true, `sep ${sep}: ${lint.errors.join(' | ')}`);
      assert.equal(lint.criteria[0].test, 'tests/export.test.cjs › exporta 3 linhas', `sep ${sep}`);
      assert.equal(lint.criteria[0].text, 'Dado um relatório com 3 linhas, quando exporto, então o CSV tem 3 linhas', `sep ${sep}`);
    }
    // the period of the reported case, glued to the sentence
    assert.equal(refine.lintSpec(storyWith(['1. **CA-1** — Dado 3 linhas, quando exporto, então o CSV tem 3 linhas. Teste: tests/e.test.cjs › x']), 'story').ok, true);
    const next = storyWith(['1. **CA-1** — Dado 3 linhas, quando exporto, então o CSV tem 3 linhas', '   Teste: tests/e.test.cjs › x']);
    const lint = refine.lintSpec(next, 'story');
    assert.equal(lint.ok, true, lint.errors.join(' | '));
    assert.equal(lint.criteria[0].test, 'tests/e.test.cjs › x');
    // without any test it is still refused
    assert.equal(refine.lintSpec(storyWith(['1. **CA-1** — Dado 3 linhas, quando exporto, então o CSV tem 3 linhas']), 'story').ok, false);
    // a Risco after another separator is read too
    assert.equal(refine.parseCriteria(storyWith(['1. **CA-1** — Dado a, quando b, então 3 c; Teste: t.cjs; Risco: P1']))[0].risk, 'P1');
  });

  it('(c) o --apply aceita o caso relatado ("… . Teste: file › name")', async () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'card.md'), storyWith(['1. **CA-1** — Dado 3 linhas, quando exporto, então o CSV tem 3 linhas . Teste: tests/e.test.cjs › exporta']));
    const out = await op.runtimeAlmAdmin(dir, null, { action: 'intake', type: 'story', summary: 'História exportar', from: 'card.md', ref: 'IN-L2', http: jira().http, env: ENV });
    assert.equal(out.created, true);
  });

  it('(d) --fix-lint normaliza o separador no arquivo (e junta o Teste da linha seguinte)', async () => {
    const dir = project();
    const f = path.join(dir, 'card.md');
    fs.writeFileSync(f, storyWith([
      '1. **CA-1** — Dado 3 linhas, quando exporto, então o CSV tem 3 linhas . Teste: tests/e.test.cjs › a',
      '2. **CA-2** — Dado 0 linhas, quando exporto, então o CSV tem só o cabeçalho',
      '   Teste: tests/e.test.cjs › b',
      '3. **CA-3** — Dado 1 linha, quando exporto, então o CSV tem 1 linha · Teste: tests/e.test.cjs › c',
    ]).replace(/\n/g, '\r\n'));
    const out = await op.runtimeAlmAdmin(dir, null, { action: 'intake', type: 'story', summary: 'História exportar', from: 'card.md', fixLint: true, dryRun: true, http: jira().http, env: ENV });
    assert.equal(out.lint_fixed, 2);
    assert.equal(out.lint.ok, true);
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(text.includes('então o CSV tem 3 linhas · Teste: tests/e.test.cjs › a\r\n'));
    assert.ok(text.includes('então o CSV tem só o cabeçalho · Teste: tests/e.test.cjs › b\r\n3. **CA-3**'));
    assert.ok(!/\r\n {3}Teste:/.test(text));
    assert.ok(!/[^\r]\n/.test(text), 'CRLF kept');
    // a second run changes nothing
    assert.equal(refine.normalizeCriteriaSeparators(text).changed, 0);
  });

  it('(b) intakeTemplate: cada tipo passa no próprio lint e traz as seções obrigatórias', () => {
    for (const kind of ['story', 'bug', 'task', 'epic']) {
      const md = refine.intakeTemplate(kind);
      for (const s of refine.REQUIRED[kind]) assert.match(md, new RegExp(`^## ${s}$`, 'm'), `${kind}: ${s}`);
      const lint = refine.lintSpec(md, kind);
      assert.equal(lint.ok, true, `${kind}: ${lint.errors.join(' | ')}`);
    }
    assert.throws(() => refine.intakeTemplate('spike'), /--template spike/);
  });

  it('(b) oxe-cc alm intake --template bug imprime o esqueleto e não grava nada (nem precisa do ALM)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1232-tpl-'));
    dirs.push(dir);
    const r = spawnSync(process.execPath, [CLI, 'alm', 'intake', '--template', 'bug', '--dir', dir], { encoding: 'utf8', windowsHide: true, env: { ...process.env, NO_COLOR: '1', OXE_PLAIN: '1', OXE_ALM_USER_ENV: '0', JIRA_SITE: '', JIRA_EMAIL: '', JIRA_API_TOKEN: '' } });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^## Passos para reproduzir$/m);
    assert.match(r.stdout, /^## Critérios de correção$/m);
    assert.match(r.stdout, /· Teste: </);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f !== '.oxe'), []);
    const oxe = path.join(dir, '.oxe');
    // only the usage log may exist
    if (fs.existsSync(oxe)) assert.deepEqual(fs.readdirSync(oxe), ['alm']);
  });
});

// oxespace-00, 30/11 (OXE-580): a Task seemed to want "1. **CA-1** - …" while a Story took "- CA-1: …". The criteria
// shapes are the same for every type; only the required sections differ (alm intake --template <type> shows them).
describe('intake lint — o mesmo formato de critério em todos os tipos', () => {
  const refine = require(path.join(LIB, 'oxe-alm-refine.cjs'));
  const shapes = [
    '- CA-1: Dado um README, quando abro, então vejo 3 seções · Teste: tests/readme.test.cjs › seções',
    '1. **CA-1** - Dado um README, quando abro, então vejo 3 seções · Teste: tests/readme.test.cjs › seções',
    '- **CA-1**: Dado um README, quando abro, então vejo 3 seções . Teste: tests/readme.test.cjs › seções',
  ];
  for (const kind of ['story', 'task']) {
    it(`${kind}: os três formatos passam no lint do template preenchido`, () => {
      for (const ca of shapes) {
        const md = refine.intakeTemplate(kind).replace(/^\s*1\. \*\*CA-1\*\*.*$/m, ca).replace(/<[^>\n]+>/g, 'x');
        const errs = refine.lintSpec(md, kind).errors.filter((e) => /critério|Teste/i.test(e));
        assert.deepEqual(errs, [], `${kind} · ${ca}`);
      }
    });
  }
});
