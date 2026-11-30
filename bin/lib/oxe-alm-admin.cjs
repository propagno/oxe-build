'use strict';

/**
 * 1.21.2 — the ALM commands that removed the last reasons for ad-hoc scripts (coordination, 14/11: "every Jira write
 * goes through oxe-cc alm, to stress oxe-build"):
 *   intake   — a work item that does not come from a PRD (a study, a user request, a bug found in HML): created in the
 *              first column with the skeleton of its type, recorded in the ledger, confirmed by GET; writer only.
 *   doctor   — read-only: credentials, project, every stage of alm.states is a real status of the project, and the
 *              board's columns are in the stages' order.
 *   version  — `version ensure 1.5.3`: the fix version exists (created when missing); writer only.
 *   usage    — every alm command appends {at, cmd, ok, ms, error} to .oxe/alm/usage.ndjson (the stress report).
 */

const fs = require('fs');
const path = require('path');

const KINDS = ['story', 'task', 'bug', 'epic'];

/** Appends one usage record (never the values of flags that could carry secrets). */
function logUsage(projectRoot, record) {
  try {
    const dir = path.join(projectRoot, '.oxe', 'alm');
    fs.mkdirSync(dir, { recursive: true });
    const safe = { at: new Date().toISOString(), cmd: record.cmd, ok: record.ok !== false, ms: record.ms, ...(record.error ? { error: String(record.error).slice(0, 300) } : {}), ...(record.keys ? { keys: record.keys } : {}), ...(record.dry_run ? { dry_run: true } : {}) };
    fs.appendFileSync(path.join(dir, 'usage.ndjson'), `${JSON.stringify(safe)}\n`, 'utf8');
  } catch { /* the log never fails a command */ }
}

/** Summary of the usage log: per command, runs, failures, median ms. */
function usageReport(projectRoot) {
  let raw = '';
  try { raw = fs.readFileSync(path.join(projectRoot, '.oxe', 'alm', 'usage.ndjson'), 'utf8'); } catch { return { commands: [] }; }
  const by = new Map();
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    let r = null;
    try { r = JSON.parse(line); } catch { r = null; }
    if (!r || !r.cmd) continue;
    const e = by.get(r.cmd) || { cmd: r.cmd, runs: 0, failed: 0, ms: [], last_error: null };
    e.runs += 1;
    if (r.ok === false) { e.failed += 1; e.last_error = r.error || null; }
    if (Number.isFinite(r.ms)) e.ms.push(r.ms);
    by.set(r.cmd, e);
  }
  const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
  return { commands: [...by.values()].map((e) => ({ cmd: e.cmd, runs: e.runs, failed: e.failed, median_ms: med(e.ms), last_error: e.last_error })).sort((a, b) => b.runs - a.runs) };
}

/**
 * OxeSpace 15/11 (OXE-292): `--type bug` became a Task with a "bug" label — the default map says bug: 'Task'. With no
 * explicit alm.jira.types.bug, the project's own issue types decide: a "Bug" (or "Defeito" / "Erro") type is used,
 * otherwise Task with the label as before.
 * @returns {Promise<{ name: string, source: 'config'|'project'|'fallback' }>}
 */
async function bugIssueType(rest, cfg) {
  if (cfg.p.types && cfg.p.types.bug) return { name: cfg.p.types.bug, source: 'config' };
  try {
    const project = await rest.request('GET', `${rest.site}/rest/api/3/project/${encodeURIComponent(cfg.p.project)}`);
    const names = ((project && project.issueTypes) || []).filter((t) => t && !t.subtask && t.name).map((t) => t.name);
    const hit = names.find((n) => /^(bug|defeito|erro)$/i.test(String(n).trim()));
    if (hit) return { name: hit, source: 'project' };
  } catch { /* the fallback below */ }
  return { name: 'Task', source: 'fallback' };
}

/** A priority name of the Jira instance, matched case-insensitively (null when it does not exist). */
async function priorityOf(rest, name) {
  const want = String(name || '').trim();
  if (!want) return null;
  const list = await rest.request('GET', `${rest.site}/rest/api/3/priority`);
  const hit = (list || []).find((p) => p && String(p.name).toLowerCase() === want.toLowerCase());
  if (!hit) throw new Error(`prioridade "${want}" não existe no Jira (existem: ${(list || []).map((p) => p.name).join(', ') || '—'})`);
  return hit.name;
}

/**
 * `oxe-cc alm priority <KEY> <nome>` (OxeSpace 15/11, OXE-292): the writer sets a card's priority, confirmed by GET.
 */
async function setPriority(rest, cfg, key, name, input = {}) {
  const k = String(key || '').trim().toUpperCase();
  if (!new RegExp(`^${String(cfg.p.project || '[A-Z][A-Z0-9]+').toUpperCase()}-\\d+$`).test(k)) throw new Error('uso: oxe-cc alm priority <CHAVE> <nome> (ex.: OXE-292 High)');
  const priority = await priorityOf(rest, name);
  if (!priority) throw new Error('informe a prioridade (ex.: High)');
  if (input.dryRun) return { key: k, planned: { priority } };
  await rest.request('PUT', `${rest.site}/rest/api/3/issue/${k}`, { fields: { priority: { name: priority } } });
  const back = await rest.request('GET', `${rest.site}/rest/api/3/issue/${k}?fields=priority`);
  const now = back && back.fields && back.fields.priority ? back.fields.priority.name : null;
  return { key: k, priority, confirmed: now === priority, ...(now !== priority ? { read_back: now } : {}) };
}

/**
 * A new item outside the PRD/PLAN. Idempotent by its ref label (ref-<program>-<ref>) and the ledger.
 * @param {{ request: Function, site: string }} rest
 */
async function intake(rest, cfg, input, ctx) {
  const kind = String(input.type || '').toLowerCase();
  if (!KINDS.includes(kind)) throw new Error(`--type ${input.type || '(vazio)'}: use story | task | bug | epic`);
  const summary = String(input.summary || '').trim();
  if (summary.length < 6) throw new Error('informe o título do item (--summary "…")');
  const alm = require('./oxe-alm.cjs');
  const refine = require('./oxe-alm-refine.cjs');
  const ref = String(input.ref || `IN-${Date.now().toString(36).toUpperCase()}`);
  const known = alm.links(ctx.programDir);
  if (known.has(ref)) return { ref, key: known.get(ref).key, reused: true };
  // --no-program-labels (oxespace 28/11, OXE-495): a card outside the active program gets neither alm.labels nor the
  // program's name in its ref label — only ref-<ref>, the bug label and --labels
  const own = input.noProgramLabels === true;
  const label = own || cfg.ref_label === 'plain' ? `ref-${ref}` : alm.refLabel(ref, cfg);
  const labels = [...new Set([...(own ? [] : cfg.labels), label, ...(kind === 'bug' ? [cfg.p.bug_label || 'bug'] : []), ...String(input.labels || '').split(',').map((s) => s.trim()).filter(Boolean)])];
  // the description: the given file (a study, a report) or the skeleton of the type, every gap "A confirmar"
  let body;
  if (input.fromText) body = String(input.fromText);
  else {
    const skel = refine.skeleton({ key: ref, url: input.from || '', kind, type: kind, status: null, summary, description: '', description_hash: '', labels, parent: input.epic ? { key: input.epic } : null, links: [], comments: [], fix_versions: input.version ? [input.version] : [], dev: null, code_refs: [], code_refs_found: [], design_refs: [], collected_at: new Date().toISOString() });
    body = refine.descriptionBody(skel);
  }
  if (input.from && !input.fromText) body += `\n\nOrigem: ${input.from}`;
  const types = { epic: 'Epic', story: 'Story', task: 'Task', bug: 'Task', ...(cfg.p.types || {}) };
  // the project's Bug type when it has one (OXE-292); offline (dry run without credentials) keeps the map
  // oxespace 29/11: a `--type bug` that becomes a Task says so (the project has no Bug type), in the dry run and the result
  let typeNote = null;
  let typeFallback = null;
  if (kind === 'bug' && !input.offline) {
    const bt = await bugIssueType(rest, cfg);
    types.bug = bt.name;
    // oxespace 30/11: the Task + label must be said in the output and as a field of the JSON result
    if (bt.source === 'fallback') {
      const bugLabel = cfg.p.bug_label || 'bug';
      typeFallback = { requested: 'Bug', used: bt.name, label: bugLabel };
      typeNote = `projeto ${cfg.p.project} sem tipo Bug: ${input.dryRun ? 'seria criado' : 'criado'} como ${bt.name} + rótulo ${bugLabel} (ou mapeie alm.jira.types.bug)`;
    }
  }
  const priority = input.priority && !input.offline ? await priorityOf(rest, input.priority) : input.priority ? String(input.priority) : null;
  const fields = {
    project: { key: cfg.p.project },
    issuetype: { name: types[kind] },
    summary: summary.slice(0, 250),
    description: refine.mdToAdf(body),
    labels,
    ...(input.epic && kind !== 'epic' ? { parent: { key: String(input.epic) } } : {}),
    ...(input.version ? { fixVersions: [{ name: String(input.version) }] } : {}),
    ...(priority ? { priority: { name: priority } } : {}),
  };
  // oxespace 30/11: `--version 1.6.4` of a version the project does not have ended in Jira's raw HTTP 400 on the
  // POST. The version is looked up first (versionEnsure, read-only); a missing one fails before any write, unless
  // --ensure-version, which creates it first. Offline (no credential) it is not checked.
  let versionState = null;
  if (input.version && !input.offline) {
    const v = String(input.version);
    let probe = null;
    try { probe = await versionEnsure(rest, cfg, v, { dryRun: true }); } catch (err) { if (!input.dryRun) throw err; }
    versionState = probe ? (probe.exists ? 'exists' : 'missing') : null;
    if (versionState === 'missing' && !input.ensureVersion && !input.dryRun) throw new Error(versionMissingMessage(cfg, v));
  }
  if (input.dryRun) {
    // the file is checked offline too: the sections of the type, the CA format, the refine lint (a reader session
    // validates the card before handing it to the writer)
    const lint = input.fromText ? refine.lintSpec(input.fromText, kind) : null;
    const versionNote = versionState === 'missing' ? (input.ensureVersion ? `a versão ${input.version} não existe no projeto ${cfg.p.project}: --ensure-version a criaria antes do card` : versionMissingMessage(cfg, String(input.version))) : null;
    return { ref, planned: { type: types[kind], summary, labels, epic: input.epic || null, version: input.version || null, ...(versionState ? { version_exists: versionState === 'exists' } : {}), ...(versionNote ? { version_note: versionNote } : {}), priority: priority || null, description_lines: body.split('\n').length, ...(typeNote ? { type_note: typeNote } : {}), ...(typeFallback ? { type_fallback: typeFallback } : {}) },...(lint ? { lint: { ok: lint.ok, errors: lint.errors, warnings: lint.warnings, criteria: lint.criteria.length, needs_info: lint.needs_info } } : {}), offline: Boolean(input.offline) };
  }
  // 1.23.1 (oxespace 29/11, OXE-565): the dry run reported a lint failure and the --apply created the card anyway.
  // The apply runs the same lint and refuses on failure; --force-lint creates it knowingly.
  // Only a file written as a spec (acceptance criteria, or "A confirmar" marks) is held to the lint; a free description
  // (a study, a report) is still taken as it is.
  const specLike = input.fromText && (/^#{1,4}\s*Crit[ée]rios de aceite/im.test(input.fromText) || refine.TBC_RE.test(input.fromText));
  if (specLike && !input.forceLint) {
    const lintApply = refine.lintSpec(input.fromText, kind);
    // oxespace 30/11: every error, in full, one per line — the first run hid 5 missing sections behind "…"
    if (!lintApply.ok) throw Object.assign(new Error(`o arquivo não passa no lint do refine (${lintApply.errors.length} erro(s)):\n${lintApply.errors.map((e) => `    - ${e}`).join('\n')}\n  corrija e rode de novo (oxe-cc alm intake --template ${kind} mostra o esqueleto aceito), ou passe --force-lint para criar mesmo assim`), { lint: lintApply });
  }
  const found = await rest.request('GET', `${rest.site}/rest/api/3/search/jql?jql=${encodeURIComponent(`project = "${cfg.p.project}" AND labels = "${label}"`)}&fields=summary&maxResults=1`);
  if (found && found.issues && found.issues[0]) {
    alm.addLink(ctx.programDir, { ref, key: found.issues[0].key, kind, provider: 'jira', intake: true });
    return { ref, key: found.issues[0].key, reused: true };
  }
  let versionCreated = false;
  if (versionState === 'missing' && input.ensureVersion) {
    const ens = await versionEnsure(rest, cfg, String(input.version), {});
    versionCreated = Boolean(ens.created);
  }
  const created = await rest.request('POST', `${rest.site}/rest/api/3/issue`, { fields });
  alm.addLink(ctx.programDir, { ref, key: created.key, kind, provider: 'jira', intake: true });
  const back = await rest.request('GET', `${rest.site}/rest/api/3/issue/${created.key}?fields=status,fixVersions,labels,priority,issuetype`);
  const versions = ((back && back.fields && back.fields.fixVersions) || []).map((v) => v.name);
  let versionFix = null;
  if (input.version && !versions.includes(String(input.version))) {
    try { versionFix = await alm.provider(cfg, ctx.options).setFixVersion(created.key, String(input.version)); } catch (err) { versionFix = { ok: false, error: err.message }; }
  }
  const readPriority = back && back.fields && back.fields.priority ? back.fields.priority.name : null;
  return { ref, key: created.key, created: true, type: types[kind], ...(typeNote ? { type_note: typeNote } : {}), ...(typeFallback ? { type_fallback: typeFallback } : {}), ...(versionCreated ? { version_created: String(input.version) } : {}), status: back && back.fields && back.fields.status ? back.fields.status.name : null, ...(priority ? { priority: readPriority, priority_confirmed: readPriority === priority } : {}), confirmed: Boolean(back) && (!priority || readPriority === priority), ...(versionFix ? { version_set: versionFix.ok !== false } : {}) };
}

const versionMissingMessage = (cfg, v) => `versão ${v} não existe no projeto ${cfg.p.project} — rode oxe-cc alm version ensure ${v} ou use --ensure-version`;

/** `version ensure <name>`: the fix version exists in the project (created when missing). */
async function versionEnsure(rest, cfg, name, input = {}) {
  if (!name) throw new Error('uso: oxe-cc alm version ensure <nome> (ex.: 1.5.3)');
  const vs = await rest.request('GET', `${rest.site}/rest/api/3/project/${cfg.p.project}/versions`);
  const hit = (vs || []).find((v) => v.name === name);
  if (hit) return { version: name, exists: true, released: Boolean(hit.released) };
  if (input.dryRun) return { version: name, exists: false, planned: 'criar' };
  const project = await rest.request('GET', `${rest.site}/rest/api/3/project/${cfg.p.project}`);
  const created = await rest.request('POST', `${rest.site}/rest/api/3/version`, { name, projectId: Number(project.id), ...(input.releaseDate ? { releaseDate: input.releaseDate } : {}) });
  return { version: name, created: true, id: created && created.id };
}

/**
 * Read-only check of the board against alm.states: credentials (who, never the token), the project, each mapped
 * stage a real status of the project, and the board's columns in the stages' order.
 */
async function doctor(rest, cfg, options = {}) {
  const alm = require('./oxe-alm.cjs');
  const out = { ok: true, checks: [] };
  const check = (name, ok, detail) => { out.checks.push({ name, ok, detail }); if (!ok) out.ok = false; };
  const root = options.projectRoot || null;
  // oxespace 30/11: the repo's jira-sync ran for two days on a revoked secret and finished SUCCESS; the doctor reads
  // its last run. Also when the local credential fails: the secret is a different token.
  const syncCheck = () => {
    if (!root) return;
    const c = syncWorkflowCheck(root, cfg, options);
    if (c.info) out.checks.push(c); else check(c.name, c.ok, c.detail);
  };
  let me = null;
  try { me = await rest.request('GET', `${rest.site}/rest/api/3/myself`); check('credenciais', true, `autenticado (${me && me.accountType ? me.accountType : 'conta'})`); } catch (err) { check('credenciais', false, err.message); syncCheck(); return out; }
  // oxespace 30/11: a token renewed here does not renew the repo secret a workflow uses
  const tokenName = cfg.p.token_env || 'JIRA_API_TOKEN';
  const refs = root ? workflowsUsingSecret(root, tokenName, options) : [];
  if (refs.length) {
    if (options.updateSecret) { const u = updateRepoSecret(root, tokenName, options); check(u.name, u.ok, u.detail); }
    else out.checks.push({ name: 'secret do repositório', ok: true, info: true, detail: `${refs.join(', ')} usa o secret ${tokenName}: ao renovar o token local, atualize também o do repositório (gh secret set ${tokenName}, ou oxe-cc alm doctor --update-secret)` });
  } else if (options.updateSecret) out.checks.push({ name: 'secret do repositório', ok: true, info: true, detail: `nenhum workflow em .github/workflows usa ${tokenName}: nada a atualizar` });
  syncCheck();
  let project = null;
  try { project = await rest.request('GET', `${rest.site}/rest/api/3/project/${cfg.p.project}`); check('projeto', true, `${cfg.p.project} (${project.name || ''})`); } catch (err) { check('projeto', false, err.message); return out; }
  // oxespace 30/11: the issue types the project has (an intake --type bug without Bug becomes a Task)
  const typeNames = ((project && project.issueTypes) || []).filter((t) => t && !t.subtask && t.name).map((t) => t.name);
  out.issue_types = typeNames;
  if (typeNames.length) out.checks.push({ name: 'tipos de item', ok: true, info: true, detail: typeNames.join(', ') });
  const statusNames = await projectStatuses(rest, cfg.p.project);
  const mapped = alm.STAGES.filter((s) => cfg.states[s]);
  const missing = mapped.filter((s) => !statusNames.has(String(cfg.states[s]).toLowerCase()));
  check('estados', !missing.length, missing.length ? `não existem no projeto: ${missing.map((s) => `${s} → "${cfg.states[s]}"`).join(', ')}` : `${mapped.length} etapa(s) mapeada(s), todas existem`);
  // OxeSpace 15/11 (alm supersede): the done-category statuses — a workflow whose only one is the release status
  // cannot close a superseded card without it reading as shipped
  const doneNames = [...new Set([...statusNames.values()].filter((s) => s.statusCategory && s.statusCategory.key === 'done').map((s) => s.name))];
  const releaseLike = /lan[cç]ad|released?|deploy|entregue|em produ[cç][aã]o|publicad|shipped/i;
  const closable = doneNames.filter((n) => !releaseLike.test(n));
  out.done_statuses = doneNames;
  // informative (never fails the doctor): a workflow without a cancel status is valid, it only limits alm supersede
  out.checks.push({ name: 'fechar sem entregar', ok: closable.length > 0, info: true, detail: closable.length ? `status done para cancelar/substituir: ${closable.join(', ')}` : `só há status done de release (${doneNames.join(', ') || '—'}): alm supersede só fecha com --close-to ou --no-close; peça ao admin um status como "Cancelado"` });
  // OXE-292: which issue type `alm intake --type bug` will use (informative: a project without Bug is valid)
  try {
    const bt = await bugIssueType(rest, cfg);
    out.checks.push({ name: 'tipo do bug', ok: bt.source !== 'fallback', info: true, detail: bt.source === 'config' ? `alm.jira.types.bug → "${bt.name}"` : bt.source === 'project' ? `o projeto tem "${bt.name}": alm intake --type bug o usa` : 'o projeto não tem um tipo Bug: alm intake --type bug cria Task com o label bug (ou mapeie alm.jira.types.bug)' });
  } catch { /* informative */ }
  const notTracked = (cfg.track || []).filter((s) => !cfg.states[s]);
  check('track', !notTracked.length, notTracked.length ? `etapas em alm.track sem estado mapeado: ${notTracked.join(', ')}` : `o OXE move ${cfg.track.join(', ') || 'nada'}`);
  try {
    const boards = await projectBoards(rest, cfg.p.project);
    // oxespace-9a 30/11: the board chosen by `alm setup` (alm.jira.board) is the one checked; else the first one
    const board = cfg.p.board != null && cfg.p.board !== '' ? (boards.find((b) => String(b.id) === String(cfg.p.board)) || { id: cfg.p.board, name: `#${cfg.p.board}` }) : boards[0];
    if (!board) check('quadro', false, 'nenhum quadro do projeto');
    else {
      const cols = await boardColumns(rest, board.id);
      const idOf = (name) => { const s = statusNames.get(String(name).toLowerCase()); return s ? String(s.id) : null; };
      const colIndex = (stage) => cols.findIndex((c) => c.statuses.includes(idOf(cfg.states[stage])));
      const placed = mapped.map((s) => ({ s, i: colIndex(s) }));
      const off = placed.filter((p) => p.i < 0).map((p) => p.s);
      const order = placed.filter((p) => p.i >= 0);
      const outOfOrder = order.filter((p, k) => k > 0 && p.i < order[k - 1].i).map((p) => p.s);
      check('colunas', !off.length && !outOfOrder.length, off.length ? `estados fora de qualquer coluna do quadro "${board.name}": ${off.join(', ')}` : outOfOrder.length ? `colunas fora da ordem das etapas: ${outOfOrder.join(', ')}` : `quadro "${board.name}": ${cols.length} coluna(s), na ordem das etapas`);
    }
  } catch (err) { check('quadro', false, `não deu para ler o quadro (${err.message})`); }
  return out;
}

// ── Jira reads shared by `alm doctor` and `alm setup` ─────────────────────────────────────────────────────────────

/** The project's statuses, keyed by lower-case name (each one with id, name and statusCategory). */
async function projectStatuses(rest, projectKey) {
  const st = await rest.request('GET', `${rest.site}/rest/api/3/project/${projectKey}/statuses`);
  const statusNames = new Map();
  for (const t of st || []) for (const s of t.statuses || []) statusNames.set(String(s.name).toLowerCase(), s);
  return statusNames;
}

/** The project's agile boards ({ id, name, type }). */
async function projectBoards(rest, projectKey) {
  const boards = await rest.request('GET', `${rest.site}/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(projectKey)}`);
  return (boards && Array.isArray(boards.values)) ? boards.values : [];
}

/** A board's name and its columns in order, each with the ids of its statuses. */
async function boardConfiguration(rest, boardId) {
  const conf = await rest.request('GET', `${rest.site}/rest/agile/1.0/board/${boardId}/configuration`);
  const columns = ((conf && conf.columnConfig && conf.columnConfig.columns) || []).map((c) => ({ name: c.name, statuses: (c.statuses || []).map((s) => String(s.id)) }));
  return { id: conf && conf.id != null ? conf.id : boardId, name: (conf && conf.name) || null, columns };
}

async function boardColumns(rest, boardId) {
  return (await boardConfiguration(rest, boardId)).columns;
}

// ── alm setup (oxespace-9a 30/11) ─────────────────────────────────────────────────────────────────────────────────
// oxespace-9a 30/11: a new repo with a 3-column next-gen board had no `alm setup`; the only way without an agent was
// hand-editing the alm block. `alm setup` reads the board's real columns and proposes alm.states / alm.track.

const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// checked in this order: "Homologado" before "homolog", "Pronto para desenvolvimento" before "desenvolv"
const SETUP_RULES = [
  { stage: 'accepted', re: /homologad|accepted|aceit/, why: 'nome de homologado/aceito' },
  { stage: 'staging', re: /homolog|staging|\buat\b/, why: 'nome de homologação/staging' },
  { stage: 'released', re: /lancad|released?\b|em producao|publicad/, why: 'nome de lançado/released' },
  { stage: 'integrated', re: /\bmain\b|merged|integr/, why: 'nome de main/merged/integrado' },
  { stage: 'queued', re: /fila|queue/, why: 'nome de fila/queue' },
  { stage: 'ready', re: /pronto|\bready\b/, why: 'nome de pronto/ready' },
  { stage: 'verified', re: /test|\bqa\b|verificad/, why: 'nome de teste/QA' },
  { stage: 'review', re: /review|revis/, why: 'nome de revisão/review' },
  { stage: 'refinement', re: /refin/, why: 'nome de refinamento' },
  { stage: 'grooming', re: /groom/, why: 'nome de grooming' },
  { stage: 'in_progress', re: /progress|desenvolv|andamento|doing/, why: 'nome de desenvolvimento/em andamento' },
];
// the status category a stage's column usually has (breaks a tie between two columns named for the same stage)
const STAGE_CATEGORY = { intake: 'new', grooming: 'new', refinement: 'new', ready: 'new', in_progress: 'indeterminate', review: 'indeterminate', verified: 'indeterminate', queued: 'indeterminate', integrated: 'done', staging: 'done', accepted: 'done', released: 'done' };

/**
 * Proposes alm.states from the board's columns, in order. `columns`: [{ name, status, category }] where status is the
 * name of the column's (first) status and category its statusCategory key (new | indeterminate | done | null).
 * Returns { states, track, mappings: [{ column, status, category, stage, reason }], unmapped: [{ column, status, category, reason }] }.
 */
function proposeStates(columns) {
  const alm = require('./oxe-alm.cjs');
  const n = columns.length;
  const cand = columns.map((c, i) => {
    if (i === 0) return { stage: 'intake', reason: 'primeira coluna' };
    const name = fold(c.name);
    const rule = SETUP_RULES.find((r) => r.re.test(name));
    return rule ? { stage: rule.stage, reason: rule.why } : null;
  });
  const lost = new Map();
  // two columns named for the same stage: the one whose category fits the stage wins, else the first
  for (const stage of alm.STAGES) {
    const idx = cand.map((c, i) => (c && c.stage === stage ? i : -1)).filter((i) => i >= 0);
    if (idx.length < 2) continue;
    const keep = idx.find((i) => columns[i].category === STAGE_CATEGORY[stage]) ?? idx[0];
    for (const i of idx) if (i !== keep) { lost.set(i, `etapa ${stage} já ficou com a coluna "${columns[keep].name}"`); cand[i] = null; }
  }
  const taken = (stage) => cand.some((c) => c && c.stage === stage);
  // columns without a name match: an in-progress category takes in_progress; the last (done) column takes integrated
  for (let i = 1; i < n; i += 1) {
    if (cand[i] || lost.has(i)) continue;
    const cat = columns[i].category;
    if (cat === 'indeterminate' && !taken('in_progress')) cand[i] = { stage: 'in_progress', reason: 'categoria "em andamento" (nome sem etapa reconhecida)' };
    else if (i === n - 1 && (cat === 'done' || cat == null) && !taken('integrated')) cand[i] = { stage: 'integrated', reason: 'última coluna (categoria concluído), nenhuma outra ficou com integrated' };
  }
  // the board's columns must follow the stages' order (alm doctor checks it)
  const mappings = [];
  const unmapped = [];
  let last = -1;
  columns.forEach((c, i) => {
    const base = { column: c.name, status: c.status, category: c.category };
    const k = cand[i] ? alm.STAGES.indexOf(cand[i].stage) : -1;
    if (cand[i] && k > last) { mappings.push({ ...base, stage: cand[i].stage, reason: cand[i].reason }); last = k; }
    else unmapped.push({ ...base, reason: cand[i] ? `${cand[i].stage} viria antes de ${alm.STAGES[last]} (fora da ordem das etapas)` : (lost.get(i) || 'nome sem etapa reconhecida') });
  });
  const states = Object.fromEntries(mappings.map((m) => [m.stage, m.status]));
  // the OXE moves in_progress (task started); a repository workflow usually owns the rest
  const track = states.in_progress ? ['in_progress'] : alm.STAGES.filter((s) => states[s] && alm.STAGE_INFO[s].owner === 'oxe');
  return { states, track, mappings, unmapped };
}

/**
 * Reads the project and the board and proposes the states. Without `board` and with several boards, returns
 * { needs_board: true, boards } and proposes nothing.
 */
async function setupPropose(rest, input) {
  const statusNames = await projectStatuses(rest, input.project);
  const byId = new Map([...statusNames.values()].map((s) => [String(s.id), s]));
  let boardId = input.board != null && input.board !== '' ? String(input.board) : null;
  let boardName = null;
  if (!boardId) {
    const boards = await projectBoards(rest, input.project);
    if (!boards.length) throw new Error(`o projeto ${input.project} não tem quadro (board): crie um no Jira ou informe --board <id>`);
    if (boards.length > 1) return { needs_board: true, boards: boards.map((b) => ({ id: b.id, name: b.name || null, type: b.type || null })) };
    boardId = String(boards[0].id);
    boardName = boards[0].name || null;
  }
  const conf = await boardConfiguration(rest, boardId);
  if (!conf.columns.length) throw new Error(`o quadro ${boardId} não tem colunas`);
  const columns = conf.columns.map((c) => {
    const s = c.statuses.map((id) => byId.get(id)).find(Boolean);
    return { name: c.name, status: s ? s.name : c.name, category: s && s.statusCategory ? s.statusCategory.key : null };
  });
  return { board: { id: /^\d+$/.test(boardId) ? Number(boardId) : boardId, name: conf.name || boardName }, columns, ...proposeStates(columns) };
}

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Line diff of two states maps (stage: "old" → "new"). */
function statesDiff(before, after) {
  const alm = require('./oxe-alm.cjs');
  const keys = [...new Set([...alm.STAGES, ...Object.keys(before || {}), ...Object.keys(after || {})])];
  const out = [];
  for (const k of keys) {
    const a = before ? before[k] : undefined;
    const b = after ? after[k] : undefined;
    if (a === b) continue;
    if (a === undefined) out.push(`+ ${k}: "${b}"`);
    else if (b === undefined) out.push(`- ${k}: "${a}"`);
    else out.push(`~ ${k}: "${a}" → "${b}"`);
  }
  return out;
}

/**
 * The alm block to write: the user's keys are kept; provider, jira.project and jira.board come from the flags;
 * states / track only when absent (or with force). A new block gets require_apply: true.
 * Returns { block, refused, diff }.
 */
function setupBlock(cur, proposal, input) {
  const alm = require('./oxe-alm.cjs');
  const has = cur && typeof cur === 'object';
  const curStates = has && cur.states && typeof cur.states === 'object' && Object.keys(cur.states).length ? cur.states : null;
  const diff = curStates ? statesDiff(curStates, proposal.states) : [];
  // the old stage names (in_review, merged) are the same mapping
  const curCanon = curStates ? Object.fromEntries(Object.entries(curStates).map(([k, v]) => [alm.canonStage(k), v])) : null;
  const sameStates = curCanon && sameJson(Object.fromEntries(Object.entries(curCanon).sort()), Object.fromEntries(Object.entries(proposal.states).sort()));
  if (curStates && !sameStates && !input.force) return { block: null, refused: true, diff };
  const jira = { ...((has && cur.jira) || {}), project: input.project, board: proposal.board.id };
  if (!has) {
    return { block: { provider: 'jira', program: input.program, jira, ref_label: 'program', require_apply: true, states: proposal.states, track: proposal.track }, refused: false, diff };
  }
  const block = { ...cur, provider: 'jira', jira };
  if (!curStates || input.force) block.states = proposal.states;
  if (!Array.isArray(cur.track) || input.force) block.track = proposal.track;
  if (!cur.program) block.program = input.program;
  return { block, refused: false, diff: sameStates ? [] : diff };
}

const SETUP_OTHER = (p) => `alm setup: ainda só para jira; para ${p}, use /oxe-alm ou edite alm em .oxe/config.json (ver oxe/templates/CONFIG.md)`;

/**
 * `oxe-cc alm setup --provider jira --project OT [--board 3] [--site URL] [--apply] [--force]`. Read-only on Jira.
 * Without --apply (or with --dry-run) it only proposes; with --apply it merges the block into .oxe/config.json (a
 * backup first) and runs the alm doctor checks. The token is never written: the block only names the env vars.
 */
async function setup(projectRoot, options = {}) {
  const alm = require('./oxe-alm.cjs');
  const configPath = path.join(projectRoot, '.oxe', 'config.json');
  let raw = null;
  let config = {};
  if (fs.existsSync(configPath)) {
    raw = fs.readFileSync(configPath, 'utf8');
    try { config = JSON.parse(raw.replace(/^﻿/, '')) || {}; } catch (err) { throw new Error(`.oxe/config.json não é JSON válido (${err.message}): corrija antes do alm setup`); }
  }
  const curRaw = config.alm && typeof config.alm === 'object' ? config.alm : null;
  const cur = curRaw && !['none', 'false'].includes(String(curRaw.provider || '').toLowerCase()) ? curRaw : null;
  const provider = String(options.provider || (cur && cur.provider) || 'jira').toLowerCase().replace('_', '-');
  if (provider !== 'jira') throw Object.assign(new Error(SETUP_OTHER(provider)), { unsupported: true });
  const curJira = (cur && cur.jira) || {};
  const project = String(options.project || curJira.project || '').trim().toUpperCase();
  if (!project) throw new Error('informe a chave do projeto: oxe-cc alm setup --provider jira --project <CHAVE> (ex.: OT)');
  const board = options.board != null && options.board !== '' ? String(options.board) : (curJira.board != null ? String(curJira.board) : null);
  const probe = alm.almConfig({ alm: { provider: 'jira', jira: { ...curJira, project } } }, { defaultProgram: path.basename(path.resolve(projectRoot)) });
  const siteEnv = probe.p.site_env || 'JIRA_SITE';
  const names = [siteEnv, probe.p.email_env || 'JIRA_EMAIL', probe.p.token_env || 'JIRA_API_TOKEN'];
  let env = alm.credentialEnv(names, options);
  let siteNote = null;
  if (options.site) {
    const site = String(options.site).replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(site)) throw new Error(`--site ${options.site}: use a URL completa (ex.: https://empresa.atlassian.net)`);
    if (String(env[siteEnv] || '').replace(/\/+$/, '') !== site) siteNote = `o site veio de --site: defina ${siteEnv}=${site} para os outros comandos alm (o config.json não guarda o site)`;
    env = { ...env, [siteEnv]: site };
  }
  const problems = alm.checkConfig(probe, env);
  if (problems.length) throw new Error(`ALM: ${problems.join('; ')} — as credenciais ficam só nas variáveis de ambiente, nunca no .oxe/config.json`);
  const rest = alm.jiraRest(probe, { ...options, env, readOnly: true });
  const proposal = await setupPropose(rest, { project, board });
  const base = { provider, project, ...(siteNote ? { site_note: siteNote } : {}) };
  if (proposal.needs_board) return { ...base, ok: false, written: false, needs_board: true, boards: proposal.boards };
  const dryRun = Boolean(options.dryRun || !options.apply);
  const { block, refused, diff } = setupBlock(cur, proposal, { project, program: probe.program, force: options.force });
  const out = { ...base, ok: !refused, board: proposal.board, columns: proposal.columns, mappings: proposal.mappings, unmapped: proposal.unmapped, states: proposal.states, track: proposal.track, block, diff, existing: Boolean(cur), written: false, dry_run: dryRun };
  if (refused) return { ...out, refused: true, current_states: cur.states };
  if (dryRun) return out;
  if (cur && sameJson(cur, block)) {
    const same = await doctor(rest, alm.almConfig({ ...config, alm: block }, { defaultProgram: path.basename(path.resolve(projectRoot)) }), { ...options, projectRoot, env });
    return { ...out, ok: same.ok, unchanged: true, doctor: same };
  }
  let backup = null;
  if (raw != null) {
    backup = `${configPath}.bak-alm-setup-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}`;
    fs.writeFileSync(backup, raw);
  }
  // the other keys of config.json stay as they were (and where they were)
  const next = curRaw ? Object.fromEntries(Object.entries(config).map(([k, v]) => [k, k === 'alm' ? block : v])) : { ...config, alm: block };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  const dr = await doctor(rest, alm.almConfig(next, { defaultProgram: path.basename(path.resolve(projectRoot)) }), { ...options, projectRoot, env });
  return { ...out, ok: dr.ok, written: true, backup: backup ? path.relative(projectRoot, backup) : null, doctor: dr };
}

// ── the repository's Jira sync workflow (oxespace 30/11) ─────────────────────────────────────────────────────────

// oxespace-00 30/11 (live check on f518ffd): the main checkout sat on an old branch without jira-sync.yml, which
// exists on origin/main; doctor read the working tree and printed "not checked" as OK. The workflows are read from
// the default branch first (origin/HEAD, else origin/main, else origin/master), then the working tree, then gh api.

const gitRun = (root, options, args) => {
  const spawn = options.gitSpawn || require('child_process').spawnSync;
  try {
    const r = spawn('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    return r && !r.error && r.status === 0 ? String(r.stdout || '') : null;
  } catch { return null; }
};

/** Is root the top of its own git work tree? (a project inside another repo, e.g. a temp dir under a home repo, is not) */
function ownRepo(root, options = {}) {
  const top = (gitRun(root, options, ['rev-parse', '--show-toplevel']) || '').trim();
  if (!top) return false;
  const norm = (p) => { let r = path.resolve(p); try { r = fs.realpathSync.native(r); } catch { /* as is */ } return process.platform === 'win32' ? r.toLowerCase() : r; };
  return norm(top) === norm(root);
}

/** The remote default branch ref ("origin/main"), or null when the repo has no origin ref. */
function defaultBranchRef(root, options = {}) {
  if (!ownRepo(root, options)) return null;
  const head = (gitRun(root, options, ['rev-parse', '--abbrev-ref', 'origin/HEAD']) || '').trim();
  if (head && head !== 'origin/HEAD') return head;
  for (const ref of ['origin/main', 'origin/master']) if (gitRun(root, options, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) != null) return ref;
  return null;
}

/**
 * A workflow file, from the default branch, the working tree, or gh api (only when the repo has an origin remote).
 * @returns {{ text: string|null, where: string|null, ref: string|null, tried: string[] }}
 */
function resolveWorkflowFile(root, file, options = {}) {
  const rel = `.github/workflows/${file}`;
  const tried = [];
  const ref = defaultBranchRef(root, options);
  if (ref) {
    const text = gitRun(root, options, ['show', `${ref}:${rel}`]);
    if (text != null) return { text, where: ref, ref, tried };
    tried.push(ref);
  }
  try { return { text: fs.readFileSync(path.join(root, rel), 'utf8'), where: 'working tree', ref, tried }; } catch { tried.push('working tree'); }
  if (ownRepo(root, options) && gitRun(root, options, ['remote', 'get-url', 'origin']) != null) {
    const spawn = options.ghSpawn || require('child_process').spawnSync;
    try {
      const r = spawn('gh', ['api', `repos/{owner}/{repo}/contents/${rel}`], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
      const j = r && !r.error && r.status === 0 ? JSON.parse(String(r.stdout || '{}')) : null;
      if (j && j.content) return { text: Buffer.from(String(j.content), j.encoding || 'base64').toString('utf8'), where: 'gh api', ref, tried };
    } catch { /* not found through gh either */ }
    tried.push('gh api');
  }
  return { text: null, where: null, ref, tried };
}

/** The workflow files (default branch and working tree) that reference the secret (`secrets.<name>`). */
function workflowsUsingSecret(root, name, options = {}) {
  const re = new RegExp(`secrets\\.${name}\\b`);
  const hits = new Set();
  const ref = defaultBranchRef(root, options);
  if (ref) {
    const listed = gitRun(root, options, ['ls-tree', '--name-only', `${ref}:.github/workflows`]) || '';
    for (const f of listed.split(/\r?\n/).map((s) => s.trim()).filter((s) => /\.ya?ml$/i.test(s))) {
      const text = gitRun(root, options, ['show', `${ref}:.github/workflows/${f}`]);
      if (text != null && re.test(text)) hits.add(`.github/workflows/${f}`);
    }
  }
  const dir = path.join(root, '.github', 'workflows');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f)); } catch { files = []; }
  for (const f of files) { try { if (re.test(fs.readFileSync(path.join(dir, f), 'utf8'))) hits.add(`.github/workflows/${f}`); } catch { /* unreadable */ } }
  return [...hits].sort();
}

// a Jira REST answer refused in a workflow log: "Jira GET /rest/api/3/issue/OXE-5: 404", "HTTP 401 … /rest/api/3/…";
// the code is a status, never part of a key (OXE-404) or a path
const JIRA_REFUSED_RE = /\/rest\/(?:api|agile)\/[^\n]*?(?<![\w/-])(401|403|404)(?![\w/-])|(?<![\w/-])(401|403|404)(?![\w/-])[^\n]*?\/rest\/(?:api|agile)\//;

/** The Jira REST 401/403/404 lines of a `gh run view --log` text: { count, codes }. */
function jiraRefusals(log) {
  const codes = new Set();
  let count = 0;
  for (const line of String(log || '').split(/\r?\n/)) {
    const m = JIRA_REFUSED_RE.exec(line);
    if (m) { count += 1; codes.add(m[1] || m[2]); }
  }
  return { count, codes: [...codes].sort() };
}

/**
 * `alm doctor`: the last run of alm.sync_workflow (default jira-sync.yml) read through gh. Jira 401/403/404 in its log
 * fail the check (the repo secret is the likely culprit); no gh, no workflow, no repo or no run is only a note.
 * `options.ghSpawn` injects spawnSync (tests).
 */
function syncWorkflowCheck(root, cfg, options = {}) {
  const name = 'jira-sync';
  const wf = String(cfg.sync_workflow || 'jira-sync.yml');
  // oxespace-00 30/11: "not checked" is a warning (info, never fails the doctor), never an OK
  const note = (detail) => ({ name, ok: false, info: true, not_checked: true, detail });
  const found = resolveWorkflowFile(root, wf, options);
  if (found.text == null) return note(`sem .github/workflows/${wf} em ${found.tried.join(', ') || 'working tree'}: não conferido (alm.sync_workflow muda o nome)`);
  const spawn = options.ghSpawn || require('child_process').spawnSync;
  const gh = (args) => spawn('gh', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  const first = (r) => String((r && (r.stderr || (r.error && r.error.message))) || 'sem resposta').trim().split('\n')[0];
  const list = gh(['run', 'list', '--workflow', wf, '--limit', '1', '--json', 'databaseId,conclusion,createdAt,status']);
  if (!list || list.error) return note(`gh indisponível (${first(list)}): o último ${wf} não foi conferido`);
  if (list.status !== 0) return note(`gh run list --workflow ${wf}: ${first(list)} — não conferido`);
  let runs = null;
  try { runs = JSON.parse(String(list.stdout || '[]')); } catch { runs = null; }
  const run = Array.isArray(runs) ? runs[0] : null;
  if (!run || run.databaseId == null) return note(`${wf}: nenhuma execução no GitHub ainda`);
  const when = String(run.createdAt || '').replace('T', ' ').slice(0, 16) || '?';
  const view = gh(['run', 'view', String(run.databaseId), '--log']);
  if (!view || view.error || view.status !== 0) return note(`${wf} (${when}, ${run.conclusion || run.status || '?'}): log indisponível (${first(view)})`);
  const r = jiraRefusals(view.stdout);
  const secret = cfg.p.token_env || 'JIRA_API_TOKEN';
  if (r.count) return { name, ok: false, run_id: run.databaseId, refusals: r.count, detail: `o último jira-sync (${when}) teve ${r.count} respostas ${r.codes.join('/')} do Jira — o secret do repositório (${secret}) provavelmente está vencido ou revogado; atualize com gh secret set ${secret}` };
  return { name, ok: true, run_id: run.databaseId, detail: `último ${wf} (${when}, ${run.conclusion || run.status || '?'}): nenhuma resposta 401/403/404 do Jira no log (workflow lido de ${found.where})` };
}

/**
 * `alm doctor --update-secret`: `gh secret set <token_env>` with the local token on stdin — never on the command
 * line nor in the output. Runs only after the local credential passed /myself.
 */
function updateRepoSecret(root, name, options = {}) {
  const alm = require('./oxe-alm.cjs');
  const env = alm.credentialEnv([name], options);
  const token = env[name];
  const check = { name: 'secret do repositório', ok: false };
  if (!token) return { ...check, detail: `${name} vazio neste processo: nada enviado` };
  const spawn = options.ghSpawn || require('child_process').spawnSync;
  const r = spawn('gh', ['secret', 'set', name], { cwd: root, input: String(token), encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  // the error text of gh never carries the value (it came by stdin); still, it is cut to its first line
  const err = String((r && (r.stderr || (r.error && r.error.message))) || 'sem resposta').trim().split('\n')[0].split(String(token)).join('***');
  if (!r || r.error || r.status !== 0) return { ...check, detail: `gh secret set ${name} falhou: ${err}` };
  return { ...check, ok: true, detail: `gh secret set ${name}: atualizado com o token local (valor enviado por stdin)` };
}

module.exports = { logUsage, usageReport, intake, versionEnsure, doctor, setPriority, bugIssueType, KINDS, syncWorkflowCheck, jiraRefusals, workflowsUsingSecret, updateRepoSecret, defaultBranchRef, resolveWorkflowFile, projectStatuses, projectBoards, boardConfiguration, boardColumns, proposeStates, setupPropose, setupBlock, statesDiff, setup };
