'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const layout = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-layout.cjs'));
const CLI = path.join(__dirname, '..', 'bin', 'oxe-cc.js');
const PKG_WF = path.join(__dirname, '..', 'oxe', 'workflows');

// 1.23.1: every project carried ~1.1 MB of copied framework (workflows, templates, personas, agents, schemas) per
// worktree, and after an upgrade the copies kept the old text until `oxe-cc update`. The package layout reads them
// from the installed package — the same release as the CLI — and keeps only the state in .oxe/.
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const env = { ...process.env, OXE_NO_PROMPT: '1' };
const cli = (dir, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', env });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-pkg-')); dirs.push(d); spawnSync('git', ['init', '-q'], { cwd: d }); return d; };
const slug = (h) => String(h).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[`*_]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

describe('1.23.1 — layout package: o framework vem do pacote, o projeto guarda o estado', () => {
  it('install --layout package não copia workflows, templates, personas, agentes nem schemas, e grava o layout', () => {
    const dir = tmp();
    const r = cli(dir, 'install', '--claude', '--ide-local', '--layout', 'package', '--dir', dir);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    for (const kind of layout.PACKAGE_KINDS) assert.ok(!fs.existsSync(path.join(dir, '.oxe', kind)), `.oxe/${kind} não deveria existir`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.oxe', 'config.json'), 'utf8')).install.repo_layout, 'package');
    assert.equal(path.resolve(layout.resolveOxeAssetDir(dir, 'workflows')), path.resolve(PKG_WF));
    assert.equal(path.resolve(cli(dir, 'workflow', 'path', 'plan').stdout.trim()), path.resolve(PKG_WF, 'plan.md'));
    const doc = cli(dir, 'doctor');
    assert.doesNotMatch(doc.stdout, /Faltam workflows/);
  });

  it('migrate --to package: cópias iguais ao pacote (ou geradas, pelo .oxe-applied.json) saem; edição à mão fica e continua ganhando', () => {
    const dir = tmp();
    assert.equal(cli(dir, 'install', '--claude', '--ide-local', '--local', '--dir', dir).status, 0);
    const wf = path.join(dir, '.oxe', 'workflows');
    fs.appendFileSync(path.join(wf, 'quick.md'), '\n## Regra local do time\n\nsempre rodar o lint\n');
    const dry = cli(dir, 'doctor', '--migrate-layout', '--to', 'package', '--json');
    const plan = JSON.parse(dry.stdout);
    assert.equal(plan.apply, false);
    assert.ok(plan.removed.length > 40, String(plan.removed.length));
    assert.ok(plan.kept.some((k) => k.endsWith('.oxe/workflows/quick.md')));
    assert.ok(fs.existsSync(path.join(wf, 'plan.md')), 'o ensaio não remove nada');
    const out = JSON.parse(cli(dir, 'doctor', '--migrate-layout', '--to', 'package', '--apply', '--json').stdout);
    assert.equal(out.ok, true);
    assert.ok(!fs.existsSync(path.join(wf, 'plan.md')));
    assert.ok(!fs.existsSync(path.join(dir, '.oxe', 'templates')));
    assert.match(fs.readFileSync(path.join(wf, 'quick.md'), 'utf8'), /Regra local do time/);
    assert.equal(path.resolve(cli(dir, 'workflow', 'path', 'quick').stdout.trim()), path.resolve(wf, 'quick.md'), 'a cópia local ganha do pacote');
    assert.equal(path.resolve(cli(dir, 'workflow', 'path', 'plan').stdout.trim()), path.resolve(PKG_WF, 'plan.md'));
    assert.equal(JSON.parse(cli(dir, 'doctor', '--migrate-layout', '--to', 'package', '--json').stdout).removed.length, 0, 'idempotente');
  });

  it('uma sobreposição do time (.oxe/custom/) é materializada sobre o workflow do pacote na migração', () => {
    const dir = tmp();
    assert.equal(cli(dir, 'install', '--claude', '--ide-local', '--local', '--dir', dir).status, 0);
    const heading = fs.readFileSync(path.join(PKG_WF, 'verify.md'), 'utf8').split(/\r?\n/).find((l) => /^##\s+/.test(l));
    assert.ok(heading, 'verify.md tem uma seção ##');
    fs.mkdirSync(path.join(dir, '.oxe', 'custom'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.oxe', 'custom', 'verify.json'), JSON.stringify({ extensions: [{ point: `after:${slug(heading.replace(/^##\s+/, ''))}`, text: 'Regra do time: anexar o relatório de cobertura.' }] }));
    const out = JSON.parse(cli(dir, 'doctor', '--migrate-layout', '--to', 'package', '--apply', '--json').stdout);
    assert.ok((out.overlays_materialized || []).includes('verify.md'), JSON.stringify(out.overlays_materialized));
    assert.match(fs.readFileSync(path.join(dir, '.oxe', 'workflows', 'verify.md'), 'utf8'), /Regra do time: anexar o relatório de cobertura/);
    assert.ok(!fs.existsSync(path.join(dir, '.oxe', 'workflows', 'plan.md')));
  });
});
