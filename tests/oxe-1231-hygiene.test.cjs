'use strict';

// 1.23.1 hygiene items from the OxeSpace backlog of 29/11/2026.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LIB = path.join(__dirname, '..', 'bin', 'lib');
const CLI = path.join(__dirname, '..', 'bin', 'oxe-cc.js');
const alm = require(path.join(LIB, 'oxe-alm.cjs'));
const cliOutput = require(path.join(LIB, 'oxe-cli-output.cjs'));

const MARKER_RE = /[]/;
const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* */ } } });

function almProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-hyg-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify({ alm: { provider: 'jira', program: 'p', jira: { project: 'OXE' }, writer: 'w' } }));
  return dir;
}

// a hermetic CLI run: no real credential, no User-scope read, plain output forced
function runCli(args, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, NO_COLOR: '1', OXE_PLAIN: '1', OXE_ALM_USER_ENV: '0', JIRA_SITE: '', JIRA_EMAIL: '', JIRA_API_TOKEN: '', OXE_ALM_WRITER: '', ...extraEnv },
  });
}

const jiraCfg = () => alm.almConfig({ alm: { provider: 'jira', jira: { project: 'OXE' } } }, { defaultProgram: 'p' });
const basicUser = (headers) => Buffer.from(String(headers.Authorization).replace(/^Basic /, ''), 'base64').toString('utf8');

describe('item 10 — credenciais do Jira lidas na hora da chamada', () => {
  it('um env explícito é usado como veio, mesmo com leitor de usuário', () => {
    const env = { JIRA_API_TOKEN: 'velho' };
    const out = alm.credentialEnv(['JIRA_API_TOKEN'], { env, userEnv: () => 'novo' });
    assert.equal(out, env);
  });

  it('sem env explícito, o valor da variável de usuário vence o do processo', async () => {
    const saved = { s: process.env.JIRA_SITE, e: process.env.JIRA_EMAIL, t: process.env.JIRA_API_TOKEN };
    process.env.JIRA_SITE = 'https://example.atlassian.net';
    process.env.JIRA_EMAIL = 'a@b.c';
    process.env.JIRA_API_TOKEN = 'velho';
    try {
      const userEnv = (n) => (n === 'JIRA_API_TOKEN' ? 'novo' : null);
      let seen = null;
      const http = async (method, url, headers) => { seen = headers; return { status: 200, json: {}, text: '{}' }; };
      const rest = alm.jiraRest(jiraCfg(), { http, userEnv });
      await rest.request('GET', `${rest.site}/rest/api/3/myself`);
      assert.equal(basicUser(seen), 'a@b.c:novo');
      assert.equal(rest.site, 'https://example.atlassian.net');
      // the runtime layers pass process.env itself down: still resolved
      assert.equal(alm.credentialEnv(['JIRA_API_TOKEN'], { env: process.env, userEnv }).JIRA_API_TOKEN, 'novo');
      // the provider resolves the same way
      const prov = alm.provider(jiraCfg(), { http, userEnv });
      assert.equal(prov.name, 'jira');
      // a reader that fails falls back silently to process.env
      const env2 = alm.credentialEnv(['JIRA_API_TOKEN'], { userEnv: () => { throw new Error('reg'); } });
      assert.equal(env2.JIRA_API_TOKEN, 'velho');
      // off Windows without an injected reader, process.env as is
      assert.equal(alm.credentialEnv(['JIRA_API_TOKEN'], { platform: 'linux' }), process.env);
      // OXE_ALM_USER_ENV=0 turns the registry read off (a hermetic child process)
      process.env.OXE_ALM_USER_ENV = '0';
      try { assert.equal(alm.credentialEnv(['JIRA_API_TOKEN'], { platform: 'win32' }), process.env); } finally { delete process.env.OXE_ALM_USER_ENV; }
    } finally {
      for (const [k, v] of [['JIRA_SITE', saved.s], ['JIRA_EMAIL', saved.e], ['JIRA_API_TOKEN', saved.t]]) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  it('o 401 continua a dizer qual variável ficou velha (env explícito)', async () => {
    const env = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 'velho' };
    const http = async () => ({ status: 401, json: null, text: '' });
    const rest = alm.jiraRest(jiraCfg(), { http, env, userEnv: (n) => (n === 'JIRA_API_TOKEN' ? 'novo' : env[n]) });
    await assert.rejects(rest.request('GET', `${env.JIRA_SITE}/rest/api/3/myself`), /JIRA_API_TOKEN neste processo difere/);
  });
});

describe('item 11 — --plain mantém fiel o texto do usuário', () => {
  it('toPlain copia o trecho marcado como veio e ainda troca os glifos do CLI', () => {
    const line = `  ✓ OXE-1 → ${cliOutput.verbatim('├── a → b')} ✓`;
    assert.equal(cliOutput.toPlain(line), '  OK OXE-1 -> ├── a → b OK');
    assert.equal(cliOutput.toPlain('✓'), 'OK');
    // a stray marker never survives
    assert.equal(cliOutput.toPlain(`x${cliOutput.verbatim('y').slice(0, 2)}`), 'xy');
  });

  it('fora do modo plain os marcadores nunca chegam ao terminal', () => {
    const chunks = [];
    const stream = { write: (c) => { chunks.push(String(c)); return true; } };
    const restore = cliOutput.installVerbatimStripper(stream);
    stream.write(`  ✓ ${cliOutput.verbatim('a → b')}\n`);
    restore();
    assert.equal(chunks.join(''), '  ✓ a → b\n');
  });

  it('alm intake --dry-run em modo plain mostra o título como foi escrito', () => {
    const dir = almProject();
    const r = runCli(['alm', 'intake', '--type', 'task', '--summary', 'Árvore ├── a → b', '--dry-run', '--dir', dir]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /criaria Task "Árvore ├── a → b"/);
    assert.ok(!MARKER_RE.test(r.stdout), "no marker in the output");
  });
});

describe('item 12 — alm intake termina com a chave sozinha', () => {
  const FAKE = { JIRA_SITE: 'https://example.invalid', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 'fake', OXE_ALM_WRITER: 'w' };
  const seeded = () => {
    const dir = almProject();
    // the ledger already knows the ref: intake reuses the card without any network call
    alm.addLink(path.join(dir, '.oxe', 'program'), { ref: 'HML-9', key: 'OXE-565', kind: 'task', provider: 'jira', intake: true });
    return dir;
  };

  it('a última linha do stdout é a chave, para tail -1', () => {
    const r = runCli(['alm', 'intake', '--type', 'task', '--summary', 'Card já criado', '--ref', 'HML-9', '--apply', '--dir', seeded()], FAKE);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const lines = r.stdout.trimEnd().split(/\r?\n/);
    assert.equal(lines[lines.length - 1], 'OXE-565');
    assert.match(r.stdout, /HML-9 já existe: OXE-565/);
  });

  it('--json traz a chave no topo', () => {
    const r = runCli(['alm', 'intake', '--type', 'task', '--summary', 'Card já criado', '--ref', 'HML-9', '--apply', '--json', '--dir', seeded()], FAKE);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.key, 'OXE-565');
    assert.equal(out.reused, true);
  });
});

describe('item 15 — alm intake --type task: lint que diz como corrigir e esqueleto com exemplo', () => {
  const refine = require(path.join(LIB, 'oxe-alm-refine.cjs'));
  const taskSpec = (extra = '') => [
    '## Objetivo', '', 'Exportar o relatório em CSV.', '',
    '## Critérios de aceite', '', '1. **CA-1** — Dado um relatório com 3 linhas, quando exporto, então o CSV tem 3 linhas · Teste: tests/x.test.cjs', '',
    '## Regras técnicas', '', '- **RT-1** — formato do separador: A confirmar', '',
    '## Fora de escopo', '', '- XLSX', '',
    '## Definição de pronto', '', '- CI verde', '',
    extra,
  ].join('\n');

  it('"A confirmar" sem a seção de perguntas: a mensagem diz como corrigir', () => {
    const lint = refine.lintSpec(taskSpec(), 'task');
    assert.equal(lint.ok, false);
    const msg = lint.errors.find((e) => /A confirmar/.test(e));
    assert.match(msg, /crie a seção "## Perguntas em aberto"/);
    assert.match(msg, /ou tire a marca "A confirmar"/);
    // with the section and the question, it passes
    assert.equal(refine.lintSpec(taskSpec('## Perguntas em aberto\n\n- Vírgula ou ponto e vírgula?\n'), 'task').ok, true);
  });

  it('o esqueleto de task traz uma linha de exemplo por seção obrigatória, e o lint a ignora', () => {
    const skel = refine.skeleton({ key: 'IN-1', url: '', kind: 'task', type: 'task', status: null, summary: 'Exportar relatório', description: '', description_hash: '', labels: [], parent: null, links: [], comments: [], fix_versions: [], dev: null, code_refs: [], code_refs_found: [], design_refs: [], collected_at: '2026-11-29T00:00:00.000Z' });
    const body = refine.descriptionBody(skel);
    const sections = body.split(/^## /m).slice(1);
    for (const s of refine.REQUIRED.task) {
      const sec = sections.find((x) => x.startsWith(`${s}\n`));
      assert.ok(sec, `section ${s}`);
      assert.match(sec, /^_Exemplo: .+_$/m, `example in ${s}`);
    }
    // the examples are not content: an untouched skeleton still fails (Fora de escopo empty, CA without a test)
    const lint = refine.lintSpec(body, 'task');
    assert.equal(lint.ok, false);
    assert.ok(lint.errors.some((e) => /Fora de escopo sem nenhum item/.test(e)));
    assert.equal(lint.criteria.length, 1, 'the example CA is not parsed as a criterion');
  });
});
