'use strict';

/**
 * 1.23.1: Extracted runtime execute (`buildRuntimeExecutePreflight`, `runRuntimeExecute` and its inner loop,
 * `syncRunStateAfterExecute`) from `bin/lib/oxe-operational.cjs` with explicit dependency injection and zero
 * circular require.
 */

const fs = require('fs');
const path = require('path');

const EXECUTE_RESULT_STATUS = {
  completed: 'completed',
  // OXB-064: everything runnable done; external deliveries still pending (the run stays open for them).
  completed_with_external_pending: 'blocked',
  failed: 'failed',
  blocked: 'blocked',
  paused: 'paused',
  aborted: 'aborted',
  cancelled: 'aborted',
};

function createExecuteRuntime(deps = {}) {
  const {
    VALID_RUN_STATUSES,
    almAutoSync,
    appendEvent,
    applyChildEnvPolicy,
    buildRuntimePluginRegistry,
    changedPathsUnder,
    changedSinceSnapshot,
    classifyBlockedResult,
    commitTaskCheckpoint,
    compileExecutionGraphFromArtifacts,
    createAdapterExecutor,
    createExecutionContext,
    dirtyProjectPaths,
    dropFirstBaseline,
    ensureDirForFile,
    excludedCompletedIdsFromPlan,
    findTaskCheckpoint,
    gitLines,
    gitRun,
    isClosedPhaseRun,
    isPathInScope,
    isolateFailedTask,
    loadProjectHealth,
    loadRuntimeModule,
    loadSdkParsers,
    markRunLive,
    ownLeftoversByTask,
    parsePlanArtifact,
    planReadBlockers,
    planSourceHash,
    readEvents,
    readJsonQuiet,
    readPlanJsonDoc,
    readProjectConfig,
    readRunState,
    readRuntimeGates,
    readTextIfExists,
    reduceCanonicalRunState,
    reopeningCrsOf,
    resolveConfigVerifyTimeoutMs,
    resolveRuntimeArtifactPaths,
    retryFailedCheckpoints,
    runtimeFeedback,
    runtimePauseHold,
    runtimePlanStaleness,
    runtimeQuestions,
    runtimeSignal,
    spawnPromote,
    stripTasksFromCanonicalState,
    taskPhaseContext,
    taskScopeFiles,
    touchProgramPhase,
    treeSnapshot,
    validateMultiAgentPlan,
    workingTreeChanges,
    writeFirstBaseline,
    writeRunState,
  } = deps;

    // Gap 5: route execution to MultiAgentCoordinator when plan-agents.json exists
  function buildRuntimeExecutePreflight(projectRoot, activeSession, runState, options = {}) {
      const health = loadProjectHealth();
      const blockers = [];
      const warnings = [];
      let report = null;
      // 1.21 (OXB-006): the machine's toolchain against the project's engines/.nvmrc/packageManager, before any paid turn.
      // `project_env_check`: true/"block" (default) blocks; "warn" reports only (a mismatch accepted on purpose); false skips.
      // OXB-117 (c): pending tasks touching files the frozen regression of a closed phase exercises.
      try {
        const pathsR = resolveRuntimeArtifactPaths(projectRoot, activeSession);
        const programDirR = pathsR.programDir || path.join(projectRoot, '.oxe', 'program');
        const progLib = require('../oxe-program.cjs');
        const stateR = progLib.readProgram(programDirR);
        if (stateR) {
          const checksR = progLib.loadRegressionChecks(programDirR, stateR, stateR.active_phase);
          const { doc: pjR } = readPlanJsonDoc(projectRoot, activeSession);
          const byTask = new Map();
          for (const h of require('../oxe-phase-extras.cjs').regressionImpact(projectRoot, checksR, pjR)) for (const t of h.tasks) byTask.set(t, [...(byTask.get(t) || []), `${h.file} (${h.check})`]);
          for (const [t, list] of byTask) warnings.push(`regression_impact:${t} mexe em ${[...new Set(list)].slice(0, 4).join(', ')} — a regressão congelada dessas fases roda no verify; rode-a cedo`);
        }
      } catch { /* auxiliar */ }
      // OXB-181: an open high finding of the context-free plan read blocks the execute.
      try { for (const b of planReadBlockers(projectRoot).slice(0, 8)) blockers.push(b); } catch { /* auxiliar */ }
      // OXB-125: a question the executor left waiting — answer it before running again.
      try {
        for (const q of runtimeQuestions(projectRoot, activeSession, {}).waiting.slice(0, 6)) blockers.push(`question_waiting:${q.id} — ${q.question} (oxe-cc runtime questions answer ${q.id} --answer "…")`);
      } catch { /* auxiliar */ }
      // OXB-126: a plan written against code that changed since (base_sha) — refuse with the report per task.
      try {
        const st = runtimePlanStaleness(projectRoot, activeSession, {});
        for (const x of st.stale.slice(0, 12)) blockers.push(`plan_stale:${x.task} — ${x.file ? `${x.file}: ` : ''}${x.why} (revise a tarefa e rode oxe-cc plan refresh --tasks ${x.task})`);
      } catch { /* sem PLAN.json */ }
      // OXB-126: a phase still in sketch (PROGRAM.json detail: "sketch") is not executed.
      try {
        const pg = require('../oxe-program.cjs').readProgram(resolveRuntimeArtifactPaths(projectRoot, activeSession).programDir || path.join(projectRoot, '.oxe', 'program'));
        const ph = pg && pg.active_phase ? (pg.phases || []).find((p) => p.id === pg.active_phase) : null;
        if (ph && ph.detail === 'sketch') blockers.push(`phase_sketch:${ph.id} — a fase está em esboço (objetivo, risco, dependências); detalhe o plano antes de executar`);
      } catch { /* auxiliar */ }
      // OXB-111: a plan review of THIS plan with an unwaived FAIL blocks the execute.
      try {
        const { doc: pjr } = readPlanJsonDoc(projectRoot, activeSession);
        const rb = require('../oxe-plan-review.cjs').blockingFails(projectRoot, pjr);
        for (const f of rb.fails) blockers.push(`plan_review:${f.dimension} — ${(f.findings[0] && f.findings[0].text) || 'FAIL'} (oxe-cc plan lint --review; dispensa: --waive ${f.dimension} --by --reason)`);
        if (rb.stale) warnings.push('plan_review: .oxe/PLAN-REVIEW.md é de outra versão do plano — rode oxe-cc plan lint --review de novo');
      } catch { /* auxiliar */ }
      const envMode = readProjectConfig(projectRoot).project_env_check;
      if (envMode !== false) {
        try {
          const env = require('../oxe-project-env.cjs').checkProjectEnvironment(projectRoot, { nativeCheck: options.nativeCheck !== false });
          for (const problem of env.problems) (envMode === 'warn' ? warnings : blockers).push(`project_env:${problem}`);
          for (const warning of env.warnings) warnings.push(`project_env:${warning}`);
        } catch { /* a leitura do ambiente nunca derruba o preflight */ }
      }
      // OXB-147: never run a verify that reinstalls packages or changes git state, or a sentence as a command.
      try {
        const parsers = loadSdkParsers();
        const p = resolveRuntimeArtifactPaths(projectRoot, activeSession);
        const planDoc = parsers ? require('../oxe-plan-json.cjs').readPlanArtifact(p.plan, readTextIfExists(p.plan) || '', parsers.parsePlan) : null;
        const unsafe = require('../oxe-unsafe-commands.cjs');
        const split = require('../oxe-vitest-batch.cjs').splitSegments;
        for (const task of (planDoc && planDoc.tasks) || []) {
          if (task.done || !task.verifyCommand) continue;
          for (const problem of unsafe.verifyCommandProblems(task.id, task.verifyCommand, split)) blockers.push(`unsafe_verify:${problem}`);
        }
      } catch { /* plan reading problems are reported by the lint */ }
      if (health && typeof health.buildHealthReport === 'function') {
        report = health.buildHealthReport(projectRoot);
        if (report.planSelfEvaluation && report.planSelfEvaluation.executable === false) {
          const confidence = report.planSelfEvaluation.confidence;
          const threshold = report.planConfidenceThreshold || 90;
          // The gate also fails on an incomplete self-evaluation (rubric, vector): say which, or "91%<=90%" reads as a bug.
          const evaluationWarnings = Array.isArray(report.planSelfEvaluation.warnings) ? report.planSelfEvaluation.warnings : [];
          const belowThreshold = confidence == null || confidence <= threshold;
          // OXB-007: below the threshold, the way forward is a spike that answers the open question, not a blind execute.
          // OXB-044: both, when both apply — reporting only the confidence hid the incomplete rubric until the next round.
          const confidenceIssue = confidence == null
            ? (evaluationWarnings.length ? null : `plan_confidence:missing<=${threshold}%`)
            : belowThreshold ? `plan_confidence:${confidence}%<=${threshold}% — reduza a incerteza com uma tarefa "kind": "spike" (pergunta + evidência em .oxe/spikes/) e reavalie o plano` : null;
          if (confidenceIssue) blockers.push(confidenceIssue);
          if (evaluationWarnings.length) blockers.push(`plan_self_evaluation_incomplete:${evaluationWarnings.length} — ${evaluationWarnings.join('; ')}`);
          if (!confidenceIssue && !evaluationWarnings.length) blockers.push(`plan_confidence:${confidence == null ? 'missing' : `${confidence}%`}<=${threshold}%`);
        }
        if (report.executionRationality && report.executionRationality.applicable && !report.executionRationalityReady) {
          const gaps = Array.isArray(report.criticalExecutionGaps) ? report.criticalExecutionGaps : [];
          blockers.push(`execution_rationality:${gaps[0] || 'not_ready'}`);
        }
        if (report.fallbackMode && report.fallbackMode !== 'none') {
          warnings.push(`fallback_mode:${report.fallbackMode}`);
        }
      } else {
        warnings.push('health_report_unavailable');
      }
      const runId = runState && runState.run_id ? runState.run_id : null;
      const queue = readRuntimeGates(projectRoot, activeSession, { runId });
      // OXB-047: gates older versions created for external-dependency / verify-only tasks are not human decisions and
      // never block the run (they were recreated as "security" gates on every execute).
      const graphNodes = runState && runState.compiled_graph && runState.compiled_graph.nodes ? runState.compiled_graph.nodes : {};
      const nodeOf = (id) => (Array.isArray(graphNodes) ? graphNodes.find((n) => n && n.id === id) : graphNodes[id]) || null;
      const humanPending = queue.pending.filter((gate) => {
        const node = nodeOf(gate.work_item_id);
        const policy = node && node.policy ? node.policy : {};
        return !(policy.verify_only || (Array.isArray(policy.external_dependency) && policy.external_dependency.length));
      });
      if (humanPending.length < queue.pending.length) {
        warnings.push(`external_gates_ignored:${queue.pending.length - humanPending.length} (tarefas com dependência externa não usam gate humano; rejeite-os quando quiser limpar a fila)`);
      }
      if (humanPending.length > 0) {
        blockers.push(`pending_gates:${humanPending.length}`);
      }
      // 1.23.0 (OXB-230-05): read-only upstream drift detection against base branch (warn by default; block when reevaluate.block_on_drift === true)
      let reevaluate = null;
      try {
        const reevCfg = (readProjectConfig(projectRoot) || {}).reevaluate || {};
        if (reevCfg.enabled !== false && options.reevaluate !== false) {
          const reev = require('../oxe-reevaluate.cjs').reevaluateAgainstBase(projectRoot, {
            against: options.base || reevCfg.base || undefined,
          });
          if (reev && reev.ok) {
            reevaluate = reev;
            if (reev.summary && reev.summary.contract_drift > 0) {
              const ids = (reev.tasks || []).filter((t) => t.classification === 'contract_drift').map((t) => t.id).join(', ');
              if (reevCfg.block_on_drift === true) {
                blockers.push(`reevaluate_drift:${reev.summary.contract_drift} tarefa(s) com contract_drift contra ${reev.base} (${ids}) — rode oxe-cc reevaluate --against ${reev.base}`);
              } else {
                warnings.push(`reevaluate:contract_drift em ${reev.summary.contract_drift} tarefa(s) contra ${reev.base} (${ids}) — rode oxe-cc reevaluate --against ${reev.base}`);
              }
            } else if (reev.summary && reev.summary.mechanical_sync > 0) {
              warnings.push(`reevaluate:mechanical_sync em ${reev.summary.mechanical_sync} tarefa(s) contra ${reev.base} — rode oxe-cc sync --base ${reev.base} --apply`);
            }
          }
        }
      } catch { /* base branch ausente ou repo não-git: auxiliar */ }
      return {
        ok: blockers.length === 0,
        blockers,
        warnings,
        runId,
        gateQueue: {
          pending: queue.pending.length,
          stale: queue.staleCount || 0,
        },
        confidence: report && report.planSelfEvaluation ? report.planSelfEvaluation.confidence : null,
        confidenceThreshold: report ? report.planConfidenceThreshold || 90 : 90,
        executionRationalityReady: report ? Boolean(report.executionRationalityReady) : false,
        ...(reevaluate ? { reevaluate } : {}),
      };
    }

    async function runRuntimeExecute(projectRoot, activeSession, options = {}) {
      const restoreChildEnv = applyChildEnvPolicy(projectRoot);
      const coord = require('../oxe-agent-coord.cjs');
      const execLeaseId = `execute:${process.pid}`;
      const execLease = coord.tryAutoLease(projectRoot, 'register', {
        agent_id: execLeaseId,
        provider: options.provider || 'oxe-runtime',
        role: 'executor',
        task: options.task || (options.wave != null ? `wave:${options.wave}` : 'execute'),
        write_set: [],
      });
      try {
        return await runRuntimeExecuteInner(projectRoot, activeSession, options);
      } finally {
        if (execLease && execLease.registered) {
          coord.tryAutoLease(projectRoot, 'release', { agent_id: execLeaseId });
        }
        restoreChildEnv();
      }
    }

    async function runRuntimeExecuteInner(projectRoot, activeSession, options = {}) {
      const liveSinceMs = Date.now();
      const runtime = loadRuntimeModule();
      if (!runtime) throw new Error('Runtime package não está disponível. Rode npm run build:runtime.');
    const parsers = loadSdkParsers();
    if (!parsers) throw new Error('SDK parsers não disponíveis.');

    // OxeSpace 15/11 (OQ polish wave 8): a new execute after `runtime pause` refuses — nothing runs, no model call —
    // until `runtime resume` (a wave loop's next `execute --wave N` started a paid attempt under the pause)
    {
      const held = runtimePauseHold(projectRoot, activeSession);
      if (held) {
        appendEvent(projectRoot, activeSession, { type: 'ExecuteRefusedPaused', run_id: held.run.run_id || null, payload: { pause: held.pause } });
        return { mode: options.wave != null ? 'wave' : 'single', agentPlan: null, paused: true, result: { run_id: held.run.run_id || null, status: 'paused', completed: [], failed: [], blocked: ['runtime_paused'], reason: held.reason }, run: held.run };
      }
    }

    // Auto-wire LlmTaskExecutor (via adapter) if providerConfig or adapter is supplied
    let executor = options.executor || null;
    let usageRunId = null;
    // 1.21 (OXB-023): the run's turn/cost ledger, fed by every attempt's usage.
    const budgetLib = require('../oxe-budget.cjs');
    let budgetLedger = null;
    const onUsage = (event) => {
      if (!budgetLedger || !event || event.type !== 'executor_usage') return;
      const detail = event.detail || {};
      budgetLib.recordUsage(projectRoot, budgetLedger, { turns: detail.turns, cost_usd: detail.cost_usd, task: event.nodeId, attempt: event.attempt });
    };
    if (!executor && (options.providerConfig || options.adapter)) {
      if (typeof runtime.LlmTaskExecutor !== 'function') throw new Error('Runtime não exporta LlmTaskExecutor.');
      executor = createAdapterExecutor(runtime, projectRoot, activeSession, { ...options, onUsage }, () => usageRunId);
    }
    // Auto-wire InplaceWorkspaceManager as default
    let workspaceManager = options.workspaceManager || null;
    if (!workspaceManager) {
      if (typeof runtime.InplaceWorkspaceManager === 'function') {
        workspaceManager = new runtime.InplaceWorkspaceManager(projectRoot);
      }
    }

    // OXB-167: a task whose verify passed but whose checkpoint commit failed (a hook, a lock) gets the commit retried
    // first — no executor turn, no new verify; done only if the commit lands with its scope's changes.
    const checkpointRetry = retryFailedCheckpoints(projectRoot, activeSession, options);
    // OXB-170: an interrupted task's leftovers are ITS work when it runs again (not "dirty before it").
    const interruptedWork = new Map((checkpointRetry.interrupted || []).filter((w) => w.task).map((w) => [w.task, w.files]));
    // OXB-177: per task, shared files whose base is its first baseline, and shared files that cannot be separated.
    const sharedBases = new Map();
    // OXB-174: plus the task's own leftovers from its earlier failed/interrupted attempts (any run).
    try {
      const leftovers = ownLeftoversByTask(projectRoot, activeSession, checkpointRetry.interrupted || []);
      for (const [id, files] of leftovers) {
        interruptedWork.set(id, [...new Set([...(interruptedWork.get(id) || []), ...files])]);
      }
      for (const [id, x] of leftovers.extra || []) sharedBases.set(id, x);
      if (interruptedWork.size) appendEvent(projectRoot, activeSession, { type: 'OwnLeftoversAttributed', payload: { tasks: [...interruptedWork].map(([task, files]) => ({ task, files })) } });
    } catch { /* auxiliar */ }

    // Resolve compiled graph from run state or compile on demand
    let current = options.runState || readRunState(projectRoot, activeSession);
      // A run de uma fase já fechada nunca é reaproveitada: a fase nova compila o seu próprio PLAN.
      // `{}` (não null) força run nova: null faria o compile reler a run antiga do disco.
      if (current && isClosedPhaseRun(projectRoot, activeSession, current.run_id)) current = {};
      // OXB-053/052: a graph compiled from another version of the plan is recompiled (same run, done tasks skipped),
      // never executed as is — it re-ran done tasks and checkpointed the old write set.
      if (current && current.compiled_graph && !options.runState) {
        const nowHash = planSourceHash(projectRoot, activeSession);
        const cachedNodes = current.compiled_graph.nodes
          ? (Array.isArray(current.compiled_graph.nodes) ? current.compiled_graph.nodes : Object.values(current.compiled_graph.nodes))
          : [];
        const hasLegacyInternalExternalDep = cachedNodes.some((n) => n && n.policy && Array.isArray(n.policy.external_dependency) && n.policy.external_dependency.some((d) => /^(?:scope_insufficient|waiting_shared_files):/.test(String(d))));
        if (current.source_hash !== nowHash || hasLegacyInternalExternalDep) {
          appendEvent(projectRoot, activeSession, {
            type: 'VerificationSuiteRecompiled',
            run_id: current.run_id,
            payload: { reason: hasLegacyInternalExternalDep ? 'legacy_internal_wait_classification' : 'plan_changed_since_compile', previous: current.source_hash || null, current: nowHash, scope: 'graph' },
          });
          current = compileExecutionGraphFromArtifacts(projectRoot, activeSession, { runState: current }).run;
        }
      }
      if (!current || !current.compiled_graph) {
        current = compileExecutionGraphFromArtifacts(projectRoot, activeSession, { runState: current }).run;
      }
      if (!current || !current.compiled_graph) {
        throw new Error('Nenhum grafo compilado encontrado. Execute oxe-cc runtime compile primeiro.');
      }
      usageRunId = current.run_id;
      let planBudget = null;
      const runPaths = resolveRuntimeArtifactPaths(projectRoot, activeSession);
      let runPlan = null;
      try {
        runPlan = parsePlanArtifact(parsers, readTextIfExists(runPaths.plan) || '', runPaths.plan);
        planBudget = runPlan && runPlan.budget ? runPlan.budget : null;
      } catch {
        runPlan = null;
        planBudget = null;
      }
      const planTaskById = new Map(((runPlan && runPlan.tasks) || []).map((task) => [task.id, task]));
      // OXB-051: files already changed before this execute are the person's work — never reverted by isolation.
      const allPlanFiles = [...new Set(((runPlan && runPlan.tasks) || []).flatMap((t) => (t.files || []).map((f) => String(f).replace(/\\/g, '/'))))].filter((f) => f && !f.includes('*'));
      const preDirty = new Set(allPlanFiles.length
        ? (gitLines(projectRoot, ['status', '--porcelain', '-uall', '--', ...allPlanFiles]) || []).map((l) => l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop())
        : []);
      const isolateFailures = readProjectConfig(projectRoot).isolate_failed_attempts !== false;
      // OXB-067/068: per-task and per-attempt tree snapshots, and the paths each task touched outside its scope.
      const gitRepo = Boolean(gitLines(projectRoot, ['rev-parse', '--is-inside-work-tree']));
      const taskBaseline = new Map();
      const scratchLib = require('../oxe-scratch.cjs');
      const isScratchPath = scratchLib.makeScratchMatcher(projectRoot);
      const attemptBaseline = new Map();
      const lastAttemptChanges = new Map(); // OXB-184
      const repairsByTask = new Map(); // OXB-130
      const repairCfg = readProjectConfig(projectRoot);
      const repairOn = Boolean(repairCfg.execute && repairCfg.execute.repair);
      const repairDoc = () => { try { return readPlanJsonDoc(projectRoot, activeSession).doc || { tasks: [] }; } catch { return { tasks: [] }; } };
      /** OXB-130: acts on a repair decision — decompose writes the proposal, prune opens the CR for the owner. */
      const actOnRepair = (taskId, decision) => {
        const lib = require('../oxe-repair.cjs');
        const doc = repairDoc();
        const task = (doc.tasks || []).find((t) => t.id === taskId);
        if (!task || !decision) return null;
        if (decision.strategy === 'decompose') {
          const proposal = lib.writeProposal(projectRoot, task, doc, decision);
          appendEvent(projectRoot, activeSession, { type: 'RepairProposed', run_id: current.run_id, work_item_id: taskId, payload: { strategy: 'decompose', subtasks: proposal.subtasks.map((s) => ({ id: s.id, alias: s.alias, files: s.files, acceptance: s.acceptance })), requires_approval: proposal.requires_approval, apply: `oxe-cc runtime repair apply ${taskId}${proposal.requires_approval ? ' --approve' : ''}` } });
          return proposal;
        }
        if (decision.strategy === 'prune') {
          try {
            const fb = runtimeFeedback(projectRoot, activeSession, { class: 'spec_gap', criteria: (task.acceptance || []).join(',') || undefined, summary: `${taskId} podada pelo reparo (${decision.reason}): "${task.title}" não converge como está — o dono decide entre reescrever, dividir à mão ou retirar o critério`, by: 'repair:prune', evidence: `.oxe/runs/${current.run_id}/attempts/${taskId}-final.log` });
            appendEvent(projectRoot, activeSession, { type: 'RepairProposed', run_id: current.run_id, work_item_id: taskId, payload: { strategy: 'prune', cr: fb && fb.cr ? fb.cr.id : null, reason: decision.reason } });
            return fb;
          } catch (err) { return { error: String(err && err.message || err) }; }
        }
        return null;
      };
      const attemptLogsThisExecute = new Set(); // OXB-184
      const scopeViolations = new Map();
      const graphNodeOf = (id) => {
        const nodes = current && current.compiled_graph && current.compiled_graph.nodes;
        return nodes ? (Array.isArray(nodes) ? nodes.find((n) => n && n.id === id) : nodes[id]) || null : null;
      };
      const isVerifyOnlyNode = (id) => {
        const node = graphNodeOf(id);
        return Boolean(node && node.policy && node.policy.verify_only);
      };
      const scopeOfTask = (id) => {
        if (isVerifyOnlyNode(id)) return []; // enforced empty scope (OXB-068)
        const planTask = planTaskById.get(id);
        const planFiles = planTask && Array.isArray(planTask.files) ? planTask.files.map((p) => String(p).replace(/\\/g, '/')) : [];
        const baseScope = [...new Set([...taskScopeFiles(current, id), ...planFiles])].filter(Boolean);
        let coupled = [];
        try {
          const coupledRules = require('../oxe-plan-build.cjs').loadCoupledScope(projectRoot);
          coupled = require('../oxe-plan-build.cjs').applyCoupledScope(coupledRules, { files: baseScope, created: [], edited: [], deleted: [] });
        } catch { /* ignore */ }
        return [...new Set([...baseScope, ...coupled])];
      };
      // OXB-036: the program's budget policy applies to every phase without editing each PLAN.json.
      let programBudgetPolicy = null;
      try {
        const programState = runPaths.programDir ? require('../oxe-program.cjs').readProgram(runPaths.programDir) : null;
        programBudgetPolicy = programState && programState.budget_policy && programState.budget_policy.mode ? programState.budget_policy : null;
      } catch { programBudgetPolicy = null; }
      budgetLedger = budgetLib.openBudget(projectRoot, current.run_id, {
        turns: options.budgetTurns,
        usd: options.budgetUsd,
        usdAdd: options.budgetAddUsd,
        turnsAdd: options.budgetAddTurns,
        reset: Boolean(options.budgetReset),
        plan: planBudget,
        policy: programBudgetPolicy,
      });
      const maxRetriesOverride = options.maxRetries != null && Number.isInteger(Number(options.maxRetries)) && Number(options.maxRetries) >= 0
        ? Number(options.maxRetries)
        : planBudget && Number.isInteger(planBudget.max_retries) && planBudget.max_retries >= 0 ? planBudget.max_retries : null;
      if (budgetLedger && budgetLib.exhaustedReason(budgetLedger)) {
        const reason = budgetLib.exhaustedReason(budgetLedger);
        appendEvent(projectRoot, activeSession, { type: 'BudgetExhausted', run_id: current.run_id, payload: { reason, before_start: true } });
        return {
          mode: 'budget',
          agentPlan: null,
          result: { run_id: current.run_id, status: 'blocked', completed: [], failed: [], blocked: ['budget_exhausted'], reason },
          run: current,
          preflight: null,
          budget: budgetLedger,
        };
      }
      touchProgramPhase(projectRoot, activeSession, 'executing', { run_id: current.run_id });
      // with the origin gate on (an origin block in .oxe/config.json or the versioned oxe.config.json), the execute
      // commits each task by default: its OXE-Task commit is the only way the work passes check-origin (OxeSpace 14/11:
      // a CR redo verified green and stayed unstaged). checkpoint_commits: false still turns it off.
      const cfgCp = readProjectConfig(projectRoot) || {};
      const originOn = (() => { try { return Boolean(require('../oxe-origin.cjs').resolveConfig(projectRoot, cfgCp).origin); } catch { return false; } })();
      const checkpointCommits = Boolean(options.checkpointCommits || cfgCp.checkpoint_commits || (originOn && cfgCp.checkpoint_commits !== false));
      if (originOn && !checkpointCommits) process.stderr.write('  ! trava de origem ligada e checkpoint_commits: false — as tarefas vão terminar sem commit e não passam no check-origin; ao fim, oxe-cc runtime commit-task Tn (ou T1,T2 --together)\n');
      const checkpointFailures = [];
      const schedulerRef = { current: null };
      // OXB-114: live UI verification after each wave with completed UI tasks (opt-in: PLAN.json ui_verify).
      const uiVerifyLib = require('../oxe-ui-verify.cjs');
      let uiVerifyCfg = null;
      let uiPlanDoc = null;
      try { uiPlanDoc = readPlanJsonDoc(projectRoot, activeSession).doc; uiVerifyCfg = uiVerifyLib.uiVerifyConfig(uiPlanDoc, readProjectConfig(projectRoot)); } catch { uiVerifyCfg = null; }
      const uiTerminal = new Set();
      const uiCompleted = new Set();
      const uiDoneWaves = new Set();
      const phaseCtxForCommits = taskPhaseContext(projectRoot, activeSession);
      const preflight = buildRuntimeExecutePreflight(projectRoot, activeSession, current);
      if (!preflight.ok && !options.skipPreflight) {
        const reason = preflight.blockers[0] || 'runtime_execute_preflight_failed';
        appendEvent(projectRoot, activeSession, {
          type: 'WorkItemBlocked',
          run_id: current.run_id,
          payload: {
            reason: 'runtime_execute_preflight_failed',
            blockers: preflight.blockers,
          },
        });
        return {
          mode: 'preflight',
          agentPlan: null,
          result: {
            run_id: current.run_id,
            status: 'blocked',
            completed: [],
            failed: [],
            blocked: ['runtime_execute_preflight'],
            reason,
          },
          run: current,
          preflight,
        };
      }
      const graph = runtime.fromSerializable
        ? runtime.fromSerializable(current.compiled_graph)
        : current.compiled_graph;
      // OXB-051: `--wave N` runs only that wave (it used to run every pending wave and paid for the next one too).
      if (options.wave != null && graph && Array.isArray(graph.waves)) {
        const only = Number(options.wave);
        // cross-review 15/11 (R29): `--wave abc` / `--wave 99` is a typo, never "nothing to run, all done" with exit 0
        if (!Number.isInteger(only) || only < 1) throw new Error(`--wave ${options.wave}: informe o número de uma onda do plano (1, 2, …)`);
        let planTasks = [];
        try { planTasks = ((readPlanJsonDoc(projectRoot, activeSession).doc || {}).tasks || []).filter(Boolean); } catch { planTasks = []; }
        const waveTasks = planTasks.filter((t) => Number(t.wave) === only);
        const compiledWaves = graph.waves.map((w) => Number(w.wave_number));
        if (planTasks.length && !waveTasks.length && !compiledWaves.includes(only)) {
          const known = [...new Set(planTasks.map((t) => Number(t.wave)).filter(Number.isFinite))].sort((a, b) => a - b);
          throw new Error(`onda ${only} não existe no plano (ondas: ${known.join(', ') || 'nenhuma'})`);
        }
        graph.waves = graph.waves.filter((w) => Number(w.wave_number) === only);
        // OxeSpace 15/11 (OxeQuery polish wave 3): every task of the wave already done (a checkpoint retry in the
        // preflight committed it) → nothing to run, a success — never "Bloqueados: 18" listing other waves' tasks
        const planDone = new Set(planTasks.filter((t) => t.done === true).map((t) => t.id));
        const compiledIds = graph.waves.flatMap((w) => w.node_ids || []);
        // the compile drops done tasks from the waves: the plan's own list names them
        const ids = compiledIds.length ? compiledIds : waveTasks.map((t) => t.id);
        if (!compiledIds.length || compiledIds.every((id) => planDone.has(id))) {
          appendEvent(projectRoot, activeSession, { type: 'WaveNothingToRun', run_id: current.run_id, payload: { wave: only, tasks: ids } });
          return {
            mode: 'wave',
            agentPlan: null,
            nothing_to_run: true,
            result: { run_id: current.run_id, status: 'completed', completed: [], failed: [], blocked: [], reason: `onda ${only}: nada a rodar, todas as tarefas já estão done${ids.length ? ` (${ids.join(', ')})` : ''}` },
            run: current,
          };
        }
      }
      // OXB-023: `--max-retries` / PLAN.json budget.max_retries replace the compile default (2) for this execution.
      if (maxRetriesOverride != null && graph && graph.nodes) {
        const nodes = typeof graph.nodes.values === 'function' ? [...graph.nodes.values()] : Object.values(graph.nodes);
        for (const node of nodes) if (node && node.policy) node.policy.max_retries = maxRetriesOverride;
      }
      // OXB-050: `--parallel-mutating` — refused before any paid turn unless it is safe (see oxe-parallel.cjs).
      let parallelOptions = null;
      if (options.parallelMutating) {
        const parallelLib = require('../oxe-parallel.cjs');
        const pcfg = parallelLib.parallelConfig(projectRoot, options);
        const allNodes = graph && graph.nodes ? (typeof graph.nodes.values === 'function' ? [...graph.nodes.values()] : Object.values(graph.nodes)) : [];
        const inWaves = new Set((graph.waves || []).flatMap((w) => w.node_ids || []));
        const mutating = allNodes.filter((n) => n && inWaves.has(n.id) && Array.isArray(n.mutation_scope) && n.mutation_scope.length);
        const errors = parallelLib.parallelPreconditions(projectRoot, pcfg, {
          nodes: mutating,
          checkpointCommits: Boolean(options.checkpointCommits || readProjectConfig(projectRoot).checkpoint_commits),
          dirty: dirtyProjectPaths(projectRoot),
        });
        if (errors.length) throw new Error(`--parallel-mutating recusado:\n  - ${errors.join('\n  - ')}`);
        // Leftovers of a crashed run: links removed first, then the worktree (never a forced remove over a junction).
        if (typeof runtime.sweepStaleWorkspaces === 'function') runtime.sweepStaleWorkspaces(projectRoot);
        parallelOptions = parallelLib.createParallelOptions(runtime, projectRoot, pcfg, { workingTreeChanges });
      }

    // Detect plan-agents.json: explicit override > session path > root path
    const rootAgentPlan = path.join(projectRoot, '.oxe', 'plan-agents.json');
    const sessAgentPlan = activeSession
      ? path.join(projectRoot, '.oxe', activeSession, 'plan', 'plan-agents.json')
      : null;
    const agentPlanPath = (options.agentsPlanPath && fs.existsSync(options.agentsPlanPath))
      ? options.agentsPlanPath
      : (sessAgentPlan && fs.existsSync(sessAgentPlan))
        ? sessAgentPlan
        : (fs.existsSync(rootAgentPlan) ? rootAgentPlan : null);

    // Build ctx with GateManager (Gap 1)
    // OXB-155: the per-task verify of execute honors --verify-timeout-ms > config verify_timeout_ms > 10 min (it was a
    // fixed 60 s: F2-T2's `npm run typecheck` timed out twice with verify_timeout_ms: 900000 in the config).
    // OXB-171: frozen tests that need files outside their task's scope — a failure on them stops at attempt 1.
    let execScopeGaps = {};
    try {
      const { doc: pj } = readPlanJsonDoc(projectRoot, activeSession);
      const cfgExec = (readProjectConfig(projectRoot) || {}).executor || {};
      if (pj && cfgExec.scope_insufficient !== 'retry') execScopeGaps = require('../oxe-test-scope.cjs').scopeGaps(projectRoot, pj);
    } catch { execScopeGaps = {}; }
    const execMaxRunMs = Number(options.maxRunMs) > 0
      ? Number(options.maxRunMs)
      : Number(((readProjectConfig(projectRoot) || {}).executor || {}).max_run_ms) > 0 ? Number(readProjectConfig(projectRoot).executor.max_run_ms) : Number.MAX_SAFE_INTEGER;
    const execVerifyTimeoutMs = Number(options.verifyTimeoutMs) > 0
      ? Number(options.verifyTimeoutMs)
      : resolveConfigVerifyTimeoutMs(projectRoot, readProjectConfig(projectRoot));
    // cross-review 15/11: with --retry-policy-once in a LATER execute, attempt 1 already is the one extra attempt for a
    // task this run saw refused — the scheduler must not add a second one
    const policyRefusedBefore = [];
    // cross-review 15/11: the extra attempt already SPENT (refused, then refused again — or ≥ 2 policy blocks), counted
    // since the task's last reopen: a further --retry-policy-once execute must not pay attempt 1 again
    const policyRetryExhausted = [];
    if (options.schedulerOptions && options.schedulerOptions.retryPolicyOnce) {
      try {
        const blocks = new Map();
        const retried = new Set();
        for (const e of readEvents(projectRoot, activeSession)) {
          if (!e || !e.work_item_id || (e.run_id && e.run_id !== current.run_id)) continue;
          const p = e.payload || {};
          const id = e.work_item_id;
          if (e.type === 'PlanTaskReopened' || e.type === 'TaskReopened') { blocks.delete(id); retried.delete(id); continue; }
          if (e.type === 'WorkItemBlocked' && p.failure_class === 'policy') blocks.set(id, (blocks.get(id) || 0) + 1);
          if (e.type === 'RetryScheduled' && p.reason === 'policy_retry_once') retried.add(id);
          if ((e.type === 'WorkItemBlocked' && p.failure_class === 'policy') || (e.type === 'RetryScheduled' && p.reason === 'policy_retry_once')) {
            if (!policyRefusedBefore.includes(id)) policyRefusedBefore.push(id);
          }
        }
        for (const [id, n] of blocks) if (n >= 2 || (retried.has(id) && n >= 1)) policyRetryExhausted.push(id);
      } catch { /* no event log: nothing refused before */ }
    }
    const ctx = createExecutionContext(projectRoot, activeSession, {
      runId: current.run_id,
      executor,
      workspaceManager,
      pluginRegistry: options.pluginRegistry || buildRuntimePluginRegistry(projectRoot),
      // OXB-165: no run-level timeout by default (the scheduler's 30 min aborted at the first wave past it); the
      // stale-progress guard covers hangs. --max-run-ms > config executor.max_run_ms.
      schedulerOptions: { verifyTimeoutMs: execVerifyTimeoutMs, maxRunDurationMs: execMaxRunMs, outOfScopeRequirements: execScopeGaps, deferFailed: ((readProjectConfig(projectRoot) || {}).execute || {}).defer_failed !== false, policyAutoRetry: ((readProjectConfig(projectRoot) || {}).execute || {}).policy_auto_retry !== false, dispatch: ((readProjectConfig(projectRoot) || {}).execute || {}).dispatch === 'stream' ? 'stream' : 'wave', failureClasses: ((readProjectConfig(projectRoot) || {}).execute || {}).failure_classes || undefined, allSegments: Boolean(options.allSegments || (((readProjectConfig(projectRoot) || {}).verify || {}).all_segments === true) || (((readProjectConfig(projectRoot) || {}).execute || {}).all_segments === true)), ...(options.schedulerOptions || {}), ...(policyRefusedBefore.length ? { policyRefusedBefore } : {}), ...(policyRetryExhausted.length ? { policyRetryExhausted } : {}) },
      // The scheduler already persists every event through the runtime bus (events/bus.ts →
      // appendEvent). This hook only forwards progress; writing here again duplicated the log.
      attemptChanges: (id) => lastAttemptChanges.get(id) || null,
      // OXB-185: turns sized to each task (max_turns > size S/M/L > estimate); the provider cap stays the bound.
      turnsFor: options.turnsFor || (() => { try { const { doc, paths: tp } = readPlanJsonDoc(projectRoot, activeSession); const pk = readJsonQuiet(tp.implementationPack); return require('../oxe-turns.cjs').createTurnSizer(readProjectConfig(projectRoot), new Map(((doc || {}).tasks || []).map((t) => [t.id, t])), new Map(((pk && pk.tasks) || []).map((x) => [x.id || x.task, x]))); } catch { return null; } })(),
      // OXB-130: repair strategy before each retry (opt-in: execute.repair in config).
      repairFor: options.repairFor || (repairOn ? (id, info) => {
        const lib = require('../oxe-repair.cjs');
        const doc = repairDoc();
        const task = (doc.tasks || []).find((t) => t.id === id);
        if (!task) return null;
        const d = lib.decide(task, doc, { ...info, changes: lastAttemptChanges.get(id) || null, repairsSoFar: repairsByTask.get(id) || 0, config: repairCfg, final: false });
        if (d) repairsByTask.set(id, (repairsByTask.get(id) || 0) + 1);
        if (d && d.strategy !== 'retry') actOnRepair(id, d);
        return d ? { strategy: d.strategy, reason: d.reason, adjustment: d.adjustment } : null;
      } : null),
      // OXB-131: override > tier escalation > the task's model_hint
      modelFor: options.modelFor || require('../oxe-model-tiers.cjs').createModelSelector(readProjectConfig(projectRoot), (() => { try { return new Map(((readPlanJsonDoc(projectRoot, activeSession).doc || {}).tasks || []).map((t) => [t.id, t])); } catch { return new Map(); } })()),
      onEvent: (event) => {
        options.onProgress?.(event);
        // OXB-051: the output of every failed attempt goes to its own log (the journal kept only the state, not why).
        if (event && event.work_item_id && (event.type === 'RetryScheduled' || event.type === 'WorkItemBlocked') && event.payload && event.payload.output_tail) {
          try {
            const attempt = event.type === 'RetryScheduled' ? Number(event.payload.next_attempt) - 1 : Number(event.payload.max_attempts) || 'final';
            const logFile = path.join(projectRoot, '.oxe', 'runs', current.run_id, 'attempts', `${event.work_item_id}-${attempt}.log`);
            ensureDirForFile(logFile);
            // OXB-184: a later execute of the same run restarts the attempt numbers — keep the earlier log, do not overwrite it.
            if (fs.existsSync(logFile) && !attemptLogsThisExecute.has(logFile)) {
              try { fs.renameSync(logFile, logFile.replace(/\.log$/, `.before-${fs.statSync(logFile).mtime.toISOString().replace(/[:.]/g, '-')}.log`)); } catch { /* */ }
            }
            attemptLogsThisExecute.add(logFile);
            // OXB-066: the retry text (failing segment only) plus every verify segment's output under its own header.
            const segmentsLog = event.payload.verify_log ? `\n\n--- verify: saída de cada segmento ---\n${event.payload.verify_log}` : '';
            fs.writeFileSync(logFile, `${event.payload.output_tail}${segmentsLog}\n`, 'utf8');
          } catch { /* log auxiliar */ }
        }
        // OXB-067/068: what each attempt touched outside the task's files. Snapshots when the task starts and when each
        // attempt starts; at the end of an attempt, any path changed outside the scope is a ScopeViolation (reported
        // whether the attempt passed or not). A verify_only / external_delivery task has an enforced EMPTY scope.
        const taskId = event && event.work_item_id;
        // OXB-050: with --parallel-mutating the mutating tasks run in worktrees and only in-scope files are integrated
        // (scope enforced by the integration); snapshots of the shared checkout would see other tasks' integrations.
        const inplaceRun = !parallelOptions && Boolean(runtime.InplaceWorkspaceManager && workspaceManager instanceof runtime.InplaceWorkspaceManager);
        let outsideNow = [];
        // OXB-159: each task's scratch dir (.oxe/tmp/<task>, named in the prompt); removed when the task passes.
        if (taskId && event.type === 'WorkItemReady') {
          scratchLib.ensureScratchDir(projectRoot, taskId);
          // OXB-204: record TaskStarted (Tn, executor, base SHA) in OXE-EVENTS.ndjson and mark Tn.status = "in_progress".
          try {
            const baseSha = gitRepo ? ((gitLines(projectRoot, ['rev-parse', 'HEAD']) || [])[0] || null) : null;
            const executorLabel = String(
              options.adapter
              || (options.providerConfig && (options.providerConfig.adapter || options.providerConfig.model))
              || (options.executor ? 'custom' : 'runtime')
            );
            require('../oxe-plan-json.cjs').markPlanTaskStarted(runPaths.plan, taskId, {
              executor: executorLabel,
              base_sha: baseSha,
            });
            appendEvent(projectRoot, activeSession, {
              type: 'TaskStarted',
              run_id: current.run_id,
              work_item_id: taskId,
              payload: {
                task: taskId,
                executor: executorLabel,
                base_sha: baseSha,
                wave: event.payload && event.payload.wave != null ? event.payload.wave : null,
              },
            });
            // G27: the card moves to in_progress when the task starts, not only when the execute ends (fire and forget)
            almAutoSync(projectRoot, activeSession);
            // the run is live: "running" with the task as cursor (runtime status reads it; a stale "paused" while a task
            // runs invited a second executor) — never over a pause requested during this execute
            markRunLive(projectRoot, activeSession, taskId, liveSinceMs);
          } catch { /* auxiliary persistence */ }
        }
        if (taskId && inplaceRun && gitRepo) {
          try {
            if (event.type === 'WorkItemReady') {
              const snap = treeSnapshot(projectRoot);
              writeFirstBaseline(projectRoot, taskId, (planTaskById.get(taskId) || {}).title, snap);
              for (const f of interruptedWork.get(taskId) || []) snap.delete(f);
              const sb = sharedBases.get(taskId);
              if (sb) for (const [p, blob] of Object.entries(sb.bases || {})) snap.set(p, blob);
              taskBaseline.set(taskId, snap);
            }
            // OXB-184: what this attempt changed (any path, binary included), recorded before the next attempt's snapshot.
            if (event.type === 'RetryScheduled' && attemptBaseline.has(taskId)) {
              try {
                const before = attemptBaseline.get(taskId);
                const now = treeSnapshot(projectRoot);
                const changed = changedSinceSnapshot(projectRoot, before);
                lastAttemptChanges.set(taskId, { kept: changed.filter((p) => now.has(p) || fs.existsSync(path.join(projectRoot, p))), gone: [] });
              } catch { /* auxiliar */ }
            }
            if (event.type === 'AttemptStarted') attemptBaseline.set(taskId, treeSnapshot(projectRoot));
            const attemptEnded = event.type === 'RetryScheduled' || event.type === 'WorkItemCompleted' || event.type === 'WorkItemBlocked';
            if (attemptEnded && taskBaseline.has(taskId)) {
              const taskScope = scopeOfTask(taskId);
              const base = event.type === 'RetryScheduled' ? attemptBaseline.get(taskId) || taskBaseline.get(taskId) : taskBaseline.get(taskId);
              outsideNow = changedSinceSnapshot(projectRoot, base).filter((p) => !isPathInScope(p, taskScope));
              // OXB-159: scratch an attempt left in the repo root (*.log, *.tsbuildinfo, executor.scratch_ignore) is not
              // a scope violation; the files it created are removed.
              const split = scratchLib.splitScratch(projectRoot, outsideNow, taskBaseline.get(taskId), isScratchPath);
              outsideNow = split.outside;
              if (split.scratch.length) {
                appendEvent(projectRoot, activeSession, { type: 'ScratchIgnored', run_id: current.run_id, work_item_id: taskId, payload: { task: taskId, paths: split.scratch, removed: split.removed } });
              }
              if (outsideNow.length) {
                const all = new Set([...(scopeViolations.get(taskId) || []), ...outsideNow]);
                scopeViolations.set(taskId, [...all].sort());
                appendEvent(projectRoot, activeSession, {
                  type: 'ScopeViolation',
                  run_id: current.run_id,
                  work_item_id: taskId,
                  payload: { task: taskId, paths: outsideNow, outcome: event.type === 'WorkItemCompleted' ? 'passed' : 'failed', verify_only: isVerifyOnlyNode(taskId) },
                });
              }
            }
          } catch { /* rastreio de escopo nunca derruba a execução */ }
        }
        // OXB-051/067: a task that failed for good is isolated (inplace): its attempt is saved and restored — its files AND
        // anything it changed outside them that was clean before the task — so the next task does not run on top of it.
        // Files that were dirty before (this execute or the task) are never reverted; they are copied for review.
        if (taskId && event.type === 'WorkItemCompleted') scratchLib.removeScratchDir(projectRoot, taskId);
        const failedForGood = event && event.type === 'WorkItemBlocked' && event.payload && (event.payload.max_attempts != null || isVerifyOnlyNode(taskId));
        const verifyOnlyWrote = event && event.type === 'WorkItemCompleted' && isVerifyOnlyNode(taskId) && outsideNow.length > 0;
        if (isolateFailures && inplaceRun && taskId && (failedForGood || verifyOnlyWrote)) {
          try {
            const base = taskBaseline.get(taskId) || new Map();
            const outside = (scopeViolations.get(taskId) || []).filter((p) => !preDirty.has(p));
            const extraPaths = outside.filter((p) => !base.has(p));
            const dirtyBefore = outside.filter((p) => base.has(p));
            const scopeFor = isVerifyOnlyNode(taskId) ? { files: [] } : planTaskById.get(taskId);
            const iso = isolateFailedTask(projectRoot, current, taskId, { task: scopeFor, preDirty, inplace: inplaceRun, extraPaths, dirtyBefore, verifyOnly: isVerifyOnlyNode(taskId) });
            if (iso.files.length || iso.notRestored.length) {
              appendEvent(projectRoot, activeSession, { type: 'RollbackExecuted', run_id: current.run_id, work_item_id: taskId, payload: { reason: verifyOnlyWrote ? 'verify_only_wrote_files' : 'failed_attempt_isolated', files: iso.files, outside_scope: extraPaths, not_restored: iso.notRestored, saved_to: iso.savedTo } });
            }
          } catch { /* isolamento nunca derruba a execução */ }
        }
        // OXB-145: a pause that needs a person → .oxe/ATTENTION.md + the notify hook (once per item).
        try {
          const attLib = require('../oxe-attention.cjs');
          const item = attLib.fromEvent(event);
          if (item) {
            const r = attLib.raise(projectRoot, { ...item, source: event.type }, readProjectConfig(projectRoot));
            if (r.isNew) appendEvent(projectRoot, activeSession, { type: 'AttentionRaised', run_id: current.run_id, work_item_id: event.work_item_id, payload: { id: r.item.id, notified: r.notified } });
          }
        } catch { /* auxiliar */ }
        // OXB-130: attempts exhausted → the final repair decision (decompose proposal or prune CR), recorded.
        if (repairOn && event && event.type === 'WorkItemBlocked' && event.work_item_id && event.payload && event.payload.max_attempts != null && !String(event.payload.failure_class || '').startsWith('paused')) {
          try {
            const lib = require('../oxe-repair.cjs');
            const doc = repairDoc();
            const task = (doc.tasks || []).find((t) => t.id === event.work_item_id);
            const d = task ? lib.decide(task, doc, { attempt: event.payload.max_attempts, failureClass: event.payload.failure_class || 'verify', output: String(event.payload.output_tail || ''), verifySuspect: false, changes: null, repairsSoFar: repairsByTask.get(event.work_item_id) || 0, config: repairCfg, final: true }) : null;
            if (d) {
              appendEvent(projectRoot, activeSession, { type: 'RepairDecided', run_id: current.run_id, work_item_id: event.work_item_id, payload: { strategy: d.strategy, reason: d.reason, adjustment: null, final: true } });
              actOnRepair(event.work_item_id, d);
            }
          } catch { /* auxiliar */ }
        }
        // OXB-138: a task that exhausted its attempts goes to the phase's deferred ledger (AD-<fase>-<n>).
        if (event && event.type === 'WorkItemBlocked' && event.work_item_id && event.payload && event.payload.max_attempts != null && !String(event.payload.failure_class || '').startsWith('paused')) {
          try { require('../oxe-deferred.cjs').add(runPaths.programDir || path.join(projectRoot, '.oxe', 'program'), { task: event.work_item_id, reason: event.payload.failure_class || 'logic', evidence: String(event.payload.output_tail || '').slice(-1500), run_id: current.run_id, phase: phaseCtxForCommits.phase }); } catch { /* auxiliar */ }
        }
        // OXB-117 (b): a flaky verify (green, then red on the same tree; rerun green) goes to quarantine with evidence.
        if (event && event.type === 'VerifyCommandSuspect' && event.payload && event.payload.reason === 'flaky_suspect') {
          try { require('../oxe-phase-extras.cjs').quarantine(projectRoot, { task: event.work_item_id || null, command: String(event.payload.command || ''), rerun: event.payload.rerun || null, evidence: String(event.payload.excerpt || '').slice(0, 1200), run_id: current.run_id, at: new Date().toISOString() }); } catch { /* auxiliar */ }
        }
        if (uiVerifyCfg && event && event.work_item_id && ['WorkItemCompleted', 'WorkItemBlocked'].includes(event.type)) {
          try {
            uiTerminal.add(event.work_item_id);
            if (event.type === 'WorkItemCompleted') uiCompleted.add(event.work_item_id);
            const waves = (current.compiled_graph && Array.isArray(current.compiled_graph.waves)) ? current.compiled_graph.waves : [];
            const wave = waves.find((w) => (w.node_ids || []).includes(event.work_item_id));
            if (wave && !uiDoneWaves.has(wave.wave_number != null ? wave.wave_number : JSON.stringify(wave.node_ids)) && (wave.node_ids || []).every((id) => uiTerminal.has(id))) {
              const waveKey = wave.wave_number != null ? wave.wave_number : JSON.stringify(wave.node_ids);
              uiDoneWaves.add(waveKey);
              const planTasksMap = new Map(((uiPlanDoc && uiPlanDoc.tasks) || []).map((t) => [t.id, t]));
              const uiTasks = uiVerifyLib.uiTasksOf(wave.node_ids || [], uiCompleted, planTasksMap);
              if (uiTasks.length) {
                let program0 = null;
                try { program0 = require('../oxe-program.cjs').readProgram(runPaths.programDir || path.join(projectRoot, '.oxe', 'program')); } catch { program0 = null; }
                const phase0 = (program0 && program0.active_phase) || (uiPlanDoc && uiPlanDoc.phase) || null;
                const res = uiVerifyLib.runUiVerify(projectRoot, uiVerifyCfg, { wave: waveKey, tasks: uiTasks, phase: phase0 });
                let signal = null;
                if (res.report) {
                  try { signal = runtimeSignal(projectRoot, activeSession, { from: res.report, by: 'signal:ui_verify' }); } catch (err) { signal = { error: String(err && err.message || err) }; }
                }
                appendEvent(projectRoot, activeSession, { type: 'UiVerifyCompleted', run_id: current.run_id, payload: { wave: waveKey, tasks: uiTasks.map((t) => t.id), ok: res.ok, exit_code: res.exit_code, ms: res.ms, report: res.report ? path.relative(projectRoot, res.report).replace(/\\/g, '/') : null, crs: signal && signal.created ? signal.created.map((c) => (typeof c.cr === 'string' ? c.cr : c.cr && c.cr.id) || null).filter(Boolean) : [], error: signal && signal.error ? signal.error : (!res.report ? `o verificador não gravou o relatório (${res.tail.slice(-200)})` : null) } });
              }
            }
          } catch { /* a verificação de UI é auxiliar ao execute */ }
        }
        if (event && event.type === 'WorkItemCompleted' && event.work_item_id) {
          let checkpoint = null;
          // OXB-167: with checkpoint commits on, a task is done only when its checkpoint exists and holds its scope's
          // changes (T4/T5 of oxe-run-mw83vtdy-8uzesq: done, done_commit null, the changes left staged in the tree).
          let checkpointFailure = null;
          // 1.20c: checkpoint de filesystem por tarefa concluída (opt-in), na convenção de commit do projeto (OXB-021).
          if (checkpointCommits) {
            try {
              const sbNow = sharedBases.get(event.work_item_id);
              const unsep = sbNow && sbNow.unseparable ? Object.entries(sbNow.unseparable) : [];
              const foreignDirty = new Set();
              for (const [otherId, otherFiles] of interruptedWork.entries()) {
                if (otherId === event.work_item_id) continue;
                const ot = planTaskById.get(otherId);
                if (ot && ot.done === true) continue;
                for (const f of otherFiles || []) foreignDirty.add(f);
              }
              const cp = unsep.length
                ? { committed: false, failed: true, kind: 'shared_file_conflict', reason: `shared_file_conflict: ${unsep.map(([p, ids]) => `${p} tem edições de ${event.work_item_id} e de ${ids.join(', ')}`).join('; ')} — sem a base da 1ª tentativa (histórico anterior à 1.21.2-rc.36) não dá para separar; commite à mão o hunk de cada tarefa (ou plan done --commit)` }
                : commitTaskCheckpoint(projectRoot, current, event.work_item_id, { task: planTaskById.get(event.work_item_id), phase: phaseCtxForCommits.phase, baseline: taskBaseline.get(event.work_item_id) || null, foreignDirty, activeSession });
              if (cp.ratchets_lowered) appendEvent(projectRoot, activeSession, { type: 'RatchetLowered', run_id: current.run_id, work_item_id: event.work_item_id, payload: { task: event.work_item_id, ratchets: cp.ratchets_lowered } });
              if (!cp.committed && cp.failed && !cp.kind && /sobrepõe edições de outra tarefa/.test(String(cp.reason || ''))) {
                const pt = planTaskById.get(event.work_item_id) || {};
                const others = [...planTaskById.values()].filter((o) => o.id !== event.work_item_id && !o.done && (o.files || []).some((f) => (pt.files || []).includes(f))).map((o) => o.id);
                cp.kind = 'shared_file_conflict';
                cp.reason = `shared_file_conflict entre ${event.work_item_id} e ${others.join(', ') || 'outra tarefa'}: ${cp.reason}`;
              }
              if (cp.committed) {
                checkpoint = cp.commit;
                appendEvent(projectRoot, activeSession, { type: 'GateResolved', run_id: current.run_id, work_item_id: event.work_item_id, payload: { gate: 'checkpoint', commit: cp.commit, files: cp.files, leftover: cp.leftover, ...(cp.check ? { check: cp.check } : {}) } });
                if (cp.leftover && cp.leftover.length) {
                  appendEvent(projectRoot, activeSession, { type: 'PolicyWarning', run_id: current.run_id, work_item_id: event.work_item_id, payload: { reason: 'checkpoint_incomplete', leftover: cp.leftover, commit: cp.commit } });
                  checkpointFailure = { reason: `checkpoint incompleto: ${cp.leftover.length} arquivo(s) do escopo fora do commit (${cp.leftover.slice(0, 5).join(', ')})`, commit: cp.commit, leftover: cp.leftover };
                }
              } else if (!cp.failed) {
                // OXB-176 / OXB-C6 #2: [verify] passed with nothing new to commit. Reused only if scope is clean and not
                // reopened by an open CR: first check this task's own checkpoint, then inspect git log touching `task.files`
                // (`git log -n 1 --format=%H -- <scope>`, NEVER blind HEAD) in case another task/commit already delivered it.
                const earlier = findTaskCheckpoint(projectRoot, event.work_item_id, phaseCtxForCommits);
                const planTaskNow = planTaskById.get(event.work_item_id) || {};
                const rawScopeNow = (planTaskNow.files || [])
                  .map((p) => String(typeof p === 'string' ? p : (p && p.path) || '').replace(/\\/g, '/').replace(/^\.\//, ''))
                  .filter(Boolean);
                const scopeNow = rawScopeNow.filter((p) => !p.includes('*'));
                const gitScopeArgs = rawScopeNow
                  .map((p) => p.replace(/\/\*\*$/, '').replace(/\/\*$/, ''))
                  .filter((p) => p && !p.includes('*'));
                const dirtyNow = scopeNow.length ? changedPathsUnder(projectRoot, scopeNow) : [];
                const crsNow = reopeningCrsOf(projectRoot, event.work_item_id);
                if (!rawScopeNow.length || isVerifyOnlyNode(event.work_item_id) || planTaskNow.kind === 'external_delivery' || (planTaskNow.meta && ['external_delivery', 'spike'].includes(planTaskNow.meta.kind))) {
                  // no file scope (verify-only / external / spike): nothing to commit, done as before
                } else if (!dirtyNow.length && crsNow.length) {
                  // P0: a task reopened by an open CR never reuses an older checkpoint — the redo must change something,
                  // or the CR is not resolved (OxeSpace 14/11, Celular F2 CR-03: f1cbce07 reused)
                  checkpointFailure = { kind: 'empty_checkpoint', reason: `empty_checkpoint: ${event.work_item_id} foi reaberta por ${crsNow.join(', ')} e a tentativa não mudou nada — o checkpoint anterior${earlier ? ` (${String(earlier).slice(0, 8)})` : ''} é de antes do CR e não vale` };
                } else if (earlier && !dirtyNow.length) {
                  checkpoint = earlier;
                  appendEvent(projectRoot, activeSession, { type: 'GateResolved', run_id: current.run_id, work_item_id: event.work_item_id, payload: { gate: 'checkpoint', commit: earlier, reused: true } });
                } else if (!dirtyNow.length && gitScopeArgs.length) {
                  const deliveredSha = (gitLines(projectRoot, ['log', '-n', '1', '--format=%H', '--', ...gitScopeArgs]) || [])[0] || null;
                  // Require at least one parent commit so synthetic root-init repos with no delivery history still report empty_checkpoint
                  const hasParentCommit = deliveredSha
                    ? gitRun(projectRoot, ['rev-parse', '--verify', '-q', `${deliveredSha}^`]).ok
                    : false;
                  if (deliveredSha && hasParentCommit) {
                    const commitBody = gitRun(projectRoot, ['log', '-1', '--format=%B', deliveredSha]).stdout || '';
                    const subj = (commitBody.split(/\r?\n/)[0] || '').trim();
                    const taskMatch = /^OXE-Task:\s*(?:F\d+\/)?(T\d+)\s*$/m.exec(commitBody) || /^oxe\((T\d+)\):/i.exec(subj);
                    const authorLabel = taskMatch ? taskMatch[1] : (subj ? subj.slice(0, 60) : 'commit anterior no escopo');
                    checkpoint = deliveredSha;
                    appendEvent(projectRoot, activeSession, {
                      type: 'GateResolved',
                      run_id: current.run_id,
                      work_item_id: event.work_item_id,
                      payload: {
                        gate: 'checkpoint',
                        commit: deliveredSha,
                        reused: true,
                        already_delivered: true,
                        delivered_by: taskMatch ? taskMatch[1] : null,
                        note: `entregue por ${deliveredSha.slice(0, 8)} (${authorLabel})`,
                      },
                    });
                  } else {
                    checkpointFailure = {
                      kind: 'empty_checkpoint',
                      reason: 'empty_checkpoint: a tarefa completou sem nenhuma mudança e sem checkpoint anterior dela — confira se o trabalho já está na base (oxe-cc plan done Tn --commit <sha>) ou reabra',
                    };
                  }
                } else {
                  checkpointFailure = {
                    kind: 'empty_checkpoint',
                    // the uncommitted edits in the scope (waiting_shared_files waits only on a task that left some)
                    ...(dirtyNow.length ? { leftover: dirtyNow } : {}),
                    reason: dirtyNow.length
                      ? `empty_checkpoint: a tentativa não acrescentou diff, e as mudanças no escopo (${dirtyNow.slice(0, 6).join(', ')}) estavam na árvore antes dela sem serem atribuídas à tarefa — o próximo execute as atribui (restos da própria tarefa) e commita`
                      : 'empty_checkpoint: a tarefa completou sem nenhuma mudança e sem checkpoint anterior dela — confira se o trabalho já está na base (oxe-cc plan done Tn --commit <sha>) ou reabra',
                  };
                }
              } else if (cp.failed) {
                checkpointFailure = {
                  reason: cp.reason,
                  ...(cp.snapshot ? { snapshot: cp.snapshot } : {}),
                  ...(cp.kind ? { kind: cp.kind } : {}),
                  ...(cp.related_red ? { related_red: cp.related_red } : {}),
                  ...(cp.real_regressions ? { real_regressions: cp.real_regressions } : {}),
                  ...(cp.later_owned_reds && cp.later_owned_reds.length ? { later_owned_reds: cp.later_owned_reds } : {}),
                  ...(cp.preexisting_reds && cp.preexisting_reds.length ? { preexisting_reds: cp.preexisting_reds } : {}),
                };
                if (cp.kind === 'scope_insufficient') appendEvent(projectRoot, activeSession, { type: 'ScopeInsufficient', run_id: current.run_id, work_item_id: event.work_item_id, payload: { task: event.work_item_id, reason: 'related_tests_outside_scope', tests: cp.related_red || [], ...(cp.later_owned_reds && cp.later_owned_reds.length ? { later_owned_reds: cp.later_owned_reds } : {}), at: 'checkpoint' } });
              }
            } catch (err) {
              checkpointFailure = { reason: `checkpoint falhou: ${err && err.message ? err.message : err}` };
            }
            if (checkpointFailure) {
              // OXB-175: the chain stops here — the next task would start with this task's work uncommitted in the tree.
              try { if (schedulerRef.current && typeof schedulerRef.current.cancel === 'function') schedulerRef.current.cancel(); } catch { /* */ }
              checkpointFailures.push({ task: event.work_item_id, ...checkpointFailure });
              appendEvent(projectRoot, activeSession, { type: 'CheckpointFailed', run_id: current.run_id, work_item_id: event.work_item_id, payload: { task: event.work_item_id, ...checkpointFailure } });
            }
          }
          // OXB-067: a passing task that also edited files outside its scope — never committed silently, never dropped.
          const outsideAtCompletion = scopeViolations.get(event.work_item_id) || [];
          if (outsideAtCompletion.length && !isVerifyOnlyNode(event.work_item_id)) {
            appendEvent(projectRoot, activeSession, { type: 'PolicyWarning', run_id: current.run_id, work_item_id: event.work_item_id, payload: { reason: 'checkpoint_incomplete', scope_violation: outsideAtCompletion, commit: checkpoint } });
          }
          // OXB-007: a spike's answer becomes an append-only decision the dossier shows.
          const planTask = planTaskById.get(event.work_item_id);
          if (planTask && planTask.meta && planTask.meta.kind === 'spike') {
            try {
              const decision = require('../oxe-spike.cjs').recordSpikeDecision(projectRoot, runPaths.programDir || path.join(projectRoot, '.oxe', 'program'), planTask);
              if (decision) appendEvent(projectRoot, activeSession, { type: 'GateResolved', run_id: current.run_id, work_item_id: event.work_item_id, payload: { gate: 'spike', decision: decision.id, answer: decision.title } });
            } catch { /* a decisão é auxiliar; o relatório do spike fica em .oxe/spikes/ */ }
          }
          // OXB-025: a tarefa concluída fica `done` no PLAN.json — o próximo compile não a paga de novo.
          // OXB-167: … unless its checkpoint failed: then `checkpoint_failed` (the next execute retries the commit first).
          try {
            if (checkpointFailure) require('../oxe-plan-json.cjs').markPlanTaskCheckpointFailed(runPaths.plan, event.work_item_id, { ...checkpointFailure, run_id: current.run_id, title: (planTaskById.get(event.work_item_id) || {}).title || null });
            else {
              require('../oxe-plan-json.cjs').markPlanTaskDone(runPaths.plan, event.work_item_id, { commit: checkpoint });
              dropFirstBaseline(projectRoot, event.work_item_id);
              require('../oxe-deferred.cjs').closeTask(runPaths.programDir || path.join(projectRoot, '.oxe', 'program'), event.work_item_id, phaseCtxForCommits.phase, 'resolved');
            }
          } catch { /* o done é auxiliar; o journal continua sendo a verdade da run */ }
          // OXB-151: --promote-each — the task enters the merge train at once, without waiting for the whole plan.
          if (options.promoteEach) {
            try { spawnPromote(projectRoot, activeSession, event.work_item_id, options.promoteEach, current.run_id); } catch { /* o promote é auxiliar */ }
          }
        }
      },
    });

    if (budgetLedger) ctx.budget = budgetLib.schedulerBudget(budgetLedger);
    // OxeSpace 14/11: `runtime pause` from another process held nothing — T3 finished and T4 started. A pause requested
    // AFTER this execute started stops it before the next task (the one in progress finishes).
    const executeStartedMs = Date.now();
    ctx.pauseRequested = () => {
      const rs = readRunState(projectRoot, activeSession);
      if (rs && rs.pause_requested) return `runtime pause${rs.pause_requested.reason ? `: ${rs.pause_requested.reason}` : ''}`;
      if (!rs || rs.status !== 'paused') return null;
      const at = Date.parse(rs.updated_at || '') || 0;
      if (at < executeStartedMs) return null;
      let reason = '';
      try { const ev = readEvents(projectRoot, activeSession).filter((e) => e.type === 'run_paused').pop(); reason = ev && ev.payload && ev.payload.reason ? ev.payload.reason : ''; } catch { reason = ''; }
      return `runtime pause${reason ? `: ${reason}` : ''}`;
    };

    // Gap 5: multi-agent path if plan-agents.json exists
    if (agentPlanPath) {
      let agentPlan;
      try {
        agentPlan = JSON.parse(fs.readFileSync(agentPlanPath, 'utf8'));
      } catch (err) {
        throw new Error(`plan-agents.json inválido: ${err.message}`);
      }
      const planErrors = validateMultiAgentPlan(agentPlan);
      if (planErrors.length > 0) {
        throw new Error(`plan-agents.json inválido: ${planErrors.join('; ')}`);
      }
      if (typeof runtime.MultiAgentCoordinator !== 'function') {
        throw new Error('Runtime não exporta MultiAgentCoordinator. Verifique a versão do runtime.');
      }
      if (typeof runtime.GitWorktreeManager !== 'function' && !options.workspaceManager) {
        throw new Error('Runtime não exporta GitWorktreeManager. Multi-agent real exige backend git_worktree.');
      }
      const agents = agentPlan.agents.map((spec) => ({
        id: spec.id,
        executor: options.executorFactory ? options.executorFactory(spec) : (options.executor || executor),
        workspaceManager: options.workspaceManager || new runtime.GitWorktreeManager(projectRoot),
        assignedTaskIds: Array.isArray(spec.tasks) ? spec.tasks : [],
      }));
      const coordinator = new runtime.MultiAgentCoordinator();
      const result = await coordinator.run(graph, {
        mode: agentPlan.mode || 'parallel',
        agents,
        projectRoot,
        sessionId: activeSession || null,
        runId: current.run_id,
        heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 120000,
        applyWorkspaceMerges: true,
        onEvent: ctx.onEvent,
      });
        const syncedRun = syncRunStateAfterExecute(projectRoot, activeSession, current, result, agentPlan.mode || 'parallel');
        return { mode: agentPlan.mode || 'parallel', agentPlan, result, run: syncedRun, preflight };
      }

    // Single-agent fallback
    if (typeof runtime.Scheduler !== 'function') {
      throw new Error('Runtime não exporta Scheduler. Verifique a versão do runtime.');
    }
    const scheduler = new runtime.Scheduler();
    schedulerRef.current = scheduler;
    if (parallelOptions) ctx.parallel = parallelOptions;
    const result = await scheduler.run(graph, ctx);
    classifyBlockedResult(result, graph);
    if (checkpointFailures.length) {
      // OXB-167: fail loud — the task passed its verify but is NOT done: its work is not in a commit.
      result.checkpoint_failed = checkpointFailures;
      result.completed = (result.completed || []).filter((id) => !checkpointFailures.some((f) => f.task === id));
      if (['completed', 'completed_with_external_pending', 'cancelled'].includes(result.status)) result.status = 'checkpoint_failed';
      result.stopped_after_checkpoint_failure = true;
    }
    const syncedRun = syncRunStateAfterExecute(projectRoot, activeSession, current, result, 'single');
      return { mode: 'single', agentPlan: null, result, run: syncedRun, preflight, budget: budgetLedger };
    }

  /**
   * Persist the outcome of Scheduler/Coordinator.run into ACTIVE-RUN and runs/<id>.json.
   * Without this the run stayed `planned` forever and every projection showed zero progress.
   */
  function syncRunStateAfterExecute(projectRoot, activeSession, current, result, mode) {
    const safeResult = result && typeof result === 'object' ? result : {};
    const mapped = EXECUTE_RESULT_STATUS[String(safeResult.status || '')] || 'running';
    const status = VALID_RUN_STATUSES.has(mapped) ? mapped : 'running';
    const completed = Array.isArray(safeResult.completed) ? safeResult.completed.map(String) : [];
    const failed = Array.isArray(safeResult.failed) ? safeResult.failed.map(String) : [];
    const blocked = Array.isArray(safeResult.blocked) ? safeResult.blocked.map(String) : [];
    const now = new Date().toISOString();
    const previousFailures = Array.isArray(current.failures) ? current.failures : [];
    const knownFailed = new Set(previousFailures.map((f) => f && (f.work_item_id || f.task_id)).filter(Boolean));
    const failures = [
      ...previousFailures,
      ...failed.filter((id) => !knownFailed.has(id)).map((id) => ({ work_item_id: id, reason: 'execute_failed', at: now })),
    ];
    // `failures` must be in the state handed to the reducer: the scheduler reports an exhausted
    // task as WorkItemBlocked, so the failed set comes from here, not from the event log.
    // a pause requested while this execute ran (on disk, not in this execute's snapshot) survives its end
    let onDisk = null;
    try { onDisk = readRunState(projectRoot, activeSession); } catch { onDisk = null; }
    const held = onDisk && onDisk.run_id === current.run_id && onDisk.pause_requested ? onDisk.pause_requested : null;
    const failedCheckpointIds = new Set([
      ...((Array.isArray(safeResult.checkpoint_failed) ? safeResult.checkpoint_failed : []).map((f) => f && f.task).filter(Boolean)),
      ...excludedCompletedIdsFromPlan(projectRoot, activeSession, current.run_id),
    ]);
    const sanitizedCurrentCanonical = current.canonical_state
      ? stripTasksFromCanonicalState(current.canonical_state, failedCheckpointIds).state
      : current.canonical_state;
    const base = {
      ...current,
      canonical_state: sanitizedCurrentCanonical,
      status: held ? 'paused' : status,
      updated_at: now,
      failures,
      active_tasks: [],
      ...(held ? { pause_requested: held } : {}),
    };
    let canonical = reduceCanonicalRunState(projectRoot, activeSession, { runState: base, runId: current.run_id })
      || base.canonical_state
      || null;
    if (canonical && failedCheckpointIds.size) {
      canonical = stripTasksFromCanonicalState(canonical, failedCheckpointIds).state;
    }
    return writeRunState(projectRoot, activeSession, {
      ...base,
      canonical_state: canonical,
      metrics: {
        ...(current.metrics && typeof current.metrics === 'object' ? current.metrics : {}),
        last_execute: {
          mode,
          status: safeResult.status || null,
          completed: completed.length,
          failed: failed.length,
          blocked: blocked.length,
          pending_gates: Array.isArray(safeResult.pending_gates) ? safeResult.pending_gates.length : 0,
          reason: safeResult.reason || null,
          finished_at: now,
        },
      },
    });
  }

  return {
    buildRuntimeExecutePreflight,
    runRuntimeExecute,
    runRuntimeExecuteInner,
    syncRunStateAfterExecute,
  };
}

module.exports = { createExecuteRuntime };
