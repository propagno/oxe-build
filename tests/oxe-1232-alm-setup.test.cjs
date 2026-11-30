'use strict';

// oxespace-9a 30/11: a new, empty repo (install --oxe-only --no-global-cli .) on Jira project OT, board 3, a next-gen
// board with 3 columns (To Do / In Progress / Done). There was no `alm setup`: the only way without an agent was
// hand-editing the alm block of .oxe/config.json. `oxe-cc alm setup` reads the project's statuses and the board's
// columns and proposes alm.states / alm.track; it writes only with --apply.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LIB = path.join(__dirname, '..', 'bin', 'lib');
const CLI = path.join(__dirname, '..', 'bin', 'oxe-cc.js');
const op = require(path.join(LIB, 'oxe-operational.cjs'));
const admin = require(path.join(LIB, 'oxe-alm-admin.cjs'));

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { JIRA_SITE: 'https://x.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 'tok-SECRET-9a' };
const noGh = () => ({ status: 1, stdout: '', stderr: 'no gh' });

function repo(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1232-setup-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  if (config !== undefined) fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  return dir;
}

const NEXT_GEN = [['To Do', 'new'], ['In Progress', 'indeterminate'], ['Done', 'done']];
const OXESPACE = [
  ['Backlog', 'new'], ['Em grooming', 'new'], ['Em refinamento', 'new'], ['Pronto para desenvolvimento', 'new'],
  ['Em desenvolvimento', 'indeterminate'], ['Em revisão', 'indeterminate'], ['Testado', 'indeterminate'], ['Na fila', 'indeterminate'],
  ['Na main', 'done'], ['Em homologação', 'indeterminate'], ['Homologado', 'done'], ['Lançado', 'done'],
];

/** A fake Jira: project `key`, its statuses (one per column) and `boards` [{ id, name, columns }]. */
function jira(key, boards) {
  const calls = [];
  let next = 10000;
  const statuses = [];
  const confs = new Map();
  for (const b of boards) {
    const cols = b.columns.map(([name, cat]) => {
      let s = statuses.find((x) => x.name === name);
      if (!s) { s = { id: String(next += 1), name, statusCategory: { key: cat } }; statuses.push(s); }
      return { name, statuses: [{ id: s.id }] };
    });
    confs.set(String(b.id), { id: b.id, name: b.name, columnConfig: { columns: cols } });
  }
  const http = async (method, url) => {
    calls.push({ method, url });
    if (method !== 'GET') return { status: 405, json: null, text: 'read only' };
    const u = new URL(url);
    const p = u.pathname;
    if (p === '/rest/api/3/myself') return { status: 200, json: { accountType: 'atlassian' } };
    if (p === `/rest/api/3/project/${key}`) return { status: 200, json: { id: '1', key, name: key, issueTypes: [{ name: 'Task' }] } };
    if (p === `/rest/api/3/project/${key}/statuses`) return { status: 200, json: [{ name: 'Task', statuses }] };
    if (p === '/rest/agile/1.0/board' && u.searchParams.get('projectKeyOrId') === key) return { status: 200, json: { values: boards.map((b) => ({ id: b.id, name: b.name, type: b.type || 'simple' })) } };
    const m = /^\/rest\/agile\/1\.0\/board\/(\w+)\/configuration$/.exec(p);
    if (m && confs.has(m[1])) return { status: 200, json: confs.get(m[1]) };
    return { status: 404, json: null, text: `no route ${method} ${p}` };
  };
  return { http, calls };
}

const run = (dir, j, extra = {}) => op.runtimeAlmAdmin(dir, null, { action: 'setup', provider: 'jira', project: 'OT', http: j.http, env: ENV, sleep: async () => {}, ghSpawn: noGh, ...extra });
const readCfg = (dir) => JSON.parse(fs.readFileSync(path.join(dir, '.oxe', 'config.json'), 'utf8'));

describe('alm setup — propõe alm.states pelas colunas reais', () => {
  it('quadro next-gen de 3 colunas: intake, in_progress, integrated; track in_progress; nada gravado sem --apply', async () => {
    const dir = repo({ profile: 'lean' });
    const j = jira('OT', [{ id: 3, name: 'OT board', columns: NEXT_GEN }]);
    const out = await run(dir, j, { board: '3' });
    assert.deepEqual(out.states, { intake: 'To Do', in_progress: 'In Progress', integrated: 'Done' });
    assert.deepEqual(out.track, ['in_progress']);
    assert.deepEqual(out.mappings.map((m) => [m.column, m.stage]), [['To Do', 'intake'], ['In Progress', 'in_progress'], ['Done', 'integrated']]);
    assert.ok(out.mappings.every((m) => m.reason));
    assert.deepEqual(out.unmapped, []);
    assert.equal(out.written, false);
    assert.equal(out.dry_run, true);
    assert.deepEqual(readCfg(dir), { profile: 'lean' });
    assert.ok(j.calls.every((c) => c.method === 'GET'));
    assert.ok(j.calls.some((c) => c.url.endsWith('/rest/api/3/project/OT/statuses')));
    assert.ok(j.calls.some((c) => c.url.endsWith('/rest/agile/1.0/board/3/configuration')));
    assert.deepEqual(out.block, { provider: 'jira', program: out.block.program, jira: { project: 'OT', board: 3 }, ref_label: 'program', require_apply: true, states: out.states, track: ['in_progress'] });
  });

  it('quadro de 12 colunas como o do oxespace: uma etapa por coluna, em ordem', async () => {
    const dir = repo({});
    const j = jira('OT', [{ id: 3, name: 'OT', columns: OXESPACE }]);
    const out = await run(dir, j, { board: '3' });
    assert.deepEqual(out.mappings.map((m) => [m.column, m.stage]), [
      ['Backlog', 'intake'], ['Em grooming', 'grooming'], ['Em refinamento', 'refinement'], ['Pronto para desenvolvimento', 'ready'],
      ['Em desenvolvimento', 'in_progress'], ['Em revisão', 'review'], ['Testado', 'verified'], ['Na fila', 'queued'],
      ['Na main', 'integrated'], ['Em homologação', 'staging'], ['Homologado', 'accepted'], ['Lançado', 'released'],
    ]);
    assert.deepEqual(out.unmapped, []);
    assert.deepEqual(out.track, ['in_progress']);
  });

  it('coluna sem nome reconhecido fica listada como sem etapa, com o motivo', () => {
    const p = admin.proposeStates([
      { name: 'Backlog', status: 'Backlog', category: 'new' },
      { name: 'Bloqueado', status: 'Bloqueado', category: 'new' },
      { name: 'Doing', status: 'Doing', category: 'indeterminate' },
      { name: 'Done', status: 'Done', category: 'done' },
    ]);
    assert.deepEqual(p.states, { intake: 'Backlog', in_progress: 'Doing', integrated: 'Done' });
    assert.deepEqual(p.unmapped.map((u) => u.column), ['Bloqueado']);
    assert.match(p.unmapped[0].reason, /sem etapa reconhecida/);
  });

  it('--apply mescla o bloco no config.json, guarda backup, mantém as outras chaves e roda o doctor', async () => {
    const dir = repo({ profile: 'lean', install: { ide_scope: 'cursor' } });
    const j = jira('OT', [{ id: 3, name: 'OT board', columns: NEXT_GEN }]);
    const out = await run(dir, j, { board: '3', apply: true });
    assert.equal(out.written, true);
    const cfg = readCfg(dir);
    assert.equal(cfg.profile, 'lean');
    assert.deepEqual(cfg.install, { ide_scope: 'cursor' });
    assert.equal(cfg.alm.provider, 'jira');
    assert.deepEqual(cfg.alm.jira, { project: 'OT', board: 3 });
    assert.equal(cfg.alm.require_apply, true);
    assert.deepEqual(cfg.alm.states, { intake: 'To Do', in_progress: 'In Progress', integrated: 'Done' });
    assert.deepEqual(cfg.alm.track, ['in_progress']);
    assert.ok(!fs.readFileSync(path.join(dir, '.oxe', 'config.json'), 'utf8').includes('tok-SECRET-9a'), 'o token nunca vai para o arquivo');
    assert.ok(out.backup && fs.existsSync(path.join(dir, out.backup)));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, out.backup), 'utf8')), { profile: 'lean', install: { ide_scope: 'cursor' } });
    assert.equal(out.doctor.ok, true, JSON.stringify(out.doctor.checks));
    assert.ok(out.doctor.checks.find((c) => c.name === 'colunas' && c.ok));
    assert.equal(out.ok, true);
    assert.ok(j.calls.every((c) => c.method === 'GET'));
  });

  it('--apply com --dry-run continua ensaio', async () => {
    const dir = repo({ profile: 'lean' });
    const out = await run(dir, jira('OT', [{ id: 3, name: 'b', columns: NEXT_GEN }]), { board: '3', apply: true, dryRun: true });
    assert.equal(out.written, false);
    assert.deepEqual(readCfg(dir), { profile: 'lean' });
  });

  it('alm.states existente e diferente: recusa sem --force, mostra a diferença; --force troca e mantém as outras chaves alm', async () => {
    const before = { alm: { provider: 'jira', program: 'oxespace', labels: ['x'], jira: { project: 'OT', email_env: 'MY_EMAIL' }, states: { intake: 'Backlog', in_review: 'Revisão' }, track: ['in_progress', 'review'] } };
    const dir = repo(before);
    const j = jira('OT', [{ id: 3, name: 'b', columns: NEXT_GEN }]);
    const env = { ...ENV, MY_EMAIL: 'me@b.c' };
    const refused = await run(dir, j, { board: '3', apply: true, env });
    assert.equal(refused.refused, true);
    assert.equal(refused.ok, false);
    assert.equal(refused.written, false);
    assert.deepEqual(readCfg(dir), before);
    assert.ok(refused.diff.includes('~ intake: "Backlog" → "To Do"'), refused.diff.join('\n'));
    assert.ok(refused.diff.includes('+ in_progress: "In Progress"'));
    assert.ok(refused.diff.includes('- in_review: "Revisão"'));
    const forced = await run(dir, j, { board: '3', apply: true, force: true, env });
    assert.equal(forced.written, true);
    const cfg = readCfg(dir);
    assert.deepEqual(cfg.alm.states, { intake: 'To Do', in_progress: 'In Progress', integrated: 'Done' });
    assert.deepEqual(cfg.alm.track, ['in_progress']);
    assert.equal(cfg.alm.program, 'oxespace');
    assert.deepEqual(cfg.alm.labels, ['x']);
    assert.deepEqual(cfg.alm.jira, { project: 'OT', email_env: 'MY_EMAIL', board: 3 });
    assert.equal(cfg.alm.require_apply, undefined, 'um bloco existente não ganha require_apply');
  });

  it('vários quadros sem --board: lista e não grava nada; com um só quadro, usa ele', async () => {
    const dir = repo({ profile: 'lean' });
    const several = jira('OT', [{ id: 3, name: 'OT board', columns: NEXT_GEN }, { id: 9, name: 'OT kanban', columns: OXESPACE }]);
    const out = await run(dir, several, { apply: true });
    assert.equal(out.needs_board, true);
    assert.equal(out.ok, false);
    assert.equal(out.written, false);
    assert.deepEqual(out.boards.map((b) => b.id), [3, 9]);
    assert.ok(!several.calls.some((c) => /\/configuration$/.test(c.url)));
    assert.deepEqual(readCfg(dir), { profile: 'lean' });
    const one = await run(dir, jira('OT', [{ id: 3, name: 'OT board', columns: NEXT_GEN }]), {});
    assert.equal(one.board.id, 3);
    assert.equal(one.mappings.length, 3);
  });

  it('--site entra no lugar de JIRA_SITE só nesta execução e o aviso diz para definir a variável', async () => {
    const dir = repo();
    const j = jira('OT', [{ id: 3, name: 'b', columns: NEXT_GEN }]);
    const out = await run(dir, j, { board: '3', site: 'https://other.atlassian.net/', env: { JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't' } });
    assert.ok(j.calls.every((c) => c.url.startsWith('https://other.atlassian.net/rest/')));
    assert.match(out.site_note, /JIRA_SITE=https:\/\/other\.atlassian\.net/);
    assert.equal(fs.existsSync(path.join(dir, '.oxe', 'config.json')), false);
  });

  it('sem credenciais: erro com os nomes das variáveis, nada gravado', async () => {
    const dir = repo({ profile: 'lean' });
    await assert.rejects(run(dir, jira('OT', []), { board: '3', apply: true, env: {} }), /JIRA_API_TOKEN/);
    assert.deepEqual(readCfg(dir), { profile: 'lean' });
  });

  it('o alm doctor usa o quadro gravado em alm.jira.board', async () => {
    const dir = repo({ alm: { provider: 'jira', jira: { project: 'OT', board: 9 }, states: { intake: 'To Do', in_progress: 'In Progress', integrated: 'Done' }, track: ['in_progress'] } });
    const j = jira('OT', [{ id: 3, name: 'OT kanban', columns: OXESPACE }, { id: 9, name: 'OT board', columns: NEXT_GEN }]);
    const out = await op.runtimeAlmAdmin(dir, null, { action: 'doctor', http: j.http, env: ENV, ghSpawn: noGh });
    const cols = out.checks.find((c) => c.name === 'colunas');
    assert.ok(cols && cols.ok, JSON.stringify(out.checks));
    assert.match(cols.detail, /OT board/);
  });
});

describe('alm setup — CLI', () => {
  const cli = (args) => spawnSync(process.execPath, [CLI, 'alm', ...args], { encoding: 'utf8', windowsHide: true, env: { ...process.env, NO_COLOR: '1', OXE_PLAIN: '1', OXE_ALM_USER_ENV: '0', JIRA_SITE: '', JIRA_EMAIL: '', JIRA_API_TOKEN: '' } });

  it('outro provedor: mensagem clara e saída 1', () => {
    const dir = repo({});
    for (const p of ['azure-devops', 'github-issues', 'gitlab-issues']) {
      const r = cli(['setup', '--provider', p, '--project', 'OT', '--dir', dir]);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, new RegExp(`ainda só para jira; para ${p}, use /oxe-alm ou edite alm em \\.oxe/config\\.json \\(ver oxe/templates/CONFIG\\.md\\)`));
    }
    assert.deepEqual(readCfg(dir), {});
  });

  it('alm --help lista setup e alm setup --help mostra o uso', () => {
    const all = cli(['--help']);
    assert.match(all.stdout, /\n\s+setup\s+monta o bloco "alm"/);
    const one = cli(['setup', '--help']);
    assert.match(one.stdout, /oxe-cc alm setup --provider jira --project <CHAVE> \[--board <id>\]/);
  });
});
