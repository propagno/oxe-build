'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const op = require('../bin/lib/oxe-operational.cjs');
const guard = require('../bin/lib/oxe-guard.cjs');
const testCr = require('../bin/lib/oxe-test-cr.cjs');
const { runCr } = require('../bin/lib/commands/cr-decision-commands.cjs');

// 1.23.1 (OxeSpace 29/11, release v1.6.3): the PO / tech lead approved changes to FROZEN acceptance tests by hand
// (CR-OXE-527, CR-S1, CR-T1). `oxe-cc cr open|approve` makes that CR an artifact the frozen-test check honors.

const dirs = [];
after(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* temp */ } } });
const GUARD = path.join(__dirname, '..', 'bin', 'lib', 'oxe-guard.cjs');
const ENV = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't' };
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
const write = (dir, rel, content) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
};
const FROZEN = 'tests/acceptance/a2-sum.test.js';
const FROZEN_BODY = [
  '#!/usr/bin/env node',
  "const assert = require('node:assert/strict');",
  "const { sum } = require('../../src/feat.js');",
  'assert.equal(sum(2, 3), 5);',
  '',
].join('\n');

/** A real temp repo with a frozen acceptance test (as tests/oxe-1212-commit-task-cli.test.cjs). */
function makeProject(extraConfig = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-cr-'));
  dirs.push(dir);
  write(dir, '.gitignore', '.oxe/\n');
  write(dir, '.oxe/STATE.md', '# S\n');
  write(dir, '.oxe/PLAN.md', '# PLAN\n');
  write(dir, '.oxe/SPEC.md', '# SPEC\n\n## Critérios de aceite\n\n| ID | Critério | Como verificar |\n|---|---|---|\n| A1 | a | t |\n| A2 | b | t |\n');
  write(dir, '.oxe/ROADMAP.md', '# R\n\n## Fase 1 — Base\n\n**Critérios de aceite:** A1\n\n## Fase 2 — Core\n\n**Depende de:** nenhuma\n**Critérios de aceite:** A2\n');
  write(dir, '.oxe/config.json', { external_dependency_check: false, checkpoint_commits: true, ...extraConfig });
  write(dir, 'src/feat.js', 'module.exports = { sum: (a, b) => 0 };\n');
  write(dir, FROZEN, FROZEN_BODY);
  write(dir, '.oxe/PLAN.json', {
    schema_version: 1,
    phase: 'F2',
    acceptance_tests: [{ criterion: 'A2', files: [FROZEN], command: `node ${FROZEN}`, proves: ['sum works'] }],
    tasks: [{ id: 'T1', title: 'Implementar soma real', wave: 1, phase: 'F2', files: ['src/feat.js'], acceptance: ['A2'], verify: { commands: [`node ${FROZEN}`] } }],
  });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  op.runtimeProgramInit(dir, null, {});
  op.runtimeProgramStart(dir, null, 'F2');
  return dir;
}

const programDir = (dir) => op.resolveRuntimeArtifactPaths(dir, null).programDir || path.join(dir, '.oxe', 'program');
const stamps = (text) => text.split(/\r?\n/).filter((l) => /OXE-CR:/.test(l));

describe('1.23.1 — oxe-cc cr: CR de teste congelado como artefato', () => {
  it('open grava o CR pendente; approve registra quem/quando e carimba o cabeçalho depois do shebang', async () => {
    const dir = makeProject();
    const opened = await runCr(dir, { sub: 'open', ref: 'OXE-561', tests: [FROZEN], assertions: ['sum soma dois números', 'L4'], reason: 'o CA-2 mudou: soma aceita negativos' }, { oxeOperational: op });
    assert.equal(opened.cr.id, 'CR-OXE-561');
    assert.equal(opened.cr.card, 'OXE-561');
    assert.equal(opened.cr.status, 'pending');
    const pending = await runCr(dir, { sub: 'list', pending: true }, { oxeOperational: op });
    assert.deepEqual(pending.crs.map((c) => c.id), ['CR-OXE-561']);
    const raw = fs.readFileSync(path.join(programDir(dir), 'changes.ndjson'), 'utf8');
    assert.match(raw, /"kind":"acceptance_cr"/);

    const out = await runCr(dir, { sub: 'approve', ref: 'CR-OXE-561', by: 'po', note: 'ok do PO na daily' }, { oxeOperational: op });
    assert.equal(out.cr.status, 'approved');
    assert.equal(out.cr.approved_by, 'po');
    assert.equal(out.alm.planned.key, 'OXE-561', 'sem --apply o comentário no card é só simulação');
    assert.match(out.alm.planned.comment, /^CR de teste aprovado: CR-OXE-561/);
    const text = fs.readFileSync(path.join(dir, FROZEN), 'utf8');
    const lines = text.split('\n');
    assert.equal(lines[0], '#!/usr/bin/env node', 'o shebang continua na primeira linha');
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(lines[1], `// OXE-CR: CR-OXE-561 · aprovado por po em ${today} · OXE-561 · escopo: sum soma dois números; L4`);
    assert.equal((await runCr(dir, { sub: 'list', pending: true }, { oxeOperational: op })).crs.length, 0);
    assert.equal((await runCr(dir, { sub: 'show', ref: 'cr-oxe-561' }, { oxeOperational: op })).cr.approval_note, 'ok do PO na daily');
  });

  it('re-aprovar é idempotente: o carimbo é substituído, nunca repetido; a sintaxe segue o arquivo (# em .py)', async () => {
    const dir = makeProject();
    write(dir, 'tests/acceptance/perf.py', 'def test_perf():\n    assert True\n');
    await runCr(dir, { sub: 'open', ref: 'CR-S1', tests: [FROZEN, 'tests/acceptance/perf.py'], reason: 'meta de memória renegociada com o TL' }, { oxeOperational: op });
    await runCr(dir, { sub: 'approve', ref: 'CR-S1', by: 'tl' }, { oxeOperational: op });
    const first = fs.readFileSync(path.join(dir, FROZEN), 'utf8');
    const again = await runCr(dir, { sub: 'approve', ref: 'CR-S1', by: 'tl' }, { oxeOperational: op });
    assert.equal(fs.readFileSync(path.join(dir, FROZEN), 'utf8'), first, 'mesmo conteúdo na segunda aprovação');
    assert.deepEqual(again.stamped.map((s) => s.changed), [false, false]);
    assert.equal(stamps(first).length, 1);
    await runCr(dir, { sub: 'approve', ref: 'CR-S1', by: 'po' }, { oxeOperational: op });
    const third = fs.readFileSync(path.join(dir, FROZEN), 'utf8');
    assert.equal(stamps(third).length, 1, 'outro aprovador troca o carimbo no lugar');
    assert.match(stamps(third)[0], /aprovado por po/);
    const py = fs.readFileSync(path.join(dir, 'tests/acceptance/perf.py'), 'utf8');
    assert.match(py.split('\n')[0], /^# OXE-CR: CR-S1 · aprovado por po em \d{4}-\d{2}-\d{2} · sem card · escopo: arquivo inteiro$/);
    assert.equal(testCr.find(programDir(dir), 'CR-S1').approvals.length, 3);
    await assert.rejects(runCr(dir, { sub: 'approve', ref: 'CR-S1', by: 'agente' }, { oxeOperational: op }), /--by po \| tl/);
    await assert.rejects(runCr(dir, { sub: 'open', ref: 'CR-S1', tests: [FROZEN], reason: 'de novo o mesmo id' }, { oxeOperational: op }), /já existe/);
  });

  it('com --apply e card, o comentário curto vai ao card pelo alm comment (http injetado)', async () => {
    const dir = makeProject({ alm: { provider: 'jira', dry_run: false, jira: { site: 'https://example.atlassian.net', project: 'OXE' } } });
    const calls = [];
    const http = async (method, url, headers, body) => { calls.push({ method, url, body }); return { status: 201, json: { id: '1' } }; };
    await runCr(dir, { sub: 'open', ref: 'OXE-527', tests: [FROZEN], reason: 'teste congelado contradiz a decisão D-3' }, { oxeOperational: op });
    const out = await runCr(dir, { sub: 'approve', ref: 'CR-OXE-527', by: 'tl', apply: true }, { oxeOperational: op, http, env: ENV });
    assert.equal(out.alm.commented, true);
    const post = calls.find((c) => c.method === 'POST' && /\/issue\/OXE-527\/comment$/.test(c.url));
    assert.ok(post, 'POST do comentário no card');
    assert.match(JSON.stringify(post.body), /CR de teste aprovado: CR-OXE-527/);
  });

  it('o hook bloqueia o agente em oxe-cc cr approve (e deixa open/list)', () => {
    for (const cmd of ['oxe-cc cr approve CR-S1 --by po', 'npx oxe-cc@1.23.1 cr approve CR-T1 --by tl --apply']) {
      const d = guard.humanOnly(cmd);
      assert.equal(d.block, true, cmd);
      assert.equal(d.rule, 'human_only:test_cr_approve');
    }
    for (const cmd of ['oxe-cc cr open OXE-1 --test a.test.js --reason "motivo longo"', 'oxe-cc cr list --pending', 'oxe-cc cr show CR-S1']) assert.equal(guard.humanOnly(cmd).block, false, cmd);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-cr-g-'));
    dirs.push(dir);
    const r = spawnSync(process.execPath, [GUARD, '--human-only', '--project', dir], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'oxe-cc cr approve CR-S1 --by po' }, cwd: dir }), encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /teste congelado/);
  });

  it('teste congelado editado sob CR aprovado passa na checagem de adulteração (commit-task); sem CR, continua acceptance_tampered', async () => {
    // without a CR: the edit is tampering
    const bare = makeProject();
    write(bare, 'src/feat.js', 'module.exports = { sum: (a, b) => a + b };\n');
    write(bare, FROZEN, `${FROZEN_BODY}assert.equal(sum(-1, 1), 0);\n`);
    assert.throws(() => op.runtimeCommitTask(bare, null, { task: 'T1', by: 'agent' }), /acceptance_tampered/);

    // a CR only opened (not approved) does not cover the edit
    const dir = makeProject();
    await runCr(dir, { sub: 'open', ref: 'CR-T1', tests: [FROZEN], assertions: ['L4-L5'], reason: 'soma de negativos entra no CA-2' }, { oxeOperational: op });
    write(dir, 'src/feat.js', 'module.exports = { sum: (a, b) => a + b };\n');
    write(dir, FROZEN, `${FROZEN_BODY}assert.equal(sum(-1, 1), 0);\n`);
    assert.throws(() => op.runtimeCommitTask(dir, null, { task: 'T1', by: 'agent' }), /acceptance_tampered/);

    // approved: the person stamps it, the agent's edit (plus the stamp) is recorded as plan amend-test and accepted
    await runCr(dir, { sub: 'approve', ref: 'CR-T1', by: 'tl' }, { oxeOperational: op });
    const out = op.runtimeCommitTask(dir, null, { task: 'T1', by: 'agent' });
    assert.ok(out && out.commit, 'commit-task commitou T1');
    const plan = JSON.parse(fs.readFileSync(path.join(dir, '.oxe', 'PLAN.json'), 'utf8'));
    const entry = plan.acceptance_tests[0];
    assert.ok(Array.isArray(entry.amended) && entry.amended.some((a) => a.reason === 'CR-T1' && a.by === 'tl'), 'registrado pelo mesmo caminho do plan amend-test');
    const events = op.readEvents(dir, null);
    assert.ok(events.some((e) => e.type === 'FrozenTestAmended' && e.payload && e.payload.reason === 'CR-T1'));
    assert.ok(!events.some((e) => e.type === 'ScopeViolation' && e.payload && e.payload.reason === 'acceptance_tampered' && e.payload.file === FROZEN && Date.parse(e.timestamp || e.at || 0) > Date.parse(testCr.find(programDir(dir), 'CR-T1').approved_at)), 'nenhum acceptance_tampered depois da aprovação');
    assert.equal(testCr.find(programDir(dir), 'CR-T1').applied.length, 1);

    // once the CR's content is committed, a NEW edit is tampering again
    git(dir, 'add', FROZEN);
    git(dir, 'commit', '-qm', 'CR-T1: teste emendado');
    write(dir, 'src/feat.js', 'module.exports = { sum: (a, b) => b + a };\n');
    write(dir, FROZEN, `${fs.readFileSync(path.join(dir, FROZEN), 'utf8')}assert.equal(1, 1);\n`);
    assert.throws(() => op.runtimeCommitTask(dir, null, { task: 'T1', by: 'agent', force: true }), /acceptance_tampered/);
  });
});
