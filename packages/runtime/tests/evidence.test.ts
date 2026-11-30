import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { EvidenceStore, EVIDENCE_FILE, MAX_INLINE_BYTES } from '../src/evidence/evidence-store';
import type { EvidenceCollectOptions } from '../src/evidence/evidence-store';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-ev-test-'));
}

const opts: EvidenceCollectOptions = { work_item_id: 'T1', run_id: 'r001', attempt_number: 1 };

describe('EvidenceStore', () => {
  let dir: string;

  test('setup', () => { dir = tmpDir(); });

  test('collect creates file and returns Evidence record', async () => {
    const store = new EvidenceStore(dir);
    const ev = await store.collect('stdout', 'hello world', opts);
    assert.ok(ev.evidence_id.includes('r001'));
    assert.ok(ev.evidence_id.includes('T1'));
    assert.equal(ev.type, 'stdout');
    assert.ok(ev.checksum !== null && ev.checksum.length === 16);
    assert.ok(fs.existsSync(path.join(dir, ev.path.split('#')[0])));
    assert.ok(ev.path.endsWith(`${EVIDENCE_FILE}#${ev.evidence_id}`));
  });

  test('collect stores the content inline in one evidence.ndjson per attempt', async () => {
    const store = new EvidenceStore(dir);
    const content = JSON.stringify({ exit_code: 0, tests: 42 });
    const ev = await store.collect('summary', content, opts);
    const got = await store.get(ev.evidence_id, opts);
    assert.equal(got!.content.toString('utf8'), content);
    const attemptDir = path.dirname(path.join(dir, ev.path.split('#')[0]));
    assert.deepEqual(fs.readdirSync(attemptDir), [EVIDENCE_FILE]);
  });

  test('list returns all evidence for an attempt', async () => {
    const store = new EvidenceStore(dir);
    const o: EvidenceCollectOptions = { ...opts, run_id: 'r002' };
    await store.collect('diff', '--- a\n+++ b', o);
    await store.collect('stdout', 'test output', o);
    const items = await store.list(o);
    assert.equal(items.length, 2);
  });

  test('list returns empty for unknown attempt', async () => {
    const store = new EvidenceStore(dir);
    const items = await store.list({ ...opts, run_id: 'r-unknown' });
    assert.deepEqual(items, []);
  });

  test('get retrieves content by evidence_id', async () => {
    const store = new EvidenceStore(dir);
    const o: EvidenceCollectOptions = { ...opts, run_id: 'r003' };
    const ev = await store.collect('log', 'build output', o);
    const result = await store.get(ev.evidence_id, o);
    assert.ok(result !== null);
    assert.equal(result!.content.toString('utf8'), 'build output');
  });

  test('get returns null for unknown evidence_id', async () => {
    const store = new EvidenceStore(dir);
    const result = await store.get('ev-nonexistent', opts);
    assert.equal(result, null);
  });

  test('multiple collects of same type get sequenced ids in the same file', async () => {
    const store = new EvidenceStore(dir);
    const o: EvidenceCollectOptions = { ...opts, run_id: 'r004' };
    const ev1 = await store.collect('stdout', 'first', o);
    const ev2 = await store.collect('stdout', 'second', o);
    assert.notEqual(ev1.evidence_id, ev2.evidence_id);
    assert.ok(ev1.evidence_id.endsWith('stdout-1'));
    assert.ok(ev2.evidence_id.endsWith('stdout-2'));
    assert.equal(ev1.path.split('#')[0], ev2.path.split('#')[0]);
  });

  test('identical content is stored once and still read back by each id', async () => {
    const store = new EvidenceStore(dir);
    const o: EvidenceCollectOptions = { ...opts, run_id: 'r007' };
    const a = await store.collect('stdout', 'same output', o);
    const b = await store.collect('stdout', 'same output', o);
    const file = path.join(dir, a.path.split('#')[0]);
    assert.equal((fs.readFileSync(file, 'utf8').match(/same output/g) || []).length, 1);
    assert.equal((await store.get(b.evidence_id, o))!.content.toString('utf8'), 'same output');
  });

  test('content over the inline limit keeps head and tail, with the checksum of the whole', async () => {
    const store = new EvidenceStore(dir);
    const o: EvidenceCollectOptions = { ...opts, run_id: 'r008' };
    const big = 'H' + 'x'.repeat(MAX_INLINE_BYTES * 2) + 'T';
    const ev = await store.collect('log', big, o);
    const got = (await store.get(ev.evidence_id, o))!.content.toString('utf8');
    assert.ok(got.length < big.length && got.startsWith('H') && got.endsWith('T') && got.includes('bytes omitidos'));
  });

  test('an attempt written by an older release (index.json + files) is still read', async () => {
    const store = new EvidenceStore(dir);
    const o: EvidenceCollectOptions = { ...opts, run_id: 'r-legacy' };
    const attemptDir = path.join(dir, '.oxe', 'evidence', 'runs', 'r-legacy', 'T1', 'attempt-1');
    fs.mkdirSync(attemptDir, { recursive: true });
    fs.writeFileSync(path.join(attemptDir, 'stdout.txt'), 'old output');
    const rel = path.relative(dir, path.join(attemptDir, 'stdout.txt'));
    fs.writeFileSync(path.join(attemptDir, 'index.json'), JSON.stringify([{ evidence_id: 'ev-old-1', attempt_id: 'T1-a1', type: 'stdout', path: rel, checksum: 'x', created_at: '2026-11-01T00:00:00.000Z' }]));
    assert.equal((await store.list(o)).length, 1);
    assert.equal((await store.get('ev-old-1', o))!.content.toString('utf8'), 'old output');
    const added = await store.collect('stdout', 'new output', o);
    assert.ok(added.evidence_id.endsWith('stdout-2'));
    assert.equal((await store.listByRun('r-legacy')).length, 2);
  });

  test('binary content stored without corruption', async () => {
    const store = new EvidenceStore(dir);
    const o: EvidenceCollectOptions = { ...opts, run_id: 'r005' };
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ev = await store.collect('screenshot', buf, o);
    const result = await store.get(ev.evidence_id, o);
    assert.ok(result !== null);
    assert.deepEqual(result!.content, buf);
  });

  test('listByRun aggregates across work items', async () => {
    const store = new EvidenceStore(dir);
    const runId = 'r006';
    await store.collect('stdout', 'T1 output', { work_item_id: 'T1', run_id: runId, attempt_number: 1 });
    await store.collect('diff', 'T2 diff', { work_item_id: 'T2', run_id: runId, attempt_number: 1 });
    const all = await store.listByRun(runId);
    assert.equal(all.length, 2);
    assert.ok(all.some((e) => e.type === 'stdout'));
    assert.ok(all.some((e) => e.type === 'diff'));
  });

  test('cleanup', () => { fs.rmSync(dir, { recursive: true, force: true }); });
});
