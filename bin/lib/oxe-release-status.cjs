'use strict';

/**
 * 1.23.1 — OxeSpace 29/11 (backlog item 8): the release readiness board. `oxe-cc release status <version>` answers
 * "what is left for the tag?" in one read-only command:
 *   - the release-blocker cards (`release.blocker_jql`, default `fixVersion = "{version}" AND labels = release-blocker`,
 *     scoped to the ALM project when the JQL names none), through the ALM provider's `searchByJql`;
 *   - per card: its Jira status, its merged PRs (`mergedPrsByKey`) and open PRs (`gh pr list --search <KEY>`), the CI
 *     of each open PR head (`ciOnHead` of the ship queue), the merge-train gate from the labels (queued / ready /
 *     ejected) and the open follow-ups (issue links "relates" / "is blocked by" that are not done);
 *   - a verdict: "pronto para a tag" or "faltam N: …";
 *   - 1.23.2 (oxespace 30/11): drift between each card's PR state and its Jira status category (`drift`,
 *     `drift_summary`), see driftOf; a done card whose closing PR merged and whose only open PRs reference it
 *     ("Refs" / "Parte de" / key in title or branch, no "Fecha") is a follow-up (`follow_up_prs`), not drift.
 * `release-readiness` (gates, assets, board versions) stays as it was; this is the card/PR view of the same question.
 * Side effects are injectable: `http` (Jira), `env`, `ghSpawn` (gh). Nothing is written anywhere.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const alm = require('./oxe-alm.cjs');
const almPrs = require('./oxe-alm-prs.cjs');
const shipQueue = require('./oxe-ship-queue.cjs');
const mergeTrain = require('./oxe-merge-train.cjs');

const DEFAULT_BLOCKER_JQL = 'fixVersion = "{version}" AND labels = release-blocker';
const DEFAULT_DONE_STATES = ['done', 'concluído', 'concluido', 'closed', 'fechado', 'resolved', 'homologado', 'lançado', 'lancado', 'released'];
const OPEN_PR_FIELDS = 'number,title,body,headRefName,headRefOid,statusCheckRollup,labels,isDraft,url';
const FOLLOWUP_RE = /relates|relaciona|is blocked by|é bloqueado|bloqueado por/i;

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

function ghJson(spawn, root, args) {
  const r = spawn('gh', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  if (!r || r.error || r.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(' ')}: ${String((r && (r.stderr || (r.error && r.error.message))) || 'sem resposta').trim().split('\n')[0]}`);
  try { return JSON.parse(String(r.stdout || 'null')); } catch { throw new Error(`gh ${args.slice(0, 3).join(' ')}: resposta ilegível`); }
}

/** The JQL for the version: `{version}` replaced, scoped to the ALM project when it names none. */
function blockerJql(config, cfg, version) {
  const rel = (config && config.release) || {};
  const raw = String(rel.blocker_jql || DEFAULT_BLOCKER_JQL).replace(/\{version\}/g, version);
  if (/\bproject\s*(=|in\b)/i.test(raw) || !(cfg && cfg.p && cfg.p.project)) return raw;
  const order = /\border\s+by\b[\s\S]*$/i.exec(raw);
  const body = order ? raw.slice(0, order.index).trim() : raw;
  return `project = "${cfg.p.project}" AND (${body})${order ? ` ${order[0]}` : ' ORDER BY key ASC'}`;
}

function doneStates(config, cfg) {
  const rel = (config && config.release) || {};
  const base = Array.isArray(rel.done_states) && rel.done_states.length ? rel.done_states : DEFAULT_DONE_STATES;
  const fromAlm = cfg && cfg.states ? [cfg.states.integrated, cfg.states.accepted, cfg.states.released] : [];
  return new Set([...base, ...(Array.isArray(rel.done_states) && rel.done_states.length ? [] : fromAlm)].filter(Boolean).map((s) => String(s).toLowerCase()));
}

function ciState(pr) {
  const ci = shipQueue.ciOnHead(pr);
  if (ci.ok) return { state: 'green', ...ci };
  if (ci.red.length) return { state: 'red', ...ci };
  if (ci.none) return { state: 'none', ...ci };
  return { state: 'pending', ...ci };
}

/** The train gate from the labels: ejected (merge-train:removed), queued (the queue label), ready (pr:ready). */
function gateOf(pr, tc) {
  const labels = (pr.labels || []).map((l) => String((l && l.name) || l).toLowerCase());
  const st = mergeTrain.trainState({ ...pr, state: 'OPEN', comments: pr.comments || [] }).state;
  if (st === 'left') return 'ejected';
  if (labels.includes(String(tc.queue_label).toLowerCase()) || st === 'queued' || st === 'riding') return 'queued';
  if (labels.includes(String(tc.ready_label).toLowerCase())) return 'ready';
  return 'none';
}

// only for merged_not_done (code on main, board behind): a possibility, oxe-cc alm doctor checks the jira-sync runs
const DRIFT_HINT = 'pode ser o sync do Jira atrasado: confira com oxe-cc alm doctor (verifica as execuções do jira-sync)';

/**
 * oxespace 30/11: the Jira sync failed silently for two days and `release status` echoed the stale statuses. The PR
 * state of a card is the source of truth for "is the code in"; its Jira status category is cross-checked against it.
 *   pr_state: open (an open PR outside the train) | queued (every open PR in the merge train) | merged | none.
 *   drift kinds:
 *     - merged_not_done: a PR that closes the card (Fecha / key in title or branch) merged, no PR open, card not done.
 *       A WARNING, not a blocker: the code is on main, only the board is behind.
 *     - done_pr_open / done_pr_queued: card done in Jira while a PR of it is still open or in the train. The open PR
 *       still blocks the tag on its own (as in 1.23.1); drift only says that Jira ran ahead of the code.
 *   "Parte de" PRs alone never make merged_not_done: the rest of the card may not have a PR yet.
 *   follow_up (oxespace 30/11, 7 false drifts on the real train): the card is done, a closing PR of it merged and every
 *   open PR only REFERENCES it (link "reference": Refs / Parte de / Relates / key in title or branch, no Fecha line).
 *   The card went to "Na main" by its closing PR; the follow-up PR is open on its own. Not drift, and the card does
 *   not block the tag on its own (it is ✓). The open follow-up PR still does, as its own "faltam" item (once, even
 *   when it references several cards; not again when another blocker card of the board already lists it).
 */
function isFollowUp(row) {
  return Boolean(row.done && row.open_prs.length && row.open_prs.every((p) => p.link === 'reference')
    && row.merged_prs.some((p) => p.kind !== 'partial'));
}

function prStateOf(row) {
  if (isFollowUp(row)) return 'follow_up';
  if (row.open_prs.length) return row.open_prs.every((p) => p.gate === 'queued') ? 'queued' : 'open';
  return row.merged_prs.length ? 'merged' : 'none';
}

function driftOf(row, opts = {}) {
  const shown = row.status ? `"${row.status}"` : 'sem status';
  if (row.pr_state === 'merged' && !row.done) {
    const closing = row.merged_prs.filter((p) => p.kind !== 'partial');
    if (!closing.length) return null;
    const prs = closing.map((p) => `#${p.pr}`).join(', ');
    // oxespace 30/11 (live check of 81a9886): minutes after a merge the card is still "Na fila" because jira-sync runs on
    // a 15-minute cron (and on PR close). Within release.sync_grace_minutes (default 20) of the latest merge it is the
    // sync catching up, not drift: said as such, non-blocking, and kept out of the drift list.
    const graceMs = Math.max(0, Number(opts.graceMinutes != null ? opts.graceMinutes : 20)) * 60_000;
    const last = Math.max(...closing.map((p) => Date.parse(p.merged_at || '') || 0));
    const now = opts.now != null ? Number(opts.now) : Date.now();
    if (graceMs > 0 && last > 0 && now - last < graceMs) {
      const mins = Math.max(0, Math.round((now - last) / 60_000));
      return { kind: 'sync_pending', blocking: false, prs: closing.map((p) => p.pr), text: `aguardando o sync do Jira: PR ${prs} mergeado há ${mins} min, card ainda ${shown}` };
    }
    return { kind: 'merged_not_done', blocking: false, prs: closing.map((p) => p.pr), text: `PR ${prs} mergeado, card ainda ${shown}` };
  }
  if (row.done && (row.pr_state === 'open' || row.pr_state === 'queued')) {
    const prs = row.open_prs.map((p) => `#${p.pr}`).join(', ');
    const where = row.pr_state === 'queued' ? 'na fila do trem' : 'ainda aberto';
    return { kind: row.pr_state === 'queued' ? 'done_pr_queued' : 'done_pr_open', blocking: true, prs: row.open_prs.map((p) => p.pr), text: `card ${shown} (concluído no Jira), PR ${prs} ${where}` };
  }
  return null;
}

const GATE_TXT = { queued: 'na fila do trem', ready: 'pronto (fora da fila)', ejected: 'ejetado do trem', none: 'fora do trem' };
const CI_TXT = { green: 'CI verde', red: 'CI vermelho', pending: 'CI pendente', none: 'sem CI' };

/**
 * The open follow-ups of a card from its Jira issue links. null when they could not be read.
 * `sink` (optional) receives the card's own statusCategory key from the same GET: the JQL search does not return it.
 */
async function followUps(rest, key, done, sink) {
  // oxespace 30/11: the same read also brings the card's status, for the PR x Jira drift check (no extra call)
  const r = await rest.request('GET', `${rest.site}/rest/api/3/issue/${encodeURIComponent(key)}?fields=issuelinks,status`);
  if (sink && r && r.fields && r.fields.status && r.fields.status.statusCategory) {
    sink.category = String(r.fields.status.statusCategory.key || '').toLowerCase() || null;
  }
  const out = [];
  for (const link of (r && r.fields && r.fields.issuelinks) || []) {
    const t = link.type || {};
    const other = link.inwardIssue || link.outwardIssue;
    if (!other) continue;
    const relation = link.inwardIssue ? t.inward : t.outward;
    if (!FOLLOWUP_RE.test(`${relation || ''} ${t.name || ''}`)) continue;
    // "Blocks": only the side where THIS card is blocked (inward "is blocked by"); "this blocks X" is not a follow-up
    if (/block/i.test(t.name || '') && !/blocked by|bloqueado por|é bloqueado/i.test(relation || '')) continue;
    const f = other.fields || {};
    const status = f.status ? f.status.name : null;
    const cat = f.status && f.status.statusCategory ? String(f.status.statusCategory.key || '').toLowerCase() : '';
    if (cat === 'done' || (status && done.has(String(status).toLowerCase()))) continue;
    out.push({ key: other.key, relation: relation || t.name || null, status, summary: f.summary || '' });
  }
  return out;
}

async function releaseStatus(root, version, options = {}) {
  const v = String(version || '').trim();
  if (!v) throw new Error('uso: oxe-cc release status <versão> [--json]');
  const rootAbs = path.resolve(root || process.cwd());
  let config = options.config || readConfig(rootAbs);
  if ((!config.alm || !config.alm.provider) && typeof options.inheritAlm === 'function') {
    const inh = options.inheritAlm(rootAbs);
    if (inh && inh.alm) config = { ...config, alm: inh.alm };
  }
  const cfg = alm.almConfig(config, { defaultProgram: path.basename(rootAbs) });
  if (!cfg) throw new Error('ALM não configurado: release status lê os cards release-blocker do Jira (bloco "alm" do .oxe/config.json)');
  if (cfg.provider !== 'jira') throw new Error(`${cfg.provider}: release status ainda só lê Jira`);
  if (cfg.transport === 'mcp') throw new Error('release status lê o quadro pela API REST; com alm.transport "mcp", consulte pela ferramenta MCP da sessão');
  const env = options.env || process.env;
  const problems = alm.checkConfig(cfg, env);
  if (problems.length) throw new Error(`ALM: ${problems.join('; ')}`);

  const jql = blockerJql(config, cfg, v);
  const prov = alm.provider(cfg, { http: options.http, env, sleep: options.sleep, readOnly: true, userEnv: options.userEnv });
  const cards = await prov.searchByJql(jql, { max: 200 });
  const done = doneStates(config, cfg);
  const tc = shipQueue.trainConfig(config);
  const ghSpawn = options.ghSpawn || spawnSync;
  const errors = [];
  const notes = [];

  let merged = new Map();
  try { merged = almPrs.mergedPrsByKey(rootAbs, cfg, { ghSpawn, repo: options.repo }); } catch (err) { errors.push(`PRs mergeados: ${err.message}`); }

  const rest = alm.jiraRest(cfg, { http: options.http, env, sleep: options.sleep, readOnly: true, userEnv: options.userEnv });
  let followUpsRead = options.followUps !== false;
  if (!followUpsRead) notes.push('follow-ups não lidos (--no-follow-ups)');

  const rows = [];
  for (const card of cards) {
    const key = String(card.key).toUpperCase();
    const row = { key, summary: card.summary || '', status: card.status || null, done: Boolean(card.status && done.has(String(card.status).toLowerCase())), merged_prs: merged.get(key) || [], open_prs: [], follow_ups: null, missing: [] };
    try {
      const args = ['pr', 'list', '--search', key, '--state', 'open', '--limit', '50', '--json', OPEN_PR_FIELDS];
      if (options.repo) args.push('-R', options.repo);
      const prs = ghJson(ghSpawn, rootAbs, args) || [];
      for (const pr of prs) {
        // gh's search is fuzzy (OXS-12 finds OXS-123): keep the PRs whose title, branch or body really cite the key
        const m = almPrs.prMarkers([pr.title, pr.headRefName, pr.body], cfg);
        if (![...m.closes, ...m.partial, ...m.bare].includes(key)) continue;
        const ci = ciState(pr);
        // oxespace 30/11: how the PR names the card — a "Fecha/Fixes/Closes <KEY>" line in the BODY closes it; anything
        // else (Refs / Parte de / Relates, the key only in the title or branch) references it. The title is left out on
        // purpose: prMarkers reads a conventional "fix: OXS-1 …" title as "Fixes OXS-1".
        const link = almPrs.prMarkers([pr.body], cfg).closes.includes(key) ? 'closes' : 'reference';
        row.open_prs.push({ pr: pr.number, link, title: pr.title || '', url: pr.url || null, head: pr.headRefOid || null, draft: Boolean(pr.isDraft), ci: ci.state, red: ci.red.map((c) => c.name), pending: ci.pending.map((c) => c.name), gate: gateOf(pr, tc) });
      }
    } catch (err) { errors.push(`${key}: PRs abertos: ${err.message}`); row.missing.push('PRs abertos ilegíveis'); }
    const sink = { category: null };
    if (followUpsRead) {
      try { row.follow_ups = await followUps(rest, key, done, sink); } catch (err) {
        // links are a bonus: one failure turns the column off with a note, it does not fail the board
        followUpsRead = false;
        notes.push(`follow-ups não lidos (${String(err.message).split('\n')[0].slice(0, 160)})`);
        row.follow_ups = null;
      }
    }
    // oxespace 30/11: statusCategory (new / indeterminate / done) when Jira gave it; a configured done state name
    // ("Na main") still counts as done even when its category is indeterminate
    row.status_category = sink.category;
    if (sink.category === 'done') row.done = true;
    row.pr_state = prStateOf(row);
    row.follow_up_prs = row.pr_state === 'follow_up' ? row.open_prs.map((p) => p.pr) : [];
    row.follow_up_text = row.follow_up_prs.length ? `follow-up PR aberto: ${row.follow_up_prs.map((n) => `#${n}`).join(', ')}` : null;
    row.drift = driftOf(row, { graceMinutes: ((config && config.release) || {}).sync_grace_minutes, now: options.now });
    // a merged closing PR with a stale card is a warning, not a "faltam" item: the code is in
    if (!row.done && !(row.drift && (row.drift.kind === 'merged_not_done' || row.drift.kind === 'sync_pending'))) row.missing.push(`status "${row.status || '?'}"`);
    // a follow-up PR does not hold the card back: the card is done and its closing PR is on main
    if (!row.follow_up_prs.length) for (const p of row.open_prs) row.missing.push(`#${p.pr} aberto (${CI_TXT[p.ci]}, ${GATE_TXT[p.gate]})`);
    if (!row.done && !row.open_prs.length && !row.merged_prs.length) row.missing.push('sem PR');
    for (const f of row.follow_ups || []) row.missing.push(`follow-up ${f.key} (${f.status || '?'})`);
    row.ready = row.missing.length === 0;
    rows.push(row);
  }
  if (!followUpsRead) for (const r of rows) r.follow_ups = null;
  if (!cards.length) notes.push(`nenhum card na JQL — confira release.blocker_jql e o nome da versão no Jira (${jql})`);

  const pending = rows.filter((r) => !r.ready);
  // the open follow-up PRs: their own items, deduped, skipped when a pending card already lists them
  const listed = new Set(pending.flatMap((r) => (r.follow_up_prs.length ? [] : r.open_prs.map((p) => p.pr))));
  const followUpOpen = new Map();
  for (const r of rows) {
    for (const p of r.follow_up_prs.length ? r.open_prs : []) {
      if (listed.has(p.pr)) continue;
      if (!followUpOpen.has(p.pr)) followUpOpen.set(p.pr, { ...p, keys: [] });
      followUpOpen.get(p.pr).keys.push(r.key);
    }
  }
  const followUpItems = [...followUpOpen.values()].sort((a, b) => a.pr - b.pr);
  const ready = pending.length === 0 && followUpItems.length === 0 && errors.length === 0;
  const parts = [
    ...pending.map((r) => `${r.key} (${r.missing.join('; ')})`),
    ...followUpItems.map((p) => `follow-up #${p.pr} de ${p.keys.join(', ')} (${CI_TXT[p.ci]}, ${GATE_TXT[p.gate]})`),
  ];
  const failed = errors.length ? `${errors.length} leitura(s) falharam — o quadro está incompleto` : '';
  const verdict = ready ? 'pronto para a tag'
    : parts.length ? `faltam ${parts.length}: ${parts.join(', ')}${failed ? ` · ${failed}` : ''}`
      : `não dá para afirmar: ${failed}`;
  const syncPending = rows.filter((r) => r.drift && r.drift.kind === 'sync_pending').map((r) => ({ key: r.key, status: r.status, ...r.drift }));
  const drift = rows.filter((r) => r.drift && r.drift.kind !== 'sync_pending').map((r) => ({ key: r.key, status: r.status, status_category: r.status_category, pr_state: r.pr_state, ...r.drift }));
  const staleBoard = drift.some((d) => d.kind === 'merged_not_done');
  const driftSummary = drift.length ? `${drift.length} ${drift.length === 1 ? 'card' : 'cards'} com drift entre PR e Jira${staleBoard ? ` — ${DRIFT_HINT}` : ''}` : null;
  const followUpPrs = [...new Set(rows.flatMap((r) => r.follow_up_prs))].sort((a, b) => a - b);
  return { version: v, jql, cards: rows, follow_ups_read: followUpsRead, errors, notes, ready, verdict, drift, drift_summary: driftSummary, sync_pending: syncPending, follow_up_prs: followUpPrs };
}

module.exports = { releaseStatus, blockerJql, gateOf, ciState, followUps, prStateOf, driftOf, isFollowUp, DEFAULT_BLOCKER_JQL };
