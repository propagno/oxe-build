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
export declare const EVIDENCE_FILE = "evidence.ndjson";
export declare const MAX_INLINE_BYTES: number;
export declare class EvidenceStore {
    private readonly projectRoot;
    constructor(projectRoot: string);
    private evidenceDir;
    private linesPath;
    private static readLinesAt;
    /** Records of an attempt written by a release before 1.23.1 (index.json + one file per record). */
    private static readLegacyIndexAt;
    private static publicRecord;
    private readAttempt;
    collect(type: EvidenceType, content: Buffer | string, opts: EvidenceCollectOptions): Promise<Evidence>;
    list(opts: EvidenceCollectOptions): Promise<Evidence[]>;
    get(evidenceId: string, opts: EvidenceCollectOptions): Promise<EvidenceContent | null>;
    listByRun(runId: string): Promise<Evidence[]>;
}
