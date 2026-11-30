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
  const refs = root ? workflowsUsingSecret(root, tokenName) : [];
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
  const st = await rest.request('GET', `${rest.site}/rest/api/3/project/${cfg.p.project}/statuses`);
  const statusNames = new Map();
  for (const t of st || []) for (const s of t.statuses || []) statusNames.set(String(s.name).toLowerCase(), s);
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
    const boards = await rest.request('GET', `${rest.site}/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(cfg.p.project)}`);
    const board = boards && boards.values && boards.values[0];
    if (!board) check('quadro', false, 'nenhum quadro do projeto');
    else {
      const conf = await rest.request('GET', `${rest.site}/rest/agile/1.0/board/${board.id}/configuration`);
      const cols = ((conf && conf.columnConfig && conf.columnConfig.columns) || []).map((c) => ({ name: c.name, statuses: (c.statuses || []).map((s) => String(s.id)) }));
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

// ── the repository's Jira sync workflow (oxespace 30/11) ─────────────────────────────────────────────────────────

/** The workflow files under .github/workflows that reference the secret (`secrets.<name>`). */
function workflowsUsingSecret(root, name) {
  const dir = path.join(root, '.github', 'workflows');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f)); } catch { return []; }
  const re = new RegExp(`secrets\\.${name}\\b`);
  return files.filter((f) => { try { return re.test(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return false; } }).map((f) => `.github/workflows/${f}`);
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
  const note = (detail) => ({ name, ok: true, info: true, detail });
  if (!fs.existsSync(path.join(root, '.github', 'workflows', wf))) return note(`sem .github/workflows/${wf} neste repositório: não conferido (alm.sync_workflow muda o nome)`);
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
  return { name, ok: true, run_id: run.databaseId, detail: `último ${wf} (${when}, ${run.conclusion || run.status || '?'}): nenhuma resposta 401/403/404 do Jira no log` };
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

module.exports = { logUsage, usageReport, intake, versionEnsure, doctor, setPriority, bugIssueType, KINDS, syncWorkflowCheck, jiraRefusals, workflowsUsingSecret, updateRepoSecret };
