'use strict';

/**
 * 1.23.1: lossless compaction of the runs of CLOSED phases (`oxe-cc gc`, and after every `phase close`).
 *
 * The bench of 29/11/2026 ended four phases with a 4.6 MB `.oxe/` in 1,741 files: 1,447 evidence files (one per check
 * output), run JSONs of 134–248 KB with every output stored twice, and a 720 KB `verify-full.json`. Since 1.23.1 new
 * runs are written compact; this brings the runs written before to the same shape:
 *
 *   - evidence of an attempt in the old layout (index.json + one file per record) → one `evidence.ndjson`, the same
 *     records with the content inline (identical content once, `same_as`); the old files are removed only after the
 *     new file is written and read back;
 *   - the run JSON keeps each check's output as a tail (the whole output is in the evidence);
 *   - `runs/<id>/verify-full.json`, a derived dump, is removed.
 *
 * Only runs of phases whose status is `closed` in PROGRAM.json (root and sessions); the active run and open phases
 * are never touched. Dry run by default: `apply: true` writes.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const EVIDENCE_FILE = 'evidence.ndjson';
const TEXT_TYPES = new Set(['diff', 'stdout', 'stderr', 'junit_xml', 'coverage', 'trace', 'log', 'security_report', 'api_output', 'summary']);
const MAX_INLINE_BYTES = 64 * 1024;

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const sizeOf = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };

/** Run ids of closed phases, and run ids that must never be touched (active run, open phases). */
function closedRunIds(oxeDir) {
  const closed = new Set();
  const open = new Set();
  // the active run is protected unless its phase is closed (after the last phase close it stays "active" for good)
  const active = readJson(path.join(oxeDir, 'ACTIVE-RUN.json'));
  const programs = [path.join(oxeDir, 'program', 'PROGRAM.json')];
  try {
    for (const s of fs.readdirSync(path.join(oxeDir, 'sessions'), { withFileTypes: true })) {
      if (s.isDirectory()) programs.push(path.join(oxeDir, 'sessions', s.name, 'program', 'PROGRAM.json'));
    }
  } catch { /* no sessions */ }
  for (const file of programs) {
    const prog = readJson(file);
    for (const p of (prog && Array.isArray(prog.phases) ? prog.phases : [])) {
      if (!p || !p.run_id) continue;
      (p.status === 'closed' ? closed : open).add(String(p.run_id));
    }
  }
  if (active && active.run_id && !closed.has(String(active.run_id))) open.add(String(active.run_id));
  for (const id of open) closed.delete(id);
  return closed;
}

/** Converts one attempt directory in the old layout. @returns {{ before: number, after: number, files: number }|null} */
function compactAttempt(projectRoot, attemptDir, apply) {
  const index = readJson(path.join(attemptDir, 'index.json'));
  if (!Array.isArray(index) || !index.length) return null;
  const target = path.join(attemptDir, EVIDENCE_FILE);
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  let before = sizeOf(path.join(attemptDir, 'index.json'));
  const oldFiles = [];
  const lines = [];
  const seen = new Map();
  for (const rec of index) {
    const abs = path.isAbsolute(rec.path) ? rec.path : path.join(projectRoot, rec.path);
    let buf = null;
    try { buf = fs.readFileSync(abs); } catch { buf = null; }
    if (buf == null) return null; // a record whose file is gone: leave the attempt as it is
    before += buf.length;
    oldFiles.push(abs);
    const checksum = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
    const rel = path.relative(projectRoot, target);
    const line = { evidence_id: rec.evidence_id, attempt_id: rec.attempt_id, type: rec.type, path: `${rel}#${rec.evidence_id}`, checksum, created_at: rec.created_at };
    if (seen.has(checksum)) line.same_as = seen.get(checksum);
    else {
      seen.set(checksum, rec.evidence_id);
      let stored = buf;
      if (buf.length > MAX_INLINE_BYTES) {
        const half = MAX_INLINE_BYTES / 2;
        stored = Buffer.concat([buf.subarray(0, half), Buffer.from(`\n…[${buf.length - MAX_INLINE_BYTES} bytes omitidos]…\n`, 'utf8'), buf.subarray(buf.length - half)]);
        line.truncated = true;
        line.original_bytes = buf.length;
      }
      const text = TEXT_TYPES.has(rec.type);
      line.encoding = text ? 'utf8' : 'base64';
      line.content = text ? stored.toString('utf8') : stored.toString('base64');
    }
    lines.push(JSON.stringify(line));
  }
  const body = lines.join('\n') + '\n';
  const after = Buffer.byteLength(existing + body);
  if (!apply) return { before, after, files: oldFiles.length + 1 };
  fs.writeFileSync(target, existing + body);
  // read back before removing anything
  const back = fs.readFileSync(target, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
  const ids = new Set(back.filter(Boolean).map((l) => l.evidence_id));
  if (!index.every((r) => ids.has(r.evidence_id))) return { before, after, files: 0, error: 'releitura incompleta: nada removido' };
  for (const f of oldFiles) { try { if (path.dirname(f) === attemptDir) fs.unlinkSync(f); } catch { /* keep going */ } }
  try { fs.unlinkSync(path.join(attemptDir, 'index.json')); } catch { /* */ }
  return { before, after, files: oldFiles.length + 1 };
}

/**
 * @param {string} projectRoot
 * @param {{ apply?: boolean, compactCheckResult?: Function, compactVerificationResult?: Function }} options
 * @returns {{ runs: string[], items: Array<{ kind: string, path: string, before: number, after: number, files?: number }>, saved_bytes: number, removed_files: number }}
 */
function compactClosedRuns(projectRoot, options = {}) {
  const apply = Boolean(options.apply);
  const oxeDir = path.join(projectRoot, '.oxe');
  const runs = [...closedRunIds(oxeDir)];
  const items = [];
  const op = options.compactCheckResult && options.compactVerificationResult ? options : require('./oxe-operational.cjs');
  for (const id of runs) {
    // evidence in the old layout
    const evRun = path.join(oxeDir, 'evidence', 'runs', id);
    try {
      for (const wi of fs.readdirSync(evRun, { withFileTypes: true })) {
        if (!wi.isDirectory()) continue;
        for (const at of fs.readdirSync(path.join(evRun, wi.name), { withFileTypes: true })) {
          if (!at.isDirectory()) continue;
          const dir = path.join(evRun, wi.name, at.name);
          const r = compactAttempt(projectRoot, dir, apply);
          if (r) items.push({ kind: 'evidence', path: path.relative(projectRoot, dir), before: r.before, after: r.after, files: r.files, ...(r.error ? { error: r.error } : {}) });
        }
      }
    } catch { /* no evidence for this run */ }
    // the run JSON: outputs as tails
    const runFile = path.join(oxeDir, 'runs', `${id}.json`);
    const run = readJson(runFile);
    if (run && (Array.isArray(run.verification_check_results) || Array.isArray(run.verification_results))) {
      const next = {
        ...run,
        verification_check_results: (run.verification_check_results || []).map(op.compactCheckResult),
        verification_results: (run.verification_results || []).map(op.compactVerificationResult),
      };
      const before = sizeOf(runFile);
      const text = `${JSON.stringify(next, null, 2)}\n`;
      const after = Buffer.byteLength(text);
      if (after < before) {
        items.push({ kind: 'run', path: path.relative(projectRoot, runFile), before, after });
        if (apply) fs.writeFileSync(runFile, text);
      }
    }
    // the derived dump
    const full = path.join(oxeDir, 'runs', id, 'verify-full.json');
    if (fs.existsSync(full)) {
      items.push({ kind: 'verify_full', path: path.relative(projectRoot, full), before: sizeOf(full), after: 0, files: 1 });
      if (apply) { try { fs.unlinkSync(full); } catch { /* */ } }
    }
  }
  const saved = items.reduce((a, i) => a + Math.max(0, i.before - i.after), 0);
  const removed = items.reduce((a, i) => a + (i.kind === 'evidence' ? Math.max(0, (i.files || 0) - 1) : i.kind === 'verify_full' ? 1 : 0), 0);
  return { runs, items, saved_bytes: saved, removed_files: removed };
}

module.exports = { compactClosedRuns, closedRunIds, compactAttempt };
