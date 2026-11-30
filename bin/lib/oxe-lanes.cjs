'use strict';

/**
 * 1.23.1 — OxeSpace 29/11 (backlog item 5): lane coordination. OxeSpace ran ~20 parallel lanes (one git worktree and
 * one branch each) for one release; two lanes found out they edited the same lines only in the merge train.
 *   - `lanes register [--files <glob,...>] [--card <KEY>]`: the current worktree, its branch, card(s) and the files or
 *     globs it intends to touch (default: the branch diff against the base plus the working tree).
 *   - `lanes list`: every registered lane; lanes whose worktree is gone are pruned.
 *   - `lanes conflicts [--base origin/main]`: `git merge-tree --write-tree` for every pair of lane branches (textual
 *     conflicts and their paths; `git merge-tree <base> <a> <b>` on git < 2.38) plus a note for clean pairs whose file
 *     sets overlap.
 *   - `lanes budget [--set <n> [--all]] [--used]` / `lanes ci-dispatched`: a per-lane counter of CI dispatches.
 * Storage: `<git common dir>/oxe/lanes.json`, next to the agent leases of oxe-agent-coord (every worktree of the clone
 * sees it). Agent leases are short TTL heartbeats; a lane lives as long as its worktree, hence the sibling file.
 * `gitSpawn` is injectable; nothing here talks to a remote.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const coord = require('./oxe-agent-coord.cjs');
const { globToRegex } = require('./oxe-policy-rules.cjs');

const KEY_RE = /\b([A-Z][A-Z0-9]+-\d+)\b/g;
const isGlob = (p) => /[*?[]/.test(p);
const normRel = (f) => String(f || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
const normAbs = (p) => {
  const s = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};

function readConfig(root) {
  let merged = {};
  for (const rel of ['oxe.config.json', path.join('.oxe', 'config.json')]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
      if (parsed && typeof parsed === 'object') merged = { ...merged, ...parsed };
    } catch { /* optional */ }
  }
  return merged;
}

function gitRun(options, cwd, args) {
  const spawn = options.gitSpawn || spawnSync;
  const r = spawn('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  return { status: r && typeof r.status === 'number' ? r.status : 1, stdout: String((r && r.stdout) || ''), stderr: String((r && r.stderr) || '') };
}

const lines = (s) => String(s || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

function lanesFile(root, options = {}) {
  return path.join(coord.coordDirOf(root, { spawn: options.gitSpawn, readOnly: options.readOnly }), 'lanes.json');
}

function readDoc(root, options = {}) {
  try {
    const doc = JSON.parse(fs.readFileSync(lanesFile(root, { ...options, readOnly: true }), 'utf8'));
    if (doc && doc.lanes && typeof doc.lanes === 'object') return { ci_budget_default: null, ...doc };
  } catch { /* absent or corrupt */ }
  return { oxeLanesSchema: 1, ci_budget_default: null, lanes: {} };
}

function writeDoc(root, doc, options = {}) {
  const file = lanesFile(root, options);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ...doc, oxeLanesSchema: 1, updated_at: new Date().toISOString() }, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/** The worktree root and branch of `root` (detached HEAD → "HEAD"). */
function currentLane(root, options = {}) {
  const top = gitRun(options, root, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || !top.stdout.trim()) throw new Error(`${root}: não é um repositório git (lanes precisa de uma worktree)`);
  const worktree = path.resolve(top.stdout.trim());
  const br = gitRun(options, worktree, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return { worktree, branch: br.status === 0 ? br.stdout.trim() || null : null };
}

const refExists = (options, cwd, ref) => gitRun(options, cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).status === 0;

/** The base ref: explicit, then `lanes.base`, then the first of origin/main, main, master that exists. */
function resolveBase(root, options = {}, cfg = null) {
  const c = cfg || readConfig(root);
  const wanted = options.base || (c.lanes && c.lanes.base) || null;
  if (wanted) return refExists(options, root, wanted) ? wanted : null;
  return ['origin/main', 'main', 'master'].find((r) => refExists(options, root, r)) || null;
}

/** Files changed on the branch since the base, plus staged, unstaged and untracked files of the worktree. */
function changedFiles(worktree, base, options = {}) {
  const out = new Set();
  if (base) for (const f of lines(gitRun(options, worktree, ['diff', '--name-only', `${base}...HEAD`]).stdout)) out.add(normRel(f));
  for (const f of lines(gitRun(options, worktree, ['diff', '--name-only', 'HEAD']).stdout)) out.add(normRel(f));
  for (const f of lines(gitRun(options, worktree, ['ls-files', '--others', '--exclude-standard']).stdout)) out.add(normRel(f));
  return [...out].sort();
}

const splitList = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((s) => String(s).trim()).filter(Boolean);
const cardsOf = (text) => [...new Set([...String(text || '').toUpperCase().matchAll(KEY_RE)].map((m) => m[1]))];

function register(root, options = {}) {
  const lane = currentLane(root, options);
  const cfg = readConfig(lane.worktree);
  const doc = readDoc(root, options);
  const id = normAbs(lane.worktree);
  const prev = doc.lanes[id] || {};
  let files;
  let source;
  if (options.files) { files = splitList(options.files).map(normRel); source = 'declared'; }
  else { files = changedFiles(lane.worktree, resolveBase(lane.worktree, options, cfg), options); source = 'diff'; }
  const cards = options.card ? splitList(options.card).map((k) => k.toUpperCase()) : (prev.cards && prev.cards.length ? prev.cards : cardsOf(lane.branch));
  const now = new Date().toISOString();
  doc.lanes[id] = {
    worktree: lane.worktree,
    branch: lane.branch,
    cards,
    files: [...new Set(files)].sort(),
    files_source: source,
    registered_at: prev.registered_at || now,
    updated_at: now,
    ci: prev.ci || { used: 0, limit: null, last_at: null },
  };
  const file = writeDoc(root, doc, options);
  return { lane: doc.lanes[id], file };
}

/** A lane is gone when its folder (or its .git entry) no longer exists. */
const laneAlive = (l) => Boolean(l && l.worktree && fs.existsSync(l.worktree) && fs.existsSync(path.join(l.worktree, '.git')));

function list(root, options = {}) {
  const doc = readDoc(root, options);
  const pruned = [];
  for (const [id, l] of Object.entries(doc.lanes)) {
    if (!laneAlive(l)) { pruned.push(l); delete doc.lanes[id]; }
  }
  if (pruned.length && options.prune !== false) writeDoc(root, doc, options);
  const lanes = Object.values(doc.lanes).sort((a, b) => String(a.branch).localeCompare(String(b.branch)));
  return { lanes, pruned, ci_budget_default: doc.ci_budget_default, file: lanesFile(root, { ...options, readOnly: true }) };
}

// ---------- conflicts ----------

/** Parses the old `git merge-tree <base> <a> <b>` output: the paths whose merged hunks carry conflict markers. */
function parseLegacyMergeTree(text) {
  const out = new Set();
  let current = null;
  let section = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (/^(changed in both|added in both|removed in local|removed in remote|added in local|added in remote|merged)$/.test(raw.trim()) && !raw.startsWith(' ') && !raw.startsWith('+') && !raw.startsWith('-')) {
      section = raw.trim();
      current = null;
      continue;
    }
    const m = /^ {2}(?:base|our|their|result)\s+\d+\s+[0-9a-f]+\s+(.+)$/.exec(raw);
    if (m) { current = normRel(m[1]); continue; }
    if (current && section && /^\+<<<<<<</.test(raw)) out.add(current);
  }
  return [...out].sort();
}

/** Textual merge of two branches without touching any worktree. */
function mergePair(root, a, b, options = {}) {
  const r = gitRun(options, root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', a, b]);
  if (r.status === 0) return { clean: true, paths: [], mode: 'write-tree' };
  if (r.status === 1 && /^[0-9a-f]{7,}/.test(r.stdout.trim())) {
    return { clean: false, paths: [...new Set(lines(r.stdout).slice(1).map(normRel))].sort(), mode: 'write-tree' };
  }
  // git < 2.38: no --write-tree. The trivial three-way merge over the merge base (or the given base).
  const mb = gitRun(options, root, ['merge-base', a, b]);
  const base = mb.status === 0 && mb.stdout.trim() ? mb.stdout.trim() : options.base;
  if (!base) return { clean: null, paths: [], mode: 'legacy', error: `sem base comum entre ${a} e ${b}` };
  const legacy = gitRun(options, root, ['merge-tree', base, a, b]);
  if (legacy.status !== 0) return { clean: null, paths: [], mode: 'legacy', error: (legacy.stderr || r.stderr).trim().split('\n')[0] };
  const paths = parseLegacyMergeTree(legacy.stdout);
  return { clean: paths.length === 0, paths, mode: 'legacy' };
}

/** The concrete files of a lane: its literal entries plus the branch diff files that match its globs. */
function touchedFiles(root, lane, base, options = {}) {
  const literal = (lane.files || []).filter((f) => !isGlob(f));
  const globs = (lane.files || []).filter(isGlob).map((g) => globToRegex(g));
  const out = new Set(literal);
  if (globs.length && base && lane.branch) {
    for (const f of lines(gitRun(options, root, ['diff', '--name-only', `${base}...${lane.branch}`]).stdout)) {
      const p = normRel(f);
      if (globs.some((re) => re.test(p))) out.add(p);
    }
  }
  return out;
}

function matcher(lane) {
  const literal = new Set((lane.files || []).filter((f) => !isGlob(f)));
  const globs = (lane.files || []).filter(isGlob).map((g) => globToRegex(g));
  return (p) => literal.has(p) || globs.some((re) => re.test(p));
}

function overlap(root, a, b, base, options = {}) {
  const out = new Set();
  const ma = matcher(a);
  const mb = matcher(b);
  for (const p of touchedFiles(root, a, base, options)) if (mb(p)) out.add(p);
  for (const p of touchedFiles(root, b, base, options)) if (ma(p)) out.add(p);
  const globsB = new Set((b.files || []).filter(isGlob));
  for (const g of (a.files || []).filter(isGlob)) if (globsB.has(g)) out.add(g);
  return [...out].sort();
}

function conflicts(root, options = {}) {
  const { lanes, pruned } = list(root, options);
  const base = resolveBase(root, options);
  const seen = new Set();
  const open = [];
  const skipped = [];
  for (const l of lanes) {
    if (!l.branch || l.branch === 'HEAD') { skipped.push({ worktree: l.worktree, why: 'HEAD destacado' }); continue; }
    if (seen.has(l.branch)) continue;
    if (!refExists(options, root, `refs/heads/${l.branch}`)) { skipped.push({ worktree: l.worktree, branch: l.branch, why: 'branch não existe mais' }); continue; }
    seen.add(l.branch);
    open.push(l);
  }
  const pairs = [];
  for (let i = 0; i < open.length; i += 1) {
    for (let j = i + 1; j < open.length; j += 1) {
      const a = open[i];
      const b = open[j];
      const m = mergePair(root, a.branch, b.branch, { ...options, base });
      const shared = m.clean ? overlap(root, a, b, base, options) : [];
      if (m.clean === false || m.clean === null || shared.length) {
        pairs.push({
          a: { branch: a.branch, worktree: a.worktree, cards: a.cards || [] },
          b: { branch: b.branch, worktree: b.worktree, cards: b.cards || [] },
          kind: m.clean === false ? 'conflict' : m.clean === null ? 'error' : 'overlap',
          paths: m.clean === false ? m.paths : shared,
          mode: m.mode,
          ...(m.error ? { error: m.error } : {}),
        });
      }
    }
  }
  const conflictCount = pairs.filter((p) => p.kind === 'conflict').length;
  return { base, lanes: open.length, pairs, conflicts: conflictCount, overlaps: pairs.filter((p) => p.kind === 'overlap').length, errors: pairs.filter((p) => p.kind === 'error').length, skipped, pruned, ok: conflictCount === 0 };
}

// ---------- CI budget ----------

function limitOf(lane, doc, cfg) {
  if (lane && lane.ci && Number.isFinite(Number(lane.ci.limit)) && lane.ci.limit !== null) return Number(lane.ci.limit);
  if (doc.ci_budget_default !== null && doc.ci_budget_default !== undefined && Number.isFinite(Number(doc.ci_budget_default))) return Number(doc.ci_budget_default);
  const c = cfg && cfg.lanes && cfg.lanes.ci_budget;
  return c !== undefined && c !== null && Number.isFinite(Number(c)) ? Number(c) : null;
}

/** The current lane's record, created (without files) when the worktree never registered. */
function ensureLane(root, doc, options) {
  const lane = currentLane(root, options);
  const id = normAbs(lane.worktree);
  if (!doc.lanes[id]) {
    const now = new Date().toISOString();
    doc.lanes[id] = { worktree: lane.worktree, branch: lane.branch, cards: cardsOf(lane.branch), files: [], files_source: 'none', registered_at: now, updated_at: now, ci: { used: 0, limit: null, last_at: null } };
  }
  if (!doc.lanes[id].ci) doc.lanes[id].ci = { used: 0, limit: null, last_at: null };
  return { id, lane: doc.lanes[id], worktree: lane.worktree };
}

function budgetRows(doc, cfg) {
  return Object.values(doc.lanes).filter(laneAlive).map((l) => {
    const limit = limitOf(l, doc, cfg);
    const used = Number((l.ci && l.ci.used) || 0);
    return { worktree: l.worktree, branch: l.branch, cards: l.cards || [], used, limit, over: limit !== null && used > limit, last_at: (l.ci && l.ci.last_at) || null };
  }).sort((a, b) => String(a.branch).localeCompare(String(b.branch)));
}

function budget(root, options = {}) {
  const doc = readDoc(root, options);
  const cfg = readConfig(currentLane(root, options).worktree);
  let changed = null;
  if (options.set !== undefined && options.set !== null) {
    const n = String(options.set).toLowerCase() === 'none' ? null : Number(options.set);
    if (n !== null && (!Number.isInteger(n) || n < 0)) throw new Error('--set espera um inteiro ≥ 0 (ou "none" para tirar o limite)');
    if (options.all) { doc.ci_budget_default = n; changed = { scope: 'all', limit: n }; }
    else { const { lane } = ensureLane(root, doc, options); lane.ci.limit = n; lane.updated_at = new Date().toISOString(); changed = { scope: 'lane', branch: lane.branch, limit: n }; }
    writeDoc(root, doc, options);
  }
  const rows = budgetRows(doc, cfg);
  const cur = normAbs(currentLane(root, options).worktree);
  const current = rows.find((r) => normAbs(r.worktree) === cur) || null;
  return { rows, current, changed, ci_budget_default: doc.ci_budget_default, config_ci_budget: cfg.lanes && cfg.lanes.ci_budget !== undefined ? cfg.lanes.ci_budget : null };
}

/** +1 CI dispatch on the current lane. `over` when the count passed the limit (the caller exits 3; nothing blocks). */
function ciDispatched(root, options = {}) {
  const doc = readDoc(root, options);
  const { lane, worktree } = ensureLane(root, doc, options);
  const cfg = readConfig(worktree);
  lane.ci.used = Number(lane.ci.used || 0) + 1;
  lane.ci.last_at = new Date().toISOString();
  if (options.note) lane.ci.last_note = String(options.note).slice(0, 200);
  writeDoc(root, doc, options);
  const limit = limitOf(lane, doc, cfg);
  return { branch: lane.branch, worktree: lane.worktree, used: lane.ci.used, limit, over: limit !== null && lane.ci.used > limit };
}

module.exports = { register, list, conflicts, budget, ciDispatched, mergePair, parseLegacyMergeTree, changedFiles, resolveBase, lanesFile, readDoc, overlap };
