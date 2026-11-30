'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const op = require('../bin/lib/oxe-operational.cjs');
const guard = require('../bin/lib/oxe-guard.cjs');
const decisions = require('../bin/lib/oxe-decisions.cjs');
const { runDecisionNote } = require('../bin/lib/commands/cr-decision-commands.cjs');

// 1.23.1 (OxeSpace 29/11, release v1.6.3): ~10 decisions of the PO / TL (scope, memory trade-off, a security fix,
// PR batching) were typed into the cards by hand. `oxe-cc decision "<texto>" --by po|tl --card <KEY>` records them.

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const CLI = path.join(__dirname, '..', 'bin', 'oxe-cc.js');
const ENV = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't' };
function project(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-dec-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify({ alm: { provider: 'jira', dry_run: false, jira: { site: 'https://example.atlassian.net', project: 'OXE' } }, ...config }));
  return dir;
}
const programDir = (dir) => op.resolveRuntimeArtifactPaths(dir, null).programDir || path.join(dir, '.oxe', 'program');

describe('1.23.1 — oxe-cc decision "<texto>" no card', () => {
  it('registra no ledger com autor e card e, com --apply, comenta o Markdown estruturado no card', async () => {
    const dir = project({ adr: false });
    const calls = [];
    const http = async (method, url, headers, body) => { calls.push({ method, url, body }); return { status: 201, json: { id: '9' } }; };
    const out = await runDecisionNote(dir, { text: 'Lotes de PR por lane, no máximo 3 por vez. Revisão fica com o TL.', by: 'tl', card: 'oxe-561', apply: true }, { oxeOperational: op, http, env: ENV });
    const d = decisions.list(programDir(dir)).find((x) => x.id === out.decision.id);
    assert.equal(d.by, 'tl');
    assert.equal(d.card, 'OXE-561');
    assert.equal(d.title, 'Lotes de PR por lane, no máximo 3 por vez.');
    assert.equal(d.status, 'active');
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(out.comment, `**Decisão (TL)**\nLotes de PR por lane, no máximo 3 por vez. Revisão fica com o TL.\n— TL, ${today} · ${d.id}`);
    const post = calls.find((c) => c.method === 'POST' && /\/issue\/OXE-561\/comment$/.test(c.url));
    assert.ok(post, 'POST no card');
    const adf = post.body.body;
    assert.equal(adf.type, 'doc');
    assert.deepEqual(adf.content[0].content[0], { type: 'text', text: 'Decisão (TL)', marks: [{ type: 'strong' }] }, 'Markdown → ADF (negrito)');
    assert.match(JSON.stringify(adf), new RegExp(`— TL, ${today} · ${d.id}`));
  });

  it('sem --apply nada vai ao Jira (simulação); sem --by po|tl é recusado', async () => {
    const dir = project({ adr: false });
    const http = async () => { throw new Error('não deveria chamar o Jira'); };
    const out = await runDecisionNote(dir, { text: 'Escopo do 1.6.3 sem o modo offline', by: 'po', card: 'OXE-527' }, { oxeOperational: op, http, env: ENV });
    assert.equal(out.alm.planned.key, 'OXE-527');
    assert.match(out.alm.planned.comment, /^\*\*Decisão \(PO\)\*\*/);
    await assert.rejects(runDecisionNote(dir, { text: 'algo decidido', by: 'agente', card: 'OXE-1' }, { oxeOperational: op }), /--by po \| tl/);
  });

  it('--adr escreve o ADR pelo oxe-adr (mesmo com adr: false no config)', async () => {
    const dir = project({ adr: false });
    const out = await runDecisionNote(dir, { text: 'Correção de segurança por allowlist no preload', by: 'tl', card: 'OXE-600', adr: true }, { oxeOperational: op });
    assert.ok(out.adr && out.adr.file, 'arquivo do ADR');
    const md = fs.readFileSync(path.join(dir, out.adr.file), 'utf8');
    assert.match(md, new RegExp(`# ${out.decision.id} — Correção de segurança por allowlist no preload`));
    assert.match(md, /\*\*Card:\*\* OXE-600/);
    assert.match(md, /\*\*Por:\*\* tl/);
  });

  it('o hook bloqueia o agente na forma com --by po|tl; decision add --proposed e as subcomandos seguem livres', () => {
    for (const cmd of ['oxe-cc decision "Escopo sem offline" --by po --card OXE-1', "oxe-cc decision 'trade-off de memória' --card OXE-2 --by tl --apply", 'oxe-cc decision "x" --by=po']) {
      const d = guard.humanOnly(cmd);
      assert.equal(d.block, true, cmd);
      assert.equal(d.rule, 'human_only:decision_by_person');
    }
    for (const cmd of ['oxe-cc decision add --title "Usar fila" --proposed', 'oxe-cc decision list', 'oxe-cc decision status D-1 retired --reason "não vale mais"', 'oxe-cc decision "proposta sem dono" --card OXE-3']) {
      assert.equal(guard.humanOnly(cmd).block, false, cmd);
    }
  });

  it('a CLI aceita a forma nua e mantém decision add/list', () => {
    const dir = project({ adr: false });
    const env = { ...process.env, OXE_NO_PROMPT: '1' };
    const r = spawnSync(process.execPath, [CLI, 'decision', 'Memória: cache de 64 MB, não 256', '--by', 'po', '--card', 'OXE-9', '--dir', dir, '--json'], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision.card, 'OXE-9');
    assert.equal(out.alm.planned.key, 'OXE-9');
    const l = spawnSync(process.execPath, [CLI, 'decision', 'list', '--dir', dir, '--json'], { encoding: 'utf8', env });
    assert.equal(l.status, 0, l.stderr);
    assert.equal(JSON.parse(l.stdout).decisions.length, 1);
  });
});
