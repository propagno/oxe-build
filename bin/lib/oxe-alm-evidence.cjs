'use strict';

/**
 * 1.23.1 (OxeSpace 29/11, release v1.6.3): performance evidence on a card. The lanes pasted before/after tables into
 * the cards by hand, one new comment each time. `oxe-cc alm evidence <KEY> --file <report.md|report.json>` keeps ONE
 * comment section per card, "Evidência de desempenho (OXE)", replaced in place on every publish (the upsert the
 * "Documentos (OXE)" comment of `trace publish` uses). `--title` makes a subsection, so several reports live in the
 * section; a later report with the same title replaces that subsection only.
 *
 * The sections of each card are kept in `.oxe/program/alm-evidence.json` (the source the comment is rebuilt from).
 */

const fs = require('fs');
const path = require('path');

const MARKER = 'Evidência de desempenho (OXE)';
const stateFile = (programDir) => path.join(programDir, 'alm-evidence.json');

const BEFORE = ['antes', 'before', 'baseline', 'base'];
const AFTER = ['depois', 'after', 'atual', 'current'];
const isUrl = (s) => /^https?:\/\/\S+$/i.test(String(s || '').trim());

function cell(v) {
  if (v == null || v === '') return '—';
  if (typeof v === 'object') return JSON.stringify(v).replace(/\|/g, '\\|');
  return String(v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

const num = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const m = /^\s*(-?\d+(?:[.,]\d+)?)/.exec(String(v == null ? '' : v));
  return m ? Number(m[1].replace(',', '.')) : null;
};

/** A Markdown table of rows; before/after columns become "Antes" / "Depois" (+ "Δ" when both are numbers). */
function rowsTable(rows) {
  const objs = rows.filter((r) => r && typeof r === 'object' && !Array.isArray(r));
  if (!objs.length) throw new Error('o JSON não tem linhas (objetos) para a tabela');
  const keys = [];
  for (const r of objs) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
  // every alias of "before" (antes, before, baseline…) is one column, and so is "after"
  const beforeKeys = keys.filter((k) => BEFORE.includes(k.toLowerCase()));
  const afterKeys = keys.filter((k) => AFTER.includes(k.toLowerCase()));
  const pick = (r, ks) => { const k = ks.find((x) => r[x] != null && r[x] !== ''); return k ? r[k] : null; };
  const rest = keys.filter((k) => !beforeKeys.includes(k) && !afterKeys.includes(k));
  const cols = [...rest.map((k) => ({ label: k, get: (r) => r[k] }))];
  if (beforeKeys.length) cols.push({ label: 'Antes', get: (r) => pick(r, beforeKeys) });
  if (afterKeys.length) cols.push({ label: 'Depois', get: (r) => pick(r, afterKeys) });
  const delta = beforeKeys.length && afterKeys.length && objs.some((r) => num(pick(r, beforeKeys)) != null && num(pick(r, afterKeys)) != null);
  const lines = [`| ${[...cols.map((c) => c.label), ...(delta ? ['Δ'] : [])].join(' | ')} |`, `|${[...cols, ...(delta ? [0] : [])].map(() => '---').join('|')}|`];
  for (const r of objs) {
    const cells = cols.map((c) => cell(c.get(r)));
    if (delta) {
      const b = num(pick(r, beforeKeys));
      const a = num(pick(r, afterKeys));
      cells.push(b != null && a != null ? (b === 0 ? (a === 0 ? '0%' : '—') : `${a - b > 0 ? '+' : ''}${(((a - b) / Math.abs(b)) * 100).toFixed(1)}%`) : '—');
    }
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

/** The run ids as a list; an id (or its url) that looks like a URL becomes a link. */
function runsList(runs) {
  const items = (Array.isArray(runs) ? runs : [runs]).filter((r) => r != null && r !== '');
  if (!items.length) return '';
  const line = (r) => {
    if (typeof r === 'object') {
      const id = r.id || r.run || r.name || r.url;
      const url = isUrl(r.url) ? r.url : isUrl(id) ? id : null;
      return url ? `- [${id}](${url})` : `- ${id}`;
    }
    return isUrl(r) ? `- [${r}](${r})` : `- ${r}`;
  };
  return ['Execuções:', ...items.map(line)].join('\n');
}

/** A report file to Markdown: `.md` as is; `.json` an array of rows or `{ rows, runs }`. */
function renderReport(file, text) {
  const ext = path.extname(String(file || '')).toLowerCase();
  const raw = String(text == null ? '' : text).replace(/^﻿/, '').replace(/\r\n/g, '\n');
  if (ext !== '.json') {
    if (!raw.trim()) throw new Error(`${file}: relatório vazio`);
    return raw.trim();
  }
  let data;
  try { data = JSON.parse(raw); } catch (err) { throw new Error(`${file}: JSON inválido (${err.message})`); }
  if (Array.isArray(data)) return rowsTable(data);
  if (data && typeof data === 'object' && Array.isArray(data.rows)) {
    const parts = [];
    if (data.summary || data.title) parts.push(String(data.summary || data.title));
    parts.push(rowsTable(data.rows));
    const runs = runsList(data.runs || []);
    if (runs) parts.push(runs);
    return parts.join('\n\n');
  }
  throw new Error(`${file}: use um array de linhas ou { "rows": [...], "runs": [...] }`);
}

function readState(programDir) {
  try { return JSON.parse(fs.readFileSync(stateFile(programDir), 'utf8')) || {}; } catch { return {}; }
}

/** The sections of a card after merging this report (same title — or both untitled — replaces). */
function mergeSections(sections, entry) {
  const title = entry.title || null;
  const list = Array.isArray(sections) ? sections.filter(Boolean) : [];
  const at = list.findIndex((s) => (s.title || null) === title);
  if (at >= 0) return list.map((s, i) => (i === at ? entry : s));
  return title ? [...list, entry] : [entry, ...list];
}

/** The whole comment: the marker first (that is how the comment is found again), untitled report, then subsections. */
function renderSection(sections) {
  const parts = [MARKER];
  for (const s of sections) parts.push(s.title ? `### ${s.title}\n\n${s.md}` : s.md);
  parts.push(`_Atualizado pelo oxe-cc alm evidence em ${new Date().toISOString().slice(0, 10)} — este comentário é substituído, não repetido._`);
  return parts.join('\n\n');
}

/**
 * The plan of one `alm evidence`: the card's sections after the merge and the comment text. Nothing is written.
 */
function plan(programDir, key, input) {
  const k = String(key || '').trim().toUpperCase();
  const md = renderReport(input.file, input.text);
  const entry = { title: input.title ? String(input.title).trim() : null, md, file: input.file ? path.basename(String(input.file)) : null, at: new Date().toISOString() };
  const state = readState(programDir);
  const sections = mergeSections((state[k] && state[k].sections) || [], entry);
  return { key: k, sections, text: renderSection(sections) };
}

function saveState(programDir, key, sections, extra = {}) {
  const state = readState(programDir);
  state[key] = { ...(state[key] || {}), sections, updated_at: new Date().toISOString(), ...extra };
  fs.mkdirSync(programDir, { recursive: true });
  fs.writeFileSync(stateFile(programDir), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/**
 * Posts (or replaces) the section on the card. Jira: GET the comments, PUT the one that starts with the marker, else
 * POST. MCP transport: a queued comment op with `upsert_marker`. Other providers: a new comment (no edit API here).
 * @param {{ lib: object, cfg: object, programDir: string, key: string, text: string, options: object }} ctx
 */
async function upsert(ctx) {
  const { lib, cfg, programDir, key, text, options = {} } = ctx;
  if (cfg.transport === 'mcp') {
    lib.enqueue(programDir, [{ id: `evidence:${key}`, op: 'comment', ref: key, key, upsert_marker: MARKER, comments: [text] }]);
    return { key, queued: true };
  }
  if (cfg.provider !== 'jira') {
    const r = await lib.comment(programDir, cfg, key, text, { ...options, markdown: true });
    return { ...r, upserted: false, why: `${cfg.provider}: sem edição de comentário aqui — um comentário novo` };
  }
  const refine = require('./oxe-alm-refine.cjs');
  const rest = lib.jiraRest(cfg, options);
  const r = await rest.request('GET', `${rest.site}/rest/api/3/issue/${key}/comment?maxResults=100`);
  const mine = ((r && r.comments) || []).find((c) => refine.adfToText(c.body).trim().startsWith(MARKER));
  const body = { body: refine.mdToAdf(text) };
  if (mine) {
    await rest.request('PUT', `${rest.site}/rest/api/3/issue/${key}/comment/${mine.id}`, body);
    return { key, replaced: true, comment_id: mine.id };
  }
  const posted = await rest.request('POST', `${rest.site}/rest/api/3/issue/${key}/comment`, body);
  return { key, created: true, comment_id: posted && posted.id ? posted.id : null };
}

module.exports = { MARKER, renderReport, rowsTable, runsList, mergeSections, renderSection, plan, saveState, readState, upsert, stateFile };
