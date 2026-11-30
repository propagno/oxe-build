'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const compact = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-gc-compact.cjs'));
const gc = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-gc.cjs'));
const { EvidenceStore } = require(path.join(__dirname, '..', 'lib', 'runtime', 'evidence', 'evidence-store.js'));

// Bench 29/11/2026: four phases left 1,741 files (4.6 MB) in .oxe/ — one evidence file per check output, run JSONs
// with every output twice, a 720 KB verify-full.json. gc compacts closed phases' runs without losing evidence.
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const write = (dir, rel, content) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), content); };

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-gcc-'));
  dirs.push(dir);
  write(dir, '.oxe/program/PROGRAM.json', JSON.stringify({ phases: [{ id: 'F1', status: 'closed', run_id: 'r-closed' }, { id: 'F2', status: 'active', run_id: 'r-open' }] }));
  write(dir, '.oxe/ACTIVE-RUN.json', JSON.stringify({ run_id: 'r-open' }));
  for (const run of ['r-closed', 'r-open']) {
    const att = `.oxe/evidence/runs/${run}/run/attempt-1`;
    const index = [];
    for (let i = 1; i <= 30; i += 1) {
      const name = i === 1 ? 'stdout.txt' : `stdout-${i}.txt`;
      write(dir, `${att}/${name}`, i % 2 ? `saída igual ${'x'.repeat(200)}` : `saída ${i} ${'y'.repeat(200)}`);
      index.push({ evidence_id: `ev-${run}-run-a1-stdout-${i}`, attempt_id: 'run-a1', type: 'stdout', path: path.join(att, name), checksum: 'x', created_at: '2026-11-29T00:00:00.000Z' });
    }
    write(dir, `${att}/index.json`, JSON.stringify(index, null, 2));
    const checks = Array.from({ length: 30 }, (_, i) => ({ check_id: `c${i}`, status: 'pass', stdout: 'z'.repeat(5000), stderr: '' }));
    write(dir, `.oxe/runs/${run}.json`, JSON.stringify({ run_id: run, verification_check_results: checks, verification_results: checks.map((c) => ({ check_id: c.check_id, status: 'pass', summary: c.stdout })) }, null, 2));
    write(dir, `.oxe/runs/${run}/verify-full.json`, JSON.stringify({ big: 'w'.repeat(50000) }));
  }
  return dir;
}
const count = (d) => { let n = 0; const w = (p) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { if (e.isDirectory()) w(path.join(p, e.name)); else n += 1; } }; w(d); return n; };

describe('1.23.1 — gc compacta os runs de fases fechadas sem perder evidência', () => {
  it('simulação não muda nada e diz quanto sai; só o run de fase fechada entra', () => {
    const dir = project();
    const before = count(path.join(dir, '.oxe'));
    const r = compact.compactClosedRuns(dir, { apply: false });
    assert.deepEqual(r.runs, ['r-closed']);
    assert.ok(r.saved_bytes > 0 && r.removed_files >= 30, JSON.stringify({ saved: r.saved_bytes, removed: r.removed_files }));
    assert.equal(count(path.join(dir, '.oxe')), before);
  });

  it('aplicado: um evidence.ndjson por tentativa, conteúdo igual guardado uma vez, cada registro ainda legível; run aberto intocado', async () => {
    const dir = project();
    const out = gc.runOxeGc(dir, { apply: true });
    assert.ok(out.compacted && out.compacted.removed_files >= 30);
    const closedAtt = path.join(dir, '.oxe', 'evidence', 'runs', 'r-closed', 'run', 'attempt-1');
    assert.deepEqual(fs.readdirSync(closedAtt), ['evidence.ndjson']);
    assert.equal((fs.readFileSync(path.join(closedAtt, 'evidence.ndjson'), 'utf8').match(/saída igual/g) || []).length, 1);
    const store = new EvidenceStore(dir);
    const opts = { run_id: 'r-closed', work_item_id: 'run', attempt_number: 1 };
    assert.equal((await store.list(opts)).length, 30);
    assert.match((await store.get('ev-r-closed-run-a1-stdout-3', opts)).content.toString('utf8'), /^saída igual/);
    assert.match((await store.get('ev-r-closed-run-a1-stdout-4', opts)).content.toString('utf8'), /^saída 4 /);
    assert.ok(!fs.existsSync(path.join(dir, '.oxe', 'runs', 'r-closed', 'verify-full.json')));
    const run = JSON.parse(fs.readFileSync(path.join(dir, '.oxe', 'runs', 'r-closed.json'), 'utf8'));
    assert.ok(run.verification_check_results[0].stdout.length < 1200);
    // the open phase's run is untouched
    assert.ok(fs.existsSync(path.join(dir, '.oxe', 'evidence', 'runs', 'r-open', 'run', 'attempt-1', 'index.json')));
    assert.ok(fs.existsSync(path.join(dir, '.oxe', 'runs', 'r-open', 'verify-full.json')));
    // idempotent
    assert.equal(compact.compactClosedRuns(dir, { apply: true }).removed_files, 0);
  });

  it('o run ativo de uma fase fechada (depois do último close) também é compactado', () => {
    const dir = project();
    write(dir, '.oxe/ACTIVE-RUN.json', JSON.stringify({ run_id: 'r-closed' }));
    assert.deepEqual(compact.compactClosedRuns(dir, { apply: false }).runs, ['r-closed']);
  });
});
