"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_test_1 = require("node:test");
const strict_1 = __importDefault(require("node:assert/strict"));
const os_1 = __importDefault(require("os"));
const path_1 = __importDefault(require("path"));
const fs_1 = __importDefault(require("fs"));
const evidence_store_1 = require("../src/evidence/evidence-store");
function tmpDir() {
    return fs_1.default.mkdtempSync(path_1.default.join(os_1.default.tmpdir(), 'oxe-ev-test-'));
}
const opts = { work_item_id: 'T1', run_id: 'r001', attempt_number: 1 };
(0, node_test_1.describe)('EvidenceStore', () => {
    let dir;
    (0, node_test_1.test)('setup', () => { dir = tmpDir(); });
    (0, node_test_1.test)('collect creates file and returns Evidence record', async () => {
        const store = new evidence_store_1.EvidenceStore(dir);
        const ev = await store.collect('stdout', 'hello world', opts);
        strict_1.default.ok(ev.evidence_id.includes('r001'));
        strict_1.default.ok(ev.evidence_id.includes('T1'));
        strict_1.default.equal(ev.type, 'stdout');
        strict_1.default.ok(ev.checksum !== null && ev.checksum.length === 16);
        strict_1.default.ok(fs_1.default.existsSync(path_1.default.join(dir, ev.path.split('#')[0])));
        strict_1.default.ok(ev.path.endsWith(`${evidence_store_1.EVIDENCE_FILE}#${ev.evidence_id}`));
    });
    (0, node_test_1.test)('collect stores the content inline in one evidence.ndjson per attempt', async () => {
        const store = new evidence_store_1.EvidenceStore(dir);
        const content = JSON.stringify({ exit_code: 0, tests: 42 });
        const ev = await store.collect('summary', content, opts);
        const got = await store.get(ev.evidence_id, opts);
        strict_1.default.equal(got.content.toString('utf8'), content);
        const attemptDir = path_1.default.dirname(path_1.default.join(dir, ev.path.split('#')[0]));
        strict_1.default.deepEqual(fs_1.default.readdirSync(attemptDir), [evidence_store_1.EVIDENCE_FILE]);
    });
    (0, node_test_1.test)('list returns all evidence for an attempt', async () => {
        const store = new evidence_store_1.EvidenceStore(dir);
        const o = { ...opts, run_id: 'r002' };
        await store.collect('diff', '--- a\n+++ b', o);
        await store.collect('stdout', 'test output', o);
        const items = await store.list(o);
        strict_1.default.equal(items.length, 2);
    });
    (0, node_test_1.test)('list returns empty for unknown attempt', async () => {
        const store = new evidence_store_1.EvidenceStore(dir);
        const items = await store.list({ ...opts, run_id: 'r-unknown' });
        strict_1.default.deepEqual(items, []);
    });
    (0, node_test_1.test)('get retrieves content by evidence_id', async () => {
        const store = new evidence_store_1.EvidenceStore(dir);
        const o = { ...opts, run_id: 'r003' };
        const ev = await store.collect('log', 'build output', o);
        const result = await store.get(ev.evidence_id, o);
        strict_1.default.ok(result !== null);
        strict_1.default.equal(result.content.toString('utf8'), 'build output');
    });
    (0, node_test_1.test)('get returns null for unknown evidence_id', async () => {
        const store = new evidence_store_1.EvidenceStore(dir);
        const result = await store.get('ev-nonexistent', opts);
        strict_1.default.equal(result, null);
    });
    (0, node_test_1.test)('multiple collects of same type get sequenced ids in the same file', async () => {
        const store = new evidence_store_1.EvidenceStore(dir);
        const o = { ...opts, run_id: 'r004' };
        const ev1 = await store.collect('stdout', 'first', o);
        const ev2 = await store.collect('stdout', 'second', o);
        strict_1.default.notEqual(ev1.evidence_id, ev2.evidence_id);
        strict_1.default.ok(ev1.evidence_id.endsWith('stdout-1'));
        strict_1.default.ok(ev2.evidence_id.endsWith('stdout-2'));
        strict_1.default.equal(ev1.path.split('#')[0], ev2.path.split('#')[0]);
    });
    (0, node_test_1.test)('identical content is stored once and still read back by each id', async () => {
        const store = new evidence_store_1.EvidenceStore(dir);
        const o = { ...opts, run_id: 'r007' };
        const a = await store.collect('stdout', 'same output', o);
        const b = await store.collect('stdout', 'same output', o);
        const file = path_1.default.join(dir, a.path.split('#')[0]);
        strict_1.default.equal((fs_1.default.readFileSync(file, 'utf8').match(/same output/g) || []).length, 1);
        strict_1.default.equal((await store.get(b.evidence_id, o)).content.toString('utf8'), 'same output');
    });
    (0, node_test_1.test)('content over the inline limit keeps head and tail, with the checksum of the whole', async () => {
        const store = new evidence_store_1.EvidenceStore(dir);
        const o = { ...opts, run_id: 'r008' };
        const big = 'H' + 'x'.repeat(evidence_store_1.MAX_INLINE_BYTES * 2) + 'T';
        const ev = await store.collect('log', big, o);
        const got = (await store.get(ev.evidence_id, o)).content.toString('utf8');
        strict_1.default.ok(got.length < big.length && got.startsWith('H') && got.endsWith('T') && got.includes('bytes omitidos'));
    });
    (0, node_test_1.test)('an attempt written by an older release (index.json + files) is still read', async () => {
        const store = new evidence_store_1.EvidenceStore(dir);
        const o = { ...opts, run_id: 'r-legacy' };
        const attemptDir = path_1.default.join(dir, '.oxe', 'evidence', 'runs', 'r-legacy', 'T1', 'attempt-1');
        fs_1.default.mkdirSync(attemptDir, { recursive: true });
        fs_1.default.writeFileSync(path_1.default.join(attemptDir, 'stdout.txt'), 'old output');
        const rel = path_1.default.relative(dir, path_1.default.join(attemptDir, 'stdout.txt'));
        fs_1.default.writeFileSync(path_1.default.join(attemptDir, 'index.json'), JSON.stringify([{ evidence_id: 'ev-old-1', attempt_id: 'T1-a1', type: 'stdout', path: rel, checksum: 'x', created_at: '2026-11-01T00:00:00.000Z' }]));
        strict_1.default.equal((await store.list(o)).length, 1);
        strict_1.default.equal((await store.get('ev-old-1', o)).content.toString('utf8'), 'old output');
        const added = await store.collect('stdout', 'new output', o);
        strict_1.default.ok(added.evidence_id.endsWith('stdout-2'));
        strict_1.default.equal((await store.listByRun('r-legacy')).length, 2);
    });
    (0, node_test_1.test)('binary content stored without corruption', async () => {
        const store = new evidence_store_1.EvidenceStore(dir);
        const o = { ...opts, run_id: 'r005' };
        const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const ev = await store.collect('screenshot', buf, o);
        const result = await store.get(ev.evidence_id, o);
        strict_1.default.ok(result !== null);
        strict_1.default.deepEqual(result.content, buf);
    });
    (0, node_test_1.test)('listByRun aggregates across work items', async () => {
        const store = new evidence_store_1.EvidenceStore(dir);
        const runId = 'r006';
        await store.collect('stdout', 'T1 output', { work_item_id: 'T1', run_id: runId, attempt_number: 1 });
        await store.collect('diff', 'T2 diff', { work_item_id: 'T2', run_id: runId, attempt_number: 1 });
        const all = await store.listByRun(runId);
        strict_1.default.equal(all.length, 2);
        strict_1.default.ok(all.some((e) => e.type === 'stdout'));
        strict_1.default.ok(all.some((e) => e.type === 'diff'));
    });
    (0, node_test_1.test)('cleanup', () => { fs_1.default.rmSync(dir, { recursive: true, force: true }); });
});
