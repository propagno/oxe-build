'use strict';

/**
 * 1.23.1 (OxeSpace 29/11, release v1.6.3): the change request for a FROZEN acceptance test as a first-class artifact.
 * The PO and the tech lead approved changes to frozen tests by hand (CR-OXE-527, CR-S1, CR-T1, OXE-561 CA-2); the
 * record lived in chat. Now:
 *
 *   cr open    — a pending CR: which test file(s), which assertions (test name or line range), why, the card;
 *   cr approve — a PERSON's approval (po | tl; human-only in oxe-guard), stamped as a header comment into each file;
 *   then the frozen-test tamper check (runtime commit-task) records the change through `plan amend-test`, so an
 *   edit made under an approved CR is accepted and one made without it is still `acceptance_tampered`.
 *
 * Stored append-only in the CR store, `.oxe/program/changes.ndjson`, under kinds of its own (listChanges only folds
 * `cr` records, so these never open, reopen or close a phase):
 *   { kind: 'acceptance_cr', id, tests: [...], assertions: [...], reason, card, by, at }
 *   { kind: 'acceptance_cr_approval', id, by, note, at }
 *   { kind: 'acceptance_cr_applied', id, file, sha256, sha_lf, at }   — written by the tamper check
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const change = require('./oxe-change.cjs');

const APPROVERS = { po: 'po', tl: 'tl', 'product-owner': 'po', 'tech-lead': 'tl', techlead: 'tl' };
const CARD_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

/** po | tl (or null) for a --by value. */
function approverRole(by) {
  return APPROVERS[String(by || '').trim().toLowerCase()] || null;
}

const normRel = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
const shaLf = (buf) => crypto.createHash('sha256').update(Buffer.from(String(buf).replace(/\r\n/g, '\n'), 'utf8')).digest('hex');

/** The test CRs, folded: the open record + approvals + applications. */
function list(programDir) {
  const byId = new Map();
  for (const r of change.readNdjson(change.changesFile(programDir))) {
    if (!r || !r.id) continue;
    if (r.kind === 'acceptance_cr') byId.set(r.id, { ...r, status: 'pending', approvals: [], applied: [] });
    else if (r.kind === 'acceptance_cr_approval' && byId.has(r.id)) {
      const cr = byId.get(r.id);
      cr.approvals.push({ by: r.by, note: r.note || null, at: r.at });
      Object.assign(cr, { status: 'approved', approved_by: r.by, approved_at: r.at, approval_note: r.note || null });
    } else if (r.kind === 'acceptance_cr_applied' && byId.has(r.id)) {
      byId.get(r.id).applied.push({ file: r.file, sha256: r.sha256, sha_lf: r.sha_lf || null, at: r.at });
    }
  }
  return [...byId.values()];
}

function find(programDir, id) {
  const want = String(id || '').trim().toUpperCase();
  return list(programDir).find((c) => String(c.id).toUpperCase() === want) || null;
}

/** The id for `cr open <KEY|CR-id>`: a CR id as given; a card key → CR-<KEY>[-n]; nothing → CR-T<n>. */
function idFor(existing, given) {
  const taken = new Set(existing.map((c) => String(c.id).toUpperCase()));
  const g = String(given || '').trim().toUpperCase();
  if (/^CR-[A-Z0-9][A-Z0-9.-]*$/.test(g)) {
    if (taken.has(g)) throw new Error(`${g} já existe (oxe-cc cr show ${g})`);
    return g;
  }
  if (g && CARD_RE.test(g)) {
    let id = `CR-${g}`;
    for (let n = 2; taken.has(id); n += 1) id = `CR-${g}-${n}`;
    return id;
  }
  if (g) throw new Error(`"${given}": use uma chave de card (OXE-561) ou um id de CR (CR-S1)`);
  const max = existing.reduce((m, c) => { const hit = /^CR-T(\d+)$/.exec(String(c.id)); return hit ? Math.max(m, Number(hit[1])) : m; }, 0);
  return `CR-T${max + 1}`;
}

/**
 * `cr open`: a pending CR for changing frozen test(s).
 * @param {{ projectRoot: string, programDir: string, ref?: string, tests: string[], assertions?: string[], reason: string, card?: string, by?: string }} input
 */
function open(input) {
  const { projectRoot, programDir } = input;
  const tests = [...new Set((input.tests || []).map((t) => String(t).trim()).filter(Boolean).map((t) => {
    const abs = path.resolve(projectRoot, t);
    const rel = normRel(path.relative(projectRoot, abs));
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${t}: o teste precisa estar dentro do projeto`);
    if (!fs.existsSync(abs)) throw new Error(`${t}: arquivo de teste não encontrado`);
    return rel;
  }))];
  if (!tests.length) throw new Error('informe o(s) teste(s) congelado(s): --test <arquivo> (pode repetir)');
  const reason = String(input.reason || '').trim();
  if (reason.length < 8) throw new Error('diga por que o teste congelado precisa mudar (--reason "…", uma frase)');
  const ref = String(input.ref || '').trim();
  const card = input.card ? String(input.card).trim().toUpperCase() : (CARD_RE.test(ref) ? ref.toUpperCase() : null);
  if (card && !CARD_RE.test(card)) throw new Error(`--card ${input.card}: use a chave do card (ex.: OXE-561)`);
  const existing = list(programDir);
  const rec = {
    kind: 'acceptance_cr',
    id: idFor(existing, ref),
    tests,
    assertions: (input.assertions || []).map((a) => String(a).trim()).filter(Boolean),
    reason,
    card,
    by: String(input.by || '').trim() || 'agente',
    at: input.at || new Date().toISOString(),
  };
  change.appendNdjson(change.changesFile(programDir), rec);
  return { ...rec, status: 'pending', approvals: [], applied: [] };
}

/** The line-comment prefix of a file, by extension (null when unknown). */
function commentPrefix(file) {
  const ext = path.extname(String(file)).toLowerCase().replace(/^\./, '');
  if (['js', 'cjs', 'mjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'java', 'kt', 'kts', 'go', 'rs', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'swift', 'scala', 'dart', 'php', 'groovy', 'gradle', 'fs', 'v', 'zig'].includes(ext)) return '//';
  if (['py', 'sh', 'bash', 'zsh', 'fish', 'rb', 'pl', 'pm', 'yaml', 'yml', 'toml', 'ps1', 'psm1', 'r', 'ex', 'exs', 'jl', 'nim', 'cfg', 'conf', 'mk', 'cmake', 'tf', 'feature', 'robot'].includes(ext)) return '#';
  if (['sql', 'lua', 'hs', 'elm', 'ada'].includes(ext)) return '--';
  if (['bat', 'cmd'].includes(ext)) return 'REM';
  if (['erl', 'hrl', 'tex'].includes(ext)) return '%';
  return null;
}

/** The stamp text (without the comment prefix). */
function stampText(cr, approval) {
  const date = String(approval.at || new Date().toISOString()).slice(0, 10);
  const scope = cr.assertions && cr.assertions.length ? cr.assertions.join('; ') : 'arquivo inteiro';
  return `OXE-CR: ${cr.id} · aprovado por ${approval.by} em ${date} · ${cr.card || 'sem card'} · escopo: ${scope}`;
}

/**
 * Puts (or replaces) the CR's stamp in the file: right after a shebang, next to other CRs' stamps. Idempotent — the
 * stamp of the same CR is replaced in place. @returns {{ file, changed, skipped?: string }}
 */
function stampFile(projectRoot, rel, cr, approval) {
  const prefix = commentPrefix(rel);
  if (!prefix) return { file: rel, changed: false, skipped: `sem sintaxe de comentário conhecida para ${path.extname(rel) || rel}` };
  const abs = path.resolve(projectRoot, rel);
  const text = fs.readFileSync(abs, 'utf8');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const bom = text.startsWith('﻿') ? '﻿' : '';
  const lines = text.slice(bom.length).split(/\r?\n/);
  const line = `${prefix} ${stampText(cr, approval)}`;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mine = new RegExp(`^\\s*${esc(prefix)}\\s*OXE-CR:\\s*${esc(cr.id)}\\s*·`);
  const anyStamp = new RegExp(`^\\s*${esc(prefix)}\\s*OXE-CR:\\s`);
  const at = lines.findIndex((l) => mine.test(l));
  if (at >= 0) lines[at] = line;
  else {
    let i = lines[0] && lines[0].startsWith('#!') ? 1 : 0;
    while (i < lines.length && anyStamp.test(lines[i])) i += 1;
    lines.splice(i, 0, line);
  }
  const next = bom + lines.join(eol);
  if (next === text) return { file: rel, changed: false };
  fs.writeFileSync(abs, next, 'utf8');
  return { file: rel, changed: true };
}

/**
 * `cr approve <id> --by po|tl`: a person's approval, recorded and stamped into each test file.
 * @returns {{ cr: object, approval: object, stamped: object[] }}
 */
function approve(input) {
  const { projectRoot, programDir } = input;
  const role = approverRole(input.by);
  if (!role) throw new Error('quem aprova? --by po | tl (aprovação de teste congelado é do PO ou do tech lead)');
  const cr = find(programDir, input.id);
  if (!cr) throw new Error(`${input.id}: CR de teste inexistente (oxe-cc cr list)`);
  const approval = { kind: 'acceptance_cr_approval', id: cr.id, by: role, note: input.note ? String(input.note).trim() : null, at: input.at || new Date().toISOString() };
  const missing = cr.tests.filter((t) => !fs.existsSync(path.resolve(projectRoot, t)));
  if (missing.length) throw new Error(`${cr.id}: teste(s) não encontrado(s): ${missing.join(', ')}`);
  change.appendNdjson(change.changesFile(programDir), approval);
  const stamped = cr.tests.map((t) => stampFile(projectRoot, t, cr, approval));
  return { cr: find(programDir, cr.id), approval, stamped };
}

/** The short card comment of an approval. */
function approvalComment(cr, approval) {
  const scope = cr.assertions && cr.assertions.length ? cr.assertions.join('; ') : 'arquivo inteiro';
  return [
    `CR de teste aprovado: ${cr.id}`,
    `- Teste(s): ${cr.tests.map((t) => `\`${t}\``).join(', ')}`,
    `- Escopo: ${scope}`,
    `- Motivo: ${cr.reason}`,
    `- Aprovado por ${String(approval.by).toUpperCase()} em ${String(approval.at).slice(0, 10)}${approval.note ? ` — ${approval.note}` : ''}`,
  ].join('\n');
}

/**
 * The approved CRs that name `rel`, with what the tamper check needs: may the file still be amended under the CR?
 * A CR's change is "landed" once HEAD holds the content last applied — later edits are tampering again.
 */
function approvedFor(programDir, rel) {
  const p = normRel(rel);
  return list(programDir).filter((c) => c.status === 'approved' && (c.tests || []).map(normRel).includes(p));
}

function recordApplied(programDir, id, rel, buf) {
  const rec = { kind: 'acceptance_cr_applied', id, file: normRel(rel), sha256: crypto.createHash('sha256').update(buf).digest('hex'), sha_lf: shaLf(buf.toString('utf8')), at: new Date().toISOString() };
  change.appendNdjson(change.changesFile(programDir), rec);
  return rec;
}

module.exports = { list, find, open, approve, stampFile, stampText, commentPrefix, approvalComment, approverRole, approvedFor, recordApplied, shaLf, idFor };
