'use strict';

/**
 * 1.23.1: Extracted program/phase lifecycle runtime (program init/start/status/close, phase close/work/add/
 * restore-close, signoff, program export/budget/adopt/init-from, regression repin, criterion move) from
 * `bin/lib/oxe-operational.cjs` with explicit dependency injection and zero circular require.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function createProgramRuntime(deps = {}) {
  const {
    almAutoSync,
    appendEvent,
    attachImplementationPackContracts,
    branchOpenPr,
    changedEntriesUnder,
    childEnvForProject,
    gitLines,
    gitOut,
    implicitPhaseGates,
    loadRuntimeModule,
    loadSdkParsers,
    parsePlanArtifact,
    pendingHumanEvidence,
    projectStateMd,
    readEvents,
    readJsonQuiet,
    readNdjsonQuiet,
    readPlanJsonDoc,
    readProjectConfig,
    readRunState,
    readTextIfExists,
    requireEditReason,
    resolveEffectiveSession,
    resolvePromoteBase,
    resolveRuntimeArtifactPaths,
    runRuntimeVerify,
    runtimeCiAttach,
    runtimeCommitTask,
    runtimeCommitTasksTogether,
    runtimeComplexity,
    runtimeCost,
    runtimeDefects,
    runtimeDesignBuild,
    runtimeDocsPublish,
    runtimeDossier,
    runtimePlanLint,
    runtimeProgramPhaseEdit,
    runtimeSeams,
    taskCommitShas,
    traceGateFindings,
    writeTextAtomic,
  } = deps;

  /**
   * Gate reasons for `program close` (1.21): every `phase_verify` gate green in the run's last verify, and every
   * `program_close` gate (CI, slow suites) green now. Red close gates open their CR like the verify ones.
   */
  function programCloseGateReasons(projectRoot, activeSession, ctx) {
    const out = { reasons: [], results: [] };
    if (ctx.skip) return out;
    const gatesLib = require('../oxe-phase-gates.cjs');
    const config = readProjectConfig(projectRoot);
    const parsers = loadSdkParsers();
    const planText = readTextIfExists(ctx.paths.plan);
    let plan = null;
    try {
      plan = parsers && planText ? parsePlanArtifact(parsers, planText, ctx.paths.plan) : null;
    } catch {
      plan = null;
    }
    const gates = gatesLib.readPhaseGates({ phase_gates: plan && plan.phaseGates }, config);
    // cross-review 15/11: the verify runs the IMPLICIT gates too (stub-check, nfr-*, deps, decision-*); the close read
    // only the declared ones and withdrew their open CRs as "gate removed from the plan"
    let implicit = [];
    try { implicit = implicitPhaseGates(projectRoot, ctx.state, ctx.phase && ctx.phase.id, config) || []; } catch { implicit = []; }
    // OXB-078: a CR of a gate no longer declared is withdrawn before the close counts open CRs.
    try {
      const orphanDir = ctx.paths.programDir || path.join(projectRoot, '.oxe', 'program');
      const withdrawn = require('../oxe-change.cjs').reconcileChanges(orphanDir, ctx.phase.id, plan, [], { declaredGates: [...gates, ...implicit].map((g) => g.id) });
      for (const id of withdrawn.resolved) appendEvent(projectRoot, activeSession, { type: 'ChangeResolved', run_id: ctx.run && ctx.run.run_id, payload: { id, reason: 'gate_removed' } });
    } catch { /* auxiliar */ }
    const ran = (ctx.run && ctx.run.verification_gates) || null;
    // an implicit gate RED in the last verify blocks the close like a declared one (one that did not run does not: a
    // verify of an older version never ran it)
    // close --by-ci (OxeSpace 15/11, user decision): the phase's green CI is the proof — the gates that run only in the
    // phase verify are not asked; they are listed in the close record instead (out.verify_gates_skipped)
    if (ctx.byCi) {
      out.verify_gates_skipped = [...implicit, ...gates].filter((g) => g && g.when === 'phase_verify').map((g) => g.id);
    } else {
      for (const g of implicit) {
        if (g && g.when === 'phase_verify' && ran && (ran.failed || []).includes(g.id)) out.reasons.push(`gate do projeto vermelho no último verify: ${g.id}`);
      }
    }
    if (!gates.length) return out;
    const verifyGates = ctx.byCi ? [] : gates.filter((g) => g.when === 'phase_verify');
    for (const g of verifyGates) {
      if (!ran || !(ran.passed || []).includes(g.id)) {
        out.reasons.push(ran && (ran.failed || []).includes(g.id)
          ? `gate do projeto vermelho no último verify: ${g.id}`
          : `gate do projeto não rodou no verify da fase: ${g.id} (rode oxe-cc runtime verify)`);
      }
    }
    const programDir = ctx.paths.programDir || path.join(projectRoot, '.oxe', 'program');
    const checks = gatesLib.gateChecks(gates, 'program_close', { programDir, phase: ctx.phase.id, defaultRunner: config.phase_gates_runner || null });
    for (const check of checks) {
      // Same env policy as every runtime child (OXB-042): no node:test context, no live-app tokens or secrets.
      const gateEnv = childEnvForProject(projectRoot, process.env);
      const res = spawnSync(check.command, { cwd: projectRoot, shell: true, encoding: 'utf8', timeout: check.timeout_ms, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: gateEnv });
      const result = { check_id: check.id, status: res.status === 0 ? 'pass' : 'fail', stdout: res.stdout || '', stderr: res.stderr || '', error: res.error ? String(res.error) : null };
      out.results.push(result);
      if (result.status !== 'pass') out.reasons.push(`gate do projeto vermelho no close: ${check.phase_gate} — ${gatesLib.firstErrorLines(result, 3).split(/\r?\n/).join(' · ') || 'sem saída'}`);
    }
    if (out.results.some((r) => r.status === 'pass')) {
      try {
        const reconciled = require('../oxe-change.cjs').reconcileChanges(programDir, ctx.phase.id, plan, out.results);
        for (const id of reconciled.resolved) appendEvent(projectRoot, activeSession, { type: 'ChangeResolved', run_id: ctx.run && ctx.run.run_id, payload: { id } });
      } catch { /* auxiliar */ }
    }
    if (out.results.some((r) => r.status !== 'pass')) {
      try {
        const recorded = gatesLib.recordGateFailures({ programDir, program: ctx.state, plan, checkResults: out.results });
        for (const cr of recorded.created) appendEvent(projectRoot, activeSession, { type: 'ChangeRequested', run_id: ctx.run && ctx.run.run_id, payload: { id: cr.id, class: cr.class, phase: cr.phase, criteria: [], gate: cr.gate, by: cr.by } });
      } catch { /* o close já está bloqueado pelo gate */ }
    }
    return out;
  }

  /** Sign-off humano de critérios manuais/UAT de uma fase (append-only). */
  function runtimeSignoff(projectRoot, activeSession, options = {}) {
    const programLib = require('../oxe-program.cjs');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const program = programLib.readProgram(paths.programDir);
    const phaseId = options.phase || (program && program.active_phase);
    if (!phaseId) throw new Error('Informe --phase (sem fase ativa).');
    const by = String(options.by || '').trim();
    if (!by) throw new Error('Sign-off exige --by <quem aceitou>.');
    const criteria = (Array.isArray(options.criteria) ? options.criteria : String(options.criteria || '').split(','))
      .map((c) => c.trim().toUpperCase().replace(/\.E(\d+)$/, '.e$1')).filter((c) => /^(?:A\d+(?:\.\d+|\.e\d+)?|G\d+|N\d+)$/.test(c));
    if (!criteria.length) throw new Error('Sign-off exige --criteria A8[,A9] (ou N3, A4.e2).');
    // OXB-124: the verdict is pinned to the commit it judged and to the text of each criterion.
    const verdicts = require('../oxe-verdicts.cjs');
    const head = options.head ? (gitLines(projectRoot, ['rev-parse', '--verify', `${options.head}^{commit}`]) || [])[0] || null : verdicts.headOf(projectRoot);
    // OXB-128: a standing UI criterion is signed off only with a valid UI evidence package of this commit.
    let uiEvidence = null;
    {
      const ui = require('../oxe-ui-evidence.cjs');
      const uiCrit = ui.uiStandingCriteria(readProjectConfig(projectRoot), require('../oxe-criteria-ids.cjs').standingAcceptance(projectRoot), readTextIfExists(paths.spec) || '');
      const hit = criteria.filter((c) => uiCrit.includes(c));
      if (hit.length) {
        if (!options.evidence) throw new Error(`${hit.join(', ')}: critério permanente de UI — o sign-off exige --evidence <pasta com ${ui.FILE}>`);
        const folder = path.resolve(projectRoot, options.evidence);
        const v = ui.validate(folder, { head });
        if (!v.ok) throw new Error(`${hit.join(', ')}: pacote de evidência de UI recusado:\n  - ${v.errors.join('\n  - ')}`);
        uiEvidence = { folder: path.relative(projectRoot, folder).replace(/\\/g, '/'), sha: v.doc.sha, cells: v.cells };
      }
    }
    const record = { phase: phaseId, criteria, by, at: new Date().toISOString(), note: options.note || null, evidence: options.evidence || null, head, criteria_versions: verdicts.criteriaVersions(readTextIfExists(paths.spec) || '', criteria), ...(uiEvidence ? { ui_evidence: uiEvidence } : {}) };
    const file = path.join(paths.programDir, 'signoffs.ndjson');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
    appendEvent(projectRoot, activeSession, { type: 'GateResolved', payload: { gate: 'signoff', ...record } });
    return record;
  }

  /** Phase of the program whose acceptance lists `criterion` (any status), or null. */
  function phaseOfCriterion(program, criterion) {
    if (!program || !Array.isArray(program.phases)) return null;
    const hit = program.phases.find((p) => Array.isArray(p.acceptance) && p.acceptance.includes(criterion));
    return hit ? hit.id : null;
  }

  /** Export configured in config.json (`program.export_dir`, relative to the project), or null. */
  function programExportDir(projectRoot) {
    const config = readProjectConfig(projectRoot) || {};
    const dir = config.program && typeof config.program.export_dir === 'string' ? config.program.export_dir.trim() : '';
    return dir || null;
  }

  /**
   * `oxe-cc program export [<dir>]`: copies SPEC.md, ROADMAP.md, PROGRAM.json and changes.ndjson to a tracked folder
   * (same file names), so a project that gitignores .oxe/ keeps a versioned trail. Default dir: `program.export_dir`.
   */
  function runtimeProgramExport(projectRoot, activeSession, options = {}) {
    const dirArg = options.dir || programExportDir(projectRoot);
    if (!dirArg) throw new Error('informe a pasta: oxe-cc program export --out <pasta> (ou configure "program": { "export_dir": "…" } no .oxe/config.json)');
    const target = path.resolve(projectRoot, dirArg);
    // OXB-083: never drop SPEC/ROADMAP/PROGRAM/changes into the project root (it dirtied the program worktree).
    if (path.relative(path.resolve(projectRoot), target) === '') throw new Error('a pasta de export não pode ser a raiz do projeto: use uma subpasta versionada (ex.: --out docs/oxe)');
    const rel = path.relative(path.join(projectRoot, '.oxe'), target);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error('a pasta de export não pode ficar dentro de .oxe/ (ela existe para ser versionada)');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const programDir = paths.programDir || path.join(projectRoot, '.oxe', 'program');
    const sources = [
      ['SPEC.md', paths.spec],
      ['ROADMAP.md', paths.roadmap],
      ['PROGRAM.json', path.join(programDir, 'PROGRAM.json')],
      ['changes.ndjson', path.join(programDir, 'changes.ndjson')],
    ];
    fs.mkdirSync(target, { recursive: true });
    const written = [];
    const missing = [];
    for (const [name, src] of sources) {
      if (src && fs.existsSync(src)) {
        // OXB-032: with spec_ref/roadmap_ref pointing into the export dir, the file already is the versioned copy.
        if (path.resolve(src) !== path.resolve(path.join(target, name))) fs.copyFileSync(src, path.join(target, name));
        written.push(path.relative(projectRoot, path.join(target, name)).replace(/\\/g, '/'));
      } else {
        missing.push(name);
      }
    }
    return { dir: path.relative(projectRoot, target).replace(/\\/g, '/') || '.', written, missing };
  }

  /** After an edit: refresh the configured export (never fails the edit). */
  function autoExportProgram(projectRoot, activeSession) {
    if (!programExportDir(projectRoot)) return null;
    try { return runtimeProgramExport(projectRoot, activeSession, {}); } catch (err) { return { error: err.message }; }
  }

  /**
   * OXB-C30 (8e 22/11): `oxe-cc program phase restore-close Fn --from-history --by <papel> --reason "…" [--dry-run]`.
   * A phase reopened by a CR that changed no code (the pre-C30 constraint CR of a frozen-test release reopened 152code
   * F6) gets its close back: status, closed_at and closed_commit from the last close in its history, so the close's
   * coverage stands. Refused when a code-changing CR (defect / spec_gap, not withdrawn) on the phase landed after that
   * close, or when the closed commit is gone. PROGRAM.json is never edited by hand.
   */
  function runtimeProgramPhaseRestoreClose(projectRoot, activeSession, options = {}) {
    const programLib = require('../oxe-program.cjs');
    const changeLib = require('../oxe-change.cjs');
    const dryRun = Boolean(options.dryRun);
    const { by, reason } = dryRun ? { by: String(options.by || '').trim() || '?', reason: String(options.reason || '').trim() } : requireEditReason(options);
    if (!options.fromHistory) throw new Error('informe a fonte do close: --from-history (o último close do histórico da fase)');
    const phaseId = String(options.phase || '').trim().toUpperCase();
    if (!/^F\d+$/.test(phaseId)) throw new Error('informe a fase: oxe-cc program phase restore-close Fn --from-history --by <papel> --reason "…"');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const programDir = paths.programDir || path.join(projectRoot, '.oxe', 'program');
    const program = programLib.readProgram(programDir);
    if (!program) throw new Error('sem programa (.oxe/program/PROGRAM.json)');
    const phase = program.phases.find((p) => p.id === phaseId);
    if (!phase) throw new Error(`fase ${phaseId} não existe no programa`);
    if (phase.status === 'closed') throw new Error(`fase ${phaseId} já está fechada`);
    const last = [...(phase.history || [])].reverse().find((h) => h && h.closed_at);
    if (!last) throw new Error(`fase ${phaseId} não tem close no histórico: não há o que restaurar (feche com oxe-cc runtime program close)`);
    const closedAt = Date.parse(last.closed_at);
    const blocking = changeLib.listChanges(programDir).filter((cr) => cr.phase === phaseId
      && (cr.class === 'defect' || cr.class === 'spec_gap')
      && cr.status !== 'withdrawn'
      && Number.isFinite(Date.parse(cr.at)) && Date.parse(cr.at) > closedAt);
    if (blocking.length) {
      throw new Error(`${phaseId}: ${blocking.map((cr) => `${cr.id} (${cr.class}, ${cr.status})`).join(', ')} chegou depois do close de ${last.closed_at} e muda código ou critério — a fase precisa de um close novo (oxe-cc runtime program close), ou retire o CR (runtime feedback withdraw) se ele não vale`);
    }
    if (last.closed_commit) {
      const r = spawnSync('git', ['cat-file', '-e', `${last.closed_commit}^{commit}`], { cwd: projectRoot, windowsHide: true });
      if (r.status !== 0) throw new Error(`o commit do close (${String(last.closed_commit).slice(0, 12)}) não existe neste repositório: não dá para restaurar`);
    }
    const reopenCr = last.cr ? changeLib.listChanges(programDir).find((cr) => cr.id === last.cr) || null : null;
    const out = {
      phase: phaseId, from_status: phase.status, closed_at: last.closed_at, closed_commit: last.closed_commit || null,
      reopened_at: last.reopened_at || null, reopened_by_cr: last.cr || null, reopened_by_class: reopenCr ? reopenCr.class : null,
      dry_run: dryRun,
    };
    if (dryRun) return out;
    const at = new Date().toISOString();
    const next = JSON.parse(JSON.stringify(program));
    const target = next.phases.find((p) => p.id === phaseId);
    target.status = 'closed';
    target.closed_at = last.closed_at;
    target.closed_commit = last.closed_commit || null;
    target.history = [...(target.history || []), { restored_at: at, restored_close_at: last.closed_at, from_status: phase.status, by, reason }];
    if (next.active_phase === phaseId) next.active_phase = null;
    next.updated_at = at;
    programLib.writeProgram(programDir, next);
    changeLib.appendNdjson(changeLib.changesFile(programDir), { kind: 'phase_restore_close', phase: phaseId, closed_at: last.closed_at, closed_commit: last.closed_commit || null, reopened_by_cr: last.cr || null, from_status: phase.status, by, reason, at });
    appendEvent(projectRoot, activeSession, { type: 'PhaseCloseRestored', payload: { phase: phaseId, closed_at: last.closed_at, closed_commit: last.closed_commit || null, reopened_by_cr: last.cr || null, by } });
    try { projectStateMd(projectRoot, activeSession); } catch { /* projeção auxiliar */ }
    return { ...out, export: autoExportProgram(projectRoot, activeSession) };
  }

  /**
   * `oxe-cc program phase add --after Fn --title … --requirements R14 --acceptance A42,A43 [--scope …]`: inserts phase
   * F(n+1) in ROADMAP.md and PROGRAM.json and renumbers the later phases (+1). It refuses when a phase it would renumber
   * has started (status ≠ pending, plan_ref, run_id or started_at). Change records that pointed at a renumbered phase
   * follow it; leftover textual mentions in SPEC, ROADMAP and LESSONS are reported.
   */
  function runtimeProgramPhaseAdd(projectRoot, activeSession, options = {}) {
    const specEdit = require('../oxe-spec-edit.cjs');
    const changeLib = require('../oxe-change.cjs');
    const programLib = require('../oxe-program.cjs');
    const { by, reason } = requireEditReason({ by: options.by, reason: options.reason || `nova fase depois de ${options.after}: ${options.title || ''}` });
    const effSession = resolveEffectiveSession(projectRoot, activeSession);
    const paths = resolveRuntimeArtifactPaths(projectRoot, effSession);
    const programDir = paths.programDir || path.join(projectRoot, '.oxe', 'program');
    const state = programLib.readProgram(programDir);
    if (!state) throw new Error('Sem programa. Rode `oxe-cc runtime program init`.');
    const afterId = String(options.after || '').trim().toUpperCase().replace(/^(?:FASE|PHASE)\s*/, 'F');
    const afterNorm = /^\d+$/.test(afterId) ? `F${afterId}` : afterId;
    const idx = state.phases.findIndex((p) => p.id.toUpperCase() === afterNorm);
    if (idx < 0) throw new Error(`fase ${options.after} não existe no programa`);
    const title = String(options.title || '').trim();
    if (!title) throw new Error('informe --title <nome da fase>');
    const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((x) => x.trim().toUpperCase()).filter(Boolean);
    const requirements = list(options.requirements);
    const acceptance = list(options.acceptance);
    // OxeSpace 14/11 (OxeCode F4): run twice, phase add duplicated F4/F5 and wrote the ROADMAP three times. Same title
    // right after --after → already done (idempotent, nothing written); the title or a criterion owned by another
    // phase → refused (a criterion moves with `program criterion move`).
    const normTitle = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const sameTitle = state.phases.find((p) => normTitle(p.title) === normTitle(title));
    if (sameTitle) {
      if (state.phases[idx + 1] === sameTitle) return { phase: sameTitle.id, after: afterNorm, already: true, renumbered: [], moved_change_records: 0, warnings: [`${sameTitle.id} "${sameTitle.title}" já existe depois de ${afterNorm}: nada foi gravado`], leftovers: [] };
      throw new Error(`já existe a fase ${sameTitle.id} "${sameTitle.title}" — nada foi gravado (edite-a com program phase edit ${sameTitle.id})`);
    }
    const owned = acceptance.map((a) => [a, state.phases.find((p) => (p.acceptance || []).map((x) => String(x).toUpperCase()).includes(a))]).filter(([, p]) => p);
    if (owned.length) throw new Error(`critério(s) já de outra fase: ${owned.map(([a, p]) => `${a} (${p.id})`).join(', ')} — nada foi gravado; mova com program criterion move ${owned[0][0]} --to <fase>`);
    const later = state.phases.slice(idx + 1);
    const started = later.filter((p) => p.status !== 'pending' || p.plan_ref || p.run_id || p.started_at || state.active_phase === p.id);
    if (started.length) {
      throw new Error(`não dá para inserir depois de ${afterNorm}: ${started.map((p) => `${p.id} (${p.status}${p.plan_ref ? ', com plano' : ''}${p.run_id ? ', com run' : ''})`).join(', ')} já começou — renumerar quebraria plano, runs e regressão. Insira depois da última fase iniciada.`);
    }
    const roadmapText = readTextIfExists(paths.roadmap);
    if (!roadmapText) throw new Error(`ROADMAP.md não encontrado (${paths.roadmap})`);
    const roadmapEdit = specEdit.insertRoadmapPhase(roadmapText, afterNorm, { title, requirements, acceptance, scope: options.scope });
    const n = Number(afterNorm.slice(1));
    const newId = `F${n + 1}`;
    const renumbered = [];
    const next = JSON.parse(JSON.stringify(state));
    for (const p of next.phases.slice(idx + 1)) {
      const to = `F${Number(p.id.slice(1)) + 1}`;
      renumbered.push({ from: p.id, to });
      p.id = to;
    }
    // OXB-033: dependencies follow the renumbering.
    const depMap = new Map(renumbered.map((r) => [r.from, r.to]));
    for (const p of next.phases) if (Array.isArray(p.depends_on)) p.depends_on = p.depends_on.map((d) => depMap.get(d) || d);
    if (depMap.size) {
      roadmapEdit.text = roadmapEdit.text.replace(/^(\*\*(?:Depende de|Depends on|Dependências|Dependencies):\*\*)(.*)$/gim, (_m, label, rest) => `${label}${rest.replace(/\bF(\d+)\b/g, (id) => depMap.get(id) || id)}`);
    }
    // --depends-on was accepted but not stored (OxeSpace 14/11, OxeCode F4 after F3 depending on F2): the start then
    // asked to close F3 first. Ids follow the renumbering above.
    const dependsOn = list(options.dependsOn).map((d) => (/^\d+$/.test(d) ? `F${d}` : d)).map((d) => depMap.get(d) || d);
    for (const d of dependsOn) if (!next.phases.some((p) => p.id === d)) throw new Error(`--depends-on ${d}: a fase não existe no programa`);
    next.phases.splice(idx + 1, 0, {
      id: newId, title, requirements, acceptance, scope: options.scope ? String(options.scope) : null,
      ...(dependsOn.length ? { depends_on: dependsOn } : {}),
      status: 'pending', plan_ref: null, run_id: null, started_at: null, closed_at: null, closed_commit: null, regression_ref: null, interfaces_ref: null,
    });
    next.updated_at = new Date().toISOString();
    // Ids the new phase cites must exist in the SPEC (add them with `spec add`).
    const specText = readTextIfExists(paths.spec) || '';
    const warnings = [];
    const knownA = new Set(specEdit.criteriaIds(specText));
    const knownR = new Set(specEdit.requirementIds(specText));
    for (const a of acceptance) if (!knownA.has(a)) warnings.push(`${a} não está na tabela de critérios da SPEC (oxe-cc spec add criterion ${a} …)`);
    if (knownR.size) for (const r of requirements) if (!knownR.has(r)) warnings.push(`${r} não está na tabela de requisitos da SPEC (oxe-cc spec add requirement ${r} …)`);
    // Change records follow their phase (rewritten in place: the phase id is a reference, not history).
    const changesPath = changeLib.changesFile(programDir);
    const map = new Map(renumbered.map((r) => [r.from, r.to]));
    let movedRecords = 0;
    if (map.size && fs.existsSync(changesPath)) {
      const records = changeLib.readNdjson(changesPath);
      const rewritten = records.map((r) => {
        if (r && r.phase && map.has(r.phase)) { movedRecords += 1; return { ...r, phase: map.get(r.phase) }; }
        return r;
      });
      if (movedRecords) writeTextAtomic(changesPath, rewritten.map((r) => JSON.stringify(r)).join('\n') + '\n');
    }
    programLib.writeProgram(programDir, next);
    writeTextAtomic(paths.roadmap, roadmapEdit.text);
    changeLib.appendNdjson(changesPath, { kind: 'program_edit', action: 'phase_add', phase: newId, after: afterNorm, title, requirements, acceptance, renumbered, by, reason, at: new Date().toISOString() });
    const lessonsPath = path.join(projectRoot, '.oxe', 'LESSONS.md');
    const leftovers = [
      ...specEdit.leftoverPhaseMentions(specText, renumbered, 'SPEC.md'),
      ...specEdit.leftoverPhaseMentions(roadmapEdit.text, renumbered, 'ROADMAP.md'),
      ...specEdit.leftoverPhaseMentions(readTextIfExists(lessonsPath) || '', renumbered, 'LESSONS.md'),
    ];
    appendEvent(projectRoot, activeSession, { type: 'ProgramPhaseAdded', payload: { phase: newId, after: afterNorm, renumbered, by } });
    return { phase: newId, after: afterNorm, renumbered, moved_change_records: movedRecords, warnings, leftovers, export: autoExportProgram(projectRoot, activeSession) };
  }

  function planWithoutCriteria(doc, criteria) {
    const drop = new Set(criteria);
    const next = JSON.parse(JSON.stringify(doc));
    next.acceptance_tests = (next.acceptance_tests || []).filter((t) => !t || !drop.has(t.criterion));
    const removedTasks = [];
    for (const task of next.tasks || []) {
      if (!Array.isArray(task.acceptance) || !task.acceptance.some((a) => drop.has(a))) continue;
      task.acceptance = task.acceptance.filter((a) => !drop.has(a));
      if (!task.acceptance.length && task.done !== true) removedTasks.push(task.id);
    }
    const blockers = [];
    for (const id of removedTasks) {
      const task = next.tasks.find((t) => t.id === id);
      if (task.done_commit) blockers.push(`${id} tem checkpoint (${String(task.done_commit).slice(0, 8)})`);
      const dependents = next.tasks.filter((t) => t.id !== id && !removedTasks.includes(t.id) && (t.depends_on || t.dependsOn || []).includes(id));
      if (dependents.length) blockers.push(`${dependents.map((t) => t.id).join(', ')} depende(m) de ${id}`);
    }
    if (blockers.length) throw new Error(`não dá para tirar ${criteria.join(', ')} do plano atual: ${blockers.join('; ')} — ajuste o plano (/oxe-plan) antes`);
    next.tasks = (next.tasks || []).filter((t) => !removedTasks.includes(t.id));
    return { doc: next, removedTasks, removedTests: (doc.acceptance_tests || []).filter((t) => t && drop.has(t.criterion)).map((t) => t.id || t.criterion) };
  }

  /** An execution attempt of the phase already happened: a run or a task started since the phase started. */
  function phaseAttemptRan(projectRoot, activeSession, phase) {
    const since = phase.started_at ? Date.parse(phase.started_at) : 0;
    let events = [];
    try { events = readEvents(projectRoot, activeSession); } catch { return false; }
    return events.some((e) => ['RunStarted', 'TaskStarted', 'TaskCompleted', 'ExecutorTurn'].includes(e.type) && (!since || !e.timestamp || Date.parse(e.timestamp) >= since));
  }

  /**
   * OXB-076: `oxe-cc program criterion move A3 --from F1 --to F11 --by …`: both edits are checked before anything is
   * written (remove from --from, with the plan clean-up when it is the active phase; add to --to, which must not have
   * started), then PROGRAM.json, ROADMAP and the plan are written together, with one program_edit record.
   */
  /**
   * OxeSpace 15/11 (OxeChat F3, chat-sess): a closed phase's regression record kept the pre-CR hash of a re-frozen test,
   * so every later verify failed `reg-f2-check-accept-a6: acceptance_tampered`. `program regression repin` re-pins the
   * frozen files of one criterion of a CLOSED phase to the file as committed now — audited (by, reason, from → to) and
   * only for a file whose working copy equals HEAD (an uncommitted edit is never pinned).
   */
  function runtimeProgramRegressionRepin(projectRoot, activeSession, options = {}) {
    const programLib = require('../oxe-program.cjs');
    const phaseId = String(options.phase || '').trim().toUpperCase();
    const criteria = [...new Set(String(options.criteria || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean))];
    if (!/^F\d+$/.test(phaseId) || !criteria.length || criteria.some((c) => !/^A\d+$/.test(c))) {
      throw new Error('use: oxe-cc program regression repin F<n> --criteria A<n>[,A<m>] --by <papel> --reason "<por quê>" [--dry-run]');
    }
    const { by, reason } = requireEditReason({ by: options.by, reason: options.reason });
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const programDir = paths.programDir || path.join(projectRoot, '.oxe', 'program');
    const state = programLib.readProgram(programDir);
    const phase = state && Array.isArray(state.phases) ? state.phases.find((p) => p.id === phaseId) : null;
    if (!phase) throw new Error(`${phaseId}: fase inexistente no programa`);
    if (phase.status !== 'closed') throw new Error(`${phaseId} não está fechada (status ${phase.status}): o registro de regressão só existe para fase fechada`);
    const file = path.join(programDir, 'regression', `${phaseId}.json`);
    const doc = readJsonQuiet(file);
    if (!doc || !Array.isArray(doc.checks)) throw new Error(`${phaseId}: sem registro de regressão (${path.relative(projectRoot, file)})`);
    const runtime = loadRuntimeModule();
    const git = (args) => spawnSync('git', args, { cwd: projectRoot, encoding: 'utf8', windowsHide: true });
    const changes = [];
    const problems = [];
    const seen = new Set(); // one change per check+file, even when two criteria name the same check
    for (const crit of criteria) {
      const checks = doc.checks.filter((c) => c && (String(c.acceptance_ref || '').toUpperCase() === crit || c.id === `check-accept-${crit.toLowerCase()}`) && Array.isArray(c.frozen_files) && c.frozen_files.length);
      if (!checks.length) { problems.push(`${crit}: nenhum teste congelado de ${crit} no registro de regressão de ${phaseId}`); continue; }
      for (const check of checks) {
        for (const f of check.frozen_files) {
          const rel = String(f.path || '').replace(/\\/g, '/');
          if (seen.has(`${check.id}:${rel}`)) continue;
          seen.add(`${check.id}:${rel}`);
          const abs = path.resolve(projectRoot, rel);
          if (!fs.existsSync(abs)) { problems.push(`${check.id}: ${rel} não existe`); continue; }
          if (git(['ls-files', '--error-unmatch', '--', rel]).status !== 0) { problems.push(`${check.id}: ${rel} não está versionado — commite o teste antes`); continue; }
          // fail closed: a git error (index.lock, broken repo) is not "clean"
          const st = git(['status', '--porcelain', '--', rel]);
          if (st.status !== 0) { problems.push(`${check.id}: git status falhou para ${rel} (${String(st.stderr || '').trim().split('\n')[0] || `exit ${st.status}`})`); continue; }
          if ((st.stdout || '').trim()) { problems.push(`${check.id}: ${rel} tem mudança não commitada — o repin fixa só o que está commitado`); continue; }
          const now = runtime && typeof runtime.sha256File === 'function' ? runtime.sha256File(abs) : null;
          if (!now) { problems.push(`${check.id}: não consegui calcular o sha256 de ${rel}`); continue; }
          const matches = runtime && typeof runtime.frozenFileMatches === 'function' ? runtime.frozenFileMatches(abs, f.sha256) : now === f.sha256;
          if (matches) continue; // already pinned to this content (raw, LF or CRLF form)
          changes.push({ check: check.id, criterion: crit, path: rel, from: f.sha256 || null, to: now, _f: f });
        }
      }
    }
    if (problems.length) throw new Error(`repin recusado, nada foi gravado:\n  - ${problems.join('\n  - ')}`);
    const result = { phase: phaseId, criteria, file: path.relative(projectRoot, file).replace(/\\/g, '/'), changes: changes.map(({ _f, ...c }) => c), dry_run: Boolean(options.dryRun) };
    if (options.dryRun || !changes.length) return result;
    const at = new Date().toISOString();
    for (const c of changes) c._f.sha256 = c.to;
    doc.repins = [...(Array.isArray(doc.repins) ? doc.repins : []), ...changes.map(({ _f, ...c }) => ({ at, by, reason, ...c }))];
    writeTextAtomic(file, `${JSON.stringify(doc, null, 2)}\n`);
    appendEvent(projectRoot, activeSession, { type: 'RegressionRepinned', payload: { phase: phaseId, criteria, by, reason, changes: result.changes } });
    return result;
  }

  function runtimeProgramCriterionMove(projectRoot, activeSession, options = {}) {
    const changeLib = require('../oxe-change.cjs');
    const programLib = require('../oxe-program.cjs');
    const id = String(options.id || '').trim().toUpperCase();
    if (!/^A\d+$/.test(id)) throw new Error('informe o critério: oxe-cc program criterion move A<n> --from Fn --to Fm');
    const { by, reason } = requireEditReason({ by: options.by, reason: options.reason || `mover ${id} de ${options.from} para ${options.to}` });
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const programDir = paths.programDir || path.join(projectRoot, '.oxe', 'program');
    const removal = runtimeProgramPhaseEdit(projectRoot, activeSession, { phase: options.from, removeAcceptance: id, by, reason }, { dryRun: true, moving: true });
    const addition = runtimeProgramPhaseEdit(projectRoot, activeSession, { phase: options.to, addAcceptance: id, by, reason }, { dryRun: true, moving: true, state: removal.state, roadmapText: removal.roadmapText });
    programLib.writeProgram(programDir, addition.state);
    writeTextAtomic(paths.roadmap, addition.roadmapText);
    if (removal.planChange) writeTextAtomic(removal.planChange.jsonPath, `${JSON.stringify(removal.planChange.doc, null, 2)}\n`);
    // The criterion's open CRs follow it to the new phase.
    const from = removal.record.phase;
    const to = addition.record.phase;
    const changesPath = changeLib.changesFile(programDir);
    let moved = 0;
    if (fs.existsSync(changesPath)) {
      const records = changeLib.readNdjson(changesPath).map((r) => {
        if (r && r.kind === 'cr' && r.phase === from && Array.isArray(r.criteria) && r.criteria.length === 1 && r.criteria[0] === id) { moved += 1; return { ...r, phase: to }; }
        return r;
      });
      if (moved) writeTextAtomic(changesPath, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    }
    changeLib.appendNdjson(changesPath, { kind: 'program_edit', action: 'criterion_move', criterion: id, from, to, ...(removal.planChange ? { plan_removed_tasks: removal.planChange.removedTasks, plan_removed_tests: removal.planChange.removedTests } : {}), moved_change_records: moved, by, reason, at: new Date().toISOString() });
    appendEvent(projectRoot, activeSession, { type: 'ProgramCriterionMoved', payload: { criterion: id, from, to, by } });
    return { criterion: id, from, to, plan_removed_tasks: removal.planChange ? removal.planChange.removedTasks : [], plan_removed_tests: removal.planChange ? removal.planChange.removedTests : [], moved_change_records: moved, warnings: [...removal.warnings, ...addition.warnings], export: autoExportProgram(projectRoot, activeSession) };
  }

  /**
   * OXB-036: `oxe-cc runtime program budget --mode cap|track_only [--budget-usd N] [--budget-turns N] --by <papel>
   * --reason "…"`: the program's budget policy (PROGRAM.json `budget_policy`), with the history of who decided what and
   * when. Without --mode it only reports the policy. `track_only` keeps the loop guards (suspicion rule, max turns per
   * attempt) and the spend record, with no cap; `cap` with usd/turns caps every run of every phase.
   */
  function runtimeProgramBudget(projectRoot, activeSession, options = {}) {
    const programLib = require('../oxe-program.cjs');
    const changeLib = require('../oxe-change.cjs');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const state = programLib.readProgram(paths.programDir);
    if (!state) throw new Error('Sem programa. Rode `oxe-cc runtime program init`.');
    if (!options.mode) return { policy: state.budget_policy || null, changed: false };
    const mode = String(options.mode).trim();
    if (!['cap', 'track_only'].includes(mode)) throw new Error('--mode cap | track_only');
    const { by, reason } = requireEditReason({ by: options.by, reason: options.reason });
    const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
    const usd = num(options.usd);
    const turns = num(options.turns);
    if (mode === 'cap' && !(usd > 0) && !(turns > 0)) throw new Error('--mode cap exige --budget-usd N e/ou --budget-turns N');
    if (mode === 'track_only' && (usd != null || turns != null)) throw new Error('track_only não tem teto — tire --budget-usd/--budget-turns (ou use --mode cap)');
    const at = new Date().toISOString();
    const prev = state.budget_policy || null;
    const entry = { mode, usd: mode === 'cap' ? usd : null, turns: mode === 'cap' ? turns : null, by, reason, at };
    const next = { ...state, budget_policy: { mode, usd: entry.usd, turns: entry.turns, decided_by: by, decided_at: at, history: [...((prev && prev.history) || []), entry] }, updated_at: at };
    programLib.writeProgram(paths.programDir, next);
    changeLib.appendNdjson(changeLib.changesFile(paths.programDir), { kind: 'program_edit', action: 'budget_policy', before: prev ? { mode: prev.mode, usd: prev.usd, turns: prev.turns } : null, after: { mode, usd: entry.usd, turns: entry.turns }, by, reason, at });
    appendEvent(projectRoot, activeSession, { type: 'BudgetPolicyChanged', payload: { mode, usd: entry.usd, turns: entry.turns, by } });
    return { policy: next.budget_policy, changed: true, export: autoExportProgram(projectRoot, activeSession) };
  }

  /**
   * OXB-033: is a closed phase's work on `base`? Its own commits (first-parent, non-merge, base_commit..closed_commit, not
   * only .oxe/) must each be on base — as an ancestor, as a `cherry picked from commit <sha>` trailer (how
   * `runtime promote` delivers through PRs), or as an equivalent patch (`git cherry`). F1's close commit is never an
   * ancestor of main in the promote flow, so ancestry alone is the wrong test.
   * @returns {{ checked: number, delivered: string[], missing: Array<{sha:string, subject:string}>, note: string|null }}
   */
  function phaseDeliveredOn(repoRoot, phase, base, options = {}) {
    const out = { checked: 0, delivered: [], missing: [], skipped_frozen: 0, note: null };
    // Frozen acceptance tests imported into the program branch (config parked_tests, default tests/acceptance/**) are the
    // plan's evidence, not work to promote: main gets the PR's own version of them.
    const cfg = readProjectConfig(repoRoot) || {};
    const frozenGlobs = (options.frozenGlobs || (Array.isArray(cfg.parked_tests) ? cfg.parked_tests : ['tests/acceptance/**'])).map((g) => require('../oxe-policy-rules.cjs').globToRegex(g));
    const isFrozen = (f) => frozenGlobs.some((re) => re.test(f));
    if (!phase.base_commit || !phase.closed_commit) { out.note = `${phase.id} sem base_commit/closed_commit — entrega não verificável`; return out; }
    const commits = (gitLines(repoRoot, ['rev-list', '--first-parent', '--no-merges', `${phase.base_commit}..${phase.closed_commit}`]) || []);
    const picked = new Set();
    for (const line of gitLines(repoRoot, ['log', base, '--format=%B', '--grep=cherry picked from commit']) || []) {
      const m = /cherry picked from commit ([0-9a-f]{7,40})/.exec(line);
      if (m) picked.add(m[1]);
    }
    const equivalent = new Set((gitLines(repoRoot, ['cherry', base, phase.closed_commit, phase.base_commit]) || []).filter((l) => l.startsWith('-')).map((l) => l.slice(2).trim()));
    for (const sha of commits) {
      const files = (gitLines(repoRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', sha]) || []).filter((f) => !f.startsWith('.oxe/'));
      if (!files.length) continue;
      if (files.every(isFrozen)) { out.skipped_frozen += 1; continue; }
      out.checked += 1;
      const ok = spawnSync('git', ['merge-base', '--is-ancestor', sha, base], { cwd: repoRoot, windowsHide: true }).status === 0
        || [...picked].some((p) => sha.startsWith(p) || p.startsWith(sha))
        || equivalent.has(sha);
      if (ok) out.delivered.push(sha);
      else out.missing.push({ sha, subject: ((gitLines(repoRoot, ['log', '-1', '--format=%s', sha]) || [])[0] || '').slice(0, 80) });
    }
    return out;
  }

  /**
   * OXB-033: `oxe-cc runtime program init --from <program worktree> [--phase Fn] [--base <ref>] [--allow-undelivered]`, run
   * in a NEW worktree: prepares its own .oxe/ from the program's one, to run an independent phase in parallel.
   *   copied:  SPEC/ROADMAP (unless spec_ref/roadmap_ref point to tracked files), config.json, program/PROGRAM.json (with
   *            NO active phase), changes/signoffs/decisions ndjson, regression/ and interfaces/ of closed phases, and their
   *            dossier (the handoffs "O que a próxima fase deve saber").
   *   never:   PLAN/pack/runs/events/caches/workspaces (all per worktree).
   * With --phase, each dependency of the phase must be closed there AND delivered on --base (default HEAD): every commit
   * of the dependency on base by ancestry, cherry-pick trailer or equivalent patch (phaseDeliveredOn); then the phase
   * starts here.
   */
  function runtimeProgramInitFrom(projectRoot, activeSession, options = {}) {
    const programLib = require('../oxe-program.cjs');
    const changeLib = require('../oxe-change.cjs');
    if (!options.from) throw new Error('informe a worktree do programa: oxe-cc runtime program init --from <pasta> [--phase Fn]');
    const fromRoot = path.resolve(projectRoot, String(options.from));
    if (path.resolve(fromRoot) === path.resolve(projectRoot)) throw new Error('--from é a worktree do programa; rode o init na worktree NOVA');
    const src = resolveRuntimeArtifactPaths(fromRoot, activeSession);
    const srcState = programLib.readProgram(src.programDir);
    if (!srcState) throw new Error(`${options.from} não tem programa (.oxe/program/PROGRAM.json)`);
    const dstOxe = path.join(projectRoot, '.oxe');
    const dstProgramDir = path.join(dstOxe, 'program');
    if (programLib.readProgram(dstProgramDir) && !options.force) throw new Error('esta worktree já tem programa — use --force para recriar a partir de --from');
    const runtime = requireProgramRuntime();
    const wanted = options.phase ? runtime.findPhase(srcState, options.phase) : null;
    if (options.phase && !wanted) throw new Error(`fase ${options.phase} não existe no programa de ${options.from}`);
    // Delivery of the dependencies on this worktree's base.
    const base = String(options.base || 'HEAD');
    const delivery = [];
    if (wanted) {
      if (srcState.active_phase === wanted.id) throw new Error(`${wanted.id} está ativa em ${options.from} — uma fase roda numa worktree só`);
      if (wanted.status === 'closed') throw new Error(`${wanted.id} já está fechada`);
      for (const dep of runtime.phaseDependencies(srcState, wanted)) {
        if (dep.status !== 'closed') throw new Error(`${wanted.id} depende de ${dep.id}, que não está fechada em ${options.from}`);
        const d = phaseDeliveredOn(projectRoot, dep, base);
        delivery.push({ phase: dep.id, ...d });
        // Commits that reached the base through other PRs (different patch) cannot be matched: the report lists them, and
        // the safety net is the frozen regression of the closed phases, which runs in this phase's verify. --strict-delivery blocks.
        if (d.missing.length && options.strictDelivery && !options.allowUndelivered) {
          throw new Error(`${dep.id} não está toda em ${base}: ${d.missing.length} de ${d.checked} commit(s) da fase sem equivalente (${d.missing.slice(0, 4).map((m) => `${m.sha.slice(0, 8)} ${m.subject}`).join('; ')}) — mergeie os PRs promovidos, ou rode sem --strict-delivery (a regressão congelada da fase roda no verify desta)`);
        }
      }
    }
    const copyFile = (from, to) => { if (from && fs.existsSync(from)) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); return true; } return false; };
    const copyDir = (from, to) => { if (from && fs.existsSync(from)) { fs.mkdirSync(to, { recursive: true }); fs.cpSync(from, to, { recursive: true }); return true; } return false; };
    fs.mkdirSync(dstProgramDir, { recursive: true });
    const copied = [];
    const srcConfig = readProjectConfig(fromRoot) || {};
    if (copyFile(path.join(fromRoot, '.oxe', 'config.json'), path.join(dstOxe, 'config.json'))) copied.push('config.json');
    if (!srcConfig.spec_ref && copyFile(src.spec, path.join(dstOxe, 'SPEC.md'))) copied.push('SPEC.md');
    if (!srcConfig.roadmap_ref && copyFile(src.roadmap, path.join(dstOxe, 'ROADMAP.md'))) copied.push('ROADMAP.md');
    if (!fs.existsSync(path.join(dstOxe, 'STATE.md'))) fs.writeFileSync(path.join(dstOxe, 'STATE.md'), `# STATE\n\nWorktree de fase paralela (de ${fromRoot}).\n`);
    // OXB-163: machine-local files (gitignored) the new worktree needs to build: worktree.copy_local.
    const localCopy = require('../oxe-local-config.cjs').copyLocalFiles(fromRoot, projectRoot);
    for (const f of localCopy.copied) copied.push(`${f} (local da máquina)`);
    for (const name of ['changes.ndjson', 'signoffs.ndjson', 'decisions.ndjson']) if (copyFile(path.join(src.programDir, name), path.join(dstProgramDir, name))) copied.push(`program/${name}`);
    const closed = srcState.phases.filter((p) => p.status === 'closed').map((p) => p.id);
    for (const sub of ['regression', 'interfaces']) {
      for (const id of closed) if (copyFile(path.join(src.programDir, sub, `${id}.json`), path.join(dstProgramDir, sub, `${id}.json`))) copied.push(`program/${sub}/${id}.json`);
    }
    const srcDossier = path.join(path.dirname(src.plan || path.join(fromRoot, '.oxe', 'PLAN.md')), 'dossier');
    for (const id of closed) if (copyDir(path.join(srcDossier, id), path.join(dstOxe, 'dossier', id))) copied.push(`dossier/${id}`);
    const state = JSON.parse(JSON.stringify(srcState));
    state.active_phase = null;
    state.forked_from = { root: fromRoot, active_there: srcState.active_phase || null, at: new Date().toISOString() };
    state.updated_at = new Date().toISOString();
    programLib.writeProgram(dstProgramDir, state);
    copied.push('program/PROGRAM.json (sem fase ativa)');
    changeLib.appendNdjson(changeLib.changesFile(dstProgramDir), { kind: 'program_edit', action: 'program_fork', from: fromRoot, phase: wanted ? wanted.id : null, base, delivery: delivery.map((d) => ({ phase: d.phase, checked: d.checked, missing: d.missing.map((m) => m.sha) })), allow_undelivered: Boolean(options.allowUndelivered), by: options.by || 'program init --from', at: new Date().toISOString() });
    appendEvent(projectRoot, activeSession, { type: 'ProgramForked', payload: { from: fromRoot, phase: wanted ? wanted.id : null } });
    let started = null;
    if (wanted) started = runtimeProgramStart(projectRoot, activeSession, wanted.id);
    return { copied, delivery, started: started ? started.state.active_phase : null, ...runtimeProgramStatus(projectRoot, activeSession) };
  }

  /**
   * OXB-033: `oxe-cc runtime program adopt --from <worktree>`: an independent phase ran and closed in another worktree
   * (its own .oxe/); adopt brings its close into this program — status, close data, frozen regression and interfaces —
   * so the phases that depend on it can start here, and its regression joins theirs. Only phases closed THERE and not
   * closed HERE; an active phase here is never overwritten.
   */
  function runtimeProgramAdopt(projectRoot, activeSession, options = {}) {
    const programLib = require('../oxe-program.cjs');
    const changeLib = require('../oxe-change.cjs');
    const { by, reason } = requireEditReason({ by: options.by || 'program adopt', reason: options.reason || `fases fechadas em ${options.from}` });
    if (!options.from) throw new Error('informe a worktree: oxe-cc runtime program adopt --from <pasta> [--phase Fn]');
    const fromRoot = path.resolve(projectRoot, String(options.from));
    const theirsPaths = resolveRuntimeArtifactPaths(fromRoot, activeSession);
    const theirs = programLib.readProgram(theirsPaths.programDir);
    if (!theirs) throw new Error(`${options.from} não tem programa (.oxe/program/PROGRAM.json)`);
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const ours = programLib.readProgram(paths.programDir);
    if (!ours) throw new Error('Sem programa aqui. Rode `oxe-cc runtime program init`.');
    const wanted = options.phase ? String(options.phase).toUpperCase() : null;
    const next = JSON.parse(JSON.stringify(ours));
    const adopted = [];
    const skipped = [];
    for (const tp of theirs.phases) {
      if (tp.status !== 'closed' || (wanted && tp.id !== wanted)) continue;
      const mine = next.phases.find((p) => p.id === tp.id);
      if (!mine) { skipped.push(`${tp.id}: não existe neste programa`); continue; }
      if (mine.status === 'closed') continue;
      if (next.active_phase === tp.id) { skipped.push(`${tp.id}: está ativa aqui — feche ou abandone aqui antes`); continue; }
      if (mine.title !== tp.title || JSON.stringify(mine.acceptance || []) !== JSON.stringify(tp.acceptance || [])) { skipped.push(`${tp.id}: o ROADMAP diverge entre as worktrees (título ou critérios) — alinhe antes de adotar`); continue; }
      for (const key of ['status', 'plan_ref', 'run_id', 'started_at', 'closed_at', 'closed_commit', 'base_commit', 'regression_ref', 'interfaces_ref']) if (tp[key] !== undefined) mine[key] = tp[key];
      mine.adopted_from = path.relative(projectRoot, fromRoot).replace(/\\/g, '/') || '.';
      // the phase's dossier (handoff for the phases that depend on it)
      try {
        const fromDossier = path.join(path.dirname(theirsPaths.plan || path.join(fromRoot, '.oxe', 'PLAN.md')), 'dossier', tp.id);
        if (fs.existsSync(fromDossier)) fs.cpSync(fromDossier, path.join(path.dirname(paths.plan || path.join(projectRoot, '.oxe', 'PLAN.md')), 'dossier', tp.id), { recursive: true });
      } catch { /* auxiliar */ }
      for (const sub of ['regression', 'interfaces']) {
        const src = path.join(theirsPaths.programDir, sub, `${tp.id}.json`);
        if (fs.existsSync(src)) {
          const dst = path.join(paths.programDir, sub, `${tp.id}.json`);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        }
      }
      adopted.push(tp.id);
    }
    if (!adopted.length) return { adopted, skipped, state: ours };
    // OXB-159: the adopted worktree's CRs come along; an id already taken here by another CR is renamed CR-<fase>-n and
    // the copied regression/interfaces/dossier of the adopted phases follow the rename.
    const fromRel = path.relative(projectRoot, fromRoot).replace(/\\/g, '/') || '.';
    const crMerge = changeLib.mergeChanges(paths.programDir, theirsPaths.programDir, { phase: adopted[0], from: fromRel });
    if (Object.keys(crMerge.renamed).length) {
      const dossierRoot = path.join(path.dirname(paths.plan || path.join(projectRoot, '.oxe', 'PLAN.md')), 'dossier');
      const walk = (dir) => { let out = []; try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) out = out.concat(e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]); } catch { /* */ } return out; };
      for (const id of adopted) {
        for (const sub of ['regression', 'interfaces']) changeLib.renameCrRefs(path.join(paths.programDir, sub, `${id}.json`), crMerge.renamed);
        for (const f of walk(path.join(dossierRoot, id))) if (/\.(md|json)$/i.test(f)) changeLib.renameCrRefs(f, crMerge.renamed);
      }
    }
    next.updated_at = new Date().toISOString();
    programLib.writeProgram(paths.programDir, next);
    changeLib.appendNdjson(changeLib.changesFile(paths.programDir), { kind: 'program_edit', action: 'phase_adopt', phases: adopted, from: next.phases.find((p) => p.id === adopted[0]).adopted_from, crs_merged: crMerge.merged, crs_renamed: crMerge.renamed, by, reason, at: new Date().toISOString() });
    appendEvent(projectRoot, activeSession, { type: 'PhaseAdopted', payload: { phases: adopted, from: options.from } });
    return { adopted, skipped, crs_merged: crMerge.merged, crs_renamed: crMerge.renamed, state: next, export: autoExportProgram(projectRoot, activeSession) };
  }

  /** OXB-058: doctor — .oxe/ gitignored with no versioned export means SPEC/ROADMAP/PROGRAM edits leave no history. */
  function oxeHistoryWarning(projectRoot) {
    if (programExportDir(projectRoot)) return null;
    if (!fs.existsSync(path.join(projectRoot, '.oxe'))) return null;
    const res = spawnSync('git', ['check-ignore', '-q', '.oxe/SPEC.md'], { cwd: projectRoot, encoding: 'utf8', windowsHide: true });
    if (res.status !== 0) return null;
    return '.oxe/ está no .gitignore e não há export versionado: emendas de SPEC/ROADMAP/PROGRAM ficam sem histórico. Rode `oxe-cc program export --out docs/oxe` e configure "program": { "export_dir": "docs/oxe" } no .oxe/config.json';
  }

  /**
   * OXB-059: where the phase's work stands, from PLAN.json (the source of truth), not from the last run. When every task
   * is done or waits only on an external delivery, the next step is closing the phase, whatever the last run said.
   * @returns {{ total: number, done: string[], external_pending: string[], pending: string[], complete: boolean,
   *   program: boolean, phase: string|null, multi_agent: boolean, next_steps: string[] }}
   */
  function runtimePhaseWork(projectRoot, activeSession) {
    const planJsonLib = require('../oxe-plan-json.cjs');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const jsonPath = planJsonLib.planJsonPathFor(paths.plan);
    let tasks = [];
    if (jsonPath && fs.existsSync(jsonPath)) {
      try { tasks = (JSON.parse(fs.readFileSync(jsonPath, 'utf8')).tasks || []).filter(Boolean); } catch { tasks = []; }
    }
    const done = [];
    const external = [];
    const pending = [];
    const waiting = {};
    for (const t of tasks) {
      if (t.done === true) done.push(t.id);
      // Waiting on another path (an external PR); a verify_only task still has a check to run, so it is pending.
      // OXB-085: a precondition object in blocked_by keeps the task pending (it is this plan's work), listed in `waiting`.
      else if (t.kind === 'external_delivery' || planJsonLib.externalRefs(t).length || (t.policy && Array.isArray(t.policy.external_dependency) && t.policy.external_dependency.length)) external.push(t.id);
      else {
        pending.push(t.id);
        const pre = planJsonLib.taskPreconditions(t);
        if (pre.length) waiting[t.id] = pre.map((p) => p.label);
      }
    }
    let program = null;
    try {
      const programDir = paths.programDir || path.join(projectRoot, '.oxe', 'program');
      program = require('../oxe-program.cjs').readProgram(programDir);
    } catch { program = null; }
    const phase = program && program.active_phase ? program.active_phase : null;
    const agentPlans = [path.join(projectRoot, '.oxe', 'plan-agents.json')];
    if (activeSession) agentPlans.push(path.join(projectRoot, '.oxe', activeSession, 'plan', 'plan-agents.json'));
    const multiAgent = agentPlans.some((p) => fs.existsSync(p));
    const complete = tasks.length > 0 && pending.length === 0;
    const nextSteps = [];
    if (complete) {
      nextSteps.push('oxe-cc runtime verify');
      if (program) {
        nextSteps.push(`oxe-cc runtime dossier${phase ? ` --phase ${phase}` : ''}`);
        nextSteps.push(`oxe-cc runtime program close${phase ? ` --phase ${phase}` : ''}`);
      }
    } else if (pending.length) {
      nextSteps.push(`oxe-cc runtime execute  (pendentes: ${pending.join(', ')})`);
    }
    // OXB-157: a task the run completed (or with a checkpoint trailer) that PLAN.json does not mark done — e.g. a
    // regenerated PLAN.json that dropped the done writeback.
    const runDoneNotInPlan = [];
    try {
      const excluded = new Set(tasks.filter((t) => t && t.done !== true && t.checkpoint_failed).map((t) => t.id));
      const run = readRunState(projectRoot, activeSession) || {};
      const completed = new Set([...(Array.isArray(run.completed) ? run.completed : []), ...((run.canonical_state && run.canonical_state.completedWorkItems) || [])]);
      for (const id of pending) if (completed.has(id) && !excluded.has(id)) runDoneNotInPlan.push(id);
    } catch { /* auxiliar */ }
    return { total: tasks.length, done, external_pending: external, pending, waiting, complete, program: Boolean(program), phase, multi_agent: multiAgent, next_steps: nextSteps, run_done_not_in_plan: runDoneNotInPlan };
  }

  // ─── Programa por fases (1.19) ───────────────────────────────────────────────

  function requireProgramRuntime() {
    const runtime = loadRuntimeModule();
    if (!runtime || typeof runtime.createProgram !== 'function') {
      throw new Error('Runtime sem suporte a programa por fases. Rode npm run build:runtime.');
    }
    return runtime;
  }

  /** A run pertence a uma fase fechada do programa (não deve ser reaproveitada pela fase seguinte). */
  function isClosedPhaseRun(projectRoot, activeSession, runId) {
    if (!runId) return false;
    try {
      const programLib = require('../oxe-program.cjs');
      const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
      const state = paths.programDir ? programLib.readProgram(paths.programDir) : null;
      return Boolean(state && state.phases.some((phase) => phase.status === 'closed' && phase.run_id === runId));
    } catch {
      return false;
    }
  }

  /** Avança o status da fase ativa sem nunca falhar a operação principal (execute/verify). */
  function touchProgramPhase(projectRoot, activeSession, status, patch = {}) {
    try {
      const programLib = require('../oxe-program.cjs');
      const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
      const state = paths.programDir ? programLib.readProgram(paths.programDir) : null;
      if (!state || !state.active_phase) return null;
      const runtime = requireProgramRuntime();
      const phase = runtime.findPhase(state, state.active_phase);
      if (!phase || phase.status === 'closed') return null;
      let next = state;
      // Bench B27/B34/B44: on the manual path (no `runtime execute`) the phase stayed `planning` for good, so
      // `status` kept saying "execute" after a green verify. A verify (or a task commit) of the plan that declares
      // the active phase moves it forward too — planning → executing → verifying.
      const planDeclaresPhase = () => {
        try {
          const planJson = path.join(path.dirname(paths.plan || path.join(projectRoot, '.oxe', 'PLAN.md')), 'PLAN.json');
          return JSON.parse(fs.readFileSync(planJson, 'utf8')).phase === phase.id;
        } catch {
          return false;
        }
      };
      // planning → executing → verifying; execute após verify volta a `executing`.
      if (status === 'executing' && (phase.status === 'planning' || phase.status === 'verifying')) {
        next = runtime.setPhaseStatus(next, phase.id, 'executing', patch);
      } else if (status === 'verifying' && phase.status === 'planning' && planDeclaresPhase()) {
        next = runtime.setPhaseStatus(next, phase.id, 'executing', patch);
        next = runtime.setPhaseStatus(next, phase.id, 'verifying', patch);
      } else if (status === 'verifying' && phase.status === 'executing') {
        next = runtime.setPhaseStatus(next, phase.id, 'verifying', patch);
      } else if (status === phase.status && Object.keys(patch).length) {
        next = runtime.setPhaseStatus(next, phase.id, status, patch);
      }
      if (next !== state) programLib.writeProgram(paths.programDir, next);
      return next;
    } catch {
      return null;
    }
  }

  /**
   * lean 1.1 — `oxe-cc phase close`: the whole end of a phase in one deterministic command, no model turn.
   *   1. `runtime verify` (frozen acceptance tests, task checks, regression, project gates);
   *   2. green → every plan task still pending gets its commit (OXE-Task trailer) and `done`. A task whose files are
   *      already committed is marked done on the verified HEAD (the proof is the green verify of that commit);
   *   3. the handoff of the dossier gets a generated draft when it is empty (the human edits it if there is more to say);
   *   4. `runtime program close` with the options given (sign-offs, waivers) — every pending item listed at once.
   * It stops at the first step that fails, with the reasons and the single thing to do next. Bench Restitui: closing a
   * phase by hand took ~15 min and 6 to 10 human actions per phase.
   * @returns {Promise<{ closed: boolean, phase: string|null, stopped_at: string|null, reasons: string[], next: string|null,
   *   steps: Array<{ step: string, ok: boolean, detail: string }>, verify: object|null, close: object|null }>}
   */
  async function runtimePhaseClose(projectRoot, activeSession, options = {}) {
    const steps = [];
    const stop = (stoppedAt, reasons, next, extra = {}) => ({ closed: false, phase: phaseId, stopped_at: stoppedAt, reasons, next, steps, verify: verifySummary, close: null, ...extra });
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const programLib = require('../oxe-program.cjs');
    const program = paths.programDir ? programLib.readProgram(paths.programDir) : null;
    let phaseId = options.phase || (program && program.active_phase) || null;
    let verifySummary = null;
    if (!program) throw new Error('Sem programa. Rode `oxe-cc runtime program init`.');
    if (!phaseId) throw new Error('Nenhuma fase ativa. Rode `oxe-cc runtime program start`.');

    // 1. verify
    const verified = options.verified || await runRuntimeVerify(projectRoot, activeSession, options.verify || {});
    const reportStatus = verified.report && verified.report.status;
    const regFailed = (verified.regression && verified.regression.failed) || [];
    const gatesFailed = (verified.gates && verified.gates.failed) || [];
    const checks = (verified.report && verified.report.check_results) || [];
    const red = checks.filter((c) => c && (c.status === 'fail' || c.status === 'error'));
    verifySummary = { status: reportStatus, checks: checks.length, red: red.map((c) => c.check_id), regression_failed: regFailed.map((f) => f.check_id), gates_failed: gatesFailed };
    // A criterion verified by hand has no command: its check is skipped (`needs_structured_check`) and the report is
    // `partial`. With nothing red, that is not a failure — the automated part passed and the human part is the sign-off
    // the close asks for below.
    const manualChecks = checks.filter((c) => c && c.status === 'skip' && c.skip_reason === 'needs_structured_check');
    const gapsNow = (verified.report && verified.report.gaps) || [];
    const onlyHumanLeft = reportStatus !== 'failed' && reportStatus !== 'passed' && !red.length && !regFailed.length && !gatesFailed.length
      && manualChecks.length > 0 && gapsNow.every((g) => /não é executável/i.test(String(g)));
    const verifyOk = (reportStatus === 'passed' || onlyHumanLeft) && !regFailed.length && !gatesFailed.length;
    steps.push({ step: 'verify', ok: verifyOk, detail: onlyHumanLeft ? `automático verde · ${checks.length} checks · ${manualChecks.length} critério(s) à espera de sign-off humano` : `${reportStatus || 'sem status'} · ${checks.length} checks${red.length ? ` · vermelhos: ${red.map((c) => c.check_id).join(', ')}` : ''}` });
    if (!verifyOk) {
      const reasons = [
        ...red.map((c) => `check ${c.check_id}: ${String(c.error || c.summary || c.status).split(/\r?\n/).find((l) => l.trim()) || c.status}`.slice(0, 240)),
        ...regFailed.map((f) => `regressão ${f.check_id}: ${String(f.error || f.summary || '').split(/\r?\n/).find((l) => l.trim()) || 'vermelho'}`.slice(0, 240)),
        ...gatesFailed.map((g) => `gate do projeto vermelho: ${g}`),
        ...((verified.report && verified.report.gaps) || []).map((g) => `gap: ${g}`),
      ];
      if (!reasons.length) reasons.push(`verify ${reportStatus || 'sem status'} (bloqueado ou parcial): veja ${verified.projected && verified.projected.paths ? path.relative(projectRoot, verified.projected.paths.verify) : 'VERIFY.md'}`);
      return stop('verify', reasons, reportStatus === 'failed' || regFailed.length || gatesFailed.length ? 'corrija o que está vermelho e rode `oxe-cc phase close` de novo' : 'resolva o que bloqueia o verify (sign-off humano ou check sem comando) e rode `oxe-cc phase close` de novo');
    }

    // 2. the plan's pending tasks: commit + done
    const work = runtimePhaseWork(projectRoot, activeSession);
    const committed = [];
    const markedOnHead = [];
    if (work.pending.length) {
      const by = String(options.by || 'phase-close').trim();
      const planJsonLib = require('../oxe-plan-json.cjs');
      const dirtyCode = changedEntriesUnder(projectRoot, ['.']).map((e) => String(e.path || '').replace(/\\/g, '/')).filter((p) => p && !p.startsWith('.oxe/'));
      try {
        if (!dirtyCode.length) {
          // nothing left to commit: the work is already in HEAD (committed without the trailer). The verify above judged
          // exactly this commit, so the task is done on it.
          const head = require('../oxe-verdicts.cjs').headOf(projectRoot);
          if (!head) throw new Error('repositório sem commit: não há o que marcar como concluído');
          for (const id of work.pending) {
            planJsonLib.markPlanTaskDone(paths.plan, id, { commit: head });
            appendEvent(projectRoot, activeSession, { type: 'PlanTaskMarkedDone', work_item_id: id, payload: { task: id, commit: head, by, proof: 'phase_verify_passed', verification_tree: (readRunState(projectRoot, activeSession) || {}).verification_tree || null } });
            markedOnHead.push(id);
          }
        } else if (work.pending.length === 1) {
          const r = runtimeCommitTask(projectRoot, activeSession, { task: work.pending[0], by, verifiedByPhase: true });
          committed.push({ tasks: [work.pending[0]], commit: r.commit || (r.checkpoint && r.checkpoint.commit) || null });
        } else {
          const r = runtimeCommitTasksTogether(projectRoot, activeSession, { tasks: work.pending, by, skipVerify: true });
          committed.push({ tasks: r.tasks, commit: r.commit });
        }
      } catch (err) {
        const msg = String((err && err.message) || err);
        steps.push({ step: 'commit-task', ok: false, detail: msg.slice(0, 240) });
        const scope = /ScopeViolation/.test(msg);
        return stop('commit-task', [msg], scope
          ? 'há arquivos alterados fora do escopo das tarefas: inclua-os em `files` da tarefa certa no PLAN.json (ou desfaça a mudança) e rode `oxe-cc phase close` de novo'
          : 'resolva o erro acima e rode `oxe-cc phase close` de novo');
      }
      steps.push({ step: 'commit-task', ok: true, detail: committed.length ? `${committed.map((c) => `${c.tasks.join(', ')} → ${String(c.commit || '').slice(0, 8)}`).join('; ')}` : `${markedOnHead.join(', ')} concluída(s) no HEAD verificado` });
    } else {
      steps.push({ step: 'commit-task', ok: true, detail: 'nenhuma tarefa pendente' });
    }

    // 3. handoff draft
    try {
      const dossier = runtimeDossier(projectRoot, activeSession, { phase: phaseId });
      if (dossier && dossier.handoff_required !== false && !dossier.handoff_filled) {
        const dossierLib = require('../oxe-dossier.cjs');
        const file = path.join(dossier.dir, 'plan.md');
        const text = readTextIfExists(file) || '';
        if (text.includes(dossierLib.HANDOFF_PLACEHOLDER)) {
          const { doc } = readPlanJsonDoc(projectRoot, activeSession);
          const tasks = ((doc && doc.tasks) || []).filter((t) => t && t.done === true);
          const api = dossier.api_surface;
          const lines = [
            `_Rascunho gerado pelo \`oxe-cc phase close\` em ${new Date().toISOString().slice(0, 10)}; edite se houver mais a dizer._`,
            '',
            `- Entregue na ${phaseId}: ${tasks.length ? tasks.map((t) => `${t.id} ${String(t.title || '').trim()}`).join('; ') : 'sem tarefas no PLAN.json'}.`,
            api ? `- Superfície pública: ${api.added} adicionada(s), ${api.changed} alterada(s), ${api.removed} removida(s)${api.flagged.length ? ` — fora do pack: ${api.flagged.slice(0, 5).join(', ')}` : ''} (detalhe em api-surface.md e em program/interfaces/${phaseId}.json).` : `- Interfaces da fase: program/interfaces/${phaseId}.json.`,
            `- Regressão: os testes de aceite desta fase ficam congelados; uma fase seguinte não os edita (use \`oxe-cc plan amend-test\` com motivo).`,
            dossier.pending.length ? `- Pendências humanas levadas adiante: ${dossier.pending.map((p) => p.replace(/^signoff_pending: /, '')).join(', ')}.` : '- Sem sign-off pendente.',
          ];
          fs.writeFileSync(file, text.replace(dossierLib.HANDOFF_PLACEHOLDER, lines.join('\n')), 'utf8');
          steps.push({ step: 'handoff', ok: true, detail: `rascunho gerado em ${path.relative(projectRoot, file).replace(/\\/g, '/')}` });
        }
      }
    } catch { /* the close below reports a handoff that is still empty */ }

    // 4. close
    const close = runtimeProgramClose(projectRoot, activeSession, { ...(options.close || {}), phase: phaseId });
    steps.push({ step: 'program close', ok: Boolean(close.closed), detail: close.closed ? `fase ${close.phase} fechada` : `${close.gate.reasons.length} motivo(s)` });
    if (!close.closed) {
      // with only the human part left, "verify não concluído (status: blocked)" is that same pending sign-off
      const reasons = close.gate.reasons.filter((r) => !(onlyHumanLeft && /^verify não concluído/.test(r)));
      const signoffs = reasons.filter((r) => /^sign-off pendente: /.test(r)).map((r) => r.replace(/^sign-off pendente: /, '').replace(/ \(ou adie:.*$/, ''));
      const next = signoffs.length && signoffs.length === reasons.length
        ? `só faltam sign-offs humanos: depois de conferir, rode \`oxe-cc runtime signoff --phase ${phaseId} --criteria ${signoffs.join(',')} --by <quem conferiu> --evidence "<o que foi visto>"\` e \`oxe-cc phase close\` de novo`
        : 'resolva os motivos acima (todos listados de uma vez) e rode `oxe-cc phase close` de novo';
      return { closed: false, phase: phaseId, stopped_at: 'program close', reasons, next, steps, verify: verifySummary, close, signoffs_pending: signoffs };
    }
    return { closed: true, phase: close.phase, stopped_at: null, reasons: [], next: close.next ? `oxe-cc runtime program start --phase ${close.next.id}` : null, steps, verify: verifySummary, close };
  }

  function runtimeProgramStatus(projectRoot, activeSession) {
    const programLib = require('../oxe-program.cjs');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const state = programLib.readProgram(paths.programDir);
    const where = { roadmap: paths.roadmap, programDir: paths.programDir, plan: paths.plan };
    if (!state) return { exists: false, state: null, progress: null, paths: where };
    const runtime = requireProgramRuntime();
    // OXB-090: a SPEC amendment to a criterion of a closed phase, recorded after its close, is reported here (once),
    // not as a plan error of the active phase: the closed phase may need reopening (runtime feedback).
    const amendedClosed = [];
    try {
      const reqs = require('../oxe-change.cjs').amendmentRequirements(paths.programDir);
      for (const p of state.phases) {
        if (p.status !== 'closed') continue;
        for (const a of p.acceptance || []) {
          const r = reqs.get(a);
          if (r && r.required > 1 && (!p.closed_at || !r.last_at || r.last_at > p.closed_at)) amendedClosed.push({ phase: p.id, criterion: a, version: r.required, crs: r.crs || [] });
        }
      }
    } catch { /* auxiliar */ }
    const progress = runtime.programProgress(state);
    return { exists: true, state, progress, paths: where, amended_closed: amendedClosed, phase_plan: phasePlanReadiness(projectRoot, activeSession, progress && progress.phase) };
  }

  /**
   * A phase in `planning` whose plan already exists (PLAN.json for that phase, with tasks): the next step is the
   * execute, not /oxe-plan. `program start` on oxespace-152 said "Próximo: /oxe-plan" with PLAN.json, PLAN.md and the
   * packs of F1 in place and `plan lint` OK. The lint here is the plan-only one (no preflight, no dry-verify): cheap.
   * @returns {{ exists: boolean, tasks: number, lint_ok: boolean | null, errors: number } | null}
   */
  function phasePlanReadiness(projectRoot, activeSession, phase) {
    if (!phase || phase.status !== 'planning') return null;
    try {
      const { doc } = readPlanJsonDoc(projectRoot, activeSession);
      const tasks = doc && Array.isArray(doc.tasks) ? doc.tasks.filter(Boolean) : [];
      if (!doc || !tasks.length || (doc.phase && doc.phase !== phase.id)) return { exists: false, tasks: 0, lint_ok: null, errors: 0 };
      let lint = null;
      try { lint = runtimePlanLint(projectRoot, activeSession, { preflight: false, noPrecheck: true }); } catch { lint = null; }
      return { exists: true, tasks: tasks.length, lint_ok: lint ? Boolean(lint.ok) : null, errors: lint && Array.isArray(lint.errors) ? lint.errors.length : 0 };
    } catch {
      return null;
    }
  }

  function runtimeProgramInit(projectRoot, activeSession, options = {}) {
    const runtime = requireProgramRuntime();
    const programLib = require('../oxe-program.cjs');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const roadmapText = readTextIfExists(paths.roadmap);
    if (!roadmapText) {
      throw new Error(`ROADMAP.md não encontrado (${paths.roadmap}). Rode /oxe-spec até a fase de roteiro.`);
    }
    const existing = programLib.readProgram(paths.programDir);
    if (existing && !options.force) {
      throw new Error('Programa já existe. Use --force para recriar a partir do ROADMAP (perde o estado das fases).');
    }
    const state = runtime.createProgram(roadmapText, programLib.relativeRef(projectRoot, paths.roadmap));
    programLib.writeProgram(paths.programDir, state);
    appendEvent(projectRoot, activeSession, {
      type: 'ProgramCreated',
      payload: { phases: state.phases.map((phase) => phase.id), roadmap: state.roadmap_ref },
    });
    // 1.21.2: every program starts with its SYSTEM-DESIGN skeleton, so the design-drift gate of the close applies from
    // phase 1 (before, only programs where someone ran `design build` had it).
    let design = null;
    try {
      if (!fs.existsSync(require('../oxe-system-design.cjs').FILE(projectRoot))) design = runtimeDesignBuild(projectRoot, activeSession);
    } catch { design = null; }
    return { ...runtimeProgramStatus(projectRoot, activeSession), warnings: roadmapCriteriaWarnings(readTextIfExists(paths.spec) || '', state), ...(design ? { design_created: true } : {}) };
  }

  /**
   * OXB-038: a phase criterion the SPEC does not declare is a phantom (an id of another document, e.g. the DESIGN's
   * per-screen A1–A12, read as a SPEC criterion). Reported by program init and plan lint.
   */
  function roadmapCriteriaWarnings(specText, state) {
    const known = new Set(require('../oxe-spec-edit.cjs').criteriaIds(specText));
    if (!known.size || !state || !Array.isArray(state.phases)) return [];
    const out = [];
    for (const phase of state.phases) {
      const phantom = (phase.acceptance || []).filter((a) => !known.has(a));
      if (phantom.length) out.push(`${phase.id}: ${phantom.join(', ')} não ${phantom.length > 1 ? 'são critérios' : 'é critério'} da SPEC — id de outro documento? Na linha **Critérios de aceite:** ficam só ids da tabela da SPEC; referências a outros documentos vão entre parênteses`);
    }
    return out;
  }

  /**
   * OXB-038: the SPEC's input documents (`inputs:` in its front matter) that use the same A<n> ids as the SPEC criteria.
   * The DESIGN's UI acceptance used A1–A12 per screen; they had to be renamed (UA1…) before reaching plans and proves.
   */
  function specInputCollisions(projectRoot, specText) {
    const text = String(specText || '');
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!fm) return [];
    const inputs = [];
    const inline = /^inputs:\s*\[(.*)\]\s*$/m.exec(fm[1]);
    if (inline) inputs.push(...inline[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean));
    const block = /^inputs:\s*\r?\n((?:\s+-\s+.*\r?\n?)+)/m.exec(fm[1]);
    if (block) inputs.push(...block[1].split(/\r?\n/).map((l) => l.replace(/^\s+-\s+/, '').trim().replace(/^['"]|['"]$/g, '')).filter(Boolean));
    const known = new Set(require('../oxe-spec-edit.cjs').criteriaIds(text).filter((id) => /^A\d+$/.test(id)));
    if (!known.size) return [];
    const out = [];
    for (const input of inputs) {
      if (/^[a-z]+:\/\//i.test(input)) continue;
      let doc = '';
      try { doc = fs.readFileSync(path.resolve(projectRoot, input), 'utf8'); } catch { continue; }
      const used = [...new Set((doc.match(/\bA\d+\b/g) || []).filter((id) => known.has(id)))];
      if (used.length) out.push(`${input} usa ${used.slice(0, 8).join(', ')}${used.length > 8 ? ` (+${used.length - 8})` : ''}, os mesmos ids de critérios da SPEC — renomeie lá (ex.: UA1) para não virarem critérios fantasma em planos e proves`);
    }
    return out;
  }

  function runtimeProgramStart(projectRoot, activeSession, phaseId = null) {
    const runtime = requireProgramRuntime();
    const programLib = require('../oxe-program.cjs');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const state = programLib.readProgram(paths.programDir);
    if (!state) throw new Error('Sem programa. Rode `oxe-cc runtime program init` (lê o ROADMAP aprovado).');
    const next = runtime.startPhase(state, phaseId);
    const phase = runtime.activePhase(next);
    // Base da fase: o dossiê compara o diff real com o contrato a partir daqui.
    if (!phase.base_commit) {
      const head = gitLines(projectRoot, ['rev-parse', 'HEAD']);
      if (head && head[0]) phase.base_commit = head[0];
    }
    programLib.writeProgram(paths.programDir, next);
    try { projectStateMd(projectRoot, activeSession); } catch { /* projeção auxiliar */ }
    appendEvent(projectRoot, activeSession, {
      type: 'PhaseStarted',
      payload: { phase: phase.id, title: phase.title, acceptance: phase.acceptance },
    });
    return runtimeProgramStatus(projectRoot, activeSession);
  }

  /** Classifica os resultados do último verify para o gate de fase. */
  function phaseGateInputFromRun(run) {
    const results = Array.isArray(run && run.verification_check_results) ? run.verification_check_results : [];
    const ids = results
      .filter((result) => result && (result.status === 'fail' || result.status === 'error'))
      .map((result) => result.check_id);
    return {
      verify_status: !run ? null : results.length === 0 ? 'not_verified' : run.status,
      regression_failed: ids.filter((id) => /^reg-/.test(id)),
      contract_failed: ids.filter((id) => /^check-pack-/.test(id)),
      checks_failed: ids.filter((id) => !/^reg-/.test(id) && !/^check-pack-/.test(id)),
    };
  }

  /**
   * Gate de fase: verify `completed`, regressão verde e contratos ok. Passando, congela a regressão,
   * grava as interfaces reais, faz o commit local da fase (sem push) e fecha a fase.
   */
  /**
   * The CI proof of `program close --by-ci`: an attached run of the phase (ci.ndjson) that is green and whose head
   * contains this HEAD's code — HEAD is an ancestor of the run's head, or nothing but .oxe/docs/*.md changed between them.
   * @returns {{ ok: boolean, why?: string, run?: string|number, head?: string, url?: string|null, checked: object[] }}
   */
  function closeProofByCi(projectRoot, programDir, phaseId, options = {}) {
    const gatesLib = require('../oxe-phase-gates.cjs');
    let records = [];
    try { records = fs.readFileSync(path.join(programDir, 'ci.ndjson'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { records = []; }
    const mine = records.filter((r) => r.kind === 'ci' && (!r.phase || r.phase === phaseId)).reverse();
    if (!mine.length) return { ok: false, why: `nenhum run de CI anexado à fase ${phaseId} (oxe-cc runtime ci --attach <run|url>)`, checked: [] };
    const head = require('../oxe-verdicts.cjs').headOf(projectRoot);
    const docOnly = (p) => p.startsWith('.oxe/') || /^docs\//.test(p) || /\.md$/i.test(p);
    // R36: code not committed would go into the phase commit untested by CI
    const st0 = gitOut(projectRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all']);
    const dirty = String(st0.stdout || '').split(/\r?\n/).filter(Boolean).map((l) => l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, '')).filter((p) => p && !docOnly(p));
    if (dirty.length) return { ok: false, why: `há código fora de commit (${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', …' : ''}) — o CI não o testou; commite (e anexe o run que o contém) ou descarte antes do close`, checked: [] };
    const checked = [];
    for (const rec of mine) {
      const st = gatesLib.ciRunStatus({ ...rec, head: null }, { spawn: options.ghSpawn });
      const runHead = st && st.data && st.data.headSha ? String(st.data.headSha) : null;
      const entry = { run: rec.run, state: st.state || (st.ok ? 'green' : 'unknown'), head: runHead, message: st.message || null };
      checked.push(entry);
      if (!st.ok || !runHead || !head) continue;
      const ancestor = gitOut(projectRoot, ['merge-base', '--is-ancestor', head, runHead]).status === 0;
      let sameCode = false;
      if (!ancestor) {
        const d = gitOut(projectRoot, ['-c', 'core.quotepath=false', 'diff', '--name-only', runHead, head, '--']);
        sameCode = d.status === 0 && String(d.stdout || '').split(/\r?\n/).filter(Boolean).every(docOnly);
      }
      entry.contains_head = ancestor || sameCode;
      if (entry.contains_head) return { ok: true, run: rec.run, head: runHead, url: (st.data && st.data.url) || null, checked };
    }
    const why = checked.map((c) => `${c.run}: ${c.state === 'green' || c.state === undefined ? (c.contains_head === false ? `verde, mas não contém HEAD ${String(head || '').slice(0, 8)} (git fetch, ou anexe o run de main que contém a fase)` : c.message || 'sem head') : c.message || c.state}`).join(' · ');
    return { ok: false, why: `nenhum run de CI verde anexado contém HEAD — ${why}`, checked };
  }

  /**
   * OXB-C6 #4 (P2): Checks whether every task marked `done` in the closing phase has its commit/work landed on
   * `base` (`main`/`origin/main`) by ancestry, `cherry picked from commit` trailer, equivalent patch (`git cherry`),
   * or matching files at `base` (squash/external PR merge). Returns `{ checked, base, base_sha, unpromoted }`.
   */
  function findUnpromotedDoneTasks(projectRoot, activeSession, phase, options = {}) {
    if (!gitLines(projectRoot, ['rev-parse', '--git-dir'])) return { checked: false, base: null, base_sha: null, unpromoted: [] };
    const remote = String(options.remote || 'origin');
    let base = options.base ? String(options.base).trim() : null;
    if (!base) {
      base = resolvePromoteBase(projectRoot, null, remote, { fetch: options.fetch === true }).ref;
    }
    let baseSha = (gitLines(projectRoot, ['rev-parse', '--verify', '-q', `${base}^{commit}`]) || [])[0];
    if (!baseSha && !options.base) {
      for (const fallback of ['master', `${remote}/master`]) {
        const s = (gitLines(projectRoot, ['rev-parse', '--verify', '-q', `${fallback}^{commit}`]) || [])[0];
        if (s) { base = fallback; baseSha = s; break; }
      }
    }
    const headSha = (gitLines(projectRoot, ['rev-parse', 'HEAD']) || [])[0];
    if (!baseSha || !headSha) return { checked: false, base, base_sha: null, unpromoted: [] };

    let doc = null;
    try { doc = readPlanJsonDoc(projectRoot, activeSession).doc; } catch { doc = null; }
    if (!doc || !Array.isArray(doc.tasks)) return { checked: true, base, base_sha: baseSha, unpromoted: [] };
    if (phase && phase.id && doc.phase && String(doc.phase).toUpperCase() !== String(phase.id).toUpperCase()) {
      return { checked: true, base, base_sha: baseSha, unpromoted: [] };
    }

    const headOnBase = spawnSync('git', ['merge-base', '--is-ancestor', headSha, baseSha], { cwd: projectRoot, windowsHide: true }).status === 0;
    if (headOnBase) {
      // HEAD is already at/behind baseSha (e.g. origin/main after cherry-pick/squash PRs merged): no unpromoted program work remains.
      return { checked: true, base, base_sha: baseSha, unpromoted: [] };
    }
    const picked = new Set();
    const equivalent = new Set();
    for (const line of gitLines(projectRoot, ['log', baseSha, '--format=%B', '--grep=cherry picked from commit']) || []) {
      const m = /cherry picked from commit ([0-9a-f]{7,40})/.exec(line);
      if (m) picked.add(m[1]);
    }
    for (const l of gitLines(projectRoot, ['cherry', baseSha, headSha, baseSha]) || []) {
      if (l.startsWith('-')) equivalent.add(l.slice(2).trim());
    }

    const isCommitOnBase = (sha) => {
      if (!sha) return true;
      const full = (gitLines(projectRoot, ['rev-parse', '--verify', '-q', `${sha}^{commit}`]) || [])[0];
      if (!full) return false;
      if (spawnSync('git', ['merge-base', '--is-ancestor', full, baseSha], { cwd: projectRoot, windowsHide: true }).status === 0) return true;
      for (const p of picked) { if (full.startsWith(p) || p.startsWith(full)) return true; }
      if (equivalent.has(full)) return true;
      // Squash merge or another PR delivering the exact same file contents onto `base`
      const touched = (gitLines(projectRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', full]) || [])
        .filter((f) => f && !f.startsWith('.oxe/') && !/(^|\/)parked[^/]*\//i.test(f));
      if (touched.length) {
        const d = spawnSync('git', ['diff', '--quiet', baseSha, full, '--', ...touched], { cwd: projectRoot, windowsHide: true });
        if (d.status === 0) return true;
      }
      return false;
    };

    const range = `${baseSha}..HEAD`;
    const phaseCtx = { phase: phase && phase.id ? phase.id : null, since: (phase && phase.started_at) || null };
    const unpromoted = [];

    for (const t of doc.tasks) {
      if (!t || t.done !== true) continue;
      if (t.superseded || t.merged_into) continue;
      if (t.kind === 'external_delivery' || t.kind === 'verify_only' || t.verify_only || (t.meta && (['external_delivery', 'spike', 'verify_only'].includes(t.meta.kind) || t.meta.verify_only))) continue;

      const taskShas = [];
      if (t.done_commit) {
        const fullDone = (gitLines(projectRoot, ['rev-parse', '--verify', '-q', `${t.done_commit}^{commit}`]) || [])[0];
        taskShas.push(fullDone || String(t.done_commit));
      }
      if (!headOnBase) {
        for (const s of taskCommitShas(projectRoot, t.id, range, phaseCtx)) {
          if (!taskShas.includes(s)) taskShas.push(s);
        }
      }

      if (taskShas.length) {
        const pendingShas = taskShas.filter((s) => !isCommitOnBase(s));
        if (pendingShas.length) {
          unpromoted.push({
            task: t.id,
            title: t.title || null,
            shas: pendingShas,
            detail: `commit ${String(pendingShas[0]).slice(0, 8)} não está em ${base}`,
          });
        }
        continue;
      }

      if (!headOnBase) {
        const scopeFiles = (Array.isArray(t.files) ? t.files : [])
          .map((p) => String(typeof p === 'string' ? p : (p && p.path) || '').replace(/\\/g, '/').replace(/^\.\//, ''))
          .filter((p) => p && !p.includes('*') && !p.startsWith('.oxe/') && !/(^|\/)parked[^/]*\//i.test(p));
        if (!scopeFiles.length) continue;
        const scopeCommits = (gitLines(projectRoot, ['log', '--format=%H', range, '--', ...scopeFiles]) || [])
          .filter((sha) => !isCommitOnBase(sha));
        if (scopeCommits.length) {
          unpromoted.push({
            task: t.id,
            title: t.title || null,
            shas: scopeCommits,
            detail: `mudanças em ${scopeFiles.slice(0, 2).join(', ')} não estão em ${base} (${String(scopeCommits[0]).slice(0, 8)})`,
          });
        }
      }
    }

    return { checked: true, base, base_sha: baseSha, unpromoted };
  }

  function runtimeProgramClose(projectRoot, activeSession, options = {}) {
    const runtime = requireProgramRuntime();
    const programLib = require('../oxe-program.cjs');
    const paths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
    const state = programLib.readProgram(paths.programDir);
    if (!state) throw new Error('Sem programa. Rode `oxe-cc runtime program init`.');
    const phase = options.phase ? runtime.findPhase(state, options.phase) : runtime.activePhase(state);
    if (!phase) throw new Error('Nenhuma fase ativa. Rode `oxe-cc runtime program start`.');
    let run = options.runState || readRunState(projectRoot, activeSession);
    // R36: the run of a phase already closed is not this phase's (its checks would be frozen again as this regression)
    if (run && run.run_id && !options.runState) { try { if (isClosedPhaseRun(projectRoot, activeSession, run.run_id)) run = null; } catch { /* */ } }
    let gateInput = phaseGateInputFromRun(run);
    // OXB-079: "verify não concluído (status: running)" right after a passed verify — the run stays `running` while an
    // external task of the graph is pending. A passed verify counts when the plan's work is done or external-only.
    if (gateInput.verify_status !== 'completed' && run && run.verification_status === 'passed') {
      let work = null;
      try { work = runtimePhaseWork(projectRoot, activeSession); } catch { work = null; }
      if (work && work.complete) gateInput.verify_status = 'completed';
    }
    // 1.21 (OXB-020): the phase verify must have run every declared project gate green, and the close-time gates
    // (e.g. CI) run now — before the dossier, so a gate CR that just went green no longer counts as open.
    // OXB-080: an audited waiver for files outside the contract (logged before the dossier reads it).
    const acceptDrift = (Array.isArray(options.acceptDrift) ? options.acceptDrift : options.acceptDrift ? [options.acceptDrift] : []).map(String).filter(Boolean);
    if (acceptDrift.length) {
      const by = String(options.by || '').trim();
      const reason = String(options.reason || '').trim();
      if (!by || reason.length < 8) throw new Error('--accept-drift exige --by <papel> e --reason "…" (a exceção fica registrada)');
      const changeLib = require('../oxe-change.cjs');
      changeLib.appendNdjson(changeLib.changesFile(paths.programDir || path.join(projectRoot, '.oxe', 'program')), { kind: 'drift_waiver', phase: phase.id, globs: acceptDrift, by, reason, at: new Date().toISOString() });
      appendEvent(projectRoot, activeSession, { type: 'DriftWaived', payload: { phase: phase.id, globs: acceptDrift, by } });
    }
    const acceptUnpromotedRaw = options.acceptUnpromoted;
    const acceptUnpromotedReason = typeof acceptUnpromotedRaw === 'string'
      ? acceptUnpromotedRaw.trim()
      : (acceptUnpromotedRaw === true ? String(options.reason || '').trim() : '');
    if (acceptUnpromotedRaw && acceptUnpromotedReason.length < 8) {
      throw new Error('--accept-unpromoted exige o motivo (mínimo 8 caracteres), ex.: --accept-unpromoted "motivo…"');
    }
    // OxeSpace 15/11 (user decision, ~18:00Z): `program close --by-ci --by <papel> --reason "…"` — the phase closes on
    // the green CI attached to it (runtime ci --attach: its PRs' runs or the main run that contains it), without a phase
    // verify. Only the verify requirement is replaced; dossier, hashes, drift, handoff, rollback, sign-offs, defects and
    // CRs still hold.
    let byCi = null;
    if (options.byCi) {
      const by = String(options.by || '').trim();
      const reason = String(options.reason || '').trim();
      if (!by || reason.length < 8) throw new Error('--by-ci exige --by <papel> e --reason "…" (o close sem verify fica registrado)');
      if (options.ciRun) {
        runtimeCiAttach(projectRoot, activeSession, {
          run: options.ciRun,
          repo: options.repo || undefined,
          phase: phase.id,
          spawn: options.ghSpawn,
        });
      }
      byCi = closeProofByCi(projectRoot, paths.programDir || path.join(projectRoot, '.oxe', 'program'), phase.id, options);
      if (byCi.ok) {
        // R36: a verify of another commit is not this close's proof — its old reds (fixed since, green on CI) and its
        // proof results do not count; the CI run is the proof
        const headNow = require('../oxe-verdicts.cjs').headOf(projectRoot);
        // only the verification fields go (R37): the run's acceptance_lock (tamper check) and run_id stay
        if (run && run.verification_head !== headNow) {
          run = { ...run, verification_check_results: [], verification_results: [], verification_gates: null, verification_status: null, verification_head: null };
        }
        gateInput = phaseGateInputFromRun(run);
        gateInput.verify_status = 'completed';
      }
    }
    const closeGates = programCloseGateReasons(projectRoot, activeSession, { phase, run, paths, state, skip: options.gates === false, byCi: Boolean(byCi && byCi.ok) });
    if (byCi && !byCi.ok) closeGates.reasons.push(`close --by-ci: ${byCi.why}`);
    // OXB-C6 #4 (P2): every `done` task in the phase must have landed on `base` (`main`/`origin/main`) unless `--accept-unpromoted "<motivo>"` is given.
    let unpromotedAccepted = null;
    if (options.checkPromoted !== false) {
      const promoStatus = findUnpromotedDoneTasks(projectRoot, activeSession, phase, options);
      if (promoStatus.unpromoted.length) {
        if (acceptUnpromotedRaw) {
          unpromotedAccepted = {
            base: promoStatus.base,
            tasks: promoStatus.unpromoted.map((u) => u.task),
            by: options.by ? String(options.by) : null,
            reason: acceptUnpromotedReason,
          };
          try {
            const changeLib = require('../oxe-change.cjs');
            changeLib.appendNdjson(changeLib.changesFile(paths.programDir || path.join(projectRoot, '.oxe', 'program')), {
              kind: 'unpromoted_waiver',
              phase: phase.id,
              ...unpromotedAccepted,
              at: new Date().toISOString(),
            });
          } catch { /* auxiliar */ }
          appendEvent(projectRoot, activeSession, { type: 'UnpromotedTasksAccepted', payload: { phase: phase.id, ...unpromotedAccepted } });
        } else {
          for (const u of promoStatus.unpromoted) {
            closeGates.reasons.push(`tarefa done não promovida para ${promoStatus.base}: ${u.task} (${u.detail}) — promova com \`oxe-cc runtime promote ${u.task} --base ${promoStatus.base} --open-pr\` ou feche com --accept-unpromoted "<motivo>"`);
          }
        }
      }
    }
    // OXB-124: the phase verify must be of the code being closed — no code commit after the commit it judged.
    // With --by-ci the proof is the CI run that contains HEAD (checked above), not the verify's head.
    if (run && run.verification_head && !(byCi && byCi.ok)) {
      const headNow = require('../oxe-verdicts.cjs').headOf(projectRoot);
      if (headNow && headNow !== run.verification_head) {
        const changedAfter = (gitLines(projectRoot, ['diff', '--name-only', run.verification_head, headNow, '--']) || []).filter((p) => !p.startsWith('.oxe/') && !/^docs\//.test(p) && !/\.md$/i.test(p));
        // lean 1.1: the verify ran on the working tree; when HEAD now holds exactly that code, the verdict is of this code
        const sameAsVerified = changedAfter.length && run.verification_tree
          ? require('../oxe-verdicts.cjs').codeDiff(projectRoot, run.verification_tree, headNow)
          : null;
        if (changedAfter.length && !(sameAsVerified && sameAsVerified.length === 0)) closeGates.reasons.push(`stale_verdict: o verify da fase avaliou ${run.verification_head.slice(0, 8)}; depois disso mudaram ${changedAfter.slice(0, 4).join(', ')} — rode oxe-cc runtime verify de novo`);
      }
    }
    // OXB-117 (d): rollback rehearsal — the phase's commits must revert cleanly (a temporary worktree at HEAD).
    let rollbackRehearsal = null;
    // OxeSpace 14/11 (Celular F2, merges of origin/main in the phase): closing without the rehearsal records the risk —
    // who assumed it and why — in changes.ndjson and the events (the CLI requires --by and --reason for it).
    if (options.rollbackCheck === false && options.by && options.reason) {
      const changeLib = require('../oxe-change.cjs');
      changeLib.appendNdjson(changeLib.changesFile(paths.programDir || path.join(projectRoot, '.oxe', 'program')), { kind: 'rollback_risk', phase: phase.id, by: String(options.by), reason: String(options.reason), at: new Date().toISOString() });
      appendEvent(projectRoot, activeSession, { type: 'RollbackRiskAccepted', payload: { phase: phase.id, by: String(options.by), reason: String(options.reason) } });
    }
    if (options.rollbackCheck !== false) {
      try {
        rollbackRehearsal = require('../oxe-phase-extras.cjs').rehearseRollback(projectRoot, phase.base_commit || null);
        if (!rollbackRehearsal.ok) closeGates.reasons.push(`ensaio de rollback falhou: ${rollbackRehearsal.error || ''} ${(rollbackRehearsal.conflicts || []).join(', ')} — os commits da fase não revertem limpos (ou feche com --no-rollback-check --by <papel> --reason "…", que registra o risco)`.trim());
      } catch { /* auxiliar */ }
    }
    // OXB-123: edges marked prova_extra and prohibitions at level julgamento need explicit evidence (a sign-off naming them).
    try {
      for (const id of pendingHumanEvidence(projectRoot, activeSession, phase)) closeGates.reasons.push(`needs_human: ${id} pede evidência explícita (oxe-cc runtime signoff --phase ${phase.id} --criteria ${id} --by <papel> --evidence …) — nunca passa sozinho`);
    } catch { /* auxiliar */ }
    // OXB-137: open findings whose table severity blocks (close.block_on, default critical + high on a standing criterion).
    try {
      const cfgClose = (readProjectConfig(projectRoot) || {}).close || {};
      const crsB = require('../oxe-change.cjs').listChanges(paths.programDir).filter((cr) => !cr.phase || cr.phase === phase.id);
      for (const cr of require('../oxe-findings.cjs').blockingFindings(crsB, cfgClose.block_on, require('../oxe-criteria-ids.cjs').standingAcceptance(projectRoot))) {
        closeGates.reasons.push(`achado ${cr.severity} aberto: ${cr.id} (${cr.rule}) ${cr.summary}`);
      }
    } catch { /* auxiliar */ }
    // OXB-136: seam review — seams.md in the dossier; open retro actions / missing end-to-end runs block when required.
    try {
      const sm = runtimeSeams(projectRoot, activeSession, { phase: phase.id, byCi: Boolean(byCi && byCi.ok) });
      const sc = ((readProjectConfig(projectRoot) || {}).close || {}).seams || {};
      if (sc.require_behavior_run !== false && !(byCi && byCi.ok)) {
        for (const c of sm.report.behavior_missing) closeGates.reasons.push(`costura: o critério ${c} pede o fluxo de ponta a ponta executado — registre com oxe-cc runtime seams --behavior-ran ${c} --evidence <relatório>`);
      }
      if (sc.require_retro) for (const a of sm.report.retro_open) closeGates.reasons.push(`costura: ação da retro ${a.id} sem evidência (${a.action})`);
    } catch { /* auxiliar */ }
    // OXB-115 + OXB-222-06: complexity alarms — compute once and cache for the phase report.
    let cachedComplexity = null;
    try {
      const cx = runtimeComplexity(projectRoot, activeSession, { phase: phase.id });
      cachedComplexity = cx;
      if (cx.block) for (const a of cx.alarms.slice(0, 10)) closeGates.reasons.push(`complexidade: ${a.name} (${a.file}:${a.line}) ${a.before == null ? 'nova' : a.before}→${a.after} — veja .oxe/REFACTOR-PROPOSALS.md`);
    } catch { /* auxiliar */ }
    // OXB-110: open defects (stubs, TODO/FIXME, skipped tests, verify missing, open signal/standing CRs) block the close
    // — and the deploy gate the close evaluates — unless waived with a reason.
    if (options.defects !== false) {
      try {
        const defects = runtimeDefects(projectRoot, activeSession, { phase: phase.id });
        const lib = require('../oxe-open-defects.cjs');
        for (const it of defects.open.slice(0, 15)) closeGates.reasons.push(`defeito aberto ${lib.describe(it)} — corrija, ou oxe-cc runtime defects --waive ${it.id} --by <papel> --reason "…"`);
        if (defects.open.length > 15) closeGates.reasons.push(`e mais ${defects.open.length - 15} defeito(s) aberto(s) em .oxe/OPEN-DEFECTS.json`);
      } catch { /* auxiliar */ }
    }
    // 1.21.2: alm.trace_gate "close" / "strict" — a loose end of the traceability graph blocks the close, each with its fix.
    try {
      const tg = traceGateFindings(projectRoot, activeSession, 'close');
      for (const e of tg.errors.slice(0, 20)) closeGates.reasons.push(e);
      if (tg.errors.length > 20) closeGates.reasons.push(`e mais ${tg.errors.length - 20} ponta(s) solta(s) — oxe-cc trace`);
    } catch { /* auxiliar */ }
    // OXB-091: every standing criterion needs a sign-off of this phase with evidence (not deferrable: "erros na
    // interface não serão admitidos" holds at every close).
    const standing = require('../oxe-criteria-ids.cjs').standingAcceptance(projectRoot);
    if (standing.length) {
      const allSignoffs = readNdjsonQuiet(path.join(paths.programDir, 'signoffs.ndjson')).filter((s) => s && s.phase === phase.id);
      // OXB-124: a sign-off counts only while it is about the code and the criterion text being closed.
      const verdictLib = require('../oxe-verdicts.cjs');
      let docV = null;
      try { docV = readPlanJsonDoc(projectRoot, activeSession).doc; } catch { docV = null; }
      const specTextV = readTextIfExists(paths.spec) || '';
      const signoffs = allSignoffs.filter((s) => {
        const f = verdictLib.freshness(projectRoot, s, { doc: docV, specText: specTextV });
        if (!f.fresh && (s.criteria || []).some((c) => standing.includes(c))) closeGates.reasons.push(`stale_verdict: sign-off de ${(s.criteria || []).join(',')} por ${s.by} — ${f.why} (refaça: oxe-cc runtime signoff --phase ${phase.id} --criteria ${(s.criteria || []).join(',')} --by <papel> --evidence …)`);
        return f.fresh;
      });
      for (const criterion of standing) {
        const ok = signoffs.some((s) => (s.criteria || []).includes(criterion) && s.evidence);
        if (!ok) closeGates.reasons.push(`critério permanente ${criterion}: falta o sign-off da fase ${phase.id} com evidência (oxe-cc runtime signoff --phase ${phase.id} --criteria ${criterion} --by <papel> --evidence <relatório/link>)`);
      }
    }
    // 1.20: um critério UAT com sign-off conta como verificado; o dossiê precisa estar sem drift e com handoff.
    const dossier = options.dossier === false ? null : runtimeDossier(projectRoot, activeSession, { phase: phase.id, runState: run || {}, byCi: Boolean(byCi && byCi.ok) });
    if (dossier && gateInput.verify_status === 'blocked' && dossier.pending.length === 0) {
      const onlyManual = ((run && run.verification_check_results) || []).every((c) => c.status === 'pass' || (c.status === 'skip' && c.skip_reason === 'needs_structured_check'));
      if (onlyManual) gateInput.verify_status = 'completed';
    }
    // OXB-135: the members close in order — a dirty member stops; the landed shas go to the phase and the dossier.
    let memberClose = null;
    try {
      const ml = require('../oxe-program-members.cjs');
      if (ml.list(state).length) {
        memberClose = ml.closeMembers(projectRoot, state);
        if (!memberClose.ok) closeGates.reasons.push(`membros: ${memberClose.reason}`);
      }
    } catch { memberClose = null; }
    // OXB-105: the phase changed paths a SYSTEM-DESIGN section describes and the document did not change.
    try {
      if (readProjectConfig(projectRoot).design_drift !== false) {
        const sd = require('../oxe-system-design.cjs').staleSections(projectRoot, phase.base_commit, { since: phase.started_at || null });
        for (const s of sd.stale.slice(0, 10)) closeGates.reasons.push(`design_drift: a seção ${s.section} do SYSTEM-DESIGN descreve ${s.files.join(', ')}, que mudaram na fase, e o documento não mudou — atualize-o (ou rode o compact) antes do close`);
      }
    } catch { /* auxiliar */ }
    // OXB-140: risk priority per criterion → PASS | CONCERNS | FAIL (opt-in: program.risk_decision or a declared risk).
    let riskDecision = null;
    try {
      const rd = require('../oxe-risk-decision.cjs');
      const verdictsR = require('../oxe-verdicts.cjs');
      let docR = null;
      try { docR = readPlanJsonDoc(projectRoot, activeSession).doc; } catch { docR = null; }
      const specR = readTextIfExists(paths.spec) || '';
      const freshSignoffs = readNdjsonQuiet(path.join(paths.programDir, 'signoffs.ndjson')).filter((s) => s && s.phase === phase.id && verdictsR.freshness(projectRoot, s, { doc: docR, specText: specR }).fresh);
      riskDecision = rd.decide({ phase, program: state, specText: specR, doc: docR, verifyCompleted: gateInput.verify_status === 'completed', signoffs: freshSignoffs, waivers: rd.listWaivers(paths.programDir), config: readProjectConfig(projectRoot) });
      if (riskDecision.enabled) {
        closeGates.reasons.push(...riskDecision.reasons);
        if (dossier && dossier.dir) { try { fs.writeFileSync(path.join(dossier.dir, 'risk-matrix.md'), rd.renderMatrix(riskDecision, phase.id)); } catch { /* auxiliar */ } }
      }
    } catch { riskDecision = null; }
    const gate = runtime.evaluatePhaseGate(gateInput);
    if (riskDecision && riskDecision.enabled) { gate.decision = riskDecision.decision; gate.risk_matrix = riskDecision.rows; gate.risk_warnings = riskDecision.warnings; }
    if (dossier) {
      for (const issue of dossier.issues) gate.reasons.push(`dossiê: ${issue}`);
      const deferred = [];
      for (const pending of dossier.pending) {
        const criterion = pending.replace(/^signoff_pending: /, '');
        // ADIADO declarado (dono + risco), como no workflow de engenharia: não bloqueia, mas fica no programa.
        if (options.deferSignoff && options.by && options.risk) deferred.push({ criterion, owner: options.by, risk: options.risk, at: new Date().toISOString() });
        else gate.reasons.push(`sign-off pendente: ${criterion} (ou adie: --defer-signoff --by <dono> --risk "<risco assumido>")`);
      }
      if (deferred.length) gate.deferred = deferred;
      if (dossier.handoff_required !== false && !dossier.handoff_filled) gate.reasons.push(`handoff vazio: preencha "O que a próxima fase deve saber" em ${path.relative(projectRoot, path.join(dossier.dir, 'plan.md'))}`);
      gate.ok = gate.reasons.length === 0;
    }
    if (closeGates.reasons.length) {
      gate.reasons.push(...closeGates.reasons);
      gate.ok = false;
    }
    if (!gate.ok) {
      appendEvent(projectRoot, activeSession, {
        type: 'PhaseGateFailed',
        run_id: run && run.run_id,
        payload: { phase: phase.id, reasons: gate.reasons },
      });
      return { closed: false, phase: phase.id, gate, commit: null };
    }

    // OXB-135: the landed sha of each member, recorded with the phase and in the dossier.
    if (memberClose && memberClose.ok && memberClose.landed.length) {
      try {
        const target = (state.phases || []).find((p) => p.id === phase.id);
        if (target) { target.members_landed = memberClose.landed; programLib.writeProgram(paths.programDir, state); }
        const ddir = path.join(path.dirname(paths.plan || path.join(projectRoot, '.oxe', 'PLAN.md')), 'dossier', phase.id);
        fs.mkdirSync(ddir, { recursive: true });
        fs.writeFileSync(path.join(ddir, 'members.md'), require('../oxe-program-members.cjs').renderMembers(phase.id, memberClose.landed));
      } catch { /* auxiliar */ }
    }
    // OXB-105: what the phase touched, for the compact (structural CODEBASE-DELTA entry).
    try { require('../oxe-system-design.cjs').deltaEntry(projectRoot, phase.id, phase.base_commit); } catch { /* auxiliar */ }
    // a copy: re-pinning below must not touch the run's own suite
    const regressionChecks = JSON.parse(JSON.stringify(programLib.freezeRegressionChecks((run || {}).verification_check_results || [], (run || {}).verification_suite || null)));
    // OxeSpace 15/11 (OxeChat F3): the snapshot copied the suite's hash — compiled BEFORE a CR re-froze the test — and
    // every later verify read the re-frozen file as tampered. The close gate has just accepted the files as they are,
    // so the regression record pins each frozen file at its content NOW.
    try {
      const rt = loadRuntimeModule();
      for (const check of regressionChecks) {
        for (const f of Array.isArray(check.frozen_files) ? check.frozen_files : []) {
          if (!f || !f.path) continue;
          const abs = path.resolve(projectRoot, String(f.path));
          if (!fs.existsSync(abs) || !rt || typeof rt.sha256File !== 'function') continue;
          if (typeof rt.frozenFileMatches === 'function' && f.sha256 && rt.frozenFileMatches(abs, f.sha256)) continue;
          const now = rt.sha256File(abs);
          if (now && now !== f.sha256) { f.sha256_compiled = f.sha256 || null; f.sha256 = now; }
        }
      }
    } catch { /* auxiliar: the compiled hashes stay */ }
    const regressionFile = programLib.writeRegression(paths.programDir, phase.id, regressionChecks, { run_id: (run && run.run_id) || null });

    const parsers = loadSdkParsers();
    const planText = readTextIfExists(paths.plan);
    const parsedPlan = parsers && planText
      ? attachImplementationPackContracts(parsePlanArtifact(parsers, planText, paths.plan), paths.implementationPack)
      : { tasks: [] };
    const modules = programLib.buildInterfaces(projectRoot, runtime, programLib.contractedFiles(parsedPlan));
    const interfacesFile = programLib.writeInterfaces(paths.programDir, phase.id, modules);
    // 1.21.2: a branch with an open PR (a merge train may forbid pushes to it) never gets the phase commit unless asked
    // with --force-branch. oxespace-152-code: the close committed onto PR #792, already queued in the train.
    const openPr = options.commit === false || options.forceBranch ? null : branchOpenPr(projectRoot, options.ghSpawn);
    // The documents go into the phase commit only when the project asked for it (`docs_publish` configured): the close
    // never writes files nobody requested.
    let docsPublished = null;
    const cfgClose = readProjectConfig(projectRoot) || {};
    if (!openPr && options.commit !== false && cfgClose.docs_publish && typeof cfgClose.docs_publish === 'object') {
      try { docsPublished = runtimeDocsPublish(projectRoot, activeSession, {}); } catch (err) { docsPublished = { error: err.message }; }
    }

    const commit = options.commit === false
      ? { commit: null, committed: false, reason: 'commit desativado (--no-commit)' }
      : openPr
        ? { commit: null, committed: false, reason: `o branch ${openPr.branch} tem PR aberto (${openPr.url || `#${openPr.number}`}) — fase fechada sem commit; commite num branch separado ou rode de novo com --force-branch` }
        : programLib.commitPhase(projectRoot, options.message || `feat(phase-${phase.id.toLowerCase()}): ${phase.title}`);

    if (gate.deferred && gate.deferred.length && gateInput.verify_status === 'blocked') {
      const onlyManual = ((run && run.verification_check_results) || []).every((c) => c.status === 'pass' || (c.status === 'skip' && c.skip_reason === 'needs_structured_check'));
      if (onlyManual) gateInput.verify_status = 'completed';
    }
    const closed = runtime.closePhase(state, phase.id, gateInput, {
      closed_commit: commit.commit,
      regression_ref: programLib.relativeRef(projectRoot, regressionFile),
      interfaces_ref: programLib.relativeRef(projectRoot, interfacesFile),
      run_id: (run && run.run_id) || null,
      plan_ref: paths.plan ? programLib.relativeRef(projectRoot, paths.plan) : null,
    });
    if (gate.deferred && gate.deferred.length) {
      const target = closed.state.phases.find((p) => p.id === phase.id);
      if (target) target.deferred = [...(target.deferred || []), ...gate.deferred];
    }
    programLib.writeProgram(paths.programDir, closed.state);
    // close --by-ci: who closed without a phase verify, on which CI run, and the verify gates that were not asked
    const closeByCi = byCi && byCi.ok ? { run: byCi.run, head: byCi.head, url: byCi.url || null, verify_gates_skipped: closeGates.verify_gates_skipped || [], by: String(options.by), reason: String(options.reason) } : null;
    if (closeByCi) {
      try { require('../oxe-change.cjs').appendNdjson(require('../oxe-change.cjs').changesFile(paths.programDir), { kind: 'close_by_ci', phase: phase.id, ...closeByCi, at: new Date().toISOString() }); } catch { /* auxiliar */ }
    }
    try { projectStateMd(projectRoot, activeSession); } catch { /* projeção auxiliar */ }
    // OXB-117 (e): the one-page phase report, for people.
    let reportFile = null;
    try {
      const extras = require('../oxe-phase-extras.cjs');
      let docR = null;
      try { docR = readPlanJsonDoc(projectRoot, activeSession).doc; } catch { docR = null; }
      const crsR = require('../oxe-change.cjs').listChanges(paths.programDir).filter((cr) => !cr.phase || cr.phase === phase.id);
      let defectsReg = null;
      try { defectsReg = require('../oxe-open-defects.cjs').read(projectRoot); } catch { defectsReg = null; }
      let cxR = cachedComplexity;
      if (!cxR) {
        try { cxR = runtimeComplexity(projectRoot, activeSession, { phase: phase.id }); } catch { cxR = null; }
      }
      let scoreR = null;
      try { scoreR = require('../oxe-scorecard.cjs').scorecardForProject(projectRoot, () => readEvents(projectRoot, activeSession)); } catch { scoreR = null; }
      const tasksR = ((docR && docR.tasks) || []).filter(Boolean);
      const report = extras.renderPhaseReport({
        phase: phase.id, title: phase.title, at: new Date().toISOString(), commit: commit.commit,
        criteria: phase.acceptance || [], tasks_done: tasksR.filter((t) => t.done).length, tasks_total: tasksR.length,
        first_attempt_rate: scoreR ? (scoreR.metrics.find((m) => m.metric === 'first_attempt_rate') || {}).value : null,
        cost: runtimeCost(projectRoot, activeSession),
        crs_total: crsR.length, crs_resolved: crsR.filter((c) => c.status === 'resolved').length, crs_open: crsR.filter((c) => c.status === 'open').length,
        defects_waived: defectsReg ? (defectsReg.waivers || []).length : 0,
        complexity_alarms: cxR ? cxR.alarms.length : 0,
        api_flagged: dossier && dossier.api_surface ? dossier.api_surface.flagged.length : 0,
        deferred: gate.deferred ? gate.deferred.length : 0,
        quarantined: extras.readQuarantine(projectRoot).entries.length,
        rollback: rollbackRehearsal,
      });
      const reportDir = path.join(path.dirname(paths.plan || path.join(projectRoot, '.oxe', 'PLAN.md')), 'dossier', phase.id);
      fs.mkdirSync(reportDir, { recursive: true });
      fs.writeFileSync(path.join(reportDir, 'RELATORIO.md'), report);
      reportFile = path.relative(projectRoot, path.join(reportDir, 'RELATORIO.md')).replace(/\\/g, '/');
    } catch { /* o relatório é auxiliar */ }
    appendEvent(projectRoot, activeSession, {
      type: 'PhaseClosed',
      run_id: (run && run.run_id) || null,
      payload: {
        phase: phase.id,
        commit: commit.commit,
        committed: commit.committed,
        commit_note: commit.reason,
        regression_checks: regressionChecks.length,
        interface_modules: modules.length,
        ...(closeByCi ? { close_by_ci: closeByCi } : {}),
      },
    });
    almAutoSync(projectRoot, activeSession);
    let worktreeHygiene = null;
    try {
      worktreeHygiene = require('../oxe-worktree-gc.cjs').runPostCloseWorktreeHygiene(projectRoot, {
        worktree: cfgClose.worktree,
        base: options.base || null,
      });
    } catch { /* higiene de worktrees é auxiliar e nunca falha o close */ }
    try {
      require('../oxe-gc.cjs').cleanupLightweightAfterPhaseClose(projectRoot);
    } catch { /* limpeza leve pós-close nunca falha o close */ }
    return {
      closed: true,
      phase: phase.id,
      gate,
      commit,
      ...(closeByCi ? { close_by_ci: closeByCi } : {}),
      ...(unpromotedAccepted ? { unpromoted_accepted: unpromotedAccepted } : {}),
      report: reportFile,
      rollback_rehearsal: rollbackRehearsal,
      regression_checks: regressionChecks.length,
      interface_modules: modules.length,
      docs: docsPublished,
      worktree_hygiene: worktreeHygiene,
      next: runtime.nextOpenPhase(closed.state),
    };
  }

  /** Resumo da regressão de fases anteriores: aparece separado no VERIFY e no gate de fase. */
  /**
   * Bench B25: the verifier saw the frozen tests changed against the plan commit and asked for a new decision — the
   * official record (CR + `plan amend-test`) never reached it. VERIFY.md lists the amendments of PLAN.json.
   */
  function acceptanceAmendmentsSection(projectRoot, activeSession) {
    try {
      const { doc } = readPlanJsonDoc(projectRoot, activeSession);
      const rows = [];
      for (const entry of (doc && Array.isArray(doc.acceptance_tests) ? doc.acceptance_tests : [])) {
        for (const a of Array.isArray(entry && entry.amended) ? entry.amended : []) {
          const short = (s) => (s ? String(s).slice(0, 10) : '—');
          rows.push(`| ${entry.criterion || entry.id || '—'} | ${a.file || '—'} | ${short(a.previous_sha256)} → ${short(a.sha256)} | ${String(a.reason || '—').replace(/\|/g, '\\|')} | ${a.by || '—'} | ${String(a.at || '').slice(0, 10) || '—'} |`);
        }
      }
      if (!rows.length) return '';
      return [
        '',
        '## Emendas de aceite (registro oficial)',
        '',
        'Testes congelados alterados pelo caminho oficial (`runtime feedback` → `plan amend-test`). Uma diferença destes arquivos contra o commit do plano é esperada; só um arquivo alterado **fora** desta lista é adulteração.',
        '',
        '| Critério | Arquivo | Hash anterior → novo | Motivo (CR) | Por | Quando |',
        '|---|---|---|---|---|---|',
        ...rows,
        '',
      ].join('\n');
    } catch {
      return '';
    }
  }

  function summarizeRegression(regressionChecks, checkResults) {
    if (!regressionChecks.length) return null;
    const ids = new Set(regressionChecks.map((check) => check.id));
    const results = (Array.isArray(checkResults) ? checkResults : []).filter((result) => ids.has(result.check_id));
    const red = results.filter((result) => result.status === 'fail' || result.status === 'error');
    // Bench B42: a whole-suite regression check (`npm test`) also runs this phase's frozen tests; while any of them is
    // red the whole-suite red is not evidence of a regression — reported apart (`masked`), not as a regression.
    const wholeSuite = new Set(regressionChecks.filter((c) => c.whole_suite).map((c) => c.id));
    const currentRed = (Array.isArray(checkResults) ? checkResults : []).some((r) => !ids.has(r.check_id) && (r.status === 'fail' || r.status === 'error'));
    const masked = currentRed ? red.filter((r) => wholeSuite.has(r.check_id)).map((r) => r.check_id) : [];
    const failed = red.filter((r) => !masked.includes(r.check_id));
    return {
      phases: [...new Set(regressionChecks.map((check) => check.regression_phase))],
      total: regressionChecks.length,
      passed: results.filter((result) => result.status === 'pass').length,
      ...(masked.length ? { masked } : {}),
      failed: failed.map((result) => ({
        check_id: result.check_id,
        error: result.error || null,
        // bench B41: one line of why, for the CLI (the full output stays in the evidence file)
        summary: String(result.error || result.summary || result.stderr || '').split(/\r?\n/).map((l) => l.trim()).find((l) => /not ok|fail|erro|error|tamper|adulter/i.test(l)) || null,
      })),
    };
  }

  // Marks SPEC.md checklist items as [x] when the run is completed.
  // Finds **DoD Wave N:** blocks and numbered checklist sections (e.g. "21.1 MVP"),
  // marks unchecked items only within sections whose waves are fully completed.
  function applySpecChecklistSync(specPath, canonicalLive, compiledGraph) {
    if (!canonicalLive || (canonicalLive.run && canonicalLive.run.status !== 'completed')) return;
    if (!specPath || !fs.existsSync(specPath)) return;

    const completedIds = new Set(
      canonicalLive.completedWorkItems instanceof Set
        ? [...canonicalLive.completedWorkItems]
        : Array.isArray(canonicalLive.completedWorkItems)
          ? canonicalLive.completedWorkItems
          : []
    );
    if (completedIds.size === 0) return;

    const waves = Array.isArray(compiledGraph && compiledGraph.waves) ? compiledGraph.waves : [];

    // Which wave numbers are fully completed (all node_ids in completedIds)?
    const completedWaveNums = new Set();
    for (const wave of waves) {
      if (Array.isArray(wave.node_ids) && wave.node_ids.length > 0 &&
          wave.node_ids.every(id => completedIds.has(id))) {
        completedWaveNums.add(wave.wave_number);
      }
    }

    // Are ALL waves completed? (run is complete = yes, since status === 'completed')
    const allWavesDone = waves.length === 0 || waves.every(w =>
      Array.isArray(w.node_ids) && w.node_ids.every(id => completedIds.has(id))
    );

    const lines = fs.readFileSync(specPath, 'utf8').split('\n');
    let changed = false;

    // Tracking state: which section type are we marking?
    // 'none' | 'dod_wave' | 'checklist_mvp' | 'checklist_full'
    let markMode = 'none';

    const result = lines.map((line, i) => {
      // Detect DoD Wave block header: **DoD Wave N:** or **DoD Wave N:** (with optional emoji/text)
      const dodMatch = line.match(/\*\*DoD Wave\s+(\d+):/i);
      if (dodMatch) {
        const waveNum = parseInt(dodMatch[1], 10);
        markMode = completedWaveNums.has(waveNum) ? 'dod_wave' : 'none';
        return line;
      }

      // Detect numbered checklist section headers (e.g. "### 21.1 MVP", "### 21.2 v1.0.0")
      const checklistMatch = line.match(/^#{2,4}\s+\d+\.\d+\s+(.+)/i);
      if (checklistMatch) {
        const sectionTitle = checklistMatch[1].toLowerCase();
        // MVP / v0.x.x → mark when run is fully complete (pre-release milestones)
        // v1.0.0 or any X.Y.Z ≥ 1.0.0 → never auto-mark (requires explicit human sign-off)
        if (/mvp|v?0\.\d+\.\d+/i.test(sectionTitle) && allWavesDone) {
          markMode = 'checklist_mvp';
        } else {
          markMode = 'none';
        }
        return line;
      }

      // Exit section on any top-level heading (##, ###) that isn't a checklist header
      if (/^#{1,3}\s/.test(line) && !checklistMatch) {
        markMode = 'none';
        return line;
      }

      // Exit DoD section on **Limite técnico or **Condição para replanejar etc.
      if (markMode === 'dod_wave' && /^\*\*(?:Limite|Condição|Nota|Atenção|Warning)/.test(line)) {
        markMode = 'none';
        return line;
      }

      // Mark unchecked items in active section
      if (markMode !== 'none' && /^- \[ \]/.test(line)) {
        changed = true;
        return line.replace(/^- \[ \]/, '- [x]');
      }

      return line;
    });

    if (changed) {
      fs.writeFileSync(specPath, result.join('\n'), 'utf8');
    }
  }

  return {
    programCloseGateReasons,
    runtimeSignoff,
    phaseOfCriterion,
    programExportDir,
    runtimeProgramExport,
    autoExportProgram,
    runtimeProgramPhaseRestoreClose,
    runtimeProgramPhaseAdd,
    planWithoutCriteria,
    phaseAttemptRan,
    runtimeProgramRegressionRepin,
    runtimeProgramCriterionMove,
    runtimeProgramBudget,
    phaseDeliveredOn,
    runtimeProgramInitFrom,
    runtimeProgramAdopt,
    oxeHistoryWarning,
    runtimePhaseWork,
    requireProgramRuntime,
    isClosedPhaseRun,
    touchProgramPhase,
    runtimePhaseClose,
    runtimeProgramStatus,
    phasePlanReadiness,
    runtimeProgramInit,
    roadmapCriteriaWarnings,
    specInputCollisions,
    runtimeProgramStart,
    phaseGateInputFromRun,
    closeProofByCi,
    findUnpromotedDoneTasks,
    runtimeProgramClose,
    acceptanceAmendmentsSection,
    summarizeRegression,
    applySpecChecklistSync,
  };
}

module.exports = { createProgramRuntime };
