"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.EvidenceStore = exports.MAX_INLINE_BYTES = exports.EVIDENCE_FILE = void 0;
const crypto_1 = __importDefault(require("crypto"));
const path_1 = __importDefault(require("path"));
const fs_1 = __importDefault(require("fs"));
/**
 * 1.23.1: one append-only `evidence.ndjson` per attempt instead of one file per check.
 *
 * The bench of 29/11/2026 found 1,447 evidence files (1.3 MB) after four phases: every check wrote a stdout file, a
 * junit file and an index, and the regression of earlier phases wrote them again. Now each record is one line with
 * its content inline; identical content within an attempt is stored once (`same_as`), and content over
 * MAX_INLINE_BYTES keeps its head and tail (`truncated`, `original_bytes`), with the checksum of the full content.
 * Attempts written by an older release (index.json + one file per record) are still read.
 */
exports.EVIDENCE_FILE = 'evidence.ndjson';
exports.MAX_INLINE_BYTES = 64 * 1024;
const TEXT_TYPES = new Set([
    'diff', 'stdout', 'stderr', 'junit_xml', 'coverage', 'trace', 'log', 'security_report', 'api_output', 'summary',
]);
class EvidenceStore {
    constructor(projectRoot) {
        this.projectRoot = projectRoot;
    }
    evidenceDir(runId, workItemId, attemptNumber) {
        return path_1.default.join(this.projectRoot, '.oxe', 'evidence', 'runs', runId, workItemId, `attempt-${attemptNumber}`);
    }
    linesPath(runId, workItemId, attemptNumber) {
        return path_1.default.join(this.evidenceDir(runId, workItemId, attemptNumber), exports.EVIDENCE_FILE);
    }
    static readLinesAt(file) {
        if (!fs_1.default.existsSync(file))
            return [];
        const out = [];
        for (const line of fs_1.default.readFileSync(file, 'utf8').split('\n')) {
            if (!line.trim())
                continue;
            try {
                out.push(JSON.parse(line));
            }
            catch { /* a torn last line: skip it */ }
        }
        return out;
    }
    /** Records of an attempt written by a release before 1.23.1 (index.json + one file per record). */
    static readLegacyIndexAt(dir) {
        const p = path_1.default.join(dir, 'index.json');
        if (!fs_1.default.existsSync(p))
            return [];
        try {
            return JSON.parse(fs_1.default.readFileSync(p, 'utf8'));
        }
        catch {
            return [];
        }
    }
    static publicRecord(line) {
        const { evidence_id, attempt_id, type, path: p, checksum, created_at } = line;
        return { evidence_id, attempt_id, type, path: p, checksum, created_at };
    }
    readAttempt(runId, workItemId, attemptNumber) {
        const dir = this.evidenceDir(runId, workItemId, attemptNumber);
        return [...EvidenceStore.readLegacyIndexAt(dir), ...EvidenceStore.readLinesAt(path_1.default.join(dir, exports.EVIDENCE_FILE))];
    }
    async collect(type, content, opts) {
        const { work_item_id, run_id, attempt_number } = opts;
        const dir = this.evidenceDir(run_id, work_item_id, attempt_number);
        fs_1.default.mkdirSync(dir, { recursive: true });
        const file = this.linesPath(run_id, work_item_id, attempt_number);
        const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
        const checksum = crypto_1.default.createHash('sha256').update(buf).digest('hex').slice(0, 16);
        const existing = this.readAttempt(run_id, work_item_id, attempt_number);
        const seq = existing.filter((e) => e.type === type).length + 1;
        const evidence_id = `ev-${run_id}-${work_item_id}-a${attempt_number}-${type}-${seq}`;
        const record = {
            evidence_id,
            attempt_id: `${work_item_id}-a${attempt_number}`,
            type,
            path: `${path_1.default.relative(this.projectRoot, file)}#${evidence_id}`,
            checksum,
            created_at: new Date().toISOString(),
        };
        // a twin is a record of this format (inline content, or itself pointing at one); legacy file records never are
        const twin = existing.find((e) => e.checksum === checksum && (e.content !== undefined || e.same_as !== undefined));
        if (twin) {
            record.same_as = twin.same_as || twin.evidence_id;
        }
        else {
            const text = TEXT_TYPES.has(type);
            let stored = buf;
            if (buf.length > exports.MAX_INLINE_BYTES) {
                const half = exports.MAX_INLINE_BYTES / 2;
                const marker = Buffer.from(`\n…[${buf.length - exports.MAX_INLINE_BYTES} bytes omitidos]…\n`, 'utf8');
                stored = Buffer.concat([buf.subarray(0, half), marker, buf.subarray(buf.length - half)]);
                record.truncated = true;
                record.original_bytes = buf.length;
            }
            record.encoding = text ? 'utf8' : 'base64';
            record.content = text ? stored.toString('utf8') : stored.toString('base64');
        }
        fs_1.default.appendFileSync(file, JSON.stringify(record) + '\n');
        return EvidenceStore.publicRecord(record);
    }
    async list(opts) {
        return this.readAttempt(opts.run_id, opts.work_item_id, opts.attempt_number).map(EvidenceStore.publicRecord);
    }
    async get(evidenceId, opts) {
        const items = this.readAttempt(opts.run_id, opts.work_item_id, opts.attempt_number);
        const ev = items.find((e) => e.evidence_id === evidenceId);
        if (!ev)
            return null;
        if (!ev.path.includes('#')) {
            const absPath = path_1.default.join(this.projectRoot, ev.path);
            if (!fs_1.default.existsSync(absPath))
                return null;
            return { evidence: EvidenceStore.publicRecord(ev), content: fs_1.default.readFileSync(absPath) };
        }
        const holder = ev.same_as ? items.find((e) => e.evidence_id === ev.same_as) : ev;
        if (!holder || holder.content === undefined)
            return null;
        const content = Buffer.from(holder.content, holder.encoding === 'base64' ? 'base64' : 'utf8');
        return { evidence: EvidenceStore.publicRecord(ev), content };
    }
    async listByRun(runId) {
        const runDir = path_1.default.join(this.projectRoot, '.oxe', 'evidence', 'runs', runId);
        if (!fs_1.default.existsSync(runDir))
            return [];
        const all = [];
        for (const workItem of fs_1.default.readdirSync(runDir)) {
            const wiDir = path_1.default.join(runDir, workItem);
            if (!fs_1.default.statSync(wiDir).isDirectory())
                continue;
            for (const attempt of fs_1.default.readdirSync(wiDir)) {
                const dir = path_1.default.join(wiDir, attempt);
                if (!fs_1.default.statSync(dir).isDirectory())
                    continue;
                all.push(...EvidenceStore.readLegacyIndexAt(dir));
                all.push(...EvidenceStore.readLinesAt(path_1.default.join(dir, exports.EVIDENCE_FILE)).map(EvidenceStore.publicRecord));
            }
        }
        return all;
    }
}
exports.EvidenceStore = EvidenceStore;
