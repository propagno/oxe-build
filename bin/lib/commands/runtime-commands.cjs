'use strict';

/**
 * 1.23.1: Extracted the `oxe-cc runtime …` command implementation (`runRuntime`) from `bin/oxe-cc.js`, verbatim,
 * with explicit dependency injection and zero circular require.
 */

const fs = require('fs');
const path = require('path');

function createRuntimeCommand(deps = {}) {
  const {
    bootstrapOxe,
    cliOutput,
    cyan,
    decor,
    dim,
    green,
    oxeHealth,
    oxeOperational,
    printSection,
    red,
    reset,
    useAnsiColors,
    yellow,
  } = deps;
  // the moved command resolves paths from bin/, where oxe-cc.js lives
  const __dirname = deps.cliDir;

  /**
   * @param {RuntimeOpts} opts
   */
  async function runRuntime(opts) {
    const c = useAnsiColors();
    // the header goes to stderr (decor), so --json keeps stdout clean and still shows it (OXB-065)
    printSection('OXE ▸ runtime');
    if (!fs.existsSync(opts.dir)) {
      console.error(`${yellow}Diretório não encontrado: ${opts.dir}${reset}`);
      process.exit(1);
    }
    // 1.21 (OXB-003/024): runtime commands never recreate files inside an existing `.oxe/` (a STATE.md the person
    // deleted stays deleted). Read commands need an existing `.oxe/`; a write command on a fresh project initializes it.
    const RUNTIME_READ_ONLY = new Set(['status', 'providers', 'agents', 'replay', 'gates', 'telemetry']);
    const readOnly = RUNTIME_READ_ONLY.has(opts.action) && !(opts.action === 'gates' && opts.subAction && opts.subAction !== 'list');
    // A git hook (pre-push, installed in the common .git, so it runs in EVERY worktree) and autoresume never create
    // .oxe/ in a checkout: a fresh skeleton appeared in a worktree at a push (OxeSpace 14/11).
    const NEVER_BOOTSTRAP = new Set(['pre-push', 'autoresume']);
    if (!fs.existsSync(path.join(opts.dir, '.oxe')) && !NEVER_BOOTSTRAP.has(opts.action)) {
      if (readOnly) {
        console.error(`${yellow}Projeto sem .oxe/: ${opts.dir}${reset} — nada para ler. Rode ${cyan}npx oxe-cc init-oxe${reset} (ou /oxe-spec) antes.`);
        process.exit(1);
      }
      bootstrapOxe(opts.dir, { dryRun: false, force: false });
    }
    const statePath = oxeHealth.oxePaths(opts.dir).state;
    const stateText = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : '';
    const activeSession = opts.activeSession || oxeHealth.parseActiveSession(stateText) || null;
    const p = oxeOperational.operationalPaths(opts.dir, activeSession);
    if (!opts.jsonOutput) {
      decor(`  ${c ? green : ''}Projeto:${c ? reset : ''} ${c ? cyan : ''}${opts.dir}${c ? reset : ''}`);
      decor(`  ${c ? green : ''}Sessão:${c ? reset : ''} ${c ? cyan : ''}${activeSession || '— (sem sessão ativa)'}${c ? reset : ''}`);
    }

    if (opts.action === 'status') {
      const current = oxeOperational.readRunState(opts.dir, activeSession);
      // OXB-059: the phase's work comes from PLAN.json; the last run may be superseded by what was done after it.
      let phaseWork = null;
      try { phaseWork = oxeOperational.runtimePhaseWork(opts.dir, activeSession); } catch { phaseWork = null; }
      const printPhaseWork = () => {
        if (!phaseWork || !phaseWork.total) return;
        const parts = [`${phaseWork.done.length} concluída(s)`];
        if (phaseWork.external_pending.length) parts.push(`${phaseWork.external_pending.length} aguardando entrega externa (${phaseWork.external_pending.join(', ')})`);
        if (phaseWork.pending.length) parts.push(`${phaseWork.pending.length} pendente(s) (${phaseWork.pending.join(', ')})`);
        console.log(`  ${c ? green : ''}Trabalho${phaseWork.phase ? ` da fase ${phaseWork.phase}` : ''}:${c ? reset : ''} ${parts.join(' · ')} de ${phaseWork.total}`);
        // OXB-157: done in the run but not in PLAN.json.
        if ((phaseWork.run_done_not_in_plan || []).length) console.log(`  ${c ? yellow : ''}AVISO${c ? reset : ''} ${phaseWork.run_done_not_in_plan.join(', ')} concluída(s) na run mas não no PLAN.json — o PLAN.json foi regenerado? marque com oxe-cc plan done <Tn>`);
        // OXB-085: tasks held by a precondition (PR merged, commit on main, file existing).
        for (const [id, labels] of Object.entries(phaseWork.waiting || {})) console.log(`  ${c ? yellow : ''}${id} aguardando:${c ? reset : ''} ${labels.join(', ')}`);
        if (phaseWork.next_steps.length) console.log(`  ${c ? cyan : ''}Próxima ação:${c ? reset : ''} ${phaseWork.next_steps.join('  →  ')}`);
      };
      if (!current) {
        if (opts.jsonOutput) console.log(JSON.stringify({ run: null, status: 'absent', ...(phaseWork && phaseWork.total ? { phaseWork } : {}) }, null, 2));
        else {
          console.log(`  ${yellow}Nenhum ACTIVE-RUN encontrado.${reset}`);
          printPhaseWork();
        }
        return;
      }
      const runSuperseded = Boolean(phaseWork && phaseWork.complete && !/^completed/.test(String(current.status || '')) && current.status !== 'running');
      const report = oxeHealth.buildHealthReport(opts.dir);
      const gates = oxeOperational.readRuntimeGates
        ? oxeOperational.readRuntimeGates(opts.dir, activeSession, { runId: current.run_id })
        : null;
      const runtimeMode = oxeOperational.buildRuntimeModeStatus
        ? oxeOperational.buildRuntimeModeStatus(current)
        : null;
      // OXB-059: multi-agent status (and its "execute with plan-agents.json" advice) only when the project uses it.
      const multiAgent = oxeOperational.readRuntimeMultiAgentStatus && (!phaseWork || phaseWork.multi_agent)
        ? oxeOperational.readRuntimeMultiAgentStatus(opts.dir, activeSession, { runId: current.run_id })
        : null;
      if (opts.jsonOutput) {
        console.log(
          JSON.stringify(
            {
              run: current,
              runtimeMode,
              gateQueue: gates,
              gateSla: gates ? gates.gateSlaHours || 24 : 24,
              staleGateCount: gates ? gates.staleCount || 0 : 0,
              policyCoverage: report.policyCoverage || null,
              promotionReadiness: report.promotionReadiness || null,
              recoveryState: report.recoveryState || null,
              providerCatalog: report.providerCatalog || null,
              multiAgent: multiAgent || null,
              phaseWork: phaseWork || null,
              runSuperseded,
              nextAction: phaseWork && phaseWork.next_steps.length ? phaseWork.next_steps : null,
            },
            null,
            2
          )
        );
        return;
      }
      console.log(`  ${c ? green : ''}Run:${c ? reset : ''} ${current.run_id}`);
      if (runSuperseded) console.log(`  ${c ? green : ''}Estado:${c ? reset : ''} ${c ? dim : ''}${current.status} — superado: o trabalho do plano foi concluído depois deste run${c ? reset : ''}`);
      else console.log(`  ${c ? green : ''}Estado:${c ? reset : ''} ${current.status}`);
      printPhaseWork();
      console.log(`  ${c ? green : ''}Cursor:${c ? reset : ''} onda=${current.cursor && current.cursor.wave != null ? current.cursor.wave : '—'} tarefa=${current.cursor && current.cursor.task ? current.cursor.task : '—'} modo=${current.cursor && current.cursor.mode ? current.cursor.mode : '—'}`);
      console.log(`  ${c ? green : ''}Arquivo:${c ? reset : ''} ${path.join(p.runsDir, `${current.run_id}.json`)}`);
      if (current.compiled_graph && current.compiled_graph.metadata) {
        console.log(`  ${c ? green : ''}Graph:${c ? reset : ''} ${current.compiled_graph.metadata.node_count || 0} nós · ${current.compiled_graph.metadata.wave_count || 0} ondas`);
      }
      if (current.canonical_state && current.canonical_state.summary) {
        console.log(`  ${c ? green : ''}Canonical:${c ? reset : ''} work_items=${current.canonical_state.summary.work_item_count || 0} · attempts=${current.canonical_state.summary.attempt_count || 0}`);
      }
      if (current.ci_checks && current.ci_checks.summary) {
        console.log(`  ${c ? green : ''}CI:${c ? reset : ''} pass=${current.ci_checks.summary.pass || 0} fail=${current.ci_checks.summary.fail || 0} skip=${current.ci_checks.summary.skip || 0} error=${current.ci_checks.summary.error || 0}`);
      }
      if (current.projections && current.projections.generated_at) {
        console.log(`  ${c ? green : ''}Projection:${c ? reset : ''} ${current.projections.generated_at}`);
      }
      if (gates) {
        console.log(`  ${c ? green : ''}Gates:${c ? reset : ''} ${gates.pending.length} pendente(s) · stale ${gates.stalePending.length} · SLA ${gates.gateSlaHours || 24}h`);
      }
      if (runtimeMode) {
        console.log(`  ${c ? green : ''}Runtime:${c ? reset : ''} ${runtimeMode.runtime_mode || 'legacy'} · fallback=${runtimeMode.fallback_mode || 'none'}`);
      }
      if (report.policyCoverage) {
        const pctCov = report.policyCoverage.coveragePercent;
        const policyLabel = pctCov === 0
          ? `${c ? dim : ''}não configurada (opcional)${c ? reset : ''}`
          : `${pctCov}% · uncovered=${report.policyCoverage.uncoveredMutations}`;
        console.log(`  ${c ? green : ''}Policy coverage:${c ? reset : ''} ${policyLabel}`);
      }
      if (report.promotionReadiness) {
        const promoStatus = report.promotionReadiness.status;
        const blockers = Array.isArray(report.promotionReadiness.blockers) ? report.promotionReadiness.blockers : [];
        // Only show blockers that are not solely due to unconfigured policy
        const meaningfulBlockers = blockers.filter(b => b !== 'policy_uncovered_mutations' || report.policyCoverage.coveragePercent > 0);
        const promoLabel = runSuperseded
          ? `${c ? dim : ''}n/a (run superado — rode runtime verify)${c ? reset : ''}`
          : promoStatus === 'blocked' && meaningfulBlockers.length === 0
          ? `${c ? dim : ''}n/a (execução não concluída)${c ? reset : ''}`
          : `${promoStatus}${meaningfulBlockers.length ? ` · ${meaningfulBlockers.join(', ')}` : ''}`;
        console.log(`  ${c ? green : ''}Promotion readiness:${c ? reset : ''} ${promoLabel}`);
      }
      if (report.recoveryState) {
        const recIssues = Array.isArray(report.recoveryState.issues) ? report.recoveryState.issues.length : 0;
        const recLabel = recIssues === 0
          ? `${report.recoveryState.status} · ok`
          : opts.verbose
          ? `${report.recoveryState.status} · issues=${recIssues}`
          : `${report.recoveryState.status} · issues=${recIssues} — rode ${c ? cyan : ''}runtime status --verbose${c ? reset : ''} para detalhes`;
        console.log(`  ${c ? green : ''}Recovery:${c ? reset : ''} ${recLabel} · recoveries=${report.recoveryState.recoverCount ?? 0}`);
        if (opts.verbose && recIssues > 0) {
          for (const issue of report.recoveryState.issues) {
            if (typeof issue === 'string') {
              console.log(`    ${c ? yellow : ''}-${c ? reset : ''} ${issue}`);
            } else if (issue && typeof issue === 'object') {
              const parts = [issue.code || issue.kind || issue.id, issue.message || issue.reason || issue.detail, issue.path || issue.file].filter(Boolean);
              console.log(`    ${c ? yellow : ''}-${c ? reset : ''} ${parts.join(' · ') || JSON.stringify(issue)}`);
            }
          }
        }
      }
      if (multiAgent) {
        const blockers = Array.isArray(multiAgent.mergeBlockers) ? multiAgent.mergeBlockers.length : 0;
        console.log(`  ${c ? green : ''}Multi-agent:${c ? reset : ''} ${multiAgent.enabled ? (multiAgent.mode || 'active') : 'disabled'} · agentes=${Array.isArray(multiAgent.agents) ? multiAgent.agents.length : 0} · ownership=${Array.isArray(multiAgent.ownership) ? multiAgent.ownership.length : 0} · merge=${multiAgent.mergeReadiness || 'n/a'} · blockers=${blockers}`);
        if (multiAgent.nextAction) console.log(`  ${c ? cyan : ''}Próxima ação:${c ? reset : ''} ${multiAgent.nextAction}`);
      }
      if (report.providerCatalog && report.providerCatalog.summary) {
        const summary = report.providerCatalog.summary;
        const pluginsCount = summary.pluginsCount ?? summary.total_plugins ?? (Array.isArray(summary.plugins) ? summary.plugins.length : 0);
        const toolProviders = summary.toolProviders ?? summary.tool_providers ?? 0;
        const verifierProviders = summary.verifierProviders ?? summary.verifier_providers ?? 0;
        const loadErrors = summary.loadErrors ?? summary.load_errors ?? (Array.isArray(report.providerCatalog.load_errors) ? report.providerCatalog.load_errors.length : 0);
        console.log(`  ${c ? green : ''}Providers:${c ? reset : ''} plugins=${pluginsCount} tools=${toolProviders} verifiers=${verifierProviders} load_errors=${loadErrors}`);
      }
      return;
    }

    if (opts.action === 'gates') {
      const sub = opts.subAction || 'list';
      const current = oxeOperational.readRunState(opts.dir, activeSession);
      const runId = opts.runId || (current && current.run_id) || '';
      if (sub === 'list') {
        const gates = oxeOperational.readRuntimeGates(opts.dir, activeSession, {
          runId: runId || null,
          status: opts.gateStatus || 'all',
          scope: opts.gateScope || null,
          task: opts.task || null,
        });
        if (opts.jsonOutput) {
          console.log(JSON.stringify(gates, null, 2));
          return;
        }
        const slaHours = gates.gateSlaHours || 24;
        console.log(`  ${c ? green : ''}Run:${c ? reset : ''} ${runId || '—'}`);
        console.log(`  ${c ? green : ''}Gates:${c ? reset : ''} total=${gates.total} pendentes=${gates.pending.length} stale=${gates.stalePending.length} resolvidos<24h=${gates.resolvedRecent.length} SLA=${slaHours}h`);
        console.log(`  ${c ? green : ''}Filtros:${c ? reset : ''} status=${gates.filters.status || 'all'} scope=${gates.filters.scope || '—'} task=${gates.filters.workItemId || '—'}`);
        const allPending = [...gates.pending];
        for (const gate of allPending) {
          const ageHours = gate.requested_at ? Math.max(0, Math.round((Date.now() - Date.parse(gate.requested_at)) / 36e5)) : null;
          const isStale = ageHours != null && ageHours > slaHours;
          const icon = isStale ? `${c ? yellow : ''}⚠ stale (>${slaHours}h)${c ? reset : ''}` : `${c ? yellow : ''}⏳ pending${c ? reset : ''}`;
          const suggested = gate.action === 'approve' ? 'approve' : 'approve|reject|waive';
          console.log(`  ${icon}  ${gate.gate_id} · ${gate.scope || '—'} · ${gate.work_item_id || 'run'}${ageHours != null ? ` · ${ageHours}h aberto` : ''}`);
          console.log(`    ${c ? dim : ''}ação sugerida: --decision ${suggested} · impacto: bloqueia promoção${c ? reset : ''}`);
        }
        for (const gate of gates.resolvedRecent) {
          console.log(`  ${c ? green : ''}✓ resolved${c ? reset : ''}  ${gate.gate_id} · ${gate.scope || '—'} · ${gate.decision || '—'} · ${gate.actor || '—'}`);
        }
        if (gates.pending.length === 0 && gates.resolvedRecent.length === 0) {
          console.log(`  ${c ? dim : ''}Nenhum gate pendente.${c ? reset : ''}`);
        }
        return;
      }
      if (sub === 'show') {
        if (!opts.gateId) {
          console.error(`${red}Use --gate <gate_id> com runtime gates show${reset}`);
          process.exit(1);
        }
        const gates = oxeOperational.readRuntimeGates(opts.dir, activeSession, { runId: runId || null });
        const gate = gates.all.find((entry) => entry.gate_id === opts.gateId);
        if (!gate) {
          console.error(`${red}Gate não encontrado: ${opts.gateId}${reset}`);
          process.exit(1);
        }
        if (opts.jsonOutput) {
          console.log(JSON.stringify(gate, null, 2));
          return;
        }
        console.log(`  ${c ? green : ''}Gate:${c ? reset : ''} ${gate.gate_id}`);
        console.log(`  ${c ? green : ''}Status:${c ? reset : ''} ${gate.status || 'pending'}`);
        console.log(`  ${c ? green : ''}Escopo:${c ? reset : ''} ${gate.scope || '—'} · action=${gate.action || '—'} · work_item=${gate.work_item_id || 'run'}`);
        console.log(`  ${c ? green : ''}Ator:${c ? reset : ''} ${gate.actor || '—'} · decisão=${gate.decision || '—'}`);
        console.log(`  ${c ? green : ''}Motivo:${c ? reset : ''} ${gate.reason || gate.context && gate.context.description || '—'}`);
        if (Array.isArray(gate.resolution_history) && gate.resolution_history.length) {
          console.log(`  ${c ? green : ''}Histórico:${c ? reset : ''}`);
          for (const item of gate.resolution_history) {
            console.log(`    • ${item.timestamp || '—'} · ${item.actor || '—'} · ${item.decision || '—'}${item.reason ? ` · ${item.reason}` : ''}`);
          }
        }
        return;
      }
      if (sub === 'resolve') {
        if (!opts.gateId || !opts.decision || !opts.actor) {
          console.error(`${red}Use --gate, --decision e --actor com runtime gates resolve${reset}`);
          process.exit(1);
        }
        if ((opts.decision === 'reject' || opts.decision === 'waive') && !opts.reason) {
          console.error(`${red}Reject/waive exigem --reason explícito.${reset}`);
          process.exit(1);
        }
        try {
          const resolved = await oxeOperational.resolveRuntimeGate(opts.dir, activeSession, {
            runId: runId || null,
            gateId: opts.gateId,
            decision: opts.decision,
            actor: opts.actor,
            reason: opts.reason || '',
          });
          if (opts.jsonOutput) {
            console.log(JSON.stringify(resolved, null, 2));
            return;
          }
          const remaining = resolved.impact ? (resolved.impact.pendingRemaining || 0) : 0;
          const staleRemaining = resolved.impact ? (resolved.impact.staleRemaining || 0) : 0;
          const canPromote = remaining === 0 && staleRemaining === 0;
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} Gate ${resolved.gate.gate_id} resolvido (${resolved.gate.decision}).`);
          console.log(`  ${c ? green : ''}Ator:${c ? reset : ''} ${resolved.gate.actor}`);
          if (canPromote) {
            console.log(`  ${c ? green : ''}✓ Run pode avançar para promoção — nenhum gate restante.${c ? reset : ''}`);
          } else {
            console.log(`  ${c ? yellow : ''}⚠ Run ainda bloqueada por ${remaining} gate(s) restante(s)${staleRemaining > 0 ? ` (${staleRemaining} stale)` : ''}.${c ? reset : ''}`);
          }
          return;
        } catch (err) {
          console.error(`${red}${err && err.message ? err.message : 'Falha ao resolver gate.'}${reset}`);
          process.exit(1);
        }
      }
      console.error(`${red}Subcomando runtime gates desconhecido: ${sub}${reset}`);
      process.exit(1);
    }

    if (opts.action === 'replay' && !opts.task) {
      const report = opts.jsonOutput
        ? oxeOperational.replayRuntimeState(opts.dir, activeSession, {
            runId: opts.runId || undefined,
            fromEventId: opts.fromEventId || undefined,
            waveId: opts.wave != null ? opts.wave : undefined,
            writeReport: opts.writeReport || false,
          })
        : oxeOperational.replayEvents(opts.dir, activeSession, {
            runId: opts.runId || undefined,
            fromEventId: opts.fromEventId || undefined,
            waveId: opts.wave != null ? opts.wave : undefined,
            writeReport: opts.writeReport || false,
          });
      if (opts.jsonOutput) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(`  ${c ? green : ''}Total eventos:${c ? reset : ''} ${report.totalEvents}`);
      console.log(`  ${c ? green : ''}Duração:${c ? reset : ''} ${report.duration_ms != null ? `${(report.duration_ms / 1000).toFixed(1)}s` : '—'}`);
      console.log(`  ${c ? green : ''}Ondas:${c ? reset : ''} ${report.waveIds.join(', ') || '—'}`);
      console.log(`  ${c ? green : ''}Tarefas:${c ? reset : ''} ${report.taskSequence.join(', ') || '—'}`);
      console.log(`  ${c ? green : ''}Falhas:${c ? reset : ''} ${report.failureEvents.length}`);
      if (report.totalEvents > 0) {
        console.log('');
        const dim = c ? '\x1b[2m' : '';
        console.log(`  ${dim}#   Tipo                    Wave    Task    Delta      Timestamp${c ? reset : ''}`);
        for (let i = 0; i < Math.min(report.events.length, 50); i++) {
          const e = report.events[i];
          const delta = i > 0 ? `+${(e._delta_ms / 1000).toFixed(1)}s` : '—';
          const num = String(i + 1).padStart(3);
          const type = String(e.type).padEnd(22).slice(0, 22);
          const wave = String(e.wave_id || '—').padEnd(7).slice(0, 7);
          const task = String(e.task_id || e.work_item_id || '—').padEnd(7).slice(0, 7);
          const deltaStr = delta.padStart(10);
          console.log(`  ${num} ${type} ${wave} ${task} ${deltaStr}  ${e.timestamp}`);
        }
        if (report.events.length > 50) {
          console.log(`  … (${report.events.length - 50} mais)`);
        }
      }
      if (report._reportPath) {
        console.log(`\n  ${c ? green : ''}Relatório:${c ? reset : ''} ${report._reportPath}`);
      }
      return;
    }

    if (opts.action === 'dossier') {
      try {
        const result = oxeOperational.runtimeDossier(opts.dir, activeSession, { phase: opts.phase || null, base: opts.base || null });
        if (opts.jsonOutput) {
          console.log(JSON.stringify({ oxeRuntimeDossierSchema: 1, ...result }, null, 2));
        } else {
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} Dossiê ${result.phase || 'run'}: ${result.dir}`);
          console.log(`  ${c ? dim : ''}Execução:${c ? reset : ''} ${result.totals.attempts} tentativas · ${result.totals.turns} turnos · US$ ${result.totals.cost.toFixed(2)}`);
          if (result.warning) console.log(`  ${c ? yellow : ''}!${c ? reset : ''} ${result.warning}`);
          for (const issue of result.issues) console.log(`  ${c ? red : ''}✗${c ? reset : ''} ${issue}`);
          for (const pending of result.pending) console.log(`  ${c ? yellow : ''}!${c ? reset : ''} ${pending}`);
          if (result.handoff_required !== false && !result.handoff_filled) console.log(`  ${c ? yellow : ''}!${c ? reset : ''} handoff "O que a próxima fase deve saber" vazio em plan.md`);
        }
        if (result.issues.length) process.exitCode = 1;
      } catch (err) {
        console.error(`  ${c ? red : ''}✗${c ? reset : ''} ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
      }
      return;
    }

    if (opts.action === 'signoff') {
      try {
        const record = oxeOperational.runtimeSignoff(opts.dir, activeSession, {
          phase: opts.phase || null, criteria: opts.criteria, by: opts.by, note: opts.message || null, evidence: opts.evidence || null, head: opts.head || null,
        });
        if (opts.jsonOutput) console.log(JSON.stringify({ oxeRuntimeSignoffSchema: 1, ...record }, null, 2));
        else console.log(`  ${c ? green : ''}✓${c ? reset : ''} Sign-off ${record.phase}: ${record.criteria.join(', ')} por ${record.by}`);
      } catch (err) {
        console.error(`  ${c ? red : ''}✗${c ? reset : ''} ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
      }
      return;
    }

    if (opts.action === 'commit-task' && Array.isArray(opts.tasks) && opts.tasks.length > 1) {
      try {
        if (!opts.together) throw new Error(`várias tarefas num commit só exigem --together: oxe-cc runtime commit-task ${opts.tasks.join(',')} --together (a atribuição fica por lista de tarefas, não por trecho)`);
        const r = oxeOperational.runtimeCommitTasksTogether(opts.dir, activeSession, { tasks: opts.tasks, by: opts.by || undefined, phase: opts.phase || undefined, skipVerify: Boolean(opts.skipVerify), verifyTimeoutMs: opts.verifyTimeoutMs || opts.timeoutMs || undefined, allSegments: opts.allSegments, failFast: Boolean(opts.failFast), force: Boolean(opts.force) });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeCommitTaskSchema: 1, ...r }, null, 2)); return; }
        console.log(`  ${green}✓${reset} commit conjunto ${r.commit.slice(0, 9)} · ${r.tasks.join(', ')} · ${(r.files || []).length} arquivo(s)${r.crs.length ? ` · ${r.crs.join(', ')}` : ''}${r.verified ? ' · verify rodado' : ''}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }
    if (opts.action === 'commit-task') {
      try {
        const result = oxeOperational.runtimeCommitTask(opts.dir, activeSession, {
          task: opts.task || undefined,
          by: opts.by || undefined,
          phase: opts.phase || undefined,
          skipVerifyIfFresh: Boolean(opts.skipVerifyIfFresh),
          strictScope: Boolean(opts.strictScope),
          verifyTimeoutMs: opts.verifyTimeoutMs || opts.timeoutMs || undefined,
          allSegments: opts.allSegments,
          failFast: Boolean(opts.failFast),
          force: Boolean(opts.force),
        });
        if (opts.jsonOutput) {
          console.log(JSON.stringify({ oxeRuntimeCommitTaskSchema: 1, ...result }, null, 2));
          return;
        }
        const refLabel = result.phase ? `${result.phase}/${result.task}` : result.task;
        console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${refLabel} commitada e marcada done · ${String(result.commit).slice(0, 8)}${result.verify_skipped ? ' · verify reaproveitado (fresh)' : ''} · por ${result.by}`);
        console.log(`  ${c ? dim : ''}Arquivos (${result.files.length}):${c ? reset : ''} ${result.files.join(', ')}`);
        if (result.ignored_out_of_scope && result.ignored_out_of_scope.length) {
          console.log(`  ${c ? yellow : ''}!${c ? reset : ''} Ignorados fora do escopo (não commitados): ${result.ignored_out_of_scope.join(', ')}`);
        }
        if (result.check && Array.isArray(result.check.later_owned_reds) && result.check.later_owned_reds.length) {
          console.log(`  ${c ? dim : ''}Congelado(s) de tarefa posterior ignorado(s) (G38):${c ? reset : ''} ${result.check.later_owned_reds.map((x) => `${x.file} → ${x.owner}${x.owner_wave != null ? ` (onda ${x.owner_wave})` : ''}`).join(', ')}`);
        }
        if (result.check && Array.isArray(result.check.preexisting_reds) && result.check.preexisting_reds.length) {
          console.log(`  ${c ? dim : ''}Pré-existente(s)/ambiente ignorado(s):${c ? reset : ''} ${result.check.preexisting_reds.join(', ')}`);
        }
      } catch (err) {
        if (opts.jsonOutput) {
          console.log(JSON.stringify({ oxeRuntimeCommitTaskSchema: 1, ok: false, error: err && err.message ? err.message : String(err) }, null, 2));
        } else {
          console.error(`  ${c ? red : ''}✗${c ? reset : ''} ${err && err.message ? err.message : err}`);
        }
        process.exitCode = 1;
      }
      return;
    }

    if (opts.action === 'rollback') {
      try {
        const result = oxeOperational.runtimeRollback(opts.dir, activeSession, { task: opts.task, yes: opts.yes });
        if (opts.jsonOutput) console.log(JSON.stringify({ oxeRuntimeRollbackSchema: 1, ...result }, null, 2));
        else {
          console.log(`  ${result.dry_run ? 'Dry-run' : '✓ Rollback'} ${result.task}: ${result.actions.length} arquivo(s)`);
          for (const a of result.actions) console.log(`    ${a.action === 'delete' ? 'remover ' : 'restaurar'} ${a.file}`);
          if (result.dry_run && result.actions.length) console.log('  Use --yes para aplicar.');
        }
      } catch (err) {
        console.error(`  ${c ? red : ''}✗${c ? reset : ''} ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
      }
      return;
    }

    if (opts.action === 'feedback') {
      try {
        // OXB-078: close a CR that can no longer close by evidence (its gate was removed, its scope was dropped).
        if (opts.subAction === 'resolve' || opts.subAction === 'withdraw') {
          // OXB-C30 P1: --dry-run never writes; resolve/withdraw has no preview, so it only says what would happen
          if (opts.dryRun) {
            const msg = `[simulação] ${opts.crId || 'CR-?'} seria marcado ${opts.subAction === 'resolve' ? 'resolved' : 'withdrawn'} por ${opts.by || '?'} — nada foi gravado`;
            if (opts.jsonOutput) console.log(JSON.stringify({ oxeRuntimeFeedbackSchema: 1, dry_run: true, id: opts.crId, status: opts.subAction === 'resolve' ? 'resolved' : 'withdrawn' }, null, 2));
            else console.log(`  ${msg}`);
            return;
          }
          const out = oxeOperational.runtimeChangeSetStatus(opts.dir, activeSession, { id: opts.crId, status: opts.subAction === 'resolve' ? 'resolved' : 'withdrawn', by: opts.by, reason: opts.reason, noAmendment: opts.noAmendment });
          if (opts.jsonOutput) console.log(JSON.stringify({ oxeRuntimeFeedbackSchema: 1, ...out }, null, 2));
          else console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${out.id} ${out.status} por ${out.by}: ${out.reason}`);
          return;
        }
        if (opts.subAction === 'list' || (!opts.changeClass && !opts.summary)) {
          const changes = oxeOperational.runtimeChanges(opts.dir, activeSession);
          if (opts.jsonOutput) console.log(JSON.stringify({ oxeRuntimeChangesSchema: 1, changes }, null, 2));
          else if (!changes.length) console.log('  Nenhum change request.');
          else for (const cr of changes) console.log(`  ${cr.status === 'resolved' ? '✓' : '·'} ${cr.id} ${cr.class.padEnd(10)} ${cr.phase || '—'}  ${cr.criteria.join(',') || '—'}  ${cr.summary}${cr.resolution ? `  (${cr.resolution})` : ''}`);
          return;
        }
        const result = oxeOperational.runtimeFeedback(opts.dir, activeSession, {
          // OxeSpace 15/11 (Celular F4): --reason stands for the summary when --summary is not given
          class: opts.changeClass, summary: opts.summary || opts.reason, criteria: opts.criteria, by: opts.by, rule: opts.rule || null, severity: opts.severity || null,
          phase: opts.phase || null, amendTo: opts.amendTo || null, evidence: opts.evidence || null,
          tasks: opts.tasks || null, additive: Boolean(opts.additive), reopen: Boolean(opts.reopen), dryRun: Boolean(opts.dryRun),
        });
        if (opts.jsonOutput) {
          console.log(JSON.stringify({ oxeRuntimeFeedbackSchema: 1, ...result, program: undefined }, null, 2));
        } else if (result.dry_run) {
          console.log(`  ${c ? yellow : ''}[simulação]${c ? reset : ''} ${result.cr.id} (${result.cr.class}) seria registrado na fase ${result.cr.phase || '—'}${result.would_reopen_phase ? ' — a fase seria REABERTA' : ''}${result.cr.post_close ? ' — mudança pós-close, a fase segue fechada' : ''} — nada foi gravado`);
          if (result.would_reopen_tasks && result.would_reopen_tasks.length) console.log(`  Seriam reabertas: ${result.would_reopen_tasks.join(', ')}`);
          console.log(`  ${c ? dim : ''}Rota:${c ? reset : ''}`);
          result.route.forEach((step, i) => console.log(`    ${i + 1}. ${step}`));
        } else {
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${result.cr.id} (${result.cr.class}) registrado na fase ${result.cr.phase || '—'}${result.reopened ? ' — fase REABERTA' : ''}${result.cr.post_close ? ' — mudança pós-close, a fase segue fechada' : ''}`);
          if (result.reopened_tasks && result.reopened_tasks.length) console.log(`  ${c ? yellow : ''}Reabertas:${c ? reset : ''} ${result.reopened_tasks.join(', ')} (o próximo execute refaz)`);
          if (result.linked_tasks && result.linked_tasks.length) console.log(`  Ligadas ao ${result.cr.id}, NÃO reabertas: ${result.linked_tasks.join(', ')} — use --reopen para que o próximo execute as refaça`);
          if (result.impacted_not_reopened && result.impacted_not_reopened.length) console.log(`  ${c ? dim : ''}Impactadas, não reabertas:${c ? reset : ''} ${result.impacted_not_reopened.join(', ')} (use --tasks para reabrir outras)`);
          if (result.external_not_reopened && result.external_not_reopened.length) console.log(`  ${c ? dim : ''}Entregues por fora, nunca reabertas:${c ? reset : ''} ${result.external_not_reopened.join(', ')}`);
          if (result.unknown_tasks && result.unknown_tasks.length) console.log(`  ${c ? yellow : ''}Tarefas desconhecidas em --tasks:${c ? reset : ''} ${result.unknown_tasks.join(', ')}`);
          console.log(`  ${c ? dim : ''}Rota:${c ? reset : ''}`);
          result.route.forEach((step, i) => console.log(`    ${i + 1}. ${step}`));
        }
      } catch (err) {
        console.error(`  ${c ? red : ''}✗${c ? reset : ''} ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
      }
      return;
    }

    if (opts.action === 'program') {
      const sub = opts.subAction || 'status';
      const printStatus = (status) => {
        if (opts.jsonOutput) {
          console.log(JSON.stringify({ oxeRuntimeProgramSchema: 1, ...status }, null, 2));
          return;
        }
        if (!status.exists) {
          console.log(`  ${c ? yellow : ''}Sem programa.${c ? reset : ''} Rode \`oxe-cc runtime program init\` depois de aprovar o ROADMAP.`);
          return;
        }
        const { state, progress } = status;
        console.log(`  ${c ? green : ''}Programa:${c ? reset : ''} ${progress.closed}/${progress.total} fases fechadas`);
        // OXB-090: amendments to criteria of closed phases (after the close): reopen?
        const byPhase = new Map();
        for (const x of status.amended_closed || []) { if (!byPhase.has(x.phase)) byPhase.set(x.phase, []); byPhase.get(x.phase).push(`${x.criterion}@v${x.version}${x.crs.length ? ` (${x.crs.join(', ')})` : ''}`); }
        for (const [ph, list] of byPhase) console.log(`  ${c ? yellow : ''}${ph} fechada com emenda depois do close — reaberto?${c ? reset : ''} ${list.join(', ')}  →  oxe-cc runtime feedback --class spec_gap --phase ${ph} … (reabre) ou siga se a emenda vale só para as fases seguintes`);
        for (const phase of state.phases) {
          const active = state.active_phase === phase.id ? ' ◀ ativa' : '';
          const mark = phase.status === 'closed' ? '✓' : phase.status === 'pending' ? '·' : '▶';
          const commit = phase.closed_commit ? `  ${c ? dim : ''}${String(phase.closed_commit).slice(0, 8)}${c ? reset : ''}` : '';
          const deps = Array.isArray(phase.depends_on) ? `  ${c ? dim : ''}← ${phase.depends_on.length ? phase.depends_on.join(', ') : 'independente'}${c ? reset : ''}` : '';
          console.log(`  ${mark} ${phase.id.padEnd(4)} ${phase.status.padEnd(10)} ${phase.title}${active}${commit}${deps}${phase.adopted_from ? `  ${c ? dim : ''}(adotada de ${phase.adopted_from})${c ? reset : ''}` : ''}`);
        }
        if (progress.phase && progress.phase.status !== 'closed') {
          const nextStep = progress.phase.status === 'pending'
            ? `oxe-cc runtime program start --phase ${progress.phase.id}`
            : progress.phase.status === 'planning'
              ? (status.phase_plan && status.phase_plan.exists
                // the phase's plan already exists: lint OK → execute; lint red → fix the plan, not a new one
                ? (status.phase_plan.lint_ok === false
                  ? `corrija o plano da fase ${progress.phase.id} (${status.phase_plan.errors} erro(s): oxe-cc plan lint) → oxe-cc runtime execute`
                  : `oxe-cc runtime execute (o plano da fase ${progress.phase.id} já existe: ${status.phase_plan.tasks} tarefa(s), plan lint ok)`)
                : `/oxe-plan (só a fase ${progress.phase.id}: ${progress.phase.acceptance.join(', ') || 'sem A*'})`)
              : progress.phase.status === 'executing'
                ? '/oxe-execute → /oxe-verify'
                : 'oxe-cc runtime program close';
          console.log(`  ${c ? dim : ''}Próximo:${c ? reset : ''} ${nextStep}`);
        }
      };
      try {
        if (sub === 'status') {
          printStatus(oxeOperational.runtimeProgramStatus(opts.dir, activeSession));
          return;
        }
        if (sub === 'init' && opts.fromEventId) {
          // OXB-033: prepare THIS worktree's .oxe/ from the program's one (parallel phase).
          const out = oxeOperational.runtimeProgramInitFrom(opts.dir, activeSession, { from: opts.fromEventId, phase: opts.phase || null, base: opts.baseBranch || null, force: opts.force, allowUndelivered: Boolean(opts.allowUndelivered), strictDelivery: Boolean(opts.strictDelivery), by: opts.by || null });
          if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeProgramInitFromSchema: 1, copied: out.copied, delivery: out.delivery, started: out.started }, null, 2)); return; }
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} .oxe/ preparado de ${opts.fromEventId}: ${out.copied.length} item(ns)`);
          for (const d of out.delivery) console.log(`  ${d.missing.length ? (c ? yellow : '') + '!' : (c ? green : '') + '✓'}${c ? reset : ''} ${d.phase} entregue na base: ${d.delivered.length}/${d.checked} commit(s)${d.missing.length ? ` — sem equivalente na base: ${d.missing.map((m) => `${m.sha.slice(0, 8)} ${m.subject.slice(0, 50)}`).join('; ')} (a regressão congelada de ${d.phase} roda no verify desta fase)` : ''}${d.note ? ` (${d.note})` : ''}`);
          if (out.started) console.log(`  ${c ? green : ''}✓${c ? reset : ''} fase ${out.started} iniciada nesta worktree`);
          printStatus(out);
          return;
        }
        if (sub === 'init') {
          const initOut = oxeOperational.runtimeProgramInit(opts.dir, activeSession, { force: opts.force });
          printStatus(initOut);
          if (!opts.jsonOutput) for (const w of initOut.warnings || []) console.log(`  ${c ? yellow : ''}!${c ? reset : ''} ${w}`);
          return;
        }
        if (sub === 'start') {
          printStatus(oxeOperational.runtimeProgramStart(opts.dir, activeSession, opts.phase || null));
          return;
        }
        // OXB-033: adopt the phases closed in another worktree.
        if (sub === 'adopt') {
          const out = oxeOperational.runtimeProgramAdopt(opts.dir, activeSession, { from: opts.from || opts.fromEventId, phase: opts.phase || null, by: opts.by, reason: opts.reason });
          if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeProgramAdoptSchema: 1, adopted: out.adopted, skipped: out.skipped, crs_merged: out.crs_merged || 0, crs_renamed: out.crs_renamed || {} }, null, 2)); return; }
          console.log(out.adopted.length ? `  ${c ? green : ''}✓${c ? reset : ''} adotadas: ${out.adopted.join(', ')}` : `  ${c ? dim : ''}nenhuma fase fechada nova para adotar${c ? reset : ''}`);
          if (out.crs_merged) console.log(`  CRs trazidos: ${out.crs_merged}${Object.keys(out.crs_renamed || {}).length ? ` · renomeados (id já usado aqui): ${Object.entries(out.crs_renamed).map(([o, n]) => `${o} -> ${n}`).join(', ')}` : ''}`);
          for (const s of out.skipped) console.log(`  ${c ? yellow : ''}!${c ? reset : ''} ${s}`);
          return;
        }
        // OXB-036: program budget policy (cap | track_only) with history.
        if (sub === 'budget') {
          const out = oxeOperational.runtimeProgramBudget(opts.dir, activeSession, { mode: opts.mode, usd: opts.budgetUsd, turns: opts.budgetTurns, by: opts.by, reason: opts.reason });
          if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeProgramBudgetSchema: 1, ...out }, null, 2)); return; }
          const p = out.policy;
          if (!p) console.log(`  ${c ? dim : ''}Sem política de orçamento no programa${c ? reset : ''} — vale o budget de cada PLAN.json / flags. Defina: oxe-cc runtime program budget --mode cap --budget-usd 275 --by <papel> --reason "…"`);
          else {
            console.log(`  ${c ? green : ''}${out.changed ? '✓ ' : ''}Orçamento do programa:${c ? reset : ''} ${p.mode === 'track_only' ? 'track_only (sem teto; o gasto é registrado)' : `cap${p.usd ? ` US$ ${p.usd}` : ''}${p.turns ? ` ${p.turns} turnos` : ''}`} — ${p.decided_by}, ${String(p.decided_at).slice(0, 16).replace('T', ' ')}`);
            for (const h of (p.history || []).slice(-5)) console.log(`    ${String(h.at).slice(0, 16).replace('T', ' ')} ${h.mode}${h.usd ? ` US$ ${h.usd}` : ''}${h.turns ? ` ${h.turns}t` : ''} — ${h.by}: ${h.reason}`);
          }
          return;
        }
        if (sub === 'close') {
          // closing without the rollback rehearsal is an assumed risk: who and why, recorded (OxeSpace 14/11)
          if (opts.noRollbackCheck && (!opts.by || String(opts.reason || '').trim().length < 8)) {
            console.error(`${red}--no-rollback-check exige --by <papel> e --reason "…"${reset} (o risco fica registrado em changes.ndjson e no evento RollbackRiskAccepted)`);
            process.exit(1);
          }
          const closeOptions = {
            phase: opts.phase || null,
            commit: !opts.noCommit,
            forceBranch: Boolean(opts.forceBranch),
            gates: !opts.noGates,
            defects: !opts.noDefects,
            rollbackCheck: !opts.noRollbackCheck,
            byCi: Boolean(opts.byCi),
            ciRun: opts.ciRun || opts.attach || undefined,
            repo: opts.repo || undefined,
            message: opts.message || undefined,
            deferSignoff: opts.deferSignoff,
            by: opts.by || undefined,
            acceptDrift: opts.acceptDrift || undefined,
            acceptUnpromoted: opts.acceptUnpromoted || undefined,
            base: opts.baseBranch || undefined,
            reason: opts.reason || undefined,
            risk: opts.risk || undefined,
          };
          // lean 1.1 — `oxe-cc phase close` (= program close --auto): verify → commit das tarefas → handoff → close, sem LLM
          if (opts.auto) {
            let out;
            try {
              out = await oxeOperational.runtimePhaseClose(opts.dir, activeSession, {
                phase: opts.phase || null,
                by: opts.by || undefined,
                verify: { gates: !opts.noGates, remote: opts.noRemote ? false : undefined, timeoutMs: opts.timeoutMs || undefined },
                close: closeOptions,
              });
            } catch (err) {
              console.error(`${red}${err && err.message ? err.message : 'Falha no phase close.'}${reset}`);
              process.exit(1);
            }
            if (opts.jsonOutput) {
              console.log(JSON.stringify({ oxePhaseCloseSchema: 1, ...out, close: out.close ? { closed: out.close.closed, phase: out.close.phase, commit: out.close.commit, next: out.close.next || null, gate: out.close.gate ? { ok: out.close.gate.ok, reasons: out.close.gate.reasons } : null } : null }, null, 2));
            } else {
              for (const s of out.steps) console.log(`  ${c ? (s.ok ? green : red) : ''}${s.ok ? '✓' : '✗'}${c ? reset : ''} ${s.step}: ${s.detail}`);
              if (out.closed) {
                console.log(`  ${c ? green : ''}✓${c ? reset : ''} Fase ${out.phase} fechada.${out.next ? ` Próximo: ${out.next}` : ' Programa concluído.'}`);
              } else {
                console.log(`  ${c ? red : ''}Parou em:${c ? reset : ''} ${out.stopped_at}`);
                for (const reason of out.reasons) console.log(`    - ${reason}`);
                if (out.next) console.log(`  ${c ? yellow : ''}O que fazer:${c ? reset : ''} ${out.next}`);
              }
            }
            if (!out.closed) process.exitCode = out.stopped_at === 'program close' && out.signoffs_pending && out.signoffs_pending.length === out.reasons.length ? 2 : 1;
            return;
          }
          const result = oxeOperational.runtimeProgramClose(opts.dir, activeSession, closeOptions);
          if (opts.jsonOutput) {
            console.log(JSON.stringify({ oxeRuntimeProgramSchema: 1, ...result }, null, 2));
          } else if (!result.closed) {
            console.log(`  ${c ? red : ''}✗${c ? reset : ''} Gate da fase ${result.phase} reprovado:`);
            for (const reason of result.gate.reasons) console.log(`    - ${reason}`);
          } else {
            console.log(`  ${c ? green : ''}✓${c ? reset : ''} Fase ${result.phase} fechada.`);
            if (result.close_by_ci) console.log(`  ${c ? dim : ''}Prova:${c ? reset : ''} CI ${result.close_by_ci.run} (${String(result.close_by_ci.head || '').slice(0, 8)}) — sem verify da fase${result.close_by_ci.verify_gates_skipped.length ? `; gates só do verify não pedidos: ${result.close_by_ci.verify_gates_skipped.join(', ')}` : ''}`);
            console.log(`  ${c ? dim : ''}Regressão congelada:${c ? reset : ''} ${result.regression_checks} checks · interfaces: ${result.interface_modules} módulos`);
            if (!result.commit.committed && /PR aberto/.test(result.commit.reason || '')) console.log(`  ${c ? yellow : ''}!${c ? reset : ''} ${result.commit.reason}`);
            else console.log(`  ${c ? dim : ''}Commit:${c ? reset : ''} ${result.commit.commit || '—'}${result.commit.reason ? ` (${result.commit.reason})` : ''}`);
            console.log(`  ${c ? dim : ''}Próxima fase:${c ? reset : ''} ${result.next ? `${result.next.id} — ${result.next.title}` : 'nenhuma — programa concluído'}`);
          }
          if (!result.closed) process.exitCode = 1;
          return;
        }
        console.error(`  ${c ? red : ''}✗${c ? reset : ''} Subcomando desconhecido: program ${sub} (use status|init|start|close)`);
        process.exitCode = 1;
        return;
      } catch (err) {
        console.error(`  ${c ? red : ''}✗${c ? reset : ''} ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
        return;
      }
    }

    if (opts.action === 'providers') {
      const adapters = oxeOperational.detectRuntimeAdapters();
      if (opts.jsonOutput) {
        console.log(JSON.stringify({ oxeRuntimeProvidersSchema: 1, adapters }, null, 2));
        return;
      }
      for (const a of adapters) {
        const mark = a.available ? `${c ? green : ''}✓${c ? reset : ''}` : `${c ? yellow : ''}✗${c ? reset : ''}`;
        const detail = a.available ? (a.version || (a.requires_api_key ? 'requer API key' : 'disponível')) : (a.error || 'indisponível');
        console.log(`  ${mark} ${a.id.padEnd(12)} ${detail}${a.binary ? `  ${c ? dim : ''}${a.binary}${c ? reset : ''}` : ''}`);
      }
      return;
    }

    if (opts.action === 'configure') {
      try {
        const providerConfig = {
          name: opts.name || opts.provider || undefined,
          baseUrl: opts.baseUrl || undefined,
          model: opts.model || undefined,
          apiKeyEnv: opts.apiKeyEnv || undefined,
          maxTurns: opts.maxTurns ? parseInt(opts.maxTurns, 10) : undefined,
          adapter: opts.adapter || undefined,
        };
        const saved = oxeOperational.saveRuntimeProviderConfig(opts.dir, providerConfig);
        console.log(`  ${c ? green : ''}✓${c ? reset : ''} Provider configurado em .oxe/config.json`);
        if (saved.name) console.log(`  ${c ? green : ''}Name:${c ? reset : ''} ${saved.name}`);
        if (saved.baseUrl) console.log(`  ${c ? green : ''}Base URL:${c ? reset : ''} ${saved.baseUrl}`);
        if (saved.model) console.log(`  ${c ? green : ''}Modelo:${c ? reset : ''} ${saved.model}`);
        if (saved.apiKeyEnv) console.log(`  ${c ? green : ''}API Key env:${c ? reset : ''} $${saved.apiKeyEnv}`);
        if (saved.maxTurns != null) console.log(`  ${c ? green : ''}Max turns:${c ? reset : ''} ${saved.maxTurns}`);
        if (saved.adapter) console.log(`  ${c ? green : ''}Adapter:${c ? reset : ''} ${saved.adapter}`);
        if (saved.adapter !== 'claude' && saved.adapter !== 'antigravity') {
          console.log(`  ${c ? dim : ''}Passe --api-key na execução ou exporte a variável configurada em apiKeyEnv.${c ? reset : ''}`);
        }
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : 'Falha ao salvar configuração.'}${reset}`);
        process.exit(1);
      }
    }

    if (opts.action === 'compile') {
      try {
        // --recompile: delete existing run state files so a fresh run_id is generated
        if (opts.recompile) {
          const runsDir = path.join(opts.dir, '.oxe', 'runs');
          if (require('fs').existsSync(runsDir)) {
            require('fs').readdirSync(runsDir).forEach(f => {
              if (f.endsWith('.json') && !f.includes('ci-results')) {
                require('fs').unlinkSync(path.join(runsDir, f));
              }
            });
          }
        }
        const compiled = oxeOperational.compileExecutionGraphFromArtifacts(opts.dir, activeSession);
        const suite = oxeOperational.compileVerificationSuiteFromArtifacts(opts.dir, activeSession, {
          runState: compiled.run,
        });
        // Bench B15: `### T1:` (or no PLAN.json) compiled to an empty graph with exit 0 and "Runtime compilado".
        const emptyGraph = !compiled.graph.metadata.node_count;
        const emptyGraphError = emptyGraph
          ? 'grafo vazio: nenhuma tarefa reconhecida no plano — gere o .oxe/PLAN.json (tasks[]) ou use cabeçalhos "### T1 — título" no PLAN.md; confira com oxe-cc plan lint'
          : null;
        if (emptyGraphError) compiled.validationErrors = [...compiled.validationErrors, emptyGraphError];
        const blockingAll = compiled.validationErrors.filter((e) => !e.startsWith('HINT(') && !e.includes('mutate the same paths in parallel'));
        if (blockingAll.length) process.exitCode = 1;
        // OXB-C21 #1: honor --json on `runtime compile --json`
        if (opts.jsonOutput) {
          const blocking = compiled.validationErrors.filter((e) => !e.startsWith('HINT(') && !e.includes('mutate the same paths in parallel'));
          console.log(JSON.stringify({
            oxeRuntimeCompileSchema: 1,
            ok: blocking.length === 0,
            session: activeSession || null,
            run_id: compiled.run.run_id,
            nodes: compiled.graph.metadata.node_count,
            waves: compiled.graph.metadata.wave_count,
            checks: Array.isArray(suite.suite.checks) ? suite.suite.checks.length : 0,
            validationErrors: compiled.validationErrors,
          }, null, 2));
          return;
        }
        console.log(blockingAll.length ? `  ${red}✗${reset} Runtime compilado com erros.` : `  ${c ? green : ''}✓${c ? reset : ''} Runtime compilado.`);
        console.log(`  ${c ? green : ''}Run:${c ? reset : ''} ${compiled.run.run_id}`);
        console.log(`  ${c ? green : ''}Graph:${c ? reset : ''} ${compiled.graph.metadata.node_count} nó(s) · ${compiled.graph.metadata.wave_count} onda(s)`);
        console.log(`  ${c ? green : ''}Checks:${c ? reset : ''} ${Array.isArray(suite.suite.checks) ? suite.suite.checks.length : 0}`);
        if (compiled.validationErrors.length) {
          // Bucket 1: static-analysis hints (HINT(...))
          const hints = compiled.validationErrors.filter(e => e.startsWith('HINT('));
          // Bucket 2: mutation-scope overlaps (info-only in single-agent)
          const mutationWarns = compiled.validationErrors.filter(e => e.includes('mutate the same paths in parallel'));
          // Bucket 3: structural errors (cycles, missing deps)
          const blocking = compiled.validationErrors.filter(e =>
            !e.startsWith('HINT(') && !e.includes('mutate the same paths in parallel')
          );
          if (blocking.length) {
            console.log(`  ${yellow}Validation (erros):${reset} ${blocking.join(' | ')}`);
          }
          if (mutationWarns.length) {
            console.log(`  ${c ? dim : ''}Info (single-agent — tarefas na mesma onda são sequenciais, sobreposição de arquivos não bloqueia):${c ? reset : ''}`);
            mutationWarns.forEach(w => console.log(`  ${c ? dim : ''}  · ${w}${c ? reset : ''}`));
          }
          if (hints.length) {
            console.log(`  ${yellow}Dicas de spec/plan (detectadas em tempo de compilação):${reset}`);
            hints.forEach(h => {
              // Format: HINT(type): message
              const match = h.match(/^HINT\(([^)]+)\):\s*(.*)/s);
              if (match) {
                console.log(`  ${yellow}⚑${reset} [${match[1]}] ${match[2]}`);
              } else {
                console.log(`  ${yellow}⚑${reset} ${h}`);
              }
            });
          }
        }
        console.log(`  ${c ? green : ''}Arquivo:${c ? reset : ''} ${path.join(p.runsDir, `${compiled.run.run_id}.json`)}`);
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : 'Falha ao compilar o runtime.'}${reset}`);
        process.exit(1);
      }
    }

    /**
     * OXB-222-02: Compact JSON projection for `runtime verify --json` / `--summary` (< 4 KB by default)
     * so agent terminals do not truncate 2+ MB dumps while preserving the full report on disk.
     */
    function formatCompactVerifyJson(verified, fullReportRelPath, exitCode, rootDir) {
      const report = (verified && verified.report) || {};
      const checkResults = Array.isArray(report.check_results) ? report.check_results : [];
      const manifestSummary = report.manifest && report.manifest.summary ? report.manifest.summary : null;
      const checksSummary = manifestSummary
        ? {
            total: Number(manifestSummary.total || 0),
            pass: Number(manifestSummary.pass || 0),
            fail: Number(manifestSummary.fail || 0),
            error: Number(manifestSummary.error || 0),
            skip: Number(manifestSummary.skip || 0),
          }
        : {
            total: checkResults.length,
            pass: checkResults.filter((r) => r && r.status === 'pass').length,
            fail: checkResults.filter((r) => r && r.status === 'fail').length,
            error: checkResults.filter((r) => r && r.status === 'error').length,
            skip: checkResults.filter((r) => r && r.status === 'skip').length,
          };
      const firstLine = (txt) => String(txt || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
      const failures = checkResults
        .filter((r) => r && (r.status === 'fail' || r.status === 'error'))
        .slice(0, 12)
        .map((r) => ({
          check_id: r.check_id || null,
          acceptance_ref: r.acceptance_ref || null,
          status: r.status,
          message: firstLine(r.error || r.stderr || r.stdout).slice(0, 200),
        }));
      const gaps = Array.isArray(report.gaps) ? report.gaps : [];
      const tampered = checkResults.some((r) => /tamper|adulterad/i.test(String((r && (r.error || r.stderr || r.check_id)) || '')))
        || gaps.some((g) => /tamper|adulterad/i.test(String(g || '')));
      const reg = verified && verified.regression
        ? {
            total: Number(verified.regression.total || 0),
            passed: Number(verified.regression.passed || 0),
            failed: (verified.regression.failed || []).slice(0, 10).map((f) => f.check_id),
          }
        : null;
      const gates = verified && verified.gates && verified.gates.total
        ? {
            total: Number(verified.gates.total || 0),
            passed: Array.isArray(verified.gates.passed) ? verified.gates.passed.length : 0,
            failed: (verified.gates.failed || []).slice(0, 10),
            changes: (verified.gates.changes || []).slice(0, 10),
          }
        : null;
      const verifyMdAbs = verified && verified.projected && verified.projected.paths && verified.projected.paths.verify;
      const verifyMd = verifyMdAbs ? path.relative(rootDir, verifyMdAbs).replace(/\\/g, '/') : null;
      return {
        oxeRuntimeVerifySchema: 2,
        compact: true,
        ok: exitCode === 0,
        exit_code: exitCode,
        run_id: (verified && verified.run && verified.run.run_id) || null,
        status: report.status || null,
        summary: checksSummary,
        checks_summary: checksSummary,
        coverage_percent: report.evidence_coverage && typeof report.evidence_coverage.coverage_percent === 'number'
          ? report.evidence_coverage.coverage_percent
          : null,
        tampered,
        gates,
        regression: reg,
        gaps: gaps.slice(0, 8).map((g) => String(g).slice(0, 180)),
        failures,
        verify_md: verifyMd,
        full_report_path: fullReportRelPath,
      };
    }

    if (opts.action === 'verify') {
      try {
        const verified = await oxeOperational.runRuntimeVerify(opts.dir, activeSession, {
          gates: !opts.noGates,
          remote: opts.noRemote ? false : undefined,
          push: Boolean(opts.remotePush),
          runId: opts.runId || undefined,
          task: opts.task || undefined,
          workItemId: opts.task || undefined,
          timeoutMs: opts.timeoutMs || undefined,
        });
        // Bench B43: the exit code is the gate — 0 passed, 1 failed (or a red regression/gate), 2 blocked (human
        // sign-off or a check without a structured command). It was 0 even with `Status: failed`.
        const regFailed = Boolean(verified.regression && verified.regression.failed && verified.regression.failed.length);
        const gatesFailed = Boolean(verified.gates && verified.gates.failed && verified.gates.failed.length);
        const reportStatus = verified.report && verified.report.status;
        process.exitCode = reportStatus === 'failed' || regFailed || gatesFailed ? 1 : reportStatus === 'passed' ? 0 : 2;
        if (opts.jsonOutput || opts.summaryFlag) {
          const runId = (verified.run && verified.run.run_id) || 'latest';
          const fullReportAbs = path.join(opts.dir, '.oxe', 'runs', runId, 'verify-full.json');
          let fullReportRel = null;
          try {
            fs.mkdirSync(path.dirname(fullReportAbs), { recursive: true });
            // 1.23.1: one line, and a passing check's output only as a tail (the whole output is in evidence.ndjson);
            // the bench of 29/11/2026 found this dump at 720 KB for one phase
            const rep = verified.report && typeof verified.report === 'object'
              ? { ...verified.report, check_results: (verified.report.check_results || []).map(oxeOperational.compactCheckResult), verification_results: (verified.report.verification_results || []).map(oxeOperational.compactVerificationResult) }
              : verified.report;
            fs.writeFileSync(fullReportAbs, `${JSON.stringify({ ...verified, report: rep })}\n`, 'utf8');
            fullReportRel = path.relative(opts.dir, fullReportAbs).replace(/\\/g, '/');
          } catch { /* best-effort full dump */ }
          if (opts.full && !opts.summaryFlag) {
            console.log(JSON.stringify(verified, null, 2));
          } else {
            console.log(JSON.stringify(formatCompactVerifyJson(verified, fullReportRel, process.exitCode, opts.dir), null, 2));
          }
          return;
        }
        console.log(`  ${c ? green : ''}✓${c ? reset : ''} Runtime verify executado.`);
        if (verified.regression) {
          const reg = verified.regression;
          const color = reg.failed.length ? red : green;
          console.log(`  ${c ? color : ''}Regressão (${reg.phases.join(', ')}):${c ? reset : ''} ${reg.passed}/${reg.total} verdes${reg.failed.length ? ` — falhas: ${reg.failed.map((f) => f.check_id).join(', ')}` : ''}`);
          if (reg.masked && reg.masked.length) console.log(`    ${c ? dim : ''}${reg.masked.join(', ')}: suíte inteira (npm test) vermelha junto com testes desta fase — não conta como regressão até os testes da fase passarem${c ? reset : ''}`);
          // Bench B41: the reason (e.g. acceptance_tampered) was only inside VERIFY.md (~9k lines)
          for (const f of reg.failed) {
            const why = String(f.error || f.summary || '').split(/\r?\n/).find((l) => l.trim()) || '';
            if (why) console.log(`    ${f.check_id}: ${why.trim().slice(0, 200)}`);
          }
        }
        if (verified.gates && verified.gates.total) {
          const g = verified.gates;
          const color = g.failed.length ? red : green;
          console.log(`  ${c ? color : ''}Gates do projeto:${c ? reset : ''} ${g.passed.length}/${g.total} verdes${g.failed.length ? ` — vermelhos: ${g.failed.join(', ')}` : ''}${g.changes && g.changes.length ? ` · CR aberto: ${g.changes.join(', ')}` : ''}`);
        }
        console.log(`  ${c ? green : ''}Run:${c ? reset : ''} ${verified.run.run_id}`);
        console.log(`  ${c ? green : ''}Status:${c ? reset : ''} ${verified.report.status}`);
        // Bench B32/B35: a passed verify whose plan tasks are not done leaves the run `running` and program close
        // refuses it — name the tasks and the command here.
        if (verified.report.status === 'passed' && verified.run && verified.run.status === 'running') {
          let work = null;
          try { work = oxeOperational.runtimePhaseWork(opts.dir, activeSession); } catch { work = null; }
          if (work && work.pending && work.pending.length) {
            console.log(`  ${yellow}AVISO${reset} run continua "running": ${work.pending.join(', ')} sem commit OXE-Task no PLAN.json — rode oxe-cc phase close (commita as tarefas, marca done e fecha a fase).`);
          }
        }
        if (verified.report.manifest && verified.report.manifest.summary) {
          console.log(`  ${c ? green : ''}Checks:${c ? reset : ''} total=${verified.report.manifest.summary.total} pass=${verified.report.manifest.summary.pass} fail=${verified.report.manifest.summary.fail} error=${verified.report.manifest.summary.error}`);
        }
        if (verified.report.evidence_coverage) {
          console.log(`  ${c ? green : ''}Coverage:${c ? reset : ''} ${verified.report.evidence_coverage.coverage_percent}%`);
        }
        if (verified.report.gaps.length) {
          for (const gap of verified.report.gaps) {
            console.log(`  ${yellow}GAP${reset} ${gap}`);
          }
        }
        console.log(`  ${c ? green : ''}VERIFY:${c ? reset : ''} ${verified.projected.paths.verify}`);
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : 'Falha ao executar runtime verify.'}${reset}`);
        process.exit(1);
      }
    }

    if (opts.action === 'project') {
      try {
        const projected = oxeOperational.projectRuntimeArtifacts(opts.dir, activeSession, { write: true });
        console.log(`  ${c ? green : ''}✓${c ? reset : ''} Projeções geradas a partir do estado canônico.`);
        console.log(`  ${c ? green : ''}Run:${c ? reset : ''} ${projected.run.run_id}`);
        console.log(`  ${c ? green : ''}STATE:${c ? reset : ''} ${projected.paths.state}`);
        console.log(`  ${c ? green : ''}PLAN-STATUS:${c ? reset : ''} ${projected.paths.plan.replace(/PLAN\.md$/, 'PLAN-STATUS.md')}`);
        console.log(`  ${c ? green : ''}VERIFY:${c ? reset : ''} ${projected.paths.verify}`);
        console.log(`  ${c ? green : ''}RUN-SUMMARY:${c ? reset : ''} ${projected.paths.runSummary}`);
        console.log(`  ${c ? green : ''}PR-SUMMARY:${c ? reset : ''} ${projected.paths.prSummary}`);
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : 'Falha ao projetar artefatos do runtime.'}${reset}`);
        process.exit(1);
      }
    }

    // OXB-148: runtime execute --task T1 --print-prompt (nothing runs)
    if (opts.action === 'execute' && opts.printPrompt) {
      try {
        const out = oxeOperational.runtimePrintPrompt(opts.dir, activeSession, { task: opts.task });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimePromptSchema: 1, ...out }, null, 2)); return; }
        console.log(`  ${out.task}: ${out.total_chars} chars (~${out.est_tokens} tokens) → ${path.relative(opts.dir, out.file)}`);
        for (const s of out.sections) console.log(`    ${s.name.padEnd(24)} ${String(s.chars).padStart(9)} chars${s.raw_chars != null ? `  (bruto ${s.raw_chars})` : ''}`);
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : err}${reset}`);
        process.exit(1);
      }
    }

    // G24 (OXE-143): resume a run cut by a restart or a kill for memory.
    const autoresumeCtx = () => {
      const lib = require('../oxe-autoresume.cjs');
      const file = lib.leasePath(oxeOperational.operationalPaths(opts.dir, activeSession).executionRoot);
      let projectConfig = {};
      try { projectConfig = JSON.parse(fs.readFileSync(path.join(opts.dir, '.oxe', 'config.json'), 'utf8')) || {}; } catch { projectConfig = {}; }
      const cfg = lib.config(projectConfig);
      const decideNow = () => lib.decide({
        inspection: lib.inspect(file),
        runState: oxeOperational.readRunState(opts.dir, activeSession),
        events: (() => { try { return oxeOperational.readEvents(opts.dir, activeSession); } catch { return []; } })(),
        cfg,
        freeMb: Math.round(require('os').freemem() / (1024 * 1024)),
      });
      const next = (argv) => {
        try {
          const pj = oxeOperational.readPlanJsonDoc(opts.dir, activeSession);
          const doc = pj.doc || lib.tasksFromPlanMd(pj.paths && pj.paths.plan && fs.existsSync(pj.paths.plan) ? fs.readFileSync(pj.paths.plan, 'utf8') : '');
          const completed = oxeOperational.readEvents(opts.dir, activeSession).filter((e) => e.type === 'WorkItemCompleted' && e.work_item_id).map((e) => e.work_item_id);
          return lib.nextTask(doc, argv, { completed });
        } catch { return null; }
      };
      const spawnChild = (argv, resumedFrom, cwd) => new Promise((resolve) => {
        const child = require('child_process').spawn(process.execPath, [path.join(__dirname, 'oxe-cc.js'), ...argv], {
          cwd: cwd || process.cwd(),
          stdio: 'inherit',
          env: { ...process.env, ...(resumedFrom ? { OXE_AUTORESUME_FROM: JSON.stringify(resumedFrom) } : {}) },
        });
        child.on('exit', (code, signal) => resolve({ code, signal }));
        child.on('error', () => resolve({ code: 1, signal: null }));
      });
      return { lib, file, cfg, decideNow, next, spawnChild };
    };

    if (opts.action === 'retry') {
      try {
        if (!opts.reuseAttempt) throw new Error('use: oxe-cc runtime retry T<n> --reuse-attempt [--run <id>] — reaplica a tentativa revertida, roda o verify e commita, sem turno de modelo (uma tentativa nova é o runtime execute)');
        const out = oxeOperational.runtimeReuseAttempt(opts.dir, activeSession, { task: opts.task, run: opts.runId || null, by: opts.actor || undefined, verifyTimeoutMs: opts.verifyTimeoutMs || undefined });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeRetrySchema: 1, ...out }, null, 2)); return; }
        console.log(`  ${green}✓${reset} ${out.task}: tentativa reaproveitada de ${out.reused_from} — verify verde, commit ${String(out.commit || '').slice(0, 10)} (${out.files.length} arquivo(s)), sem turno de modelo`);
      } catch (err) {
        console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
      }
      return;
    }

    if (opts.action === 'autoresume') {
      try {
        const ar = autoresumeCtx();
        const sub = opts.subAction || 'status';
        if (sub === 'install' || sub === 'uninstall') {
          const out = sub === 'install'
            ? ar.lib.install({ projectDir: opts.dir, session: activeSession, cliPath: path.join(__dirname, 'oxe-cc.js') })
            : ar.lib.uninstall({ projectDir: opts.dir, session: activeSession });
          if (opts.jsonOutput) { console.log(JSON.stringify({ oxeAutoresumeSchema: 1, action: sub, ...out }, null, 2)); return; }
          if (sub === 'install' && out.installed) console.log(`  ${green}✓${reset} autoresume no logon: ${out.file}\n    roda: oxe-cc runtime autoresume run --dir ${opts.dir}`);
          else if (sub === 'install') console.log(`  ${yellow}!${reset} ${out.why}:\n    ${out.crontab}`);
          else console.log(out.removed ? `  ${green}✓${reset} removido: ${out.file}` : `  ${dim}nada instalado${out.why ? ` (${out.why})` : ''}${reset}`);
          return;
        }
        if (sub === 'reconcile') {
          const rec = ar.lib.reconcileOrphansAndResumePlan(opts.dir, {
            session: activeSession,
            apply: !opts.dryRun,
            projectConfig: oxeHealth.loadOxeConfigMerged(opts.dir).config || {},
          });
          if (opts.jsonOutput) { console.log(JSON.stringify({ oxeAutoresumeSchema: 1, action: 'reconcile', ...rec }, null, 2)); return; }
          console.log(`  ${green}✓${reset} reconciliação pós-reinício (${rec.applied ? 'aplicada' : 'simulação'}): ${rec.cleaned_locks.length} lock(s) limpo(s) · ${rec.reconciled_checkpoints.length} checkpoint(s) reconciliado(s)`);
          if (rec.reconciled_lease) console.log(`  Lease órfão: pid ${rec.reconciled_lease.previous_pid} (${rec.reconciled_lease.reason})`);
          if (rec.resume_task) console.log(`  Próxima tarefa: ${rec.resume_task.id}${rec.resume_task.title ? ` — ${rec.resume_task.title}` : ''}`);
          return;
        }
        const insp = ar.lib.inspect(ar.file);
        const lease = insp.lease;
        const nextT = lease ? ar.next(lease.argv) : null;
        if (sub === 'status') {
          const d = ar.decideNow();
          const where = ar.lib.installed({ projectDir: opts.dir, session: activeSession });
          if (opts.jsonOutput) { console.log(JSON.stringify({ oxeAutoresumeSchema: 1, state: insp.state, lease, decision: d, next_task: nextT, installed: where, config: ar.cfg }, null, 2)); return; }
          console.log(`  Execute: ${insp.state}${lease ? ` (pid ${lease.pid}, desde ${lease.started_at}${lease.ended_at ? `, fim ${lease.ended_at}` : ''})` : ''}`);
          if (lease && (lease.restarts || []).length) console.log(`  Retomadas: ${lease.restarts.length} (última ${lease.restarts[lease.restarts.length - 1].at})`);
          console.log(`  ${d.resume ? `${green}retomaria agora${reset}` : `${dim}não retoma${reset}`}: ${d.why}`);
          if (nextT) console.log(`  Próxima tarefa: ${nextT.id}${nextT.title ? ` — ${nextT.title}` : ''} (${nextT.pending} pendente(s))`);
          console.log(`  No logon: ${where ? where : 'não instalado — oxe-cc runtime autoresume install'}`);
          return;
        }
        // OXB-G04: reconcile orphan PIDs and expired locks idempotently before resuming
        try { ar.lib.reconcileOrphansAndResumePlan(opts.dir, { session: activeSession, apply: true }); } catch { /* best effort */ }
        // run: the logon entry (or by hand) — waits for the memory rule, then relaunches under the supervisor
        const d = await ar.lib.waitForResume(ar.decideNow, { waitMs: ar.cfg.waitMemoryMinutes * 60_000, onWait: (x) => console.log(`  ${dim}esperando: ${x.why}${reset}`) });
        if (!d.resume) {
          if (insp.state === 'interrupted') oxeOperational.appendEvent(opts.dir, activeSession, { type: 'AutoResumeSkipped', payload: { why: d.why, pid: lease.pid } });
          if (opts.jsonOutput) console.log(JSON.stringify({ oxeAutoresumeSchema: 1, resumed: false, why: d.why }, null, 2));
          else console.log(`  ${dim}não retomou:${reset} ${d.why}`);
          if (d.paused || d.crash_loop || d.wait === 'memory') process.exitCode = 2;
          return;
        }
        oxeOperational.appendEvent(opts.dir, activeSession, { type: 'AutoResumed', payload: { from_pid: lease.pid, why: d.why, next_task: nextT ? nextT.id : null, by: 'autoresume run' } });
        console.log(`  ${green}↻${reset} retomando o execute${nextT ? ` em ${nextT.id}` : ''}: ${d.why}`);
        const sup = await ar.lib.supervise({
          file: ar.file, argv: lease.argv, resumedFrom: { pid: lease.pid, why: 'restart' }, decideNow: ar.decideNow,
          waitMs: ar.cfg.waitMemoryMinutes * 60_000,
          spawnChild: (argv, from) => ar.spawnChild(argv, from, lease.cwd),
          log: (m) => console.log(`  ${dim}autoresume:${reset} ${m}`),
        });
        if (sup.why) console.log(`  ${dim}parou:${reset} ${sup.why}`);
        process.exitCode = sup.exit && sup.exit.code != null ? sup.exit.code : 1;
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : err}${reset}`);
        process.exit(1);
      }
    }

    // G24: --supervise keeps a light parent that relaunches the execute when it dies mid-run
    if (opts.action === 'execute' && opts.supervise && !opts.dryRun && !opts.preflightOnly) {
      const ar = autoresumeCtx();
      const argv = ar.lib.relaunchArgv(process.argv.slice(2));
      const sup = await ar.lib.supervise({
        file: ar.file, argv, decideNow: ar.decideNow, waitMs: ar.cfg.waitMemoryMinutes * 60_000,
        spawnChild: (a, from) => {
          if (from) {
            const n = ar.next(a);
            oxeOperational.appendEvent(opts.dir, activeSession, { type: 'AutoResumed', payload: { from_pid: from.pid, why: 'o execute caiu no meio do run', next_task: n ? n.id : null, by: 'supervise' } });
          }
          return ar.spawnChild(a, from);
        },
        log: (m) => console.log(`  ${dim}supervisor:${reset} ${m}`),
      });
      if (sup.why) {
        oxeOperational.appendEvent(opts.dir, activeSession, { type: 'AutoResumeSkipped', payload: { why: sup.why, by: 'supervise' } });
        console.log(`  ${dim}supervisor parou:${reset} ${sup.why}`);
      }
      process.exitCode = sup.exit && sup.exit.code != null ? sup.exit.code : 1;
      return;
    }

    // OXB-C31-3 (152perf): `runtime execute --mode wave` was accepted and ignored — the run went on to wave 2. Mode B of
    // the execute workflow is one wave per call: --mode wave = --wave <first wave with a pending task>. --mode full|all
    // runs every pending wave (the default). Anything else is an error, never a silent full run.
    // OXB-C31-4: --budget-add-* is relative to what was spent; with the absolute cap of the same unit it is ambiguous
    if (opts.action === 'execute' && ((opts.budgetAddUsd && opts.budgetUsd) || (opts.budgetAddTurns && opts.budgetTurns))) {
      console.error(`  ${red}✗${reset} use --budget-usd X (teto acumulado) OU --budget-add-usd X (mais X sobre o já gasto), não os dois (idem turns)`);
      process.exitCode = 1;
      return;
    }
    for (const [flag, v] of [['--budget-add-usd', opts.budgetAddUsd], ['--budget-add-turns', opts.budgetAddTurns]]) {
      if (opts.action === 'execute' && v != null && !(Number.isFinite(v) && v > 0)) {
        console.error(`  ${red}✗${reset} ${flag}: um valor maior que 0`);
        process.exitCode = 1;
        return;
      }
    }
    if (opts.action === 'execute' && opts.mode) {
      const m = String(opts.mode).toLowerCase();
      if (m === 'wave') {
        if (opts.wave == null || Number.isNaN(opts.wave)) {
          let pending = [];
          try { pending = ((oxeOperational.readPlanJsonDoc(opts.dir, activeSession).doc || {}).tasks || []).filter((t) => t && t.done !== true && !t.superseded && !t.merged_into && Number.isFinite(Number(t.wave))); } catch { pending = []; }
          if (!pending.length) {
            console.error(`  ${red}✗${reset} --mode wave: nenhuma tarefa pendente com onda no PLAN.json — nada a executar`);
            process.exitCode = 1;
            return;
          }
          opts.wave = Math.min(...pending.map((t) => Number(t.wave)));
          if (!opts.jsonOutput) console.log(`  ${dim}--mode wave → --wave ${opts.wave} (primeira onda com tarefa pendente; o run para no fim dela)${reset}`);
        }
      } else if (m !== 'full' && m !== 'all') {
        console.error(`  ${red}✗${reset} runtime execute --mode ${opts.mode}: use --mode wave (uma onda por chamada) ou --mode full (todas as ondas pendentes); para uma tarefa, --task T<n>`);
        process.exitCode = 1;
        return;
      }
    }

    // OXB-C26: `runtime execute --dry-run` used to be ignored and start a real run. --dry-run and --preflight-only run
    // only the preflight (the same blockers execute checks), print it and exit: 0 when execute would start, 1 otherwise.
    if (opts.action === 'execute' && (opts.dryRun || opts.preflightOnly)) {
      let pre;
      try {
        pre = oxeOperational.buildRuntimeExecutePreflight(opts.dir, activeSession, oxeOperational.readRunState(opts.dir, activeSession), { nativeCheck: false });
      } catch (err) {
        console.error(`  ${red}✗${reset} preflight falhou: ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
        return;
      }
      const blockers = Array.isArray(pre && pre.blockers) ? pre.blockers : [];
      const warns = Array.isArray(pre && pre.warnings) ? pre.warnings : [];
      if (opts.jsonOutput) {
        process.stdout.write(`${JSON.stringify({ type: 'preflight', ok: blockers.length === 0, blockers, warnings: warns, started: false })}\n`);
      } else {
        console.log(`  ${dim}preflight do runtime execute (nenhuma tarefa iniciada)${reset}`);
        for (const b of blockers) console.log(`  ${red}BLOCKER${reset} ${b}`);
        for (const w of warns) console.log(`  ${yellow}aviso${reset} ${w}`);
        console.log(blockers.length ? `  ${red}✗${reset} o execute recusaria (${blockers.length} bloqueio(s))` : `  ${green}✓${reset} o execute começaria; rode sem ${opts.dryRun ? '--dry-run' : '--preflight-only'}`);
      }
      process.exitCode = blockers.length ? 1 : 0;
      return;
    }
    if (opts.action === 'execute') {
      // OxeSpace 15/11: a second execute in the same worktree while another holds the lease is refused, naming its pid
      // (two executors on one tree write over each other's tasks)
      try {
        const lib0 = require('../oxe-autoresume.cjs');
        const live = lib0.inspect(lib0.leasePath(oxeOperational.operationalPaths(opts.dir, activeSession).executionRoot));
        if (live.state === 'running' && !live.foreign_host && live.lease && live.lease.pid !== process.pid) {
          console.error(`${red}outro runtime execute já roda nesta worktree (pid ${live.lease.pid}, desde ${live.lease.started_at}).${reset} Espere ele terminar, ou pause com oxe-cc runtime pause --reason "…".`);
          process.exit(1);
        }
      } catch { /* auxiliar */ }
      // OxeSpace 15/11 (R34): under `runtime pause` nothing starts — refused before the lease (it would overwrite the
      // lease of an execute still finishing its task) and with a non-zero exit, so a wave loop stops
      {
        let held = null;
        try { held = oxeOperational.runtimePauseHold(opts.dir, activeSession); } catch { held = null; }
        if (held) {
          if (opts.jsonOutput) process.stdout.write(`${JSON.stringify({ type: 'result', mode: opts.wave != null ? 'wave' : 'single', paused: true, result: { run_id: held.run.run_id || null, status: 'paused', completed: [], failed: [], blocked: ['runtime_paused'], reason: held.reason } })}\n`);
          else console.error(`  ${yellow}PAUSADA:${reset} ${held.reason}`);
          process.exitCode = 1;
          return;
        }
      }
      // G24: the lease says this execute is running; a clean end closes it, a restart or a kill leaves it open
      const arLease = (() => {
        try {
          const lib = require('../oxe-autoresume.cjs');
          const file = lib.leasePath(oxeOperational.operationalPaths(opts.dir, activeSession).executionRoot);
          let resumedFrom = null;
          try { resumedFrom = process.env.OXE_AUTORESUME_FROM ? JSON.parse(process.env.OXE_AUTORESUME_FROM) : null; } catch { resumedFrom = null; }
          lib.startLease(file, { argv: process.argv.slice(2), session: activeSession, resumedFrom });
          return { lib, file };
        } catch { return null; }
      })();
      let arDone = false;
      const arFinish = (status) => { if (arLease && !arDone) { arDone = true; try { arLease.lib.finishLease(arLease.file, status); } catch { /* auxiliar */ } } };
      // any exit of this process closes the lease (a kill or a restart never runs this, and leaves it open);
      // Ctrl+C is the person stopping the run: "stopped", never resumed by itself
      // a crash of the runtime itself (an uncaught exception, OxeSpace 14/11 ERR_STRING_TOO_LONG) is "crashed": the
      // supervisor and autoresume relaunch it (under the crash-loop limit), unlike a run that ended failed
      process.on('uncaughtExceptionMonitor', () => arFinish('crashed'));
      process.on('exit', (code) => arFinish(code || process.exitCode ? 'failed' : 'finished'));
      for (const sig of ['SIGINT', 'SIGBREAK']) process.once(sig, () => { arFinish('stopped'); process.exit(130); });
      try {
        // Resolve provider: flag > env vars > persisted .oxe/config.json runtime.provider
        const _persisted = oxeOperational.loadRuntimeProviderConfig(opts.dir);
        const apiKey = opts.apiKey
          || process.env.ANTHROPIC_API_KEY
          || process.env.OPENAI_API_KEY
          || (_persisted && _persisted.apiKeyEnv ? process.env[_persisted.apiKeyEnv] || '' : '')
          || '';
        const model = opts.model || process.env.OXE_MODEL || (_persisted && _persisted.model) || 'claude-sonnet-4-6';
        const baseUrl = opts.baseUrl || process.env.OXE_BASE_URL || (_persisted && _persisted.baseUrl) || 'https://api.anthropic.com/v1';
        // OXB-185: no fixed 10 — the global cap only when given; each attempt gets turns sized to its task.
        const maxTurns = opts.maxTurns || (_persisted && _persisted.maxTurns) || undefined;
        // Adapter: --adapter > configurado (`adapter` ou `name`) > `http` quando há chave/URL >
        // `claude`, depois `grok`, depois `antigravity`, quando o CLI está instalado (sem API key) > http.
        const agyProviderLib = require('../oxe-provider-antigravity.cjs');
        const grokProviderLib = require('../oxe-provider-grok.cjs');
        let adapterId = agyProviderLib.normalizeAdapterId(opts.adapter || opts.provider || (_persisted && (_persisted.adapter || _persisted.name)) || '');
        if (!adapterId) {
          if (apiKey || opts.baseUrl) adapterId = 'http';
          else {
            const detected = oxeOperational.detectRuntimeAdapters();
            const claude = detected.find((a) => a.id === 'claude');
            const grok = detected.find((a) => a.id === 'grok');
            const agy = detected.find((a) => a.id === 'antigravity');
            adapterId = claude && claude.available ? 'claude' : (grok && grok.available ? 'grok' : (agy && agy.available ? 'antigravity' : 'http'));
          }
        }
        if (adapterId !== 'claude' && adapterId !== 'antigravity' && adapterId !== 'grok' && adapterId !== 'http') {
          console.error(`${red}Erro: --adapter ${adapterId} desconhecido (use claude, antigravity, grok ou http).${reset}`);
          process.exit(1);
        }
        if (adapterId === 'http' && !apiKey) {
          console.error(`${red}Erro: executor LLM não configurado.${reset}`);
          console.error(`  Use: --adapter claude, --adapter grok  ou  --adapter antigravity (sem API key)`);
          console.error(`  Ou:  --api-key <chave>  ou  exporte ANTHROPIC_API_KEY`);
          console.error(`  Ou persista com: oxe-cc runtime configure --model <modelo> --api-key-env ANTHROPIC_API_KEY`);
          process.exit(1);
        }
        // cross-review 15/11: the http adapter speaks the OpenAI format; against the Anthropic host it uses the
        // OpenAI-compatible layer — said up front, not discovered by a 404 mid-run
        if (adapterId === 'http' && !opts.baseUrl && /(^|\.)api\.anthropic\.com$/i.test((() => { try { return new URL(baseUrl).hostname; } catch { return ''; } })())) {
          console.error(`${yellow}!${reset} adapter http contra api.anthropic.com usa a camada OpenAI-compatível; para o adapter nativo use --adapter claude (ou --base-url de um proxy OpenAI-compatível).`);
        }
        // OXB-153: per-call timeout — --llm-timeout-ms > config executor.timeout_ms > 20 min (it was a fixed 5 min).
        let execCfg = {};
        try { execCfg = (JSON.parse(fs.readFileSync(path.join(opts.dir, '.oxe', 'config.json'), 'utf8')) || {}).executor || {}; } catch { execCfg = {}; }
        const llmTimeoutMs = Number(opts.llmTimeoutMs) > 0 ? Number(opts.llmTimeoutMs) : Number(execCfg.timeout_ms) > 0 ? Number(execCfg.timeout_ms) : 20 * 60_000;
        const providerConfig = { baseUrl, apiKey, model, maxTurns, timeoutMs: llmTimeoutMs };
        const adapterOptions = adapterId === 'claude'
          ? { model: opts.model || process.env.OXE_CLAUDE_MODEL || null, timeoutMs: llmTimeoutMs }
          : adapterId === 'antigravity'
            ? agyProviderLib.resolveAntigravityOptions({ flagModel: opts.model || null, timeoutMs: llmTimeoutMs, persisted: _persisted })
            : adapterId === 'grok'
              ? grokProviderLib.resolveGrokOptions({ flagModel: opts.model || null, timeoutMs: llmTimeoutMs, persisted: _persisted, cwd: opts.dir })
              : {};
        const adapterBanner = adapterId === 'claude'
          ? ` (claude -p${adapterOptions.model ? ` --model ${adapterOptions.model}` : ''})`
          : adapterId === 'antigravity'
            ? ` (agy -p${adapterOptions.model ? ` --model ${adapterOptions.model}` : ''})`
            : adapterId === 'grok'
              ? ` (grok --prompt-file${adapterOptions.model ? ` --model ${adapterOptions.model}` : ''})`
              : ` (${baseUrl})`;
        if (!opts.jsonOutput) console.log(`  ${c ? green : ''}Adapter:${c ? reset : ''} ${adapterId}${adapterBanner}`);
        // OXB-187: the model this run will really use, and who chose it — a default nobody picked is said out loud.
        const modelInfo = require('../oxe-model-resolve.cjs').resolve({ adapter: adapterId, flag: opts.model || null, persisted: _persisted || {}, config: (() => { try { return JSON.parse(fs.readFileSync(path.join(opts.dir, '.oxe', 'config.json'), 'utf8')); } catch { return {}; } })() });
        if (!opts.jsonOutput) {
          console.log(`  ${c ? green : ''}Modelo:${c ? reset : ''} ${require('../oxe-model-resolve.cjs').describe(modelInfo)}`);
          for (const n of modelInfo.notes) console.log(`  ${c ? yellow : ''}!${c ? reset : ''} ${n}`);
        }
        oxeOperational.appendEvent(opts.dir, activeSession, { type: 'ExecutorModelResolved', payload: modelInfo });
        const emitTaskNdjson = cliOutput.createTaskNdjsonEmitter((line) => process.stdout.write(`${line}
`));
        const result = await oxeOperational.runRuntimeExecute(opts.dir, activeSession, {
          runId: opts.runId || undefined,
          heartbeatTimeoutMs: opts.heartbeatTimeoutMs || undefined,
          providerConfig,
          adapter: adapterId,
          adapterOptions,
          checkpointCommits: opts.checkpointCommits || undefined,
          wave: opts.wave != null && !Number.isNaN(opts.wave) ? opts.wave : undefined,
          budgetTurns: opts.budgetTurns || undefined,
          budgetUsd: opts.budgetUsd || undefined,
          budgetAddUsd: opts.budgetAddUsd || undefined,
          budgetAddTurns: opts.budgetAddTurns || undefined,
          budgetReset: opts.budgetReset || undefined,
          maxRetries: opts.maxRetries != null && !Number.isNaN(opts.maxRetries) ? opts.maxRetries : undefined,
          parallelMutating: Boolean(opts.parallelMutating),
          verifyTimeoutMs: opts.verifyTimeoutMs || undefined,
          maxRunMs: opts.maxRunMs || undefined,
          // OXB-151: each task done green is promoted (own worktree, PR opened) in the background.
          promoteEach: opts.promoteEach ? { base: opts.baseBranch || null, remote: opts.remote || 'origin', holdDeps: Boolean(opts.holdDeps) } : null,
          maxParallel: opts.maxParallel || undefined,
          agentsPlanPath: opts.agentsPlanPath || undefined,
          allSegments: Boolean(opts.allSegments),
          // OxeSpace 15/11 (Celular F3 T9): one more attempt after a policy refusal, chosen by a person
          ...(opts.retryPolicyOnce ? { schedulerOptions: { retryPolicyOnce: true } } : {}),
          onProgress: (event) => {
            // OXB-065: with --json, one NDJSON line per task event on stdout; the final result is the last line.
            if (opts.jsonOutput) {
              emitTaskNdjson(event);
              return;
            }
            if (event.type === 'turn_start') {
              const turn = event.detail?.turn ?? 0;
              if (turn === 0) process.stdout.write(`  → ${event.nodeId} `);
              // OXB-153: a long turn shows its elapsed time every minute.
              if (global.__oxeTurnTimer) clearInterval(global.__oxeTurnTimer);
              const started = Date.now();
              global.__oxeTurnTimer = setInterval(() => process.stdout.write(` [turno ${turn + 1}: ${Math.round((Date.now() - started) / 60000)} min]`), 60_000);
              global.__oxeTurnTimer.unref();
            } else if (event.type === 'turn_complete') {
              if (global.__oxeTurnTimer) { clearInterval(global.__oxeTurnTimer); global.__oxeTurnTimer = null; }
            } else if (event.type === 'turn_timeout') {
              process.stdout.write(` ⏱ chamada excedeu ${Math.round((event.detail?.elapsed_ms || 0) / 60000)} min — continuando a mesma tentativa (${event.detail?.retry}/2)`);
            } else if (event.type === 'tool_call') {
              process.stdout.write('.');
            } else if (event.type === 'executor_usage' && typeof event.detail?.cost_usd === 'number') {
              process.stdout.write(` $${event.detail.cost_usd.toFixed(2)}`);
            } else if (event.type === 'VerificationStarted') {
              process.stdout.write(' [verify]');
            } else if (event.type === 'WorkItemCompleted') {
              process.stdout.write(` ✓\n`);
            } else if (event.type === 'WorkItemBlocked') {
              process.stdout.write(` ✗\n`);
            } else if (event.type === 'RetryScheduled') {
              process.stdout.write(` ↺ retry ${event.payload?.next_attempt}\n  → ${event.work_item_id} `);
            } else if (event.type === 'BudgetExhausted') {
              process.stdout.write(` ⛔ orçamento esgotado (${event.payload?.reason || ''})\n`);
            }
          },
        });
        const r = result.result || {};
        if (arLease) arFinish(arLease.lib.endStatus(result));
        // ALM: the tasks this run started / finished move on the board (never fails the execute).
        try { await oxeOperational.almAutoSync(opts.dir, activeSession); } catch { /* registrado como pendente */ }
        // transport "mcp": the agent runs the queue with its MCP tools
        try { const q = await oxeOperational.runtimeAlm(opts.dir, activeSession, { action: 'queue' }); if (q.transport === 'mcp' && q.ops.length && !opts.jsonOutput) process.stdout.write(`\n  ALM: ${q.ops.length} operação(ões) na fila do MCP — oxe-cc alm queue\n`); } catch { /* sem ALM */ }
        if (opts.jsonOutput) {
          process.stdout.write(`${JSON.stringify({ type: 'result', ...result })}\n`);
          const jFailed = Array.isArray(r.failed) ? r.failed : [];
          const jBlocked = Array.isArray(r.blocked) ? r.blocked : [];
          const jExternal = Array.isArray(r.external_pending) ? r.external_pending : [];
          if (jFailed.length > 0 || jBlocked.length > 0 || (r.status === 'blocked' && result.mode !== 'single' && result.mode !== 'parallel')) process.exitCode = 1;
          else if (opts.strictExternal && jExternal.length > 0) process.exitCode = 3;
          return;
        }
        const completed = Array.isArray(r.completed) ? r.completed : [];
        const failed = Array.isArray(r.failed) ? r.failed : [];
        const blocked = Array.isArray(r.blocked) ? r.blocked : [];
        const okColor = r.status === 'blocked' ? yellow : green;
        console.log(`  ${c ? okColor : ''}${r.status === 'blocked' ? '!' : '✓'}${c ? reset : ''} Runtime execute concluído (modo: ${result.mode})`);
        // OXB-120: paused for the environment or a quota — not the code; no attempt was spent.
        if (r.status === 'paused') {
          try {
            const ev = result.paused ? null : oxeOperational.readEvents(opts.dir, activeSession).filter((e) => e.type === 'RunPaused').pop();
            if (result.paused || (ev && ev.payload.reason === 'requested')) {
              process.exitCode = process.exitCode || 1; // a requested pause is not "concluded": a wave loop stops (R34)
              console.log(`  ${c ? yellow : ''}PAUSADA: pedida (runtime pause)${c ? reset : ''} — ${r.reason || (ev && ev.payload.diagnosis) || ''}. Para seguir: oxe-cc runtime resume, depois oxe-cc runtime execute.`);
            } else if (ev) {
              console.log(`  ${c ? yellow : ''}PAUSADA: ${ev.payload.reason === 'quota' ? 'cota do provedor' : 'ambiente'}${c ? reset : ''} — ${ev.payload.diagnosis || ''}${ev.payload.resume_at ? ` (retoma: ${ev.payload.resume_at})` : ''}. Corrija e rode oxe-cc runtime execute de novo (pula o que está done; nenhuma tentativa foi cobrada).`);
            } else if (r.reason) console.log(`  ${c ? yellow : ''}PAUSADA${c ? reset : ''} — ${r.reason}`);
          } catch { /* auxiliar */ }
        }
        if (result.preflight) {
          console.log(`  ${c ? green : ''}Preflight:${c ? reset : ''} ${result.preflight.ok ? 'ready' : 'blocked'}`);
          if (Array.isArray(result.preflight.blockers) && result.preflight.blockers.length) {
            for (const blocker of result.preflight.blockers) {
              console.log(`  ${yellow}BLOCKER${reset} ${blocker}`);
            }
          }
        }
        if (result.budget) {
          const budgetLine = require('../oxe-budget.cjs').describeBudget(result.budget);
          console.log(`  ${c ? green : ''}Orçamento:${c ? reset : ''} ${budgetLine}`);
        }
        if (r.reason && result.mode === 'budget') console.log(`  ${yellow}BLOCKER${reset} ${r.reason} — aumente com --budget-turns/--budget-usd ou peça OK antes de seguir`);
        if (result.nothing_to_run) console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${r.reason}`);
        console.log(`  ${c ? green : ''}Completados:${c ? reset : ''} ${completed.length}`);
        if (failed.length > 0)
          console.log(`  ${c ? red : ''}Falhos:${c ? reset : ''} ${failed.length} — ${failed.join(', ')}`);
        if (blocked.length > 0)
          console.log(`  ${c ? '\x1b[33m' : ''}Bloqueados:${c ? reset : ''} ${blocked.length} — ${blocked.join(', ')}`);
        const externalPending = Array.isArray(r.external_pending) ? r.external_pending : [];
        // OXB-085: a task held by a precondition is this plan's work waiting to start, not an external delivery.
        let waiting = {};
        try { waiting = (oxeOperational.runtimePhaseWork(opts.dir, activeSession) || {}).waiting || {}; } catch { waiting = {}; }
        const delivered = externalPending.filter((id) => !waiting[id]);
        if (delivered.length > 0)
          console.log(`  ${c ? dim : ''}Aguardando entrega externa:${c ? reset : ''} ${delivered.length} — ${delivered.join(', ')}`);
        for (const id of externalPending.filter((x) => waiting[x])) console.log(`  ${c ? '\x1b[33m' : ''}${id} aguardando:${c ? reset : ''} ${waiting[id].join(', ')} — roda no próximo execute depois disso`);
        // OXB-064: exit 0 when everything runnable in scope completed; tasks outside --wave never count;
        // external_pending only fails the run with --strict-external (exit 3).
        // OXB-167: verify green but the checkpoint commit failed — NOT done; the work is in the tree, not in a commit.
        const cpFailed = Array.isArray(r.checkpoint_failed) ? r.checkpoint_failed : [];
        for (const f of cpFailed) {
          console.log(`  ${c ? red : ''}✗ checkpoint de ${f.task} falhou${c ? reset : ''} — ${f.reason}. A tarefa NÃO ficou done; o próximo execute tenta o commit de novo antes de tudo.`);
          if (Array.isArray(f.real_regressions) && f.real_regressions.length) {
            console.log(`    ${c ? red : ''}Regressão real:${c ? reset : ''} ${f.real_regressions.join(', ')}`);
          }
          if (Array.isArray(f.later_owned_reds) && f.later_owned_reds.length) {
            console.log(`    ${c ? dim : ''}Congelado de tarefa posterior (ignorado por G38):${c ? reset : ''} ${f.later_owned_reds.map((x) => `${x.file} → ${x.owner}${x.owner_wave != null ? ` (onda ${x.owner_wave})` : ''}`).join(', ')}`);
          }
        }
        if (cpFailed.length) process.exitCode = 1;
        if (failed.length > 0 || blocked.length > 0 || (r.status === 'blocked' && result.mode !== 'single' && result.mode !== 'parallel')) process.exitCode = 1;
        else if (opts.strictExternal && externalPending.length > 0) process.exitCode = 3;
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : 'Falha ao executar runtime.'}${reset}`);
        process.exit(1);
      }
    }

    // OXB-128: the UI evidence package.
    if (opts.action === 'ui-evidence') {
      try {
        const out = oxeOperational.runtimeUiEvidence(opts.dir, activeSession, { folder: opts.uiFolder });
        if (opts.jsonOutput) console.log(JSON.stringify({ oxeRuntimeUiEvidenceSchema: 1, ...out }, null, 2));
        else if (out.ok) console.log(`  ${green}✓${reset} pacote de UI válido · ${out.cells} célula(s) da matriz · sha ${String(out.sha).slice(0, 10)}`);
        else { console.log(`  ${red}✗${reset} pacote de UI recusado:`); for (const e of out.errors) console.log(`    - ${e}`); }
        if (!out.ok) process.exitCode = 1;
        return;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; return; }
    }

    // OXB-125: questions the executor asked the orchestrator.
    if (opts.action === 'questions') {
      try {
        const sub = opts.subAction === 'answer' ? 'answer' : 'list';
        if (sub === 'answer' && !opts.questionId) throw new Error('use: oxe-cc runtime questions answer Q-1 --answer "…"');
        const out = oxeOperational.runtimeQuestions(opts.dir, activeSession, { action: sub, id: opts.questionId, answer: opts.answer, by: opts.by });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeQuestionsSchema: 1, ...out }, null, 2)); return; }
        if (out.answered) { console.log(`  ${green}✓${reset} ${out.answered.id} respondida → ${out.answered.decision} (rode oxe-cc runtime execute de novo)`); return; }
        if (!out.questions.length) console.log('  nenhuma pergunta do executor');
        for (const q of out.questions) console.log(`  ${q.id} [${q.status}] ${q.question}${q.answer ? ` → ${q.answer}${q.answered_by ? ` (${q.answered_by})` : ''}` : ` — opções: ${(q.options || []).join(' | ')}`}`);
        return;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; return; }
    }

    // OXB-138: the deferred ledger.
    if (opts.action === 'deferred') {
      try {
        const sub = opts.subAction === 'retry' ? 'retry' : 'list';
        const out = oxeOperational.runtimeDeferred(opts.dir, activeSession, { action: sub, dryRun: Boolean(opts.dryRun) });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeDeferredSchema: 1, ...out }, null, 2)); return; }
        if (sub === 'retry') for (const r of out.retry) console.log(`  ${r.id} ${r.task}: ${r.status}${r.tail ? ` — ${r.tail}` : ''}${r.status === 'ready' ? ' (o próximo oxe-cc runtime execute refaz)' : ''}`);
        else if (!out.open.length) console.log('  nenhuma tarefa adiada');
        else for (const e of out.open) console.log(`  ${e.id} ${e.task} (${e.reason}) — ${String(e.evidence || '').split(/\r?\n/).filter(Boolean).slice(-1)[0] || ''}`);
        return;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; return; }
    }

    // OXB-136: seam review; OXB-127: dependency audit.
    if (opts.action === 'seams' || opts.action === 'deps') {
      try {
        if (opts.action === 'deps') {
          const out = oxeOperational.runtimeDeps(opts.dir, activeSession, { base: opts.baseBranch || null });
          if (opts.jsonOutput) console.log(JSON.stringify({ oxeRuntimeDepsSchema: 1, ...out }, null, 2));
          else if (!out.ran) console.log('  dependências: nenhuma mudança em package.json / package-lock.json');
          else console.log(require('../oxe-deps-audit.cjs').renderDeps(out));
          if (out.blocks && out.blocks.length) process.exitCode = 1;
          return;
        }
        const out = oxeOperational.runtimeSeams(opts.dir, activeSession, { phase: opts.phase || null, behaviorRan: opts.behaviorRan, retroAdd: opts.retroAdd, retroDone: opts.retroDone, evidence: opts.evidence, by: opts.by });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeSeamsSchema: 1, ...out }, null, 2)); return; }
        if (out.retro_action) console.log(`  ${green}✓${reset} ${out.retro_action.id}: ${out.retro_action.action}`);
        else if (out.done) console.log(`  ${green}✓${reset} ${out.done} com evidência`);
        else if (out.behavior_run) console.log(`  ${green}✓${reset} fluxo de ponta a ponta registrado: ${out.behavior_run.criteria.join(', ')}`);
        else { const r = out.report; console.log(`  costura da fase ${out.phase || '—'}: ${r.shared_files.length} arquivo(s) compartilhado(s), ${r.export_consumers.length} export(s) com consumidor em outra tarefa, ${r.duplicate_helpers.length} helper(s) duplicado(s), ${r.grown_files.length} arquivo(s) grande(s), ${r.retro_open.length} ação(ões) da retro aberta(s), ${r.behavior_missing.length} fluxo(s) sem execução${out.file ? ` · ${out.file}` : ''}`); }
        return;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; return; }
    }

    // OXB-117 (a): cost and time per task / CR / retry, and the phase forecast.
    if (opts.action === 'cost') {
      try {
        const out = oxeOperational.runtimeCost(opts.dir, activeSession);
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeCostSchema: 1, ...out }, null, 2)); return; }
        const t = out.totals;
        console.log(`  Gasto: US$ ${t.cost_usd.toFixed(2)} (retries US$ ${t.retry_cost_usd.toFixed(2)}) · ${t.turns} turnos · ${Math.round(t.ms / 60000)} min de executor`);
        if (out.forecast) console.log(`  Previsão: ${out.forecast.pending_tasks} tarefa(s) pendente(s) × US$ ${out.forecast.avg_cost_usd.toFixed(2)} = US$ ${out.forecast.remaining_cost_usd.toFixed(2)} · total da fase ≈ US$ ${out.forecast.phase_total_usd.toFixed(2)}`);
        for (const r of out.tasks.slice(0, 12)) console.log(`    ${r.task.padEnd(6)} US$ ${r.cost_usd.toFixed(2)}  ${r.attempts} tentativa(s)  ${r.turns} turnos${r.retry_cost_usd ? `  (retries US$ ${r.retry_cost_usd.toFixed(2)})` : ''}`);
        for (const c of out.crs) console.log(`    ${c.cr} (${c.class}) → ${c.tasks.join(', ')}: US$ ${c.cost_usd.toFixed(2)}`);
        return;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; return; }
    }

    // OXB-115: complexity alarms of the phase.
    if (opts.action === 'complexity') {
      try {
        const out = oxeOperational.runtimeComplexity(opts.dir, activeSession, { phase: opts.phase || null });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeComplexitySchema: 1, ...out }, null, 2)); return; }
        if (!out.base) { console.log('  sem fase com base_commit (rode dentro de um programa)'); return; }
        if (!out.alarms.length) console.log(`  ${c ? green : ''}✓${c ? reset : ''} nenhuma função tocada passou de ${out.max}`);
        else { console.log(`  ${c ? yellow : ''}${out.alarms.length} alarme(s) de complexidade${c ? reset : ''}${out.block ? ' — bloqueiam o close (strict)' : ''} · ${out.file}`); for (const a of out.alarms) console.log(`    ${a.file}:${a.line} ${a.name} ${a.before == null ? 'nova' : a.before}→${a.after}`); }
        return;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; return; }
    }

    // OXB-113: resumable handoff, and the context reading a host hook sends.
    // OXB-144: non-functional criteria with measured evidence.
    if (opts.action === 'nfr') {
      try {
        const sub = ['declare', 'measure'].includes(opts.subAction) ? opts.subAction : 'list';
        const out = oxeOperational.runtimeNfr(opts.dir, activeSession, { action: sub, criteria: opts.criteria, phase: opts.phase, metric: opts.metric, method: opts.method, threshold: opts.threshold, samples: opts.samples, environment: opts.environment });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeNfrSchema: 1, ...out }, null, 2)); if (out.measurement && !out.measurement.pass) process.exitCode = 1; return; }
        if (out.declared && sub === 'declare') { console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${out.declared.criterion}: ${out.declared.metric} ${out.declared.threshold} (${out.declared.samples} amostras)`); return; }
        if (out.measurement) {
          const m = out.measurement;
          console.log(`  ${m.pass ? (c ? green : '') + '✓' : (c ? red : '') + '✗'}${c ? reset : ''} ${m.criterion} ${m.metric}: mediana ${m.median} (${m.min}–${m.max}, dispersão ${m.spread}) · ${m.measured}/${m.samples} amostras · limite ${m.threshold}${m.reason ? ` — ${m.reason}` : ''}`);
          if (m.regression) console.log(`  ${c ? yellow : ''}regressão:${c ? reset : ''} ${m.regression.worse_pct}% pior que ${m.regression.from_phase} → ${typeof out.finding === 'string' ? out.finding : 'achado'}`);
          if (!m.pass) process.exitCode = 1;
          return;
        }
        for (const [k, d] of Object.entries(out.declared)) console.log(`  ${k}: ${d.metric} ${d.threshold} · ${d.samples} amostras · ${d.method}`);
        return;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; return; }
    }

    // OXB-140: waivers of a P2/P3 gap (with an owner and the phase it comes back).
    if (opts.action === 'waive') {
      try {
        const out = oxeOperational.runtimeWaive(opts.dir, activeSession, { criteria: opts.criteria, reason: opts.reason, until: opts.until, by: opts.by, phase: opts.phase });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeWaiveSchema: 1, ...out }, null, 2)); return; }
        for (const w of out.waivers) console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${w.criterion} com waiver de ${w.by} até ${w.until}: ${w.reason}`);
        return;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; return; }
    }

    // OXB-102: merge-train awareness (read-only unless sync --apply).
    if (opts.action === 'train') {
      try {
        const sub = opts.subAction === 'sync' ? 'sync' : 'status';
        const out = oxeOperational.runtimeTrain(opts.dir, activeSession, { action: sub, apply: Boolean(opts.applyTrain) });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeTrainSchema: 1, ...out }, null, 2)); return; }
        if (!out.items.length) console.log('  nenhuma tarefa promovida (TaskPromoted) para acompanhar');
        for (const i of out.items) console.log(`  ${i.task} ${i.url || i.branch || ''} — ${i.state}${i.note ? ` (${i.note})` : ''} → ${i.action}`);
        if (out.plan && out.plan.length) console.log(`  sync com --apply faria: ${out.plan.map((p) => p.task).join(', ')}`);
        for (const r of out.results || []) console.log(`  ${r.ok ? green + '✓' : red + '✗'}${reset} ${r.task}: ${r.steps.map((s) => `${s.step}${s.ok === false ? ' ✗' : ''}`).join(' → ')}${r.why ? ` — ${r.why}` : ''}`);
        return;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; return; }
    }

    // OXB-145: what the run needs from someone.
    if (opts.action === 'attention') {
      try {
        const lib = require('../oxe-attention.cjs');
        if (opts.subAction === 'resolve') {
          if (!opts.attentionId) throw new Error('use: oxe-cc runtime attention resolve <id> --by <papel>');
          const out = lib.resolve(opts.dir, opts.attentionId, opts.by);
          oxeOperational.appendEvent(opts.dir, activeSession, { type: 'AttentionResolved', payload: out });
          if (opts.jsonOutput) console.log(JSON.stringify({ oxeRuntimeAttentionSchema: 1, resolved: out }, null, 2));
          else console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${out.id} resolvido por ${out.resolved_by}`);
          return;
        }
        const items = lib.open(opts.dir);
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeAttentionSchema: 1, open: items }, null, 2)); return; }
        if (!items.length) console.log('  nada precisa de alguém agora');
        for (const x of items) console.log(`  ${x.id}: ${x.what} — ${x.why}\n    → ${x.command} (dono: ${x.owner})`);
        return;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; return; }
    }

    // OXB-130: repair proposals (decompose) and their application.
    if (opts.action === 'repair') {
      try {
        const sub = opts.subAction === 'apply' ? 'apply' : 'list';
        if (sub === 'apply' && !opts.task) throw new Error('use: oxe-cc runtime repair apply T7 [--approve]');
        const out = oxeOperational.runtimeRepair(opts.dir, activeSession, { action: sub, task: opts.task, approve: Boolean(opts.approve) });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeRepairSchema: 1, ...out }, null, 2)); return; }
        if (out.applied) { console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${out.applied.task} → ${out.applied.into.map((s) => `${s.id} (${s.alias})`).join(', ')}`); return; }
        if (!out.proposals.length) console.log('  nenhuma proposta de reparo');
        for (const p of out.proposals) console.log(`  ${p.task}: ${p.strategy}${p.applied_at ? ' (aplicada)' : ''} — ${p.subtasks.map((s) => s.alias).join(', ')}${p.requires_approval ? ' · exige --approve' : ''} — ${p.reason}`);
        return;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; return; }
    }

    // OXB-132: the task's context pack.
    if (opts.action === 'context-pack') {
      try {
        if (!opts.task) throw new Error('use: oxe-cc runtime context-pack --task T3 [--stats]');
        const out = oxeOperational.runtimeContextPack(opts.dir, activeSession, { task: opts.task, explain: Boolean(opts.explain) });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeContextPackSchema: 1, ...out }, null, 2)); return; }
        if (out.explain) for (const x of out.explain) console.log(`    [${x.kind}] ${x.type} ${x.what} — ${x.why}`);
        console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${out.file}: ${out.stats.tasks_included.join(', ')} · ${out.stats.pack_chars} de ${out.stats.full_chars} chars (−${Math.round(out.stats.reduction * 100)}%)`);
        return;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; return; }
    }

    if (opts.action === 'handoff' || opts.action === 'context') {
      try {
        if (opts.action === 'handoff') {
          const out = oxeOperational.runtimeHandoff(opts.dir, activeSession, { note: opts.note || null, reason: opts.reason || 'manual' });
          if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeHandoffSchema: 1, ...out }, null, 2)); return; }
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} handoff gravado em ${out.files.md} — uma sessão nova retoma por ele`);
          return;
        }
        const out = oxeOperational.runtimeContextUsage(opts.dir, activeSession, { used: opts.used, limit: opts.limit });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeContextSchema: 1, ...out }, null, 2)); return; }
        const pct = Math.round(out.ratio * 100);
        if (out.level === 'critical') console.log(`  ${c ? red : ''}contexto ${pct}%${c ? reset : ''} — handoff gravado em ${out.handoff.md}; compacte ou abra uma sessão nova e retome por ele`);
        else if (out.level === 'warn') console.log(`  ${c ? yellow : ''}contexto ${pct}%${c ? reset : ''} — termine a tarefa atual e rode oxe-cc runtime handoff antes de começar outra`);
        else console.log(`  contexto ${pct}%`);
        return;
      } catch (err) {
        console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
        return;
      }
    }

    // OXB-110: the open-defects register of the active phase.
    if (opts.action === 'defects') {
      try {
        const out = oxeOperational.runtimeDefects(opts.dir, activeSession, { waive: opts.waive || null, reason: opts.reason, by: opts.by, phase: opts.phase || null });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeDefectsSchema: 1, ...out }, null, 2)); return; }
        const lib = require('../oxe-open-defects.cjs');
        if (opts.waive) console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${opts.waive} dispensado por ${opts.by}`);
        if (!out.open.length) console.log(`  ${c ? green : ''}✓${c ? reset : ''} nenhum defeito aberto (${(out.register.waivers || []).length} dispensado(s))`);
        else { console.log(`  ${c ? yellow : ''}${out.open.length} defeito(s) aberto(s)${c ? reset : ''} — bloqueiam o program close:`); for (const it of out.open) console.log(`    ${lib.describe(it)}`); }
        return;
      } catch (err) {
        console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
        return;
      }
    }

    if (opts.action === 'telemetry') {
      const telemetryLib = require(path.join(__dirname, 'lib', 'oxe-telemetry.cjs'));
      const report = telemetryLib.buildOperationalTelemetry(opts.dir);
      if (opts.otel) {
        console.log(JSON.stringify(telemetryLib.toOtelEnvelope(report), null, 2));
        return;
      }
      if (opts.jsonOutput) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(`  ${c ? green : ''}Telemetria operacional:${c ? reset : ''} runs=${report.totals.runs} · concluídas=${report.totals.tasks_completed} · falhas=${report.totals.tasks_failed} · bloqueadas=${report.totals.tasks_blocked} · reopens=${report.totals.reopens}`);
      console.log(`  ${c ? green : ''}Retries:${c ? reset : ''} total=${report.retries.total} · network_retry=${report.retries.network_retries} · rate_limit_wait=${report.retries.rate_limit_waits} · context_compact=${report.retries.context_compactions}`);
      console.log(`  ${c ? green : ''}Checkpoints:${c ? reset : ''} ok=${report.checkpoints.passed} · falhos=${report.checkpoints.failed}${Object.keys(report.checkpoints.failed_by_kind).length ? ` (${Object.entries(report.checkpoints.failed_by_kind).map(([k, v]) => `${k}=${v}`).join(', ')})` : ''}`);
      console.log(`  ${c ? green : ''}Custo / Tokens:${c ? reset : ''} $${report.totals.cost_usd.toFixed(4)} · in=${report.totals.input_tokens} · out=${report.totals.output_tokens}`);
      if (report.hotspots.length) {
        console.log(`  ${c ? yellow : ''}Hotspots:${c ? reset : ''} ${report.hotspots.slice(0, 5).map((h) => `${h.task}(r=${h.retries},f=${h.failures},cp=${h.checkpoint_failures})`).join(' · ')}`);
      }
      for (const rec of report.recommendations) console.log(`  ${c ? cyan : ''}→${c ? reset : ''} ${rec}`);
      return;
    }

    if (opts.action === 'scorecard') {
      const card = oxeOperational.runtimeScorecard(opts.dir, activeSession, {
        write: Boolean(opts.writeReport),
        releaseReport: opts.releaseReport || null,
        name: opts.name || null,
        since: opts.since || null,
        withCi: Boolean(opts.withCi),
        withRouting: Boolean(opts.withRouting),
      });
      if (opts.jsonOutput) {
        console.log(JSON.stringify(card, null, 2));
      } else {
        const s = card.sample;
        console.log(`  ${c ? dim : ''}Amostra:${c ? reset : ''} ${s.completed_tasks} tarefas concluídas · ${s.change_requests} CRs · ${s.budget_ledgers} orçamento(s) · ${s.events} eventos`);
        for (const m of card.metrics) {
          const mark = m.ok === null ? `${c ? dim : ''}·${c ? reset : ''}` : m.ok ? `${c ? green : ''}✓${c ? reset : ''}` : `${c ? red : ''}✗${c ? reset : ''}`;
          console.log(`  ${mark} ${m.metric}: ${m.value == null ? 'sem dados' : m.value} (meta ${m.target})`);
        }
        if (card.ci_telemetry) {
          const ci = card.ci_telemetry;
          const rate = ci.first_pass_ci_green_rate == null ? 'sem dados' : `${Math.round(ci.first_pass_ci_green_rate * 100)}%`;
          const post = ci.leadtime_breakdown && ci.leadtime_breakdown.post_verify_share_pct != null ? ` · pós-verify ${ci.leadtime_breakdown.post_verify_share_pct}%` : '';
          console.log(`  ${c ? dim : ''}CI (offline):${c ? reset : ''} ${ci.total_ci_runs} run(s) · ${ci.phases_with_ci} fase(s) · first-pass green ${rate} · retrabalho CI ${ci.ci_rework_cycles} ciclo(s)${post}`);
        }
        if (card.model_routing) {
          const cats = Object.entries(card.model_routing.by_category || {}).map(([k, v]) => `${k}→${v.recommended_tier}`).join(', ');
          console.log(`  ${c ? dim : ''}Roteamento (offline):${c ? reset : ''} ${card.model_routing.total_samples} amostra(s)${cats ? ` · ${cats}` : ''}`);
        }
        console.log(card.ok ? `  ${c ? green : ''}✓ scorecard dentro das metas${c ? reset : ''}` : `  ${c ? red : ''}✗ scorecard fora das metas${c ? reset : ''}`);
        if (card.path) console.log(`  ${c ? dim : ''}Relatório:${c ? reset : ''} ${card.path}`);
      }
      if (!card.ok) process.exitCode = 1;
      return;
    }

    // OXB-092: runtime signal --from <HML report>|<issue url>|github:<owner/repo> [--by] [--dry-run] [--any-label]
    if (opts.action === 'signal') {
      try {
        const out = oxeOperational.runtimeSignal(opts.dir, activeSession, { from: opts.fromEventId || opts.from, by: opts.by || null, dryRun: Boolean(opts.dryRun), anyLabel: Boolean(opts.anyLabel), freeze: Boolean(opts.freeze) });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeSignalSchema: 1, ...out }, null, 2)); return; }
        if (out.freeze) { for (const f of out.freeze.frozen) console.log(`  ${green}✓${reset} ${f.finding} → ${f.file} (teste congelado)`); for (const s of out.freeze.skipped) console.log(`  ${yellow}?${reset} ${s}: sem roteiro — não virou teste`); return; }
        for (const e of out.created) console.log(`  ${c ? green : ''}${out.dry_run ? '~' : '✓'}${c ? reset : ''} ${e.cr ? `${e.cr} ` : ''}${e.class} na ${e.phase || '—'} · ${e.criteria.join(', ')} (${e.criteria_source}) · ${e.summary.slice(0, 100)}`);
        for (const d of out.duplicates) console.log(`  ${c ? dim : ''}= ${d} já importado${c ? reset : ''}`);
        for (const x of out.closed_phase) console.log(`  ${c ? yellow : ''}! ${x.id}: ${x.phase} está fechada — não virou CR aqui. Para reabrir: ${x.suggestion}${c ? reset : ''}`);
        for (const t of out.triage) console.log(`  ${c ? yellow : ''}? ${t.id} (${t.phase || '—'}): ${t.reason}${c ? reset : ''}`);
        // OXB-122: imported text with instruction-like content is marked (not dropped) and shown.
        for (const s of out.suspicious) console.log(`  ${c ? red : ''}⚠ ${s.id} suspeito (${s.flags.map((x) => x.id).join(', ')}):${c ? reset : ''} ${s.flags[0].snippet.slice(0, 140)}`);
        if (out.suspicious.length) console.log(`  ${out.suspicious.length} suspeito(s): o texto entra no contexto do executor só como dado delimitado`);
        console.log(`  ${out.dry_run ? 'dry-run: ' : ''}${out.created.length} CR(s)${out.dry_run ? ' seriam criados' : ' criados'} · ${out.duplicates.length} já importados · ${out.closed_phase.length} de fase fechada · ${out.triage.length} para triagem`);
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : 'Falha ao importar sinais.'}${reset}`);
        process.exit(1);
      }
    }

    // OXB-093: runtime deploy --attach <env> --version <v> --ref <tag|url> [--check "<cmd>"]… (never deploys).
    if (opts.action === 'deploy') {
      try {
        if (!opts.attach) throw new Error('use: oxe-cc runtime deploy --attach <env> --version <v> --ref <tag|release url> [--check "<cmd>"]… [--phase Fn] [--by <papel>]');
        const record = oxeOperational.runtimeDeployAttach(opts.dir, activeSession, { env: opts.attach, version: opts.deployVersion, ref: opts.ref || null, checks: opts.deployChecks || [], phase: opts.phase || null, by: opts.by || null });
        if (opts.jsonOutput) { console.log(JSON.stringify({ oxeRuntimeDeploySchema: 1, ...record }, null, 2)); if (!record.ok) process.exitCode = 1; return; }
        console.log(`  ${record.ok ? (c ? green : '') + '✓' : (c ? red : '') + '✗'}${c ? reset : ''} deploy ${record.env} ${record.version} anexado à fase ${record.phase || '—'}${record.ref ? ` · ${record.ref}` : ''}`);
        for (const ch of record.checks) console.log(`    ${ch.ok ? '✓' : '✗'} [${ch.id}] ${ch.command} · exit ${ch.exit} · ${ch.secs}s${ch.excerpt ? `\n      ${ch.excerpt.split('\n').join('\n      ')}` : ''}`);
        if (!record.checks.length) console.log(`  ${c ? dim : ''}Sem --check: só o registro. Um phase_gate kind "deploy" com checks exigidos continua vermelho até eles rodarem.${c ? reset : ''}`);
        if (!record.ok) process.exitCode = 1;
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : 'Falha ao anexar o deploy.'}${reset}`);
        process.exit(1);
      }
    }

    if (opts.action === 'ci' && opts.attach) {
      try {
        const record = oxeOperational.runtimeCiAttach(opts.dir, activeSession, { run: opts.attach, repo: opts.repo || null, head: opts.head || null, phase: opts.phase || null });
        if (opts.jsonOutput) {
          console.log(JSON.stringify(record, null, 2));
          return;
        }
        console.log(`  ${c ? green : ''}✓${c ? reset : ''} CI ${record.run}${record.repo ? ` (${record.repo})` : ''} anexado à fase ${record.phase || '—'}${record.head ? ` · head ${record.head}` : ''}`);
        if (record.warning) console.log(`  ${c ? yellow : ''}!${c ? reset : ''} ${record.warning}`);
        console.log(`  ${c ? dim : ''}Um phase_gate kind "ci" só fica verde quando este run terminar com success.${c ? reset : ''}`);
        if (Array.isArray(record.resolved_changes) && record.resolved_changes.length) console.log(`  ${c ? green : ''}✓${c ? reset : ''} run verde: ${record.resolved_changes.join(', ')} resolvido(s) (CR do gate de CI)`);
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : 'Falha ao anexar o run de CI.'}${reset}`);
        process.exit(1);
      }
    }

    if (opts.action === 'ci') {
      try {
        const report = await oxeOperational.runRuntimeCiChecks(opts.dir, activeSession, {
          runId: opts.runId || undefined,
        });
        if (opts.jsonOutput) {
          console.log(JSON.stringify(report, null, 2));
          if (!report.summary.allPassed) process.exitCode = 1;
          return;
        }
        console.log(`  ${c ? green : ''}Run:${c ? reset : ''} ${report.runId || '—'}`);
        for (const result of report.results) {
          const color = result.status === 'pass'
            ? green
            : result.status === 'skip'
              ? dim
              : red;
          console.log(`  ${c ? color : ''}${result.status.toUpperCase()}${c ? reset : ''} ${result.check} · ${result.message}`);
        }
        console.log(`  ${c ? green : ''}Resumo:${c ? reset : ''} pass=${report.summary.pass} fail=${report.summary.fail} skip=${report.summary.skip} error=${report.summary.error}`);
        if (!report.summary.allPassed) {
          process.exitCode = 1;
        }
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : 'Falha ao executar checks do runtime.'}${reset}`);
        process.exit(1);
      }
    }

    if (opts.action === 'sync') {
      // OXB-060: merge the base into the program branch and reverify the done tasks whose files changed upstream.
      try {
        const out = oxeOperational.runtimeSync(opts.dir, activeSession, { from: opts.fromEventId, fetch: !opts.noFetch, verify: !opts.noReverify });
        if (opts.jsonOutput) console.log(JSON.stringify({ oxeRuntimeSyncSchema: 1, ...out }, null, 2));
        else if (out.up_to_date) console.log(`  ${c ? green : ''}✓${c ? reset : ''} já contém ${out.from} — nada a mergear`);
        else if (out.error) console.log(`  ${red}✗${reset} ${out.error}`);
        else {
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${out.from} mergeado (${out.upstream_files.length} arquivo(s) mudaram na base)${out.fetched.attempted && !out.fetched.ok ? ' — fetch falhou, usada a ref local' : ''}`);
          if (!out.needs_reverify.length) console.log('  Nenhuma tarefa done tocada pela base.');
          else {
            console.log('  Tarefa  Reverify');
            for (const row of out.table) console.log(`  ${row.task.padEnd(7)} ${row.status === 'still_green' ? 'OK ainda verde' : `FAIL agora vermelho — reaberta${row.failed_segment ? ` (segmento [${row.failed_segment.index}/${row.failed_segment.total}]: ${row.failed_segment.command})` : ''}`}`);
            const unverified = out.needs_reverify.filter((id) => !out.table.some((r) => r.task === id));
            if (unverified.length) console.log(`  needs_reverify (sem verify rodado): ${unverified.join(', ')}`);
          }
        }
        if (out.error || out.reopened.length) process.exitCode = 1;
      } catch (err) {
        console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
      }
      return;
    }

    if (opts.action === 'pre-push') {
      const ic = require('../oxe-integration-checks.cjs');
      let stdinText = '';
      if (!process.stdin.isTTY) {
        try { stdinText = fs.readFileSync(0, 'utf8'); } catch { stdinText = ''; }
      }
      const out = ic.checkPrePush(opts.dir, stdinText, { baseRef: opts.baseBranch || null });
      // oxespace 30/11: a push onto a PR already in the train's queue invalidates its pr:ready — refused unless
      // OXE_ALLOW_QUEUED_PUSH=1 with a reason (recorded); gh missing/offline never blocks
      let queuedPush = null;
      try { queuedPush = require('../oxe-queued-push.cjs').checkQueuedPush(opts.dir, stdinText); } catch { queuedPush = null; }
      if (queuedPush) {
        out.queued_push = queuedPush;
        if (!queuedPush.ok) {
          out.ok = false;
          out.message = [out.message, queuedPush.message].filter(Boolean).join('\n');
        }
      }
      // OXB-C21 #6: prioritize active quick on this worktree over an older session in the pre-push context/banner
      let activeQuick = null;
      try { activeQuick = require('../oxe-quick.cjs').activeOnWorktree(opts.dir); } catch { activeQuick = null; }
      const ctxTag = activeQuick && activeQuick.quick
        ? `quick ${activeQuick.quick.id}${activeQuick.quick.key ? ` (${activeQuick.quick.key})` : ''}`
        : (activeSession ? `sessão ${activeSession}` : null);
      if (opts.jsonOutput) {
        console.log(JSON.stringify({ oxeRuntimePrePushSchema: 1, context: ctxTag, quick: activeQuick ? activeQuick.quick.id : null, ...out }, null, 2));
      } else if (!out.ok) {
        console.error(`  ${red}✗${reset} pre-push bloqueado${ctxTag ? ` [${ctxTag}]` : ''}: ${out.message}`);
      } else {
        console.log(`  ${c ? green : ''}✓${c ? reset : ''} pre-push${ctxTag ? ` [${ctxTag}]` : ''}: nenhum diretório estacionado em tests/acceptance/parked-* rastreado pelo Git`);
      }
      if (!opts.jsonOutput && out.queued_push && out.queued_push.allowed_by_override) {
        for (const a of out.queued_push.allowed_by_override) console.error(`  ${c ? yellow : ''}AVISO${c ? reset : ''} push em PR #${a.pr} na fila (${a.label}) autorizado: ${a.reason}${a.file ? ` (registrado em ${a.file})` : ''} — depois do CI verde: oxe-cc ship requeue ${a.pr} --apply`);
      }
      if (!out.ok) process.exitCode = 1;
      return;
    }

    if (opts.action === 'promote' && (opts.task || opts.tasks || opts.resumeDecision === 'continue')) {
      try {
        const out = oxeOperational.runtimePromote(opts.dir, activeSession, {
          task: opts.task,
          tasks: opts.tasks || null,
          base: opts.baseBranch || null,
          branch: opts.branch,
          remote: opts.remote || 'origin',
          openPr: Boolean(opts.openPr),
          prReady: !opts.noPrReady,
          inPlace: Boolean(opts.inPlace),
          holdDeps: Boolean(opts.holdDeps),
          strict: Boolean(opts.strict),
          previewCi: Boolean(opts.previewCi),
          testsOnly: Boolean(opts.testsOnly),
          quicks: !opts.noQuicks,
          dryRun: Boolean(opts.dryRun),
          resolve: opts.resolve || null,
          keepOnConflict: Boolean(opts.keepOnConflict),
          continue: opts.resumeDecision === 'continue',
          verifyTimeoutMs: opts.verifyTimeoutMs || undefined,
        });
        if (opts.jsonOutput) console.log(JSON.stringify({ oxeRuntimePromoteSchema: 1, ...out }, null, 2));
        else if (out.dry_run) {
          console.log(`  ${c ? yellow : ''}(simulação)${c ? reset : ''} ${out.task} → branch ${out.branch} a partir de ${out.base} @ ${String(out.base_sha || '').slice(0, 10)} (${out.tests_only ? 'tests-only: só testes congelados' : `${out.commits.length} commit(s) em cherry-pick -x${out.quick_commits && out.quick_commits.length ? `, incl. ${out.quick_commits.length} quick(s)` : ''}`})`);
          if (out.stacked_on) console.log(`  empilhada sobre ${out.stacked_on.task} (${out.stacked_on.pr || out.stacked_on.branch})`);
          for (const cd of out.commit_details || []) console.log(`    - ${String(cd.sha).slice(0, 10)} ${cd.subject}${cd.is_quick ? ' [quick]' : ''}`);
          if (out.frozen_tests && out.frozen_tests.length) console.log(`  testes congelados (do tip): ${out.frozen_tests.join(', ')}`);
          if (out.ci_risk_suites && out.ci_risk_suites.length) {
            console.log(`  specs a vigiar (G45 / riscos de CI na base, ${out.ci_risk_suites.length}):`);
            for (const s of out.ci_risk_suites) {
              console.log(`    - ${s.suite} (${s.kind}${s.covers && s.covers.length ? ` — cobre ${s.covers.join(', ')}` : ''})`);
            }
          }
          if (out.preview_ci_commands && out.preview_ci_commands.length) {
            console.log('  comandos preview-ci:');
            for (const cmd of out.preview_ci_commands) console.log(`    ${cmd}`);
          }
          for (const w of out.warnings || []) console.log(`  ${c ? yellow : ''}AVISO${c ? reset : ''} ${w}`);
        } else if (out.conflict) console.log(`  ${red}✗${reset} ${out.error}`);
        else {
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${out.task} → branch ${out.branch} a partir de ${out.base} @ ${String(out.base_sha || '').slice(0, 10)} (${out.tests_only ? 'tests-only: só testes congelados' : `${out.commits.length} commit(s), cherry-pick -x${out.quick_commits && out.quick_commits.length ? `, incl. ${out.quick_commits.length} quick(s)` : ''}`})`);
          if (out.swept && out.swept.length) console.log(`  limpas ${out.swept.length} worktree(s) de promote interrompido: ${out.swept.join(', ')}`);
          if (out.replaced_remote) console.log(`  branch ${out.branch} (do promote, sem PR) refeita: force-push com lease sobre ${String(out.replaced_remote).slice(0, 8)}`);
          if (out.stacked_on) console.log(`  empilhada sobre ${out.stacked_on.task} (${out.stacked_on.pr || out.stacked_on.branch}, ainda não mergeada) — o PR vai contra ${String(out.base).replace(/^[^/]+\//, '')} e traz os commits dela até o merge`);
          for (const w of out.warnings || []) console.log(`  ${c ? yellow : ""}AVISO${c ? reset : ""} ${w}`);
          if (out.ci_risk_suites && out.ci_risk_suites.length) {
            console.log(`  specs a vigiar (G45 / riscos de CI na base, ${out.ci_risk_suites.length}):`);
            for (const s of out.ci_risk_suites) {
              console.log(`    - ${s.suite} (${s.kind}${s.covers && s.covers.length ? ` — cobre ${s.covers.join(', ')}` : ''})`);
            }
          }
          if (out.preview_ci) console.log(`  preview-ci: ${out.preview_ci.ok ? 'OK verde' : 'FAIL vermelho'} (${out.preview_ci.suites.length} suíte(s))`);
          if (out.pr_ready) console.log(`  pr:ready: ${out.pr_ready.ok ? 'OK verde' : 'FAIL vermelho'}${out.pr_ready.ok ? '' : `
${out.pr_ready.tail}`}`);
          console.log(`  Corpo do PR: ${out.body_file}`);
          if (out.pr) console.log(`  PR: ${out.pr}`);
          else if (out.error) console.log(`  ${red}✗${reset} ${out.error}`);
          if (!out.pr) { console.log('  Para abrir o PR:'); for (const cmd of out.commands) console.log(`    ${cmd}`); }
        }
        if (out.error || (out.pr_ready && !out.pr_ready.ok)) process.exitCode = 1;
      } catch (err) {
        console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
      }
      return;
    }

    if (opts.action === 'promote') {
      try {
        const promoted = await oxeOperational.runRuntimePromotion(opts.dir, activeSession, {
          runId: opts.runId || undefined,
          targetKind: opts.targetKind || 'pr_draft',
          remote: opts.remote || 'origin',
          baseBranch: opts.baseBranch || 'main',
          minimumCoverage: opts.minimumCoverage == null ? 100 : opts.minimumCoverage,
        });
        if (opts.jsonOutput) {
          console.log(JSON.stringify(promoted, null, 2));
          return;
        }
        console.log(`  ${c ? green : ''}Run:${c ? reset : ''} ${promoted.run.run_id}`);
        console.log(`  ${c ? green : ''}Commit:${c ? reset : ''} ${promoted.commitRecord.commit_sha || '—'} · ${promoted.commitRecord.status}`);
        console.log(`  ${c ? green : ''}Promotion:${c ? reset : ''} ${promoted.promotion.target_kind} · ${promoted.promotion.status}`);
        if (promoted.promotion.pr_url) {
          console.log(`  ${c ? green : ''}PR:${c ? reset : ''} ${promoted.promotion.pr_url}`);
        }
        if (Array.isArray(promoted.promotion.reasons) && promoted.promotion.reasons.length) {
          for (const reason of promoted.promotion.reasons) {
            console.log(`  ${yellow}BLOCKER${reset} ${reason}`);
          }
        }
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : 'Falha ao promover a run.'}${reset}`);
        process.exit(1);
      }
    }

    if (opts.action === 'recover') {
      try {
        const recovered = oxeOperational.recoverRuntimeState(opts.dir, activeSession, {
          runId: opts.runId || undefined,
        });
        if (opts.jsonOutput) {
          console.log(JSON.stringify(recovered, null, 2));
          return;
        }
        console.log(`  ${c ? green : ''}✓${c ? reset : ''} Runtime recover concluído.`);
        console.log(`  ${c ? green : ''}Run:${c ? reset : ''} ${recovered.run.run_id}`);
        console.log(`  ${c ? green : ''}Estado:${c ? reset : ''} ${recovered.run.status}`);
        console.log(`  ${c ? green : ''}Journal:${c ? reset : ''} ${recovered.journal.scheduler_state}`);
        console.log(`  ${c ? green : ''}Órfãos:${c ? reset : ''} ${(recovered.recoverySummary.orphan_work_items || []).join(', ') || '—'}`);
        return;
      } catch (err) {
        console.error(`${red}${err && err.message ? err.message : 'Falha ao executar recover.'}${reset}`);
        process.exit(1);
      }
    }

    if (opts.action === 'agents') {
      const sub = opts.subAction || 'status';
      if (sub !== 'status') {
        console.error(`${red}Subcomando runtime agents desconhecido: ${sub}${reset}`);
        process.exit(1);
      }
      const current = oxeOperational.readRunState(opts.dir, activeSession);
      const runId = opts.runId || (current && current.run_id) || '';
      const multiAgent = oxeOperational.readRuntimeMultiAgentStatus
        ? oxeOperational.readRuntimeMultiAgentStatus(opts.dir, activeSession, { runId: runId || null })
        : null;
      if (opts.jsonOutput) {
        console.log(JSON.stringify(multiAgent, null, 2));
        return;
      }
      if (!multiAgent) {
        console.log(`  ${yellow}Multi-agent indisponível para o escopo atual.${reset}`);
        return;
      }
      console.log(`  ${c ? green : ''}Run:${c ? reset : ''} ${multiAgent.runId || '—'}`);
      console.log(`  ${c ? green : ''}Modo:${c ? reset : ''} ${multiAgent.enabled ? (multiAgent.mode || 'active') : 'disabled'}`);
      console.log(`  ${c ? green : ''}Isolamento:${c ? reset : ''} ${multiAgent.workspaceIsolationEnforced ? 'enforced' : 'shared/disabled'}`);
      console.log(`  ${c ? green : ''}Agentes:${c ? reset : ''} ${Array.isArray(multiAgent.agents) ? multiAgent.agents.length : 0} · ownership=${Array.isArray(multiAgent.ownership) ? multiAgent.ownership.length : 0} · handoffs=${Array.isArray(multiAgent.handoffs) ? multiAgent.handoffs.length : 0}`);
      console.log(`  ${c ? green : ''}Merge:${c ? reset : ''} ${multiAgent.mergeReadiness || 'n/a'} · blockers=${Array.isArray(multiAgent.mergeBlockers) ? multiAgent.mergeBlockers.length : 0} · arbitration=${multiAgent.arbitrationRequired ? 'required' : 'no'}`);
      if (multiAgent.nextAction) console.log(`  ${c ? cyan : ''}Próxima ação:${c ? reset : ''} ${multiAgent.nextAction}`);
      return;
    }

    if (opts.action === 'start-task') {
      try {
        const started = oxeOperational.runtimeStartTask(opts.dir, activeSession, {
          task: opts.task,
          by: opts.by || opts.actor || undefined,
        });
        if (opts.jsonOutput) {
          console.log(JSON.stringify({ oxeRuntimeStartTaskSchema: 1, ...started }, null, 2));
        } else {
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${started.task} marcada como in_progress (executor=${started.executor}${started.base_sha ? `, base=${started.base_sha.slice(0, 10)}` : ''})`);
        }
        return;
      } catch (err) {
        if (opts.jsonOutput) console.log(JSON.stringify({ oxeRuntimeStartTaskSchema: 1, ok: false, error: err && err.message ? err.message : String(err) }, null, 2));
        else console.error(`${red}${err && err.message ? err.message : 'Falha em start-task.'}${reset}`);
        process.exit(1);
      }
    }

    if (opts.action === 'resume') {
      try {
        const resumed = oxeOperational.runtimeResume(opts.dir, activeSession, {
          decision: opts.resumeDecision || opts.decision || null,
          wave: opts.wave,
          task: opts.task || null,
          mode: opts.mode || null,
          reason: opts.reason || '',
        });
        if (resumed && resumed.dirty_resume) {
          if (opts.jsonOutput) {
            console.log(JSON.stringify({ oxeRuntimeResumeSchema: 1, ...resumed }, null, 2));
            if (resumed.needs_decision) process.exit(1);
            return;
          }
          if (resumed.needs_decision) {
            console.log(`  ${c ? yellow : ''}⚠ Tarefa em andamento com árvore suja:${c ? reset : ''} ${resumed.task}${resumed.title ? ` — ${resumed.title}` : ''}${resumed.executor ? ` · executor=${resumed.executor}` : ''}${resumed.base_sha ? ` · base=${String(resumed.base_sha).slice(0, 10)}` : ''}`);
            if (resumed.invalid_files.length) {
              console.log(`  ${c ? red : ''}✗ Validação JSON/TS (${resumed.invalid_files.length} inválido(s)):${c ? reset : ''}`);
              for (const inv of resumed.invalid_files) {
                console.log(`    - ${inv.path} [${inv.kind}]: ${inv.error}`);
              }
            } else {
              console.log(`  ${c ? green : ''}✓ Validação JSON/TS:${c ? reset : ''} todos os arquivos tocados são sintaticamente válidos`);
            }
            console.log(`  ${c ? cyan : ''}Diff em ${resumed.task}.files (${resumed.in_scope.length}):${c ? reset : ''}`);
            if (!resumed.in_scope.length) console.log('    (nenhum)');
            for (const f of resumed.in_scope) console.log(`    - ${f.path} [${f.summary}]`);
            console.log(`  ${c ? yellow : ''}Diff fora de escopo (${resumed.out_of_scope.length}):${c ? reset : ''}`);
            if (!resumed.out_of_scope.length) console.log('    (nenhum)');
            for (const f of resumed.out_of_scope) console.log(`    - ${f.path} [${f.summary}]`);
            console.log(`  ${c ? cyan : ''}Escolha como retomar:${c ? reset : ''}`);
            console.log(`    • ${c ? green : ''}oxe-cc runtime resume --continue${c ? reset : ''}    (manter os arquivos parciais de ${resumed.task})`);
            console.log(`    • ${c ? yellow : ''}oxe-cc runtime resume --reset-task${c ? reset : ''}  (descartar só os arquivos de ${resumed.task}; preserva fora de escopo)`);
            process.exit(1);
          }
          if (resumed.decision === 'continue') {
            console.log(`  ${c ? green : ''}✓${c ? reset : ''} Retomada de ${resumed.task} (continue): ${resumed.kept.length} arquivo(s) mantido(s).`);
          } else {
            console.log(`  ${c ? green : ''}✓${c ? reset : ''} Reset de ${resumed.task} (reset-task): ${resumed.discarded.length} arquivo(s) de ${resumed.task} descartado(s), ${resumed.kept_out_of_scope.length} fora de escopo preservado(s).`);
          }
          return;
        }
        if (opts.jsonOutput) {
          console.log(JSON.stringify(resumed, null, 2));
          return;
        }
        const next = resumed && resumed.run_id ? resumed : (resumed && resumed.run ? resumed.run : resumed);
        if (next && next.run_id) {
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} Runtime atualizado.`);
          console.log(`  ${c ? green : ''}Run:${c ? reset : ''} ${next.run_id}`);
          console.log(`  ${c ? green : ''}Estado:${c ? reset : ''} ${next.status}`);
          console.log(`  ${c ? green : ''}Cursor:${c ? reset : ''} onda=${next.cursor && next.cursor.wave != null ? next.cursor.wave : '—'} tarefa=${next.cursor && next.cursor.task ? next.cursor.task : '—'} modo=${next.cursor && next.cursor.mode ? next.cursor.mode : '—'}`);
          console.log(`  ${c ? green : ''}Trace:${c ? reset : ''} ${p.events}`);
        } else {
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} Nenhuma tarefa suja pendente.`);
        }
        return;
      } catch (err) {
        if (opts.jsonOutput) console.log(JSON.stringify({ oxeRuntimeResumeSchema: 1, ok: false, error: err && err.message ? err.message : String(err) }, null, 2));
        else console.error(`${red}${err && err.message ? err.message : 'Falha ao executar resume.'}${reset}`);
        process.exit(1);
      }
    }

    try {
      const next = oxeOperational.applyRuntimeAction(opts.dir, activeSession, {
        action: opts.action,
        wave: opts.wave,
        task: opts.task || null,
        mode: opts.mode || null,
        reason: opts.reason || '',
      });
      console.log(`  ${c ? green : ''}✓${c ? reset : ''} Runtime atualizado.`);
      console.log(`  ${c ? green : ''}Run:${c ? reset : ''} ${next.run_id}`);
      console.log(`  ${c ? green : ''}Estado:${c ? reset : ''} ${next.status}`);
      console.log(`  ${c ? green : ''}Cursor:${c ? reset : ''} onda=${next.cursor && next.cursor.wave != null ? next.cursor.wave : '—'} tarefa=${next.cursor && next.cursor.task ? next.cursor.task : '—'} modo=${next.cursor && next.cursor.mode ? next.cursor.mode : '—'}`);
      console.log(`  ${c ? green : ''}Trace:${c ? reset : ''} ${p.events}`);
      // whether the execute in progress will see the pause (OxeSpace 14/11: an older one ran T4 after the pause)
      if (opts.action === 'pause') {
        try {
          const ar = require('../oxe-autoresume.cjs');
          const insp = ar.inspect(ar.leasePath(p.executionRoot));
          if (insp.state === 'running' && insp.lease.reads_pause) console.log(`  O execute em curso (pid ${insp.lease.pid}) termina a tarefa atual e para antes da próxima.`);
          else if (insp.state === 'running') console.log(`  ${yellow}!${reset} o execute em curso (pid ${insp.lease.pid}) é de uma versão que não lê a pausa: pare-o (Ctrl+C) depois da tarefa atual.`);
          else console.log(`  ${dim}nenhum execute com lease rodando aqui; um execute iniciado antes da 1.21.2 (0e61c44) não lê a pausa: se houver um, pare-o.${reset}`);
        } catch { /* auxiliar */ }
      }
    } catch (err) {
      console.error(`${red}${err && err.message ? err.message : 'Falha ao atualizar runtime.'}${reset}`);
      process.exit(1);
    }
  }

  return {
    runRuntime,
  };
}

module.exports = { createRuntimeCommand };
