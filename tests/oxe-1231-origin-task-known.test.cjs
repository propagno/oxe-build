'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const origin = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-origin.cjs'));

// Code review of 1.23.0: an OXE-Task trailer was accepted by its shape alone (oxe-origin.cjs TASK_RE), so any commit
// could claim a task. Where this checkout has the plans, the task must exist.
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-otk-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.oxe', 'plan'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'plan', 'F1.role.json'), JSON.stringify({ tasks: [{ rid: 'R1' }, { rid: 'R2' }] }));
  fs.writeFileSync(path.join(dir, '.oxe', 'PLAN.json'), JSON.stringify({ phase: 'F2', tasks: [{ id: 'T1' }, { id: 'T2' }, { id: 'T3' }] }));
  return dir;
}
const ocfg = origin.originConfig({});
const commit = (msg) => ({ sha: 'a'.repeat(40), parents: 1, author: { name: 'dev' }, message: `feat: x\n\n${msg}`, files: ['src/a.js'] });

describe('1.23.1 — OXE-Task precisa existir nos planos deste checkout', () => {
  it('catálogo: fase/tarefa do role file e do PLAN.json; fase sem catálogo e Tn solto ausente ficam sem veredito', () => {
    const known = origin.taskCatalog(project());
    assert.equal(known('F1/T2'), true);
    assert.equal(known('F1/T3'), false);
    assert.equal(known('F2/T3'), true);
    assert.equal(known('F7/T1'), null);
    assert.equal(known('T3'), true);
    assert.equal(known('T99'), null);
  });

  it('classify: tarefa inexistente vira violação task_unknown; existente passa; sem catálogo passa marcada como não verificada', () => {
    const known = origin.taskCatalog(project());
    const bad = origin.classify(commit('OXE-Task: F1/T9\nOXE-Run: r1'), ocfg, { taskKnown: known });
    assert.equal(bad.ok, false);
    assert.equal(bad.kind, 'task_unknown');
    assert.match(bad.reason, /F1\/T9 não existe/);
    const good = origin.classify(commit('OXE-Task: F1/T1\nOXE-Run: r1'), ocfg, { taskKnown: known });
    assert.equal(good.ok, true);
    assert.equal(good.unverified, undefined);
    const ci = origin.classify(commit('OXE-Task: F1/T9'), ocfg, {});
    assert.equal(ci.ok, true);
    assert.equal(ci.unverified, true);
    assert.equal(origin.taskCatalog(fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-otk-empty-'))), null);
  });
});
