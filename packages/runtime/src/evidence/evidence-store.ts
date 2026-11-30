import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import type { Evidence, EvidenceType } from '../models/evidence';

export interface EvidenceCollectOptions {
  work_item_id: string;
  run_id: string;
  attempt_number: number;
}

export interface EvidenceContent {
  evidence: Evidence;
  content: Buffer;
}

/**
 * 1.23.1: one append-only `evidence.ndjson` per attempt instead of one file per check.
 *
 * The bench of 29/11/2026 found 1,447 evidence files (1.3 MB) after four phases: every check wrote a stdout file, a
 * junit file and an index, and the regression of earlier phases wrote them again. Now each record is one line with
 * its content inline; identical content within an attempt is stored once (`same_as`), and content over
 * MAX_INLINE_BYTES keeps its head and tail (`truncated`, `original_bytes`), with the checksum of the full content.
 * Attempts written by an older release (index.json + one file per record) are still read.
 */
export const EVIDENCE_FILE = 'evidence.ndjson';
export const MAX_INLINE_BYTES = 64 * 1024;

const TEXT_TYPES = new Set<EvidenceType>([
  'diff', 'stdout', 'stderr', 'junit_xml', 'coverage', 'trace', 'log', 'security_report', 'api_output', 'summary',
]);

interface EvidenceLine extends Evidence {
  encoding?: 'utf8' | 'base64';
  content?: string;
  same_as?: string;
  truncated?: boolean;
  original_bytes?: number;
}

export class EvidenceStore {
  constructor(private readonly projectRoot: string) {}

  private evidenceDir(runId: string, workItemId: string, attemptNumber: number): string {
    return path.join(this.projectRoot, '.oxe', 'evidence', 'runs', runId, workItemId, `attempt-${attemptNumber}`);
  }

  private linesPath(runId: string, workItemId: string, attemptNumber: number): string {
    return path.join(this.evidenceDir(runId, workItemId, attemptNumber), EVIDENCE_FILE);
  }

  private static readLinesAt(file: string): EvidenceLine[] {
    if (!fs.existsSync(file)) return [];
    const out: EvidenceLine[] = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line) as EvidenceLine); } catch { /* a torn last line: skip it */ }
    }
    return out;
  }

  /** Records of an attempt written by a release before 1.23.1 (index.json + one file per record). */
  private static readLegacyIndexAt(dir: string): Evidence[] {
    const p = path.join(dir, 'index.json');
    if (!fs.existsSync(p)) return [];
    try { return JSON.parse(fs.readFileSync(p, 'utf8')) as Evidence[]; } catch { return []; }
  }

  private static publicRecord(line: EvidenceLine): Evidence {
    const { evidence_id, attempt_id, type, path: p, checksum, created_at } = line;
    return { evidence_id, attempt_id, type, path: p, checksum, created_at };
  }

  private readAttempt(runId: string, workItemId: string, attemptNumber: number): EvidenceLine[] {
    const dir = this.evidenceDir(runId, workItemId, attemptNumber);
    return [...EvidenceStore.readLegacyIndexAt(dir), ...EvidenceStore.readLinesAt(path.join(dir, EVIDENCE_FILE))];
  }

  async collect(type: EvidenceType, content: Buffer | string, opts: EvidenceCollectOptions): Promise<Evidence> {
    const { work_item_id, run_id, attempt_number } = opts;
    const dir = this.evidenceDir(run_id, work_item_id, attempt_number);
    fs.mkdirSync(dir, { recursive: true });
    const file = this.linesPath(run_id, work_item_id, attempt_number);

    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const checksum = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
    const existing = this.readAttempt(run_id, work_item_id, attempt_number);
    const seq = existing.filter((e) => e.type === type).length + 1;
    const evidence_id = `ev-${run_id}-${work_item_id}-a${attempt_number}-${type}-${seq}`;
    const record: EvidenceLine = {
      evidence_id,
      attempt_id: `${work_item_id}-a${attempt_number}`,
      type,
      path: `${path.relative(this.projectRoot, file)}#${evidence_id}`,
      checksum,
      created_at: new Date().toISOString(),
    };
    // a twin is a record of this format (inline content, or itself pointing at one); legacy file records never are
    const twin = existing.find((e) => e.checksum === checksum && (e.content !== undefined || e.same_as !== undefined));
    if (twin) {
      record.same_as = twin.same_as || twin.evidence_id;
    } else {
      const text = TEXT_TYPES.has(type);
      let stored = buf;
      if (buf.length > MAX_INLINE_BYTES) {
        const half = MAX_INLINE_BYTES / 2;
        const marker = Buffer.from(`\n…[${buf.length - MAX_INLINE_BYTES} bytes omitidos]…\n`, 'utf8');
        stored = Buffer.concat([buf.subarray(0, half), marker, buf.subarray(buf.length - half)]);
        record.truncated = true;
        record.original_bytes = buf.length;
      }
      record.encoding = text ? 'utf8' : 'base64';
      record.content = text ? stored.toString('utf8') : stored.toString('base64');
    }
    fs.appendFileSync(file, JSON.stringify(record) + '\n');
    return EvidenceStore.publicRecord(record);
  }

  async list(opts: EvidenceCollectOptions): Promise<Evidence[]> {
    return this.readAttempt(opts.run_id, opts.work_item_id, opts.attempt_number).map(EvidenceStore.publicRecord);
  }

  async get(evidenceId: string, opts: EvidenceCollectOptions): Promise<EvidenceContent | null> {
    const items = this.readAttempt(opts.run_id, opts.work_item_id, opts.attempt_number);
    const ev = items.find((e) => e.evidence_id === evidenceId);
    if (!ev) return null;
    if (!ev.path.includes('#')) {
      const absPath = path.join(this.projectRoot, ev.path);
      if (!fs.existsSync(absPath)) return null;
      return { evidence: EvidenceStore.publicRecord(ev), content: fs.readFileSync(absPath) };
    }
    const holder = ev.same_as ? items.find((e) => e.evidence_id === ev.same_as) : ev;
    if (!holder || holder.content === undefined) return null;
    const content = Buffer.from(holder.content, holder.encoding === 'base64' ? 'base64' : 'utf8');
    return { evidence: EvidenceStore.publicRecord(ev), content };
  }

  async listByRun(runId: string): Promise<Evidence[]> {
    const runDir = path.join(this.projectRoot, '.oxe', 'evidence', 'runs', runId);
    if (!fs.existsSync(runDir)) return [];
    const all: Evidence[] = [];
    for (const workItem of fs.readdirSync(runDir)) {
      const wiDir = path.join(runDir, workItem);
      if (!fs.statSync(wiDir).isDirectory()) continue;
      for (const attempt of fs.readdirSync(wiDir)) {
        const dir = path.join(wiDir, attempt);
        if (!fs.statSync(dir).isDirectory()) continue;
        all.push(...EvidenceStore.readLegacyIndexAt(dir));
        all.push(...EvidenceStore.readLinesAt(path.join(dir, EVIDENCE_FILE)).map(EvidenceStore.publicRecord));
      }
    }
    return all;
  }
}
