'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const operational = require('./oxe-operational.cjs');
const azure = require('./oxe-azure.cjs');
const rationality = require('./oxe-rationality.cjs');

/** @type {string[]} */
const ALLOWED_CONFIG_KEYS = [
  'discuss_before_plan',
  'after_verify_suggest_pr',
  'after_verify_draft_commit',
  'after_verify_suggest_uat',
  'default_verify_command',
  // file-size cap (oxe-file-size-guard.cjs): `file_size` (object, number or false) and the checkpoint switch
  'file_size',
  'verify_file_size',
  'scan_max_age_days',
  'compact_max_age_days',
  'lessons_max_age_days',
  'scan_focus_globs',
  'scan_ignore_globs',
  'spec_required_sections',
  'plan_max_tasks_per_wave',
  'profile',
  'preset',
  'presets',
  'verification_depth',
  'plan_confidence_threshold',
  'plan_ceremony',
  'security_in_verify',
  'adversarial_verify',
  'install',
  'plugins',
  'workstreams',
  'milestones',
  'scale_adaptive',
  'permissions',
  'azure',
  'runtime',
  // 1.19–1.21: aceite congelado, gatekeeper, gates do projeto, regras do repo, checkpoints e ambiente.
  'acceptance_tests_required',
  'policy_rules',
  'checkpoint_commits',
  'phase_gates',
  'phase_gates_runner',
  // 1.21.1
  'external_dependency_check',
  'env_scrub',
  'env_allow',
  // 1.23.0 (OXB-G02, G06, G08, G09, G14, G16, G17)
  'envSanitize',
  'stripEnvPrefixes',
  'preflight',
  'sync',
  'release',
  'isolate_failed_attempts',
  'repo_rules',
  'commit_convention',
  'project_env_check',
  // 1.21.2: chaves que o runtime já lia e o doctor chamava de desconhecidas (tests/oxe-1212-config-keys.test.cjs
  // varre o código e falha quando uma chave lida falta aqui).
  'oxe_config_version',
  'oxe_stale_days',
  'execute',
  'executor',
  'program',
  'models',
  'review',
  'close',
  'context',
  'lint',
  'signal',
  'guards',
  'nfr',
  'api_surface',
  'design_drift',
  'plan_read',
  'plan_lint_preflight',
  'stub_check',
  'verify_timeout_ms',
  'task_gates',
  'task_suite_command',
  'suite_rules',
  'gate_plugins',
  'checkpoint_check',
  'checkpoint_check_timeout_ms',
  'checkpoint_related_tests',
  'checkpoint_dom_hooks',
  'generated_files',
  'checkpoint_integration_checks',
  'parked_tests',
  'parked_acceptance_check',
  'integration_checks',
  'coupled_scope',
  'builtin_coupled_scope',
  'ui_evidence',
  'ui_verify',
  'parallel',
  'worktree',
  'deps',
  'deps_strategy',
  'deps_link_from',
  'deps_protected',
  'deps_optional_ignore',
  'native_check',
  'native_check_timeout_ms',
  'post_install',
  'sync_deps',
  // ADRs projetados do registro de decisões (docs/adr por padrão; false desliga).
  'adr',
  // PRD acima da SPEC, RFC antes do plano, publicação em docs/ e ALM (Jira / Azure DevOps).
  'prd',
  'rfc',
  'docs_publish',
  'alm',
  // G11: the origin gate (commit-msg hook, ship check-origin)
  'origin',
  'delivery',
  'verify',
  // G8: ship.train_labels (the merge train's labels shown by ship status --repo)
  'ship',
  // dry_verify.timeout_ms (plan lint --dry-verify, per command)
  'dry_verify',
  // G24: autoresume.enabled / min_free_mb / wait_memory_minutes / max_restarts / window_hours
  'autoresume',
  // report failure-cost: failure_cost.fixes (cause → the OXB/commit that fixed it)
  'failure_cost',
  // 1.23.0: agents.auto_lease (OXB-230-04) & reevaluate.block_on_drift (OXB-230-05)
  'agents',
  'reevaluate',
];

/**
 * Profiles de execução OXE que controlam rigor do workflow.
 * Expansão de keys: profile 'strict' liga discuss_before_plan, verification_depth thorough, etc.
 */
const EXECUTION_PROFILES = ['strict', 'balanced', 'fast', 'legacy', 'lean'];
/** lean: how much the plan must carry by hand. `full` (default) or `lean` (PLAN.json + frozen tests; the rest is generated). */
const PLAN_CEREMONIES = ['full', 'lean'];

/**
 * Profundidade de verificação.
 */
const VERIFICATION_DEPTHS = ['standard', 'thorough', 'quick'];

/** Perfis de integração lidos de `.oxe/config.json` → `install.profile` (CLI explícita prevalece). */
const INSTALL_PROFILES = ['recommended', 'cursor', 'copilot', 'core', 'cli', 'all_agents'];

/** Layout do repositório: `nested` = só `.oxe/`; `classic` = `oxe/` na raiz + `.oxe/`. */
/** OXB-230-23: `core` = assets estáticos do install em `.oxe/core/` (raiz `.oxe/` só com o estado do projeto). */
const INSTALL_REPO_LAYOUTS = ['nested', 'classic', 'core', 'package'];

/** @type {string[]} */
const INSTALL_OBJECT_KEYS = ['profile', 'repo_layout', 'ide_scope', 'vscode', 'include_commands_dir', 'include_agents_md'];

const EXPECTED_CODEBASE_MAPS = [
  'OVERVIEW.md',
  'STACK.md',
  'STRUCTURE.md',
  'TESTING.md',
  'INTEGRATIONS.md',
  'CONVENTIONS.md',
  'CONCERNS.md',
];

const MIN_EXECUTABLE_PLAN_CONFIDENCE = 90;

/**
 * @param {unknown} value
 * @returns {number}
 */
function normalizePlanConfidenceThreshold(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return MIN_EXECUTABLE_PLAN_CONFIDENCE;
  return Math.max(MIN_EXECUTABLE_PLAN_CONFIDENCE, parsed);
}

/**
 * @param {number | null | undefined} confidence
 * @param {number} threshold
 * @returns {boolean}
 */
function isExecutablePlanConfidence(confidence, threshold) {
  return Number.isFinite(confidence) && Number(confidence) > normalizePlanConfidenceThreshold(threshold);
}

/**
 * O gate racional só deve bloquear antes da primeira mutação real.
 * Depois que a execução entrou em curso ou já foi verificada, os packs
 * continuam úteis para diagnóstico, mas não podem reescrever o próximo passo.
 *
 * @param {string | null} phase
 * @returns {boolean}
 */
function shouldEnforceExecutionRationalityGate(phase) {
  const low = String(phase || '').trim().toLowerCase();
  return !new Set([
    'executing',
    'verifying',
    'verify_complete',
    'verify_failed',
    'retro_complete',
  ]).has(low);
}

/**
 * @param {{
 *   hasSection: boolean,
 *   bestPlan: string | null,
 *   confidence: number | null,
 *   warnings: string[],
 * }} info
 * @param {number} threshold
 * @returns {boolean}
 */
function hasExecutablePlanSelfEvaluation(info, threshold, lean = false) {
  // lean: the self-evaluation is optional. Absent, the plan is executable (plan lint is the gate); present, it counts.
  if (lean && info && !info.hasSection) return true;
  return Boolean(
    info
    && info.hasSection
    && info.bestPlan === 'sim'
    && !info.warnings.length
    && isExecutablePlanConfidence(info.confidence, threshold)
  );
}

/**
 * @param {string} targetProject
 */
/**
 * Expande um profile de execução nas suas keys individuais.
 * Keys explícitas no config prevalecem sobre o profile.
 * @param {string} profile
 * @returns {Record<string, unknown>}
 */
/**
 * lean: `plan_ceremony: "lean"` (or `profile: "lean"` without the explicit key). Given a config that does not carry
 * the keys (callers pass subsets), the project's merged config answers.
 * @param {string|null} target
 * @param {Record<string, unknown>|null|undefined} cfg
 * @returns {boolean}
 */
function isLeanCeremony(target, cfg) {
  const read = (c) => (c && typeof c === 'object' ? (c.plan_ceremony != null ? c.plan_ceremony === 'lean' : c.profile === 'lean' ? true : null) : null);
  const direct = read(cfg);
  if (direct != null) return direct;
  if (!target) return false;
  try { return read(loadOxeConfigMerged(target).config) === true; } catch { return false; }
}

function expandExecutionProfile(profile) {
  const profiles = {
    strict: {
      discuss_before_plan: true,
      verification_depth: 'thorough',
      after_verify_suggest_uat: true,
      after_verify_suggest_pr: true,
      after_verify_draft_commit: true,
      scan_max_age_days: 14,
      compact_max_age_days: 30,
    },
    balanced: {
      discuss_before_plan: false,
      verification_depth: 'standard',
      after_verify_suggest_uat: false,
      after_verify_suggest_pr: true,
      after_verify_draft_commit: true,
      scan_max_age_days: 0,
      compact_max_age_days: 0,
    },
    fast: {
      discuss_before_plan: false,
      verification_depth: 'quick',
      after_verify_suggest_uat: false,
      after_verify_suggest_pr: false,
      after_verify_draft_commit: true,
      scan_max_age_days: 0,
      compact_max_age_days: 0,
    },
    legacy: {
      discuss_before_plan: true,
      verification_depth: 'thorough',
      after_verify_suggest_uat: true,
      after_verify_suggest_pr: false,
      after_verify_draft_commit: false,
      scan_max_age_days: 0,
      compact_max_age_days: 0,
    },
    // lean (bench Restitui): the gates that gave the quality stay — frozen acceptance tests, tamper check, phase
    // gates, sign-off — and what the CLI can generate or check is no longer written or walked by hand.
    lean: {
      discuss_before_plan: false,
      verification_depth: 'standard',
      after_verify_suggest_uat: false,
      after_verify_suggest_pr: false,
      after_verify_draft_commit: false,
      scan_max_age_days: 0,
      compact_max_age_days: 0,
      plan_ceremony: 'lean',
    },
  };
  return profiles[profile] || {};
}

/**
 * Lê um JSON config de um caminho; retorna null se não existir ou falhar.
 * @param {string} filePath
 * @returns {Record<string, unknown> | null}
 */
function _readJsonConfig(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    return j;
  } catch {
    return null;
  }
}

/**
 * Carrega e mescla config em 3 níveis: system < user < project (project tem maior prioridade).
 * Retorna { config, path, parseError, sources }.
 * @param {string} targetProject
 */
function loadOxeConfigMerged(targetProject) {
  const defaults = {
    discuss_before_plan: false,
    after_verify_suggest_pr: true,
    after_verify_draft_commit: true,
    after_verify_suggest_uat: false,
    verification_depth: 'standard',
    plan_confidence_threshold: 90,
    default_verify_command: '',
    scan_max_age_days: 0,
    compact_max_age_days: 0,
    scan_focus_globs: [],
    scan_ignore_globs: [],
    spec_required_sections: [],
    plan_max_tasks_per_wave: 0,
    lessons_max_age_days: 0,
    install: {},
    azure: {
      enabled: false,
      default_resource_group: '',
      preferred_locations: [],
      inventory_max_age_hours: 24,
      resource_graph_auto_install: true,
      vpn_required: false,
    },
    runtime: {
      quotas: {
        max_work_items_per_run: null,
        max_mutations_per_run: null,
        max_retries_per_run: null,
      },
    },
  };

  const sources = { system: null, user: null, project: null };

  // Nível system: OXE_SYSTEM_CONFIG env var → fallback OS-specific
  const systemPath = process.env.OXE_SYSTEM_CONFIG
    || (process.platform === 'win32'
      ? path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'oxe', 'config.json')
      : '/etc/oxe/config.json');
  const systemCfg = _readJsonConfig(systemPath);
  if (systemCfg) sources.system = systemPath;

  // Nível user: ~/.oxe/config.json
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const userPath = home ? path.join(home, '.oxe', 'config.json') : null;
  const userCfg = userPath ? _readJsonConfig(userPath) : null;
  if (userCfg) sources.user = userPath;

  // Nível project: .oxe/config.json (comportamento existente)
  const projectPath = path.join(targetProject, '.oxe', 'config.json');
  let projectCfg = null;
  let projectParseError = null;
  if (fs.existsSync(projectPath)) {
    try {
      const raw = fs.readFileSync(projectPath, 'utf8');
      const j = JSON.parse(raw);
      if (!j || typeof j !== 'object' || Array.isArray(j)) {
        projectParseError = 'não é um objeto';
      } else {
        projectCfg = j;
      }
    } catch (e) {
      projectParseError = String(e.message || e);
    }
  }
  if (projectCfg) sources.project = projectPath;

  // Merge: system < user < project (project vence)
  const merged = { ...defaults };
  for (const layer of [systemCfg, userCfg, projectCfg]) {
    if (!layer) continue;
    // Expandir profile se presente nesta camada
    if (typeof layer.profile === 'string') {
      Object.assign(merged, expandExecutionProfile(layer.profile));
    }
    const layerFlat = { ...layer };
    // Azure: merge aninhado para não sobrescrever campos não especificados
    if (layer.azure && typeof layer.azure === 'object' && !Array.isArray(layer.azure)) {
      merged.azure = { .../** @type {any} */ (merged.azure), ...layer.azure };
      delete layerFlat.azure;
    }
    // Install: merge aninhado para não sobrescrever campos não especificados
    if (layer.install && typeof layer.install === 'object' && !Array.isArray(layer.install)) {
      merged.install = { .../** @type {any} */ (merged.install || {}), ...layer.install };
      delete layerFlat.install;
    }
    Object.assign(merged, layerFlat);
  }

  const primaryPath = sources.project || sources.user || sources.system || null;
  return { config: merged, path: primaryPath, parseError: projectParseError, sources };
}

/**
 * @param {Record<string, unknown>} cfg
 * @returns {{ unknownKeys: string[], typeErrors: string[] }}
 */
function validateConfigShape(cfg) {
  const unknownKeys = Object.keys(cfg).filter((k) => !ALLOWED_CONFIG_KEYS.includes(k));
  const typeErrors = [];
  // OXB-C18 (#6): validate execute.* and executor.* subkeys and flag ambiguous duplicate max_context_chars
  const EXECUTE_OBJECT_KEYS = [
    'ask_orchestrator', 'no_progress_turns', 'slow_turn_ms', 'max_context_chars', 'max_context_action',
    'interrupt_on', 'repair', 'turns', 'defer_failed', 'policy_auto_retry', 'dispatch', 'failure_classes', 'all_segments',
    'supervise', 'budget', 'max_turns', 'max_run_ms', 'verify_timeout_ms', 'llm_timeout_ms',
    'model', 'provider', 'adapter', 'base_url', 'api_key_env', 'in_place', 'parallel_mutating',
    'promote_each', 'checkpoint_commits',
  ];
  const EXECUTOR_OBJECT_KEYS = [
    'provider', 'adapter', 'model', 'base_url', 'api_key_env', 'max_turns', 'max_run_ms',
    'verify_timeout_ms', 'llm_timeout_ms', 'max_context_chars', 'max_context_action',
    'scratch_ignore', 'turns', 'no_progress_turns', 'slow_turn_ms', 'ask_orchestrator',
    'timeout_ms', 'stream', 'temperature', 'reasoning_effort', 'mode', 'command', 'args', 'env', 'binary', 'bin',
  ];
  if (cfg.execute != null) {
    if (typeof cfg.execute !== 'object' || Array.isArray(cfg.execute)) {
      typeErrors.push('execute deve ser um objeto');
    } else {
      for (const k of Object.keys(cfg.execute)) {
        if (!EXECUTE_OBJECT_KEYS.includes(k)) unknownKeys.push(`execute.${k}`);
      }
    }
  }
  if (cfg.executor != null) {
    if (typeof cfg.executor !== 'object' || Array.isArray(cfg.executor)) {
      typeErrors.push('executor deve ser um objeto');
    } else {
      for (const k of Object.keys(cfg.executor)) {
        if (!EXECUTOR_OBJECT_KEYS.includes(k)) unknownKeys.push(`executor.${k}`);
      }
    }
  }
  if (
    cfg.execute && typeof cfg.execute === 'object' && !Array.isArray(cfg.execute)
    && cfg.executor && typeof cfg.executor === 'object' && !Array.isArray(cfg.executor)
    && cfg.execute.max_context_chars != null && cfg.executor.max_context_chars != null
    && Number(cfg.execute.max_context_chars) !== Number(cfg.executor.max_context_chars)
  ) {
    unknownKeys.push('execute.max_context_chars (conflito com executor.max_context_chars; execute.* tem precedência)');
  }
  if (cfg.install != null) {
    if (typeof cfg.install !== 'object' || Array.isArray(cfg.install)) {
      typeErrors.push('install deve ser um objeto');
    } else {
      const inst = /** @type {Record<string, unknown>} */ (cfg.install);
      for (const k of Object.keys(inst)) {
        if (!INSTALL_OBJECT_KEYS.includes(k)) {
          typeErrors.push(`install: chave desconhecida "${k}"`);
        }
      }
      if (inst.profile != null) {
        if (typeof inst.profile !== 'string') {
          typeErrors.push('install.profile deve ser string');
        } else if (!INSTALL_PROFILES.includes(inst.profile)) {
          typeErrors.push(
            `install.profile deve ser um de: ${INSTALL_PROFILES.join(', ')}`
          );
        }
      }
      if (inst.repo_layout != null) {
        if (typeof inst.repo_layout !== 'string') {
          typeErrors.push('install.repo_layout deve ser string');
        } else if (!INSTALL_REPO_LAYOUTS.includes(inst.repo_layout)) {
          typeErrors.push(
            `install.repo_layout deve ser um de: ${INSTALL_REPO_LAYOUTS.join(', ')}`
          );
        }
      }
      if (inst.ide_scope != null) {
        if (typeof inst.ide_scope !== 'string' || !['global', 'local'].includes(inst.ide_scope)) {
          typeErrors.push('install.ide_scope deve ser "global" ou "local"');
        }
      }
      if (inst.vscode != null && typeof inst.vscode !== 'boolean') {
        typeErrors.push('install.vscode deve ser boolean');
      }
      if (inst.include_commands_dir != null && typeof inst.include_commands_dir !== 'boolean') {
        typeErrors.push('install.include_commands_dir deve ser boolean');
      }
      if (inst.include_agents_md != null && typeof inst.include_agents_md !== 'boolean') {
        typeErrors.push('install.include_agents_md deve ser boolean');
      }
    }
  }
  if (cfg.scan_max_age_days != null && typeof cfg.scan_max_age_days !== 'number') {
    typeErrors.push('scan_max_age_days deve ser número (use 0 para desligar aviso de scan antigo)');
  }
  if (cfg.compact_max_age_days != null && typeof cfg.compact_max_age_days !== 'number') {
    typeErrors.push('compact_max_age_days deve ser número (use 0 para desligar aviso de compact antigo)');
  }
  if (cfg.plan_max_tasks_per_wave != null && typeof cfg.plan_max_tasks_per_wave !== 'number') {
    typeErrors.push('plan_max_tasks_per_wave deve ser número (use 0 para desligar)');
  }
  if (cfg.scan_focus_globs != null && !Array.isArray(cfg.scan_focus_globs)) {
    typeErrors.push('scan_focus_globs deve ser array de strings');
  }
  if (cfg.scan_ignore_globs != null && !Array.isArray(cfg.scan_ignore_globs)) {
    typeErrors.push('scan_ignore_globs deve ser array de strings');
  }
  if (cfg.spec_required_sections != null && !Array.isArray(cfg.spec_required_sections)) {
    typeErrors.push('spec_required_sections deve ser array de strings (cabeçalhos ## …)');
  }
  if (cfg.profile != null) {
    if (typeof cfg.profile !== 'string') {
      typeErrors.push('profile deve ser string');
    } else if (!EXECUTION_PROFILES.includes(cfg.profile)) {
      typeErrors.push(`profile deve ser um de: ${EXECUTION_PROFILES.join(', ')}`);
    }
  }
  if (cfg.plan_ceremony != null && !PLAN_CEREMONIES.includes(cfg.plan_ceremony)) {
    typeErrors.push(`plan_ceremony deve ser um de: ${PLAN_CEREMONIES.join(', ')}`);
  }
  if (cfg.verification_depth != null) {
    if (typeof cfg.verification_depth !== 'string') {
      typeErrors.push('verification_depth deve ser string');
    } else if (!VERIFICATION_DEPTHS.includes(cfg.verification_depth)) {
      typeErrors.push(`verification_depth deve ser um de: ${VERIFICATION_DEPTHS.join(', ')}`);
    }
  }
  if (cfg.plan_confidence_threshold != null && typeof cfg.plan_confidence_threshold !== 'number') {
    typeErrors.push('plan_confidence_threshold deve ser número (percentual de 0 a 100)');
  }
  if (cfg.after_verify_suggest_uat != null && typeof cfg.after_verify_suggest_uat !== 'boolean') {
    typeErrors.push('after_verify_suggest_uat deve ser boolean');
  }
  if (cfg.scale_adaptive != null && typeof cfg.scale_adaptive !== 'boolean') {
    typeErrors.push('scale_adaptive deve ser boolean');
  }
  if (cfg.discuss_before_plan != null && typeof cfg.discuss_before_plan !== 'boolean') {
    typeErrors.push('discuss_before_plan deve ser boolean');
  }
  if (cfg.after_verify_suggest_pr != null && typeof cfg.after_verify_suggest_pr !== 'boolean') {
    typeErrors.push('after_verify_suggest_pr deve ser boolean');
  }
  if (cfg.after_verify_draft_commit != null && typeof cfg.after_verify_draft_commit !== 'boolean') {
    typeErrors.push('after_verify_draft_commit deve ser boolean');
  }
  if (cfg.security_in_verify != null && typeof cfg.security_in_verify !== 'boolean') {
    typeErrors.push('security_in_verify deve ser boolean');
  }
  if (cfg.adversarial_verify != null && typeof cfg.adversarial_verify !== 'boolean') {
    typeErrors.push('adversarial_verify deve ser boolean');
  }
  if (cfg.lessons_max_age_days != null && typeof cfg.lessons_max_age_days !== 'number') {
    typeErrors.push('lessons_max_age_days deve ser número (use 0 para desligar)');
  }
  if (cfg.default_verify_command != null && typeof cfg.default_verify_command !== 'string') {
    typeErrors.push('default_verify_command deve ser string');
  }
  if (cfg.azure != null) {
    if (typeof cfg.azure !== 'object' || Array.isArray(cfg.azure)) {
      typeErrors.push('azure deve ser um objeto');
    } else {
      const azureCfg = /** @type {Record<string, unknown>} */ (cfg.azure);
      const allowedAzureKeys = [
        'enabled',
        'default_resource_group',
        'preferred_locations',
        'inventory_max_age_hours',
        'resource_graph_auto_install',
        'vpn_required',
      ];
      for (const key of Object.keys(azureCfg)) {
        if (!allowedAzureKeys.includes(key)) {
          typeErrors.push(`azure: chave desconhecida "${key}"`);
        }
      }
      if (azureCfg.enabled != null && typeof azureCfg.enabled !== 'boolean') {
        typeErrors.push('azure.enabled deve ser boolean');
      }
      if (azureCfg.default_resource_group != null && typeof azureCfg.default_resource_group !== 'string') {
        typeErrors.push('azure.default_resource_group deve ser string');
      }
      if (azureCfg.preferred_locations != null && !Array.isArray(azureCfg.preferred_locations)) {
        typeErrors.push('azure.preferred_locations deve ser array de strings');
      }
      if (azureCfg.inventory_max_age_hours != null && typeof azureCfg.inventory_max_age_hours !== 'number') {
        typeErrors.push('azure.inventory_max_age_hours deve ser número');
      }
      if (azureCfg.resource_graph_auto_install != null && typeof azureCfg.resource_graph_auto_install !== 'boolean') {
        typeErrors.push('azure.resource_graph_auto_install deve ser boolean');
      }
      if (azureCfg.vpn_required != null && typeof azureCfg.vpn_required !== 'boolean') {
        typeErrors.push('azure.vpn_required deve ser boolean');
      }
    }
  }
  if (cfg.permissions != null) {
    if (!Array.isArray(cfg.permissions)) {
      typeErrors.push('permissions deve ser array de regras { pattern, action, scope? }');
    } else {
      const VALID_PERM_ACTIONS = ['allow', 'deny', 'ask'];
      const VALID_PERM_SCOPES = ['execute', 'apply', 'all'];
      for (let i = 0; i < cfg.permissions.length; i++) {
        const r = cfg.permissions[i];
        if (!r || typeof r !== 'object' || Array.isArray(r)) {
          typeErrors.push(`permissions[${i}] deve ser objeto`);
          continue;
        }
        if (typeof r.pattern !== 'string' || r.pattern.length === 0) {
          typeErrors.push(`permissions[${i}].pattern deve ser string não-vazia`);
        }
        if (!VALID_PERM_ACTIONS.includes(r.action)) {
          typeErrors.push(`permissions[${i}].action deve ser um de: ${VALID_PERM_ACTIONS.join(', ')}`);
        }
        if (r.scope != null && !VALID_PERM_SCOPES.includes(r.scope)) {
          typeErrors.push(`permissions[${i}].scope deve ser um de: ${VALID_PERM_SCOPES.join(', ')}`);
        }
      }
    }
  }
  if (cfg.plugins != null) {
    if (!Array.isArray(cfg.plugins)) {
      typeErrors.push('plugins deve ser array');
    } else {
      for (let i = 0; i < cfg.plugins.length; i++) {
        const p = cfg.plugins[i];
        if (typeof p === 'string') continue; // aceitar strings legado
        if (!p || typeof p !== 'object' || Array.isArray(p)) {
          typeErrors.push(`plugins[${i}] deve ser string ou objeto { source: string }`);
        } else if (typeof p.source !== 'string' || p.source.length === 0) {
          typeErrors.push(`plugins[${i}].source deve ser string não-vazia`);
        }
      }
    }
  }
  if (cfg.runtime != null) {
    if (typeof cfg.runtime !== 'object' || Array.isArray(cfg.runtime)) {
      typeErrors.push('runtime deve ser um objeto');
    } else {
      const runtimeCfg = /** @type {Record<string, unknown>} */ (cfg.runtime);
      if (runtimeCfg.quotas != null) {
        if (typeof runtimeCfg.quotas !== 'object' || Array.isArray(runtimeCfg.quotas)) {
          typeErrors.push('runtime.quotas deve ser um objeto');
        } else {
          for (const key of ['max_work_items_per_run', 'max_mutations_per_run', 'max_retries_per_run']) {
            const value = runtimeCfg.quotas[key];
            if (value != null && (typeof value !== 'number' || Number.isNaN(value))) {
              typeErrors.push(`runtime.quotas.${key} deve ser número ou null`);
            }
          }
        }
      }
      if (runtimeCfg.provider != null) {
        if (typeof runtimeCfg.provider !== 'object' || Array.isArray(runtimeCfg.provider)) {
          typeErrors.push('runtime.provider deve ser um objeto');
        } else {
          const p = /** @type {Record<string, unknown>} */ (runtimeCfg.provider);
          if (p.baseUrl != null && typeof p.baseUrl !== 'string') typeErrors.push('runtime.provider.baseUrl deve ser string');
          if (p.model != null && typeof p.model !== 'string') typeErrors.push('runtime.provider.model deve ser string');
          if (p.apiKeyEnv != null && typeof p.apiKeyEnv !== 'string') typeErrors.push('runtime.provider.apiKeyEnv deve ser string');
          if (p.maxTurns != null && (typeof p.maxTurns !== 'number' || !Number.isInteger(p.maxTurns) || p.maxTurns < 1)) {
            typeErrors.push('runtime.provider.maxTurns deve ser inteiro positivo');
          }
        }
      }
      if (runtimeCfg.policy != null) {
        if (typeof runtimeCfg.policy !== 'object' || Array.isArray(runtimeCfg.policy)) {
          typeErrors.push('runtime.policy deve ser um objeto');
        }
      }
    }
  }
  return { unknownKeys, typeErrors };
}

/**
 * @param {string} stateText
 * @returns {string | null}
 */
function parseStatePhase(stateText) {
  const m = stateText.match(/##\s*Fase atual\s*\n+\s*`([^`]+)`/im);
  return m ? m[1].trim().split(/\s/)[0] : null;
}

/**
 * @param {string} stateText
 * @returns {Date | null}
 */
function parseLastScanDate(stateText) {
  const sec = stateText.match(/##\s*Último scan\s*([\s\S]*?)(?=\n## |\n#[^\#]|$)/im);
  if (!sec) return null;
  const dm = sec[1].match(/\*\*Data:\*\*\s*(.+)/i);
  if (!dm) return null;
  let raw = dm[1].trim();
  if (/^\([^)]*\)$/.test(raw) || /placeholder|legível|ISO/i.test(raw)) return null;
  if (raw.startsWith('(')) return null;
  const iso = Date.parse(raw);
  if (!Number.isNaN(iso)) return new Date(iso);
  const br = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (br) {
    const d = new Date(parseInt(br[3], 10), parseInt(br[2], 10) - 1, parseInt(br[1], 10));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * Data do último `/oxe-compact` em STATE.md (secção **Último compact**).
 * @param {string} stateText
 * @returns {Date | null}
 */
function parseLastCompactDate(stateText) {
  const sec = stateText.match(/##\s*Último compact[^\n]*\s*([\s\S]*?)(?=\n## |\n#[^\#]|$)/im);
  if (!sec) return null;
  const dm = sec[1].match(/\*\*Data:\*\*\s*(.+)/i);
  if (!dm) return null;
  let raw = dm[1].trim();
  if (/^\([^)]*\)$/.test(raw) || /placeholder|legível|YYYY-MM-DD/i.test(raw)) return null;
  if (raw.startsWith('(')) return null;
  const iso = Date.parse(raw);
  if (!Number.isNaN(iso)) return new Date(iso);
  const br = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (br) {
    const d = new Date(parseInt(br[3], 10), parseInt(br[2], 10) - 1, parseInt(br[1], 10));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * Data do último `/oxe-retro` em STATE.md (campo `last_retro: YYYY-MM-DD`).
 * @param {string} stateText
 * @returns {Date | null}
 */
function parseLastRetroDate(stateText) {
  const m = stateText.match(/\blast_retro\s*:\s*(\d{4}-\d{2}-\d{2})/i);
  if (!m) return null;
  const iso = Date.parse(m[1]);
  return Number.isNaN(iso) ? null : new Date(iso);
}

/**
 * @param {string} stateText
 * @returns {string | null}
 */
function parseActiveSession(stateText) {
  if (!stateText) return null;
  const m = stateText.match(/\*\*active_session:\*\*\s*`?([^\n`]+?)`?\s*(?:\n|$)/i);
  if (!m) return null;
  const raw = m[1].trim();
  if (!raw || raw === '—' || /^none$/i.test(raw)) return null;
  return raw.replace(/\\/g, '/');
}

/**
 * @param {string} stateText
 * @returns {string | null}
 */
function parsePlanReviewStatus(stateText) {
  if (!stateText) return null;
  const m = stateText.match(/\*\*plan_review_status:\*\*\s*`?([^\n`]+?)`?\s*(?:\n|$)/i);
  if (!m) return null;
  const raw = m[1].trim();
  if (!raw || raw === '—' || /^none$/i.test(raw)) return null;
  return raw;
}

/**
 * @param {Date | null} scanDate
 * @param {number} maxAgeDays 0 = desligado
 */
function isStaleScan(scanDate, maxAgeDays) {
  if (!scanDate || !maxAgeDays || maxAgeDays <= 0) return { stale: false, days: null };
  const days = (Date.now() - scanDate.getTime()) / 86400000;
  return { stale: days > maxAgeDays, days: Math.floor(days) };
}

/**
 * Alias semântico para verificar se LESSONS.md está desatualizado.
 * Reutiliza a lógica de isStaleScan.
 * @param {Date | null} retroDate
 * @param {number} maxAgeDays 0 = desligado
 */
function isStaleLessons(retroDate, maxAgeDays) {
  return isStaleScan(retroDate, maxAgeDays);
}

/**
 * @param {string} target
 */
function oxePaths(target) {
  const oxe = path.join(target, '.oxe');
  // OXB-032: SPEC from a versioned path when .oxe/config.json sets spec_ref.
  const refs = require('./oxe-artifact-refs.cjs');
  const specRef = refs.artifactRefs(target).spec;
  return {
    oxe,
    installDir: path.join(oxe, 'install'),
    contextDir: path.join(oxe, 'context'),
    contextIndex: path.join(oxe, 'context', 'index.json'),
    contextPacksDir: path.join(oxe, 'context', 'packs'),
    contextSummariesDir: path.join(oxe, 'context', 'summaries'),
    state: path.join(oxe, 'STATE.md'),
    runtime: path.join(oxe, 'EXECUTION-RUNTIME.md'),
    checkpoints: path.join(oxe, 'CHECKPOINTS.md'),
    capabilitiesIndex: path.join(oxe, 'CAPABILITIES.md'),
    capabilitiesDir: path.join(oxe, 'capabilities'),
    investigationsIndex: path.join(oxe, 'INVESTIGATIONS.md'),
    investigationsDir: path.join(oxe, 'investigations'),
    dashboardDir: path.join(oxe, 'dashboard'),
    sessionsIndex: path.join(oxe, 'SESSIONS.md'),
    globalDir: path.join(oxe, 'global'),
    globalLessons: path.join(oxe, 'global', 'LESSONS.md'),
    globalMilestones: path.join(oxe, 'global', 'MILESTONES.md'),
    globalMilestonesDir: path.join(oxe, 'global', 'milestones'),
    sessionsDir: path.join(oxe, 'sessions'),
    planReview: path.join(oxe, 'PLAN-REVIEW.md'),
    planReviewComments: path.join(oxe, 'plan-review-comments.json'),
    activeRun: path.join(oxe, 'ACTIVE-RUN.json'),
    runsDir: path.join(oxe, 'runs'),
    events: path.join(oxe, 'OXE-EVENTS.ndjson'),
    copilotManifest: path.join(oxe, 'install', 'copilot-vscode.json'),
    runtimeSemanticsManifest: path.join(oxe, 'install', 'runtime-semantics.json'),
    spec: refs.refOr(specRef, path.join(oxe, 'SPEC.md')),
    plan: path.join(oxe, 'PLAN.md'),
    implementationPackMd: path.join(oxe, 'IMPLEMENTATION-PACK.md'),
    implementationPackJson: path.join(oxe, 'IMPLEMENTATION-PACK.json'),
    referenceAnchors: path.join(oxe, 'REFERENCE-ANCHORS.md'),
    fixturePackMd: path.join(oxe, 'FIXTURE-PACK.md'),
    fixturePackJson: path.join(oxe, 'FIXTURE-PACK.json'),
    visualInputsMd: path.join(oxe, 'investigations', 'visual', 'VISUAL-INPUTS.md'),
    visualInputsJson: path.join(oxe, 'investigations', 'visual', 'VISUAL-INPUTS.json'),
    quick: path.join(oxe, 'QUICK.md'),
    verify: path.join(oxe, 'VERIFY.md'),
    discuss: path.join(oxe, 'DISCUSS.md'),
    summary: path.join(oxe, 'SUMMARY.md'),
    codebase: path.join(oxe, 'codebase'),
    lessons: path.join(oxe, 'LESSONS.md'),
    planAgents: path.join(oxe, 'plan-agents.json'),
  };
}

/**
 * @param {string} target
 * @param {string | null} activeSession
 */
function scopedOxePaths(target, activeSession) {
  const base = oxePaths(target);
  if (!activeSession) return { ...base, activeSession: null, scopedRoot: base.oxe };
  const sessionRoot = path.join(base.oxe, ...activeSession.split('/'));
  return {
    ...base,
    activeSession,
    scopedRoot: sessionRoot,
    sessionRoot,
    sessionManifest: path.join(sessionRoot, 'SESSION.md'),
    planReview: path.join(sessionRoot, 'plan', 'PLAN-REVIEW.md'),
    planReviewComments: path.join(sessionRoot, 'plan', 'plan-review-comments.json'),
    runtime: path.join(sessionRoot, 'execution', 'EXECUTION-RUNTIME.md'),
    checkpoints: path.join(sessionRoot, 'execution', 'CHECKPOINTS.md'),
    activeRun: path.join(sessionRoot, 'execution', 'ACTIVE-RUN.json'),
    runsDir: path.join(sessionRoot, 'execution', 'runs'),
    events: path.join(sessionRoot, 'execution', 'OXE-EVENTS.ndjson'),
    investigationsIndex: path.join(sessionRoot, 'research', 'INVESTIGATIONS.md'),
    investigationsDir: path.join(sessionRoot, 'research', 'investigations'),
    spec: path.join(sessionRoot, 'spec', 'SPEC.md'),
    discuss: path.join(sessionRoot, 'spec', 'DISCUSS.md'),
    plan: path.join(sessionRoot, 'plan', 'PLAN.md'),
    planAgents: path.join(sessionRoot, 'plan', 'plan-agents.json'),
    implementationPackMd: path.join(sessionRoot, 'plan', 'IMPLEMENTATION-PACK.md'),
    implementationPackJson: path.join(sessionRoot, 'plan', 'IMPLEMENTATION-PACK.json'),
    referenceAnchors: path.join(sessionRoot, 'plan', 'REFERENCE-ANCHORS.md'),
    fixturePackMd: path.join(sessionRoot, 'plan', 'FIXTURE-PACK.md'),
    fixturePackJson: path.join(sessionRoot, 'plan', 'FIXTURE-PACK.json'),
    visualInputsMd: path.join(sessionRoot, 'research', 'investigations', 'visual', 'VISUAL-INPUTS.md'),
    visualInputsJson: path.join(sessionRoot, 'research', 'investigations', 'visual', 'VISUAL-INPUTS.json'),
    quick: path.join(sessionRoot, 'plan', 'QUICK.md'),
    verify: path.join(sessionRoot, 'verification', 'VERIFY.md'),
    summary: path.join(sessionRoot, 'verification', 'SUMMARY.md'),
    executionState: path.join(sessionRoot, 'execution', 'STATE.md'),
  };
}

/**
 * Para leitura, preferimos o layout session-scoped quando ele existe.
 * Enquanto a migração não é total, mantemos fallback explícito para os
 * artefatos canónicos ainda materializados na raiz `.oxe/`.
 *
 * @param {string} target
 * @param {string | null} activeSession
 */
function resolvedReadableOxePaths(target, activeSession) {
  const base = oxePaths(target);
  const scoped = scopedOxePaths(target, activeSession);
  if (!activeSession) return scoped;
  /**
   * @param {string} key
   * @returns {string}
   */
  function preferScoped(key) {
    return fs.existsSync(scoped[key]) ? scoped[key] : base[key];
  }
  return {
    ...scoped,
    planReview: preferScoped('planReview'),
    planReviewComments: preferScoped('planReviewComments'),
    runtime: preferScoped('runtime'),
    checkpoints: preferScoped('checkpoints'),
    spec: preferScoped('spec'),
    discuss: preferScoped('discuss'),
    plan: preferScoped('plan'),
    planAgents: preferScoped('planAgents'),
    implementationPackMd: preferScoped('implementationPackMd'),
    implementationPackJson: preferScoped('implementationPackJson'),
    referenceAnchors: preferScoped('referenceAnchors'),
    fixturePackMd: preferScoped('fixturePackMd'),
    fixturePackJson: preferScoped('fixturePackJson'),
    visualInputsMd: preferScoped('visualInputsMd'),
    visualInputsJson: preferScoped('visualInputsJson'),
    quick: preferScoped('quick'),
    verify: preferScoped('verify'),
    summary: preferScoped('summary'),
  };
}

/**
 * @param {string} target
 * @returns {{ workspaceMode: 'product_package' | 'oxe_project', packageName: string | null, canonicalTreePresent: boolean, commandsTreePresent: boolean }}
 */
function detectWorkspaceMode(target) {
  const packageJsonPath = path.join(target, 'package.json');
  let packageName = null;
  try {
    if (fs.existsSync(packageJsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
      packageName = parsed && typeof parsed.name === 'string' ? parsed.name : null;
    }
  } catch {
    packageName = null;
  }
  const canonicalTreePresent = fs.existsSync(path.join(target, 'oxe', 'workflows'));
  const commandsTreePresent = fs.existsSync(path.join(target, 'commands', 'oxe'));
  const packageRepo =
    packageName === 'oxe-cc'
    && fs.existsSync(path.join(target, 'packages', 'runtime', 'package.json'))
    && canonicalTreePresent;
  return {
    workspaceMode: packageRepo ? 'product_package' : 'oxe_project',
    packageName,
    canonicalTreePresent,
    commandsTreePresent,
  };
}

/**
 * Checks whether `.oxe/<activeSession>` (or `.oxe/sessions`) is ignored by `.gitignore`.
 * Used so a clean CI checkout of `product_package` does not report `broken` when
 * `.oxe/STATE.md` references a local gitignored development session.
 *
 * @param {string} target
 * @param {string | null} activeSession
 * @returns {boolean}
 */
function isSessionDirGitignored(target, activeSession) {
  if (!activeSession) return false;
  const giPath = path.join(target, '.gitignore');
  if (!fs.existsSync(giPath)) return false;
  try {
    const lines = fs.readFileSync(giPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !l.startsWith('!'));
    const normSession = String(activeSession).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const relPath = `.oxe/${normSession}`;
    return lines.some((raw) => {
      const p = raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
      return (
        p === '.oxe'
        || p === '.oxe/*'
        || p === '.oxe/**'
        || p === '.oxe/sessions'
        || p === '.oxe/sessions/*'
        || p === '.oxe/sessions/**'
        || p === relPath
        || p === `${relPath}/*`
        || p === `${relPath}/**`
      );
    });
  } catch {
    return false;
  }
}

/**
 * @param {'product_package' | 'oxe_project'} workspaceMode
 * @param {string | null} phase
 * @param {string | null} activeSession
 * @param {Record<string, unknown> | null} activeRun
 * @param {{ gitignoredLocalSession?: boolean }} [options]
 * @returns {boolean}
 */
function shouldSuppressExecutionWorkspaceGates(workspaceMode, phase, activeSession, activeRun, options = {}) {
  if (workspaceMode !== 'product_package') return false;
  if (options && options.gitignoredLocalSession) return true;
  if (activeSession) return false;
  if (activeRun && typeof activeRun === 'object') return false;
  return !phase || phase === 'initial';
}

/**
 * @param {string} target
 */
function copilotWorkspacePaths(target) {
  return {
    root: path.join(target, '.github'),
    promptsDir: path.join(target, '.github', 'prompts'),
    instructions: path.join(target, '.github', 'copilot-instructions.md'),
    manifest: require('./oxe-layout.cjs').resolveOxeAssetFile(target, 'install', 'copilot-vscode.json', { forWrite: true }),
  };
}

function copilotLegacyHome() {
  if (process.env.COPILOT_CONFIG_DIR) return path.resolve(process.env.COPILOT_CONFIG_DIR);
  if (process.env.COPILOT_HOME) return path.resolve(process.env.COPILOT_HOME);
  return path.join(os.homedir(), '.copilot');
}

function copilotLegacyPaths() {
  const root = copilotLegacyHome();
  return {
    root,
    promptsDir: path.join(root, 'prompts'),
    instructions: path.join(root, 'copilot-instructions.md'),
  };
}

function expandHomePath(value) {
  if (typeof value !== 'string') return value;
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function codexHome() {
  if (process.env.CODEX_HOME) return path.resolve(expandHomePath(process.env.CODEX_HOME));
  return path.join(os.homedir(), '.codex');
}

function codexIntegrationPaths() {
  const root = codexHome();
  return {
    root,
    promptsDir: path.join(root, 'prompts'),
    skillsRoot: path.join(os.homedir(), '.agents', 'skills'),
  };
}

/**
 * @param {string} target
 */
function codexWorkspacePaths(target) {
  const root = path.resolve(target);
  return {
    root,
    promptsDir: path.join(root, '.codex', 'prompts'),
    skillsRoot: path.join(root, '.agents', 'skills'),
  };
}

/**
 * @param {string} filePath
 */
function readJsonFileSafe(filePath) {
  if (!fs.existsSync(filePath)) return { ok: false, data: null, error: null };
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')), error: null };
  } catch (error) {
    return { ok: false, data: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function readExecutionGates(target, activeSession) {
  const gatesPath = activeSession
    ? path.join(target, '.oxe', ...String(activeSession).split('/'), 'execution', 'GATES.json')
    : path.join(target, '.oxe', 'execution', 'GATES.json');
  const raw = readJsonFileSafe(gatesPath);
  const gates = raw.ok && Array.isArray(raw.data) ? raw.data : [];
  const pending = gates.filter((gate) => gate && gate.status === 'pending');
  const stalePending = pending.filter((gate) => {
    const requestedAt = Date.parse(String(gate.requested_at || ''));
    return Number.isFinite(requestedAt) && Date.now() - requestedAt > 24 * 60 * 60 * 1000;
  });
  return {
    path: gatesPath,
    gateSlaHours: 24,
    total: gates.length,
    pending,
    stalePending,
    staleGateCount: stalePending.length,
  };
}

function parseAuditTrailFile(filePath) {
  if (!fs.existsSync(filePath)) return [];
  try {
    return fs.readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry && typeof entry === 'object');
  } catch {
    return [];
  }
}

function toNullableNumber(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function summarizeAuditTrail(target, runId) {
  const auditPath = path.join(target, '.oxe', 'AUDIT-TRAIL.ndjson');
  const entries = parseAuditTrailFile(auditPath);
  const scoped = runId ? entries.filter((entry) => entry.run_id === runId) : entries;
  const actions = {};
  const actors = new Set();
  let oldest = null;
  let newest = null;
  let warn = 0;
  let critical = 0;
  for (const entry of scoped) {
    const action = String(entry.action || 'unknown');
    actions[action] = (actions[action] || 0) + 1;
    if (entry.actor) actors.add(String(entry.actor));
    if (entry.severity === 'warn') warn += 1;
    if (entry.severity === 'critical') critical += 1;
    if (!oldest || String(entry.timestamp || '') < oldest) oldest = String(entry.timestamp || '');
    if (!newest || String(entry.timestamp || '') > newest) newest = String(entry.timestamp || '');
  }
  return {
    path: auditPath,
    totalEntries: entries.length,
    runEntries: scoped.length,
    warn,
    critical,
    oldest,
    newest,
    actors: Array.from(actors),
    actions,
  };
}

function countRetryConsumption(attemptEntries) {
  if (!attemptEntries || typeof attemptEntries !== 'object') return 0;
  if (Array.isArray(attemptEntries)) {
    const grouped = new Map();
    for (const attempt of attemptEntries) {
      const key = attempt && typeof attempt === 'object'
        ? String(attempt.work_item_id || attempt.workItemId || attempt.node_id || attempt.nodeId || 'unknown')
        : 'unknown';
      grouped.set(key, (grouped.get(key) || 0) + 1);
    }
    return Array.from(grouped.values()).reduce((sum, count) => sum + Math.max(0, count - 1), 0);
  }
  return Object.values(attemptEntries).reduce((sum, attempts) => {
    if (Array.isArray(attempts)) return sum + Math.max(0, attempts.length - 1);
    return sum;
  }, 0);
}

function summarizeQuota(config, activeRun, graphNodes, attemptEntries) {
  const runtimeConfig = config && config.runtime && typeof config.runtime === 'object' ? config.runtime : {};
  const quotaConfig = runtimeConfig.quotas && typeof runtimeConfig.quotas === 'object' ? runtimeConfig.quotas : {};
  const workItems = Array.isArray(activeRun && activeRun.canonical_state && activeRun.canonical_state.workItems)
    ? activeRun.canonical_state.workItems
    : [];
  const workItemsConsumed = graphNodes.length > 0 ? graphNodes.length : workItems.length;
  const mutationsConsumed = graphNodes.length > 0
    ? graphNodes.filter((node) => Array.isArray(node.mutation_scope) && node.mutation_scope.length > 0).length
    : workItems.filter((item) => Array.isArray(item.mutation_scope) && item.mutation_scope.length > 0).length;
  const retriesConsumed = countRetryConsumption(attemptEntries);
  const limits = {
    maxWorkItemsPerRun: toNullableNumber(quotaConfig.max_work_items_per_run),
    maxMutationsPerRun: toNullableNumber(quotaConfig.max_mutations_per_run),
    maxRetriesPerRun: toNullableNumber(quotaConfig.max_retries_per_run),
  };
  const violations = [];
  if (limits.maxWorkItemsPerRun != null && workItemsConsumed > limits.maxWorkItemsPerRun) {
    violations.push(`work_items ${workItemsConsumed}/${limits.maxWorkItemsPerRun}`);
  }
  if (limits.maxMutationsPerRun != null && mutationsConsumed > limits.maxMutationsPerRun) {
    violations.push(`mutations ${mutationsConsumed}/${limits.maxMutationsPerRun}`);
  }
  if (limits.maxRetriesPerRun != null && retriesConsumed > limits.maxRetriesPerRun) {
    violations.push(`retries ${retriesConsumed}/${limits.maxRetriesPerRun}`);
  }
  return {
    limits,
    consumed: {
      workItems: workItemsConsumed,
      mutations: mutationsConsumed,
      retries: retriesConsumed,
    },
    violations,
    exceeded: violations.length > 0,
  };
}

function summarizePromotion(runDir, activeRun) {
  const record = activeRun && activeRun.delivery && activeRun.delivery.promotion_record
    ? activeRun.delivery.promotion_record
    : readJsonFileSafe(path.join(runDir, 'promotion-record.json')).data;
  if (!record) return null;
  return {
    status: record.status || null,
    targetKind: record.target_kind || null,
    remote: record.remote || null,
    targetRef: record.target_ref || null,
    prUrl: record.pr_url || null,
    prNumber: record.pr_number != null ? Number(record.pr_number) : null,
    coveragePercent: record.coverage_percent != null ? Number(record.coverage_percent) : null,
    reasons: Array.isArray(record.reasons) ? record.reasons : [],
    path: path.join(runDir, 'promotion-record.json'),
  };
}

function summarizePolicyCoverage(runDir, mutationNodes, policyDecisions) {
  const coveredMutationIds = new Set(
    policyDecisions
      .map((decision) => decision && decision.work_item_id ? String(decision.work_item_id) : null)
      .filter(Boolean)
  );
  const mutationIds = mutationNodes
    .map((node) => node && node.id ? String(node.id) : null)
    .filter(Boolean);
  const uncoveredMutationIds = mutationIds.filter((id) => !coveredMutationIds.has(id));
  const coveragePercent = mutationIds.length > 0
    ? Math.round(((mutationIds.length - uncoveredMutationIds.length) / mutationIds.length) * 100)
    : 100;
  return {
    path: path.join(runDir, 'policy-decisions.json'),
    totalDecisions: policyDecisions.length,
    mutationNodes: mutationIds.length,
    coveredMutations: mutationIds.length - uncoveredMutationIds.length,
    uncoveredMutations: uncoveredMutationIds.length,
    uncoveredMutationIds,
    coveragePercent,
  };
}

function summarizePromotionReadiness(verificationSummary, residualRiskSummary, evidenceCoverage, pendingGates, policyCoverage, promotionSummary, quotaSummary) {
  const blockers = [];
  const minimumCoverage = 100;
  if (!verificationSummary) {
    blockers.push('verification_manifest ausente');
  } else if (!verificationSummary.allPassed || verificationSummary.fail > 0 || verificationSummary.error > 0) {
    blockers.push('verify_failed');
  }
  if (pendingGates && Array.isArray(pendingGates.pending) && pendingGates.pending.length > 0) {
    blockers.push('pending_gates');
  }
  if (residualRiskSummary && residualRiskSummary.highOrCritical > 0) {
    blockers.push('high_or_critical_risks');
  }
  if (evidenceCoverage && Number(evidenceCoverage.coverage_percent || 0) < minimumCoverage) {
    blockers.push('coverage_below_threshold');
  }
  if (policyCoverage && policyCoverage.uncoveredMutations > 0) {
    blockers.push('policy_uncovered_mutations');
  }
  if (quotaSummary && quotaSummary.exceeded) {
    blockers.push('quota_exceeded');
  }
  return {
    status: blockers.length > 0 ? 'blocked' : 'ready',
    blockers,
    targetKind: promotionSummary && promotionSummary.targetKind ? promotionSummary.targetKind : 'pr_draft',
    minimumCoverage,
    coveragePercent: evidenceCoverage && evidenceCoverage.coverage_percent != null ? Number(evidenceCoverage.coverage_percent) : null,
    pendingGateCount: pendingGates && Array.isArray(pendingGates.pending) ? pendingGates.pending.length : 0,
    highOrCriticalRisks: residualRiskSummary ? residualRiskSummary.highOrCritical : 0,
    uncoveredMutationCount: policyCoverage ? policyCoverage.uncoveredMutations : 0,
    quotaExceeded: Boolean(quotaSummary && quotaSummary.exceeded),
  };
}

function summarizeRecoveryState(target, activeSession, activeRun, verificationArtifacts) {
  if (!activeRun || !activeRun.run_id) {
    return {
      status: 'not_started',
      recoverCount: 0,
      journalState: null,
      markdownPath: null,
      issues: [],
    };
  }
  const journalPath = path.join(target, '.oxe', 'runs', activeRun.run_id, 'journal.json');
  const journal = readJsonFileSafe(journalPath).data;
  const consistency = operational.buildRecoveryConsistency(
    target,
    activeSession,
    activeRun,
    journal,
    verificationArtifacts
  );
  const recoverySummary = activeRun.recovery_summary && typeof activeRun.recovery_summary === 'object'
    ? activeRun.recovery_summary
    : null;
  const issues = Array.isArray(consistency.issues) ? consistency.issues : [];
  const recoverCount = Number(activeRun.metrics && activeRun.metrics.recover_count || 0);
  const summaryPath = recoverySummary && recoverySummary.markdown_ref
    ? path.join(target, recoverySummary.markdown_ref)
    : (activeSession
      ? path.join(target, '.oxe', ...String(activeSession).split('/'), 'execution', 'RECOVERY-SUMMARY.md')
      : path.join(target, '.oxe', 'RECOVERY-SUMMARY.md'));
  const status = issues.length > 0
    ? 'warning'
    : activeRun.status === 'paused'
      ? 'recoverable'
      : recoverySummary
        ? 'recovered'
        : 'clean';
  return {
    status,
    recoverCount,
    recoveredAt: recoverySummary ? recoverySummary.recovered_at || null : null,
    journalState: recoverySummary ? recoverySummary.journal_state || null : (journal && journal.scheduler_state ? journal.scheduler_state : null),
    markdownPath: summaryPath,
    orphanWorkItems: recoverySummary && Array.isArray(recoverySummary.orphan_work_items) ? recoverySummary.orphan_work_items : [],
    pendingGatesRehydrated: consistency.pending_gates_rehydrated,
    policyDecisionsRehydrated: consistency.policy_decisions_rehydrated,
    evidenceRefsTracked: consistency.evidence_refs_tracked,
    consistency,
    issues,
  };
}

function summarizeEnterpriseRuntime(target, activeRun, activeSession, config) {
  const pendingGates = readExecutionGates(target, activeSession);
  const auditSummary = summarizeAuditTrail(target, activeRun && activeRun.run_id ? activeRun.run_id : null);
  const runtimeModeBase = operational.buildRuntimeModeStatus(activeRun);
  const providerCatalog = operational.buildRuntimeProviderCatalog(target);
  const enterprisePackageAvailable = Boolean(providerCatalog && providerCatalog.available);
  const runtimeMode = enterprisePackageAvailable && runtimeModeBase.enterprise_available === false
    ? {
        ...runtimeModeBase,
        enterprise_available: true,
        reason: runtimeModeBase.reason === 'Nenhum ACTIVE-RUN encontrado para o escopo atual.'
          ? 'Runtime enterprise disponível no pacote, mas ainda sem ACTIVE-RUN canónico neste escopo.'
          : 'Runtime enterprise disponível no pacote; a run atual ainda não materializou artefatos canónicos.',
      }
    : runtimeModeBase;
  if (!activeRun || !activeRun.run_id) {
    return {
      runtimeMode,
      fallbackMode: runtimeMode.fallback_mode,
      verificationSummary: null,
      residualRiskSummary: null,
      evidenceCoverage: null,
      pendingGates,
      gateQueue: pendingGates,
      policyDecisionSummary: { total: 0, denied: 0, gated: 0, overridesWithoutRationale: 0 },
      policyCoverage: {
        path: null,
        totalDecisions: 0,
        mutationNodes: 0,
        coveredMutations: 0,
        uncoveredMutations: 0,
        uncoveredMutationIds: [],
        coveragePercent: 100,
      },
      quotaSummary: summarizeQuota(config, null, [], {}),
      auditSummary,
      promotionSummary: null,
      promotionReadiness: {
        status: 'blocked',
        blockers: ['verification_manifest ausente'],
        targetKind: 'pr_draft',
        minimumCoverage: 100,
        coveragePercent: null,
        pendingGateCount: pendingGates.pending.length,
        highOrCriticalRisks: 0,
        uncoveredMutationCount: 0,
      },
      recoveryState: {
        status: 'not_started',
        recoverCount: 0,
        journalState: null,
        markdownPath: null,
        issues: [],
      },
      multiAgent: null,
      providerCatalog,
      enterpriseWarnings: providerCatalog.load_errors ? [...providerCatalog.load_errors] : [],
    };
  }

  const runDir = path.join(target, '.oxe', 'runs', activeRun.run_id);
  const manifest = activeRun.verification_manifest || readJsonFileSafe(path.join(runDir, 'verification-manifest.json')).data;
  const risks = activeRun.residual_risks || readJsonFileSafe(path.join(runDir, 'residual-risk-ledger.json')).data || readJsonFileSafe(path.join(runDir, 'residual-risks.json')).data;
  const evidenceCoverage = activeRun.verification_evidence_coverage || readJsonFileSafe(path.join(runDir, 'evidence-coverage.json')).data || (
    manifest && manifest.summary
      ? {
          total_checks: Array.isArray(manifest.checks) ? manifest.checks.length : Number(manifest.summary.total || 0),
          checks_with_evidence: Array.isArray(manifest.checks) ? manifest.checks.filter((check) => Array.isArray(check.evidence_refs) && check.evidence_refs.length > 0).length : 0,
          total_evidence_refs: Array.isArray(manifest.checks) ? manifest.checks.reduce((sum, check) => sum + (Array.isArray(check.evidence_refs) ? check.evidence_refs.length : 0), 0) : 0,
          coverage_percent: Array.isArray(manifest.checks) && manifest.checks.length > 0
            ? Math.round((manifest.checks.filter((check) => Array.isArray(check.evidence_refs) && check.evidence_refs.length > 0).length / manifest.checks.length) * 100)
            : 100,
        }
      : null
  );
  const policyDecisionsRaw = readJsonFileSafe(path.join(runDir, 'policy-decisions.json'));
  const policyDecisions = Array.isArray(policyDecisionsRaw.data) ? policyDecisionsRaw.data : [];
  const allGraphNodes = activeRun.compiled_graph && activeRun.compiled_graph.nodes && typeof activeRun.compiled_graph.nodes === 'object'
    ? Object.values(activeRun.compiled_graph.nodes)
    : [];
  const mutationNodes = allGraphNodes.filter((node) => Array.isArray(node.mutation_scope) && node.mutation_scope.length > 0);
  const attemptEntries = activeRun.canonical_state && activeRun.canonical_state.attempts && typeof activeRun.canonical_state.attempts === 'object'
    ? activeRun.canonical_state.attempts
    : {};
  const retryExceeded = mutationNodes
    .map((node) => {
      const attempts = Array.isArray(attemptEntries[node.id]) ? attemptEntries[node.id].length : 0;
      const maxRetries = node.policy && typeof node.policy.max_retries === 'number' ? node.policy.max_retries : null;
      return maxRetries != null && attempts > maxRetries + 1 ? { nodeId: node.id, attempts, maxRetries } : null;
    })
    .filter(Boolean);
  const quotaSummary = summarizeQuota(config, activeRun, allGraphNodes, attemptEntries);
  const promotionSummary = summarizePromotion(runDir, activeRun);
  const multiAgent = operational.readRuntimeMultiAgentStatus
    ? operational.readRuntimeMultiAgentStatus(target, activeSession, { runId: activeRun.run_id })
    : null;
  const policyCoverage = summarizePolicyCoverage(runDir, mutationNodes, policyDecisions);
  const residualRiskSummary = risks
    ? {
        total: Array.isArray(risks.risks) ? risks.risks.length : 0,
        highOrCritical: Array.isArray(risks.risks)
          ? risks.risks.filter((risk) => risk.severity === 'high' || risk.severity === 'critical').length
          : 0,
        ledgerPath: path.join(runDir, 'residual-risk-ledger.json'),
      }
    : null;
  const verificationSummary = manifest
    ? {
        total: Number(manifest.summary && manifest.summary.total || 0),
        pass: Number(manifest.summary && manifest.summary.pass || 0),
        fail: Number(manifest.summary && manifest.summary.fail || 0),
        skip: Number(manifest.summary && manifest.summary.skip || 0),
        error: Number(manifest.summary && manifest.summary.error || 0),
        allPassed: Boolean(manifest.summary && manifest.summary.all_passed),
        profile: manifest.profile || null,
        manifestPath: path.join(runDir, 'verification-manifest.json'),
      }
    : null;
  const promotionReadiness = summarizePromotionReadiness(
    verificationSummary,
    residualRiskSummary,
    evidenceCoverage,
    pendingGates,
    policyCoverage,
    promotionSummary,
    quotaSummary
  );
  const recoveryState = summarizeRecoveryState(
    target,
    activeSession,
    activeRun,
    { manifest, residualRisks: risks, evidenceCoverage }
  );
  const enterpriseWarnings = [];
  if (pendingGates.stalePending.length > 0) {
    enterpriseWarnings.push(`${pendingGates.stalePending.length} gate(s) pendente(s) há mais de 24h.`);
  }
  if (mutationNodes.length > 0 && policyDecisions.length === 0) {
    enterpriseWarnings.push('Há mutações no grafo compilado sem decisões de policy persistidas para a run ativa.');
  }
  const overridesWithoutRationale = policyDecisions.filter((decision) => decision.override && !(decision.rationale || decision.reason));
  if (overridesWithoutRationale.length > 0) {
    enterpriseWarnings.push(`${overridesWithoutRationale.length} override(s) de policy sem justificativa persistida.`);
  }
  if (retryExceeded.length > 0) {
    enterpriseWarnings.push(`${retryExceeded.length} work item(s) ultrapassaram o budget de retry configurado.`);
  }
  if (quotaSummary.exceeded) {
    enterpriseWarnings.push(`Runtime enterprise excedeu quotas configuradas: ${quotaSummary.violations.join(', ')}.`);
  }
  if (auditSummary.critical > 0) {
    enterpriseWarnings.push(`${auditSummary.critical} entrada(s) críticas no audit trail da run ativa.`);
  }
  if (policyCoverage.uncoveredMutations > 0) {
    enterpriseWarnings.push(`${policyCoverage.uncoveredMutations} mutation scope(s) ainda sem coverage de policy persistida.`);
  }
  if (providerCatalog.load_errors && providerCatalog.load_errors.length > 0) {
    enterpriseWarnings.push(...providerCatalog.load_errors);
  }
  if (recoveryState.issues.length > 0) {
    enterpriseWarnings.push(...recoveryState.issues);
  }

  return {
    runtimeMode,
    fallbackMode: runtimeMode.fallback_mode,
    verificationSummary,
    residualRiskSummary,
    evidenceCoverage,
    pendingGates,
    gateQueue: pendingGates,
    policyDecisionSummary: {
      total: policyDecisions.length,
      denied: policyDecisions.filter((decision) => decision.allowed === false).length,
      gated: policyDecisions.filter((decision) => decision.gate_required === true).length,
      overridesWithoutRationale: overridesWithoutRationale.length,
    },
    policyCoverage,
    quotaSummary,
    auditSummary,
    promotionSummary,
    promotionReadiness,
    recoveryState,
    multiAgent,
    providerCatalog,
    enterpriseWarnings,
  };
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function listOxePromptFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && (entry.name === 'oxe.prompt.md' || /^oxe-.*\.prompt\.md$/i.test(entry.name)))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function listOxeCodexPromptFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && (entry.name === 'oxe.md' || /^oxe-.*\.md$/i.test(entry.name)))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

/**
 * @param {string} root
 * @returns {string[]}
 */
function listOxeSkillDirs(root) {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^oxe($|-)/i.test(entry.name) && fs.existsSync(path.join(root, entry.name, 'SKILL.md')))
    .map((entry) => path.join(root, entry.name))
    .sort();
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function hasOxeInstructionBlock(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const text = fs.readFileSync(filePath, 'utf8');
  return text.includes('<!-- oxe-cc:install-begin -->') && text.includes('<!-- oxe-cc:install-end -->');
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function hasOtherManagedInstructionBlocks(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const text = fs.readFileSync(filePath, 'utf8');
  const withoutOxe = text
    .replace(/<!-- oxe-cc:install-begin -->[\s\S]*?<!-- oxe-cc:install-end -->/g, '')
    .trim();
  if (!withoutOxe) return false;
  return /<!--[^>]*(managed|configuration|install-begin|install-end)[^>]*-->/i.test(withoutOxe);
}

/**
 * @param {string} filePath
 * @param {string} target
 * @returns {string[]}
 */
function promptWorkflowPathWarnings(filePath, target) {
  if (!fs.existsSync(filePath)) return [];
  const text = fs.readFileSync(filePath, 'utf8');
  const hasClassicRef = /(^|[`"'(\s])oxe\/workflows\//i.test(text);
  const hasNestedRef = /(^|[`"'(\s])\.oxe\/workflows\//i.test(text);
  const classicExists = fs.existsSync(path.join(target, 'oxe', 'workflows'));
  const nestedExists = fs.existsSync(path.join(target, '.oxe', 'workflows')) || fs.existsSync(path.join(target, '.oxe', 'core', 'workflows'));
  /** @type {string[]} */
  const warnings = [];
  if (nestedExists && !classicExists && hasClassicRef && !hasNestedRef) {
    warnings.push(`${path.basename(filePath)} aponta para oxe/workflows/, mas este projeto usa .oxe/workflows/`);
  }
  if (classicExists && !nestedExists && hasNestedRef && !hasClassicRef) {
    warnings.push(`${path.basename(filePath)} aponta para .oxe/workflows/, mas este projeto usa oxe/workflows/`);
  }
  return warnings;
}

/**
 * @param {string} target
 */
function copilotIntegrationReport(target) {
  const workspace = copilotWorkspacePaths(target);
  const legacy = copilotLegacyPaths();
  const workspacePromptFiles = listOxePromptFiles(workspace.promptsDir);
  const legacyPromptFiles = listOxePromptFiles(legacy.promptsDir);
  const workspaceHasInstructions = fs.existsSync(workspace.instructions);
  const workspaceHasOxeBlock = hasOxeInstructionBlock(workspace.instructions);
  const legacyHasInstructions = fs.existsSync(legacy.instructions);
  const legacyHasOxeBlock = hasOxeInstructionBlock(legacy.instructions);
  const legacyHasOtherManagedBlocks = hasOtherManagedInstructionBlocks(legacy.instructions);
  const manifestRaw = readJsonFileSafe(workspace.manifest);
  const manifest = manifestRaw.ok ? manifestRaw.data : null;
  const promptPathWarnings = [];
  for (const filePath of workspacePromptFiles) {
    for (const warning of promptWorkflowPathWarnings(filePath, target)) promptPathWarnings.push(warning);
  }
  for (const warning of promptWorkflowPathWarnings(workspace.instructions, target)) promptPathWarnings.push(warning);

  /** @type {string[]} */
  const warnings = [];
  const workspaceDetected =
    workspacePromptFiles.length > 0 || workspaceHasInstructions || fs.existsSync(workspace.manifest);
  const legacyDetected = legacyPromptFiles.length > 0 || legacyHasOxeBlock;

  if (workspacePromptFiles.length > 0 && !workspaceHasInstructions) {
    warnings.push('Prompts OXE do Copilot VS Code existem no workspace, mas .github/copilot-instructions.md está ausente');
  } else if (workspaceHasInstructions && !workspaceHasOxeBlock) {
    warnings.push('.github/copilot-instructions.md existe, mas não contém o bloco OXE');
  }
  if (workspaceHasInstructions && workspacePromptFiles.length === 0 && !legacyDetected) {
    warnings.push('.github/copilot-instructions.md existe, mas .github/prompts/ não contém prompt files OXE');
  }
  if (!workspaceDetected && legacyDetected) {
    warnings.push('Prompts OXE do Copilot VS Code foram encontrados apenas no legado global ~/.copilot/; sincronize .github/ no workspace');
  }
  if (legacyPromptFiles.length > 0) {
    warnings.push('Instalação legado do Copilot VS Code detectada em ~/.copilot/prompts/; trate como resíduo ou execute uninstall --copilot-legacy-clean');
  }
  if (legacyHasOxeBlock) {
    warnings.push('Bloco OXE legado detectado em ~/.copilot/copilot-instructions.md');
  }
  if (legacyHasOtherManagedBlocks) {
    warnings.push('copilot-instructions global contém blocos geridos por outro framework; isso pode contaminar respostas do Copilot — execute `oxe-cc uninstall --copilot-legacy-clean` se quiser limpar o legado global.');
  }
  if (!manifestRaw.ok && fs.existsSync(workspace.manifest)) {
    warnings.push(`Manifesto Copilot VS Code inválido: ${manifestRaw.error}`);
  } else if (!fs.existsSync(workspace.manifest) && workspacePromptFiles.length > 0) {
    warnings.push('Manifesto .oxe/install/copilot-vscode.json ausente para a integração Copilot VS Code');
  } else if (manifest && Array.isArray(manifest.prompt_files)) {
    const actualPromptNames = workspacePromptFiles.map((filePath) => path.basename(filePath)).sort();
    const expectedPromptNames = manifest.prompt_files.map((value) => String(value)).sort();
    for (const name of expectedPromptNames) {
      if (!actualPromptNames.includes(name)) {
        warnings.push(`Manifesto Copilot VS Code referencia ${name}, mas o arquivo não existe em .github/prompts/`);
      }
    }
  }
  for (const warning of promptPathWarnings) warnings.push(warning);

  let status = 'not_installed';
  if (
    workspacePromptFiles.length > 0 &&
    workspaceHasInstructions &&
    workspaceHasOxeBlock &&
    promptPathWarnings.length === 0
  ) {
    status = warnings.length ? 'warning' : 'healthy';
  } else if (workspaceDetected || legacyDetected) {
    status =
      promptPathWarnings.length > 0 || (workspacePromptFiles.length > 0 && (!workspaceHasInstructions || !workspaceHasOxeBlock))
        ? 'broken'
        : 'warning';
  }

  return {
    status,
    detected: workspaceDetected || legacyDetected,
    target: 'workspace',
    promptSource:
      workspacePromptFiles.length > 0 ? 'workspace' : legacyDetected ? 'legacy_global' : 'missing',
    workspace: {
      root: workspace.root,
      promptsDir: workspace.promptsDir,
      instructions: workspace.instructions,
      manifest: workspace.manifest,
      promptFiles: workspacePromptFiles,
      hasInstructions: workspaceHasInstructions,
      hasOxeBlock: workspaceHasOxeBlock,
    },
    legacy: {
      root: legacy.root,
      promptsDir: legacy.promptsDir,
      instructions: legacy.instructions,
      promptFiles: legacyPromptFiles,
      hasInstructions: legacyHasInstructions,
      hasOxeBlock: legacyHasOxeBlock,
      hasOtherManagedBlocks: legacyHasOtherManagedBlocks,
      detected: legacyDetected,
    },
    manifest,
    warnings,
  };
}

/**
 * @param {string} target
 */
function codexIntegrationReport(target) {
  const workspace = codexWorkspacePaths(target);
  const globalPaths = codexIntegrationPaths();
  const workspacePromptFiles = listOxeCodexPromptFiles(workspace.promptsDir);
  const workspaceSkillDirs = listOxeSkillDirs(workspace.skillsRoot);
  const globalPromptFiles = listOxeCodexPromptFiles(globalPaths.promptsDir);
  const globalSkillDirs = listOxeSkillDirs(globalPaths.skillsRoot);
  const workspaceDetected = workspacePromptFiles.length > 0 || workspaceSkillDirs.length > 0;
  const globalDetected = globalPromptFiles.length > 0 || globalSkillDirs.length > 0;
  const promptFiles = workspaceDetected ? workspacePromptFiles : globalPromptFiles;
  const skillDirs = workspaceDetected ? workspaceSkillDirs : globalSkillDirs;
  const promptNames = promptFiles.map((filePath) => path.basename(filePath));
  const skillNames = skillDirs.map((dirPath) => path.basename(dirPath));
  const promptPathWarnings = [];
  for (const filePath of promptFiles) {
    for (const warning of promptWorkflowPathWarnings(filePath, target)) promptPathWarnings.push(warning);
  }

  /** @type {string[]} */
  const warnings = [];
  const detected = workspaceDetected || globalDetected;
  const promptSource = workspaceDetected ? 'workspace' : globalDetected ? 'global' : 'missing';
  const commandsReady = promptNames.includes('oxe.md');
  const skillsReady = skillNames.includes('oxe');
  if (!workspaceDetected && globalDetected) {
    warnings.push('Codex OXE foi encontrado apenas no ambiente global do usuário; este projeto não tem integração local instalada.');
  }
  if (detected && promptFiles.length === 0) {
    warnings.push('Codex tem skills OXE instaladas, mas o diretório de prompts ativo não contém prompts OXE; a barra / não listará /oxe.');
  }
  if (promptFiles.length > 0 && !commandsReady) {
    warnings.push('Codex prompts OXE existem, mas o entrypoint principal oxe.md está ausente.');
  }
  if (skillDirs.length > 0 && !skillsReady) {
    warnings.push('Codex skills OXE existem, mas o skill raiz oxe está ausente.');
  }
  if (promptFiles.length > 0 && skillDirs.length === 0) {
    warnings.push('Codex prompts OXE existem, mas ~/.agents/skills não contém skills OXE; recursos especializados podem não aparecer.');
  }
  for (const warning of promptPathWarnings) warnings.push(warning);

  let status = 'not_installed';
  if (commandsReady && skillsReady && promptPathWarnings.length === 0) {
    status = warnings.length ? 'warning' : 'healthy';
  } else if (detected) {
    status = commandsReady ? 'warning' : 'broken';
  }

  return {
    status,
    detected,
    commandsReady,
    skillsReady,
    promptSource,
    root: workspaceDetected ? workspace.root : globalPaths.root,
    promptsDir: workspaceDetected ? workspace.promptsDir : globalPaths.promptsDir,
    skillsRoot: workspaceDetected ? workspace.skillsRoot : globalPaths.skillsRoot,
    promptFiles,
    skillDirs,
    workspace: {
      root: workspace.root,
      promptsDir: workspace.promptsDir,
      skillsRoot: workspace.skillsRoot,
      promptFiles: workspacePromptFiles,
      skillDirs: workspaceSkillDirs,
      detected: workspaceDetected,
    },
    global: {
      root: globalPaths.root,
      promptsDir: globalPaths.promptsDir,
      skillsRoot: globalPaths.skillsRoot,
      promptFiles: globalPromptFiles,
      skillDirs: globalSkillDirs,
      detected: globalDetected,
    },
    warnings,
  };
}

/**
 * Valida o arquivo plan-agents.json (se existir) e retorna avisos.
 * @param {string} target
 * @returns {string[]}
 */
function planAgentsWarnings(target) {
  const p = oxePaths(target);
  if (!fs.existsSync(p.planAgents)) return [];
  /** @type {string[]} */
  const warns = [];
  let json;
  try {
    json = JSON.parse(fs.readFileSync(p.planAgents, 'utf8'));
  } catch {
    warns.push('plan-agents.json existe mas não é JSON válido');
    return warns;
  }
  const schema = json.oxePlanAgentsSchema;
  if (schema === 1) {
    warns.push('plan-agents.json usa schema 1 (legado) — regere com /oxe-plan-agent para schema 3');
  }
  if (Array.isArray(json.agents)) {
    const VALID_HINTS = new Set(['fast', 'balanced', 'powerful']);
    for (const agent of json.agents) {
      if (agent.model_hint && !VALID_HINTS.has(agent.model_hint)) {
        warns.push(
          `plan-agents.json agente "${agent.id || '?'}": model_hint "${agent.model_hint}" inválido — use fast | balanced | powerful`
        );
      }
    }
  }
  return warns;
}

/**
 * @param {string} phase
 * @param {ReturnType<typeof oxePaths>} p
 */
function phaseCoherenceWarnings(phase, p) {
  /** @type {string[]} */
  const w = [];
  if (!phase) return w;
  const has = (/** @type {string} */ f) => fs.existsSync(f);
  const mapsComplete = EXPECTED_CODEBASE_MAPS.every((f) => has(path.join(p.codebase, f)));

  if (phase === 'scan_complete' && !mapsComplete) {
    w.push(`Fase \`${phase}\` no STATE, mas faltam mapas em .oxe/codebase/ — rode /oxe-scan`);
  }
  if ((phase === 'spec_ready' || phase === 'discuss_complete' || phase === 'plan_ready') && !has(p.spec)) {
    w.push(`Fase \`${phase}\` no STATE, mas .oxe/SPEC.md não existe`);
  }
  if (phase === 'discuss_complete' && !has(p.discuss)) {
    w.push(`Fase \`${phase}\` no STATE, mas .oxe/DISCUSS.md não existe`);
  }
  if (phase === 'plan_ready' && !has(p.plan) && !has(p.quick)) {
    w.push(`Fase \`${phase}\` no STATE, mas não há .oxe/PLAN.md nem QUICK.md`);
  }
  if (phase === 'quick_active' && !has(p.quick)) {
    w.push(`Fase \`${phase}\` no STATE, mas .oxe/QUICK.md não existe`);
  }
  if ((phase === 'executing' || phase === 'verify_complete' || phase === 'verify_failed') && !has(p.plan) && !has(p.quick)) {
    w.push(`Fase \`${phase}\` no STATE, mas não há PLAN.md nem QUICK.md`);
  }
  if ((phase === 'verify_complete' || phase === 'verify_failed') && !has(p.verify)) {
    w.push(`Fase \`${phase}\` no STATE, mas .oxe/VERIFY.md não existe`);
  }
  return w;
}

/**
 * @param {string} verifyPath
 * @param {string} summaryPath
 */
function verifyGapsWithoutSummaryWarning(verifyPath, summaryPath) {
  if (!fs.existsSync(verifyPath)) return null;
  const t = fs.readFileSync(verifyPath, 'utf8');
  const m = t.match(/##+\s*Gaps\s*\n([\s\S]*?)(?=\n##+\s|\n#[^\#]|$)/im);
  if (!m) return null;
  const body = m[1].trim();
  if (body.length < 12) return null;
  if (fs.existsSync(summaryPath)) return null;
  return 'VERIFY.md tem seção Gaps com conteúdo, mas .oxe/SUMMARY.md não existe — crie a partir de oxe/templates/SUMMARY.template.md para replanejamento com contexto';
}

/**
 * @param {string} specPath
 * @param {string[]} requiredHeadings lines like "## Critérios de aceite" or "Critérios de aceite"
 */
function specSectionWarnings(specPath, requiredHeadings) {
  if (!requiredHeadings.length || !fs.existsSync(specPath)) return [];
  const text = fs.readFileSync(specPath, 'utf8');
  /** @type {string[]} */
  const out = [];
  for (const h of requiredHeadings) {
    const needle = h.trim().startsWith('##') ? h.trim() : `## ${h.trim()}`;
    if (!text.includes(needle)) {
      out.push(`SPEC.md deve conter a seção "${needle}" (config spec_required_sections)`);
    }
  }
  return out;
}

/**
 * Avisos quando uma tarefa `### Tn` em PLAN.md não tem linha **Aceite vinculado:** no seu bloco.
 * @param {string} planPath
 * @returns {string[]}
 */
function planTaskAceiteWarnings(planPath) {
  if (!fs.existsSync(planPath)) return [];
  const raw = fs.readFileSync(planPath, 'utf8');
  const parts = raw.split(/^###\s+(T\d+)\s+/m);
  if (parts.length < 3) return [];
  /** @type {string[]} */
  const out = [];
  for (let i = 1; i < parts.length; i += 2) {
    const taskId = parts[i];
    const body = parts[i + 1] || '';
    if (!/\*\*Aceite\s+vinculado:\*\*/i.test(body)) {
      out.push(
        `PLAN.md: tarefa ${taskId} sem linha **Aceite vinculado:** — ligue cada Tn aos critérios A* da SPEC (ou declare gap explícito no plano)`
      );
    }
  }
  return out;
}

function planWaveWarningsFixed(planPath, maxPerWave) {
  if (!maxPerWave || maxPerWave <= 0 || !fs.existsSync(planPath)) return [];
  const raw = fs.readFileSync(planPath, 'utf8');
  const lines = raw.split('\n');
  /** @type {Record<string, number>} */
  const perWave = {};
  let currentWave = '0';
  for (const line of lines) {
    const wm = line.match(/\*\*Onda:\*\*\s*(\d+)/i);
    if (wm) currentWave = wm[1];
    if (/^###\s+T\d+/i.test(line.trim())) {
      perWave[currentWave] = (perWave[currentWave] || 0) + 1;
    }
  }
  /** @type {string[]} */
  const w = [];
  for (const [wN, count] of Object.entries(perWave)) {
    if (count > maxPerWave) {
      w.push(`PLAN.md: onda ${wN} tem ${count} tarefas (máximo configurado: ${maxPerWave} — considere dividir ondas)`);
    }
  }
  return w;
}

/**
 * @param {string} planPath
 * @returns {{
 *   hasSection: boolean,
 *   bestPlan: string | null,
 *   confidence: number | null,
 *   warnings: string[],
 * }}
 */
function parsePlanSelfEvaluation(planPath) {
  const empty = { hasSection: false, bestPlan: null, confidence: null, warnings: [] };
  if (!fs.existsSync(planPath)) return empty;
  const raw = fs.readFileSync(planPath, 'utf8');
  const m = raw.match(/##\s*Autoavaliação do Plano\s*([\s\S]*?)(?=\n## |\n#[^\#]|$)/i);
  if (!m) {
    return {
      ...empty,
      // OXB-044: the whole contract in one message (the fields used to surface one execute at a time).
      warnings: ['PLAN.md sem a seção obrigatória "## Autoavaliação do Plano" — ela precisa de **Melhor plano atual:** sim|não, **Confiança:** NN%, **Principais incertezas:**, **Alternativas descartadas:**, **Condição para replanejar:**, a rubrica (Completude dos requisitos, Dependências conhecidas, Risco técnico, Impacto no código existente, Clareza da validação / testes, Lacunas externas / decisões pendentes) e o bloco <confidence_vector> com <global score="0.NN"> e as dimensões requirements, dependencies, technical_risk, code_impact, validation, open_gaps'],
    };
  }
  const body = m[1];
  const best = body.match(/\*\*Melhor plano atual:\*\*\s*(sim|não|nao)/i);
  const confidence = body.match(/\*\*Confiança:\*\*\s*(\d{1,3})\s*%/i);
  const confidenceVector = raw.match(/<confidence_vector\b[\s\S]*?<\/confidence_vector>/i);
  /** @type {string[]} */
  const warnings = [];
  const rubricLabels = [
    'Completude dos requisitos',
    'Dependências conhecidas',
    'Risco técnico',
    'Impacto no código existente',
    'Clareza da validação / testes',
    'Lacunas externas / decisões pendentes',
  ];
  if (!best) warnings.push('PLAN.md: autoavaliação sem "Melhor plano atual: sim|não"');
  if (!confidence) warnings.push('PLAN.md: autoavaliação sem "Confiança: NN%"');
  if (!/\*\*Principais incertezas:\*\*/i.test(body)) warnings.push('PLAN.md: autoavaliação sem "Principais incertezas"');
  if (!/\*\*Alternativas descartadas:\*\*/i.test(body)) warnings.push('PLAN.md: autoavaliação sem "Alternativas descartadas"');
  if (!/\*\*Condição para replanejar:\*\*/i.test(body)) warnings.push('PLAN.md: autoavaliação sem "Condição para replanejar"');
  if (!confidenceVector) {
    // OXB-044: say everything the block needs at once — listing only "missing block" made each fix reveal the next layer.
    warnings.push('PLAN.md: autoavaliação sem bloco <confidence_vector> — ele precisa de <global score="0.NN"> (igual à Confiança ±5) e de <dimension name="…" score="…"> para requirements, dependencies, technical_risk, code_impact, validation e open_gaps');
  } else {
    const vectorBlock = confidenceVector[0];
    const vectorGlobal = vectorBlock.match(/<global\b[^>]*score="([0-9.]+)"/i);
    const requiredDims = [
      'requirements',
      'dependencies',
      'technical_risk',
      'code_impact',
      'validation',
      'open_gaps',
    ];
    if (!vectorGlobal) warnings.push('PLAN.md: confidence_vector sem nó <global score="...">');
    for (const dim of requiredDims) {
      if (!vectorBlock.includes(`name="${dim}"`)) {
        warnings.push(`PLAN.md: confidence_vector sem dimensão "${dim}"`);
      }
    }
    if (vectorGlobal) {
      const vectorGlobalScore = Number(vectorGlobal[1]);
      if (!Number.isFinite(vectorGlobalScore) || vectorGlobalScore < 0 || vectorGlobalScore > 1) {
        warnings.push('PLAN.md: confidence_vector com <global score> fora do intervalo 0.0–1.0');
      } else if (confidence) {
        const confidencePercent = Number(confidence[1]);
        const vectorPercent = Math.round(vectorGlobalScore * 100);
        if (Math.abs(vectorPercent - confidencePercent) > 5) {
          warnings.push(`PLAN.md: confiança declarada (${confidencePercent}%) diverge do confidence_vector (${vectorPercent}%)`);
        }
      }
    }
  }
  for (const label of rubricLabels) {
    if (!body.includes(label)) warnings.push(`PLAN.md: rubrica sem "${label}"`);
  }
  const parsedConfidence = confidence ? Number(confidence[1]) : null;
  if (parsedConfidence != null && (parsedConfidence < 0 || parsedConfidence > 100)) {
    warnings.push('PLAN.md: confiança fora do intervalo 0–100%');
  }
  return {
    hasSection: true,
    bestPlan: best ? best[1].toLowerCase().replace('nao', 'não') : null,
    confidence: parsedConfidence,
    warnings,
  };
}

/**
 * @param {{
 *   hasSection: boolean,
 *   bestPlan: string | null,
 *   confidence: number | null,
 *   warnings: string[],
 * }} info
 * @param {number} threshold
 * @returns {string[]}
 */
function planSelfEvaluationWarningsFromInfo(info, threshold, lean = false) {
  if (lean && info && !info.hasSection) return [];
  const warns = [...info.warnings];
  if (info.bestPlan === 'não') warns.push('PLAN.md: autoavaliação declara que este não é o melhor plano atual');
  if (info.confidence != null && !isExecutablePlanConfidence(info.confidence, threshold)) {
    const normalizedThreshold = normalizePlanConfidenceThreshold(threshold);
    warns.push(`PLAN.md: confiança ${info.confidence}% não supera o limiar executável (>${normalizedThreshold}%)`);
  }
  return warns;
}

/**
 * @param {string} planPath
 * @param {number} threshold
 * @returns {string[]}
 */
function planSelfEvaluationWarnings(planPath, threshold) {
  if (!fs.existsSync(planPath)) return [];
  return planSelfEvaluationWarningsFromInfo(parsePlanSelfEvaluation(planPath), threshold);
}

/**
 * @param {{
 *   applicable: boolean,
 *   implementationPackReady: boolean,
 *   referenceAnchorsReady: boolean,
 *   fixturePackReady: boolean,
 *   visualInputReadiness?: string,
 *   visualInputsReady?: boolean,
 *   executionRationalityReady: boolean,
 *   criticalExecutionGaps: string[],
 *   implementationPack: { path?: string | null, tasks?: unknown[] } | null,
 *   referenceAnchors: { path?: string | null, anchors?: unknown[], missingCriticalCount?: number } | null,
 *   fixturePack: { path?: string | null, fixtures?: unknown[] } | null,
 *   visualInputs?: { path?: string | null, inputCount?: number, criticalInputCount?: number } | null,
 * }} summary
 * @returns {string[]}
 */
function executionRationalityWarningsFromSummary(summary) {
  if (!summary || !summary.applicable) return [];
  /** @type {string[]} */
  const warns = [];
  if (!summary.implementationPackReady) {
    warns.push(`IMPLEMENTATION-PACK não está pronto em ${summary.implementationPack && summary.implementationPack.path ? summary.implementationPack.path : '.oxe/IMPLEMENTATION-PACK.json'}`);
  }
  if (!summary.referenceAnchorsReady) {
    warns.push(`REFERENCE-ANCHORS não está pronto em ${summary.referenceAnchors && summary.referenceAnchors.path ? summary.referenceAnchors.path : '.oxe/REFERENCE-ANCHORS.md'}`);
  }
  if (!summary.fixturePackReady) {
    warns.push(`FIXTURE-PACK não está pronto em ${summary.fixturePack && summary.fixturePack.path ? summary.fixturePack.path : '.oxe/FIXTURE-PACK.json'}`);
  }
  if (summary.visualInputReadiness === 'blocked') {
    warns.push(`VISUAL-INPUTS bloqueado em ${summary.visualInputs && summary.visualInputs.path ? summary.visualInputs.path : '.oxe/investigations/visual/VISUAL-INPUTS.json'}`);
  }
  if (Array.isArray(summary.criticalExecutionGaps) && summary.criticalExecutionGaps.length) {
    warns.push(...summary.criticalExecutionGaps);
  }
  return Array.from(new Set(warns));
}

/**
 * @param {string} target
 * @param {string | null} activeSession
 * @returns {string[]}
 */
function sessionWarnings(target, activeSession) {
  if (!activeSession) return [];
  const base = oxePaths(target);
  const scoped = scopedOxePaths(target, activeSession);
  /** @type {string[]} */
  const warns = [];
  // sNNN-slug (session.md) ou o id de um card (oxe-cc session create OXE-294): os dois formatos aceitos
  if (!/^sessions\/(?:s\d{3}-|[A-Z][A-Z0-9]+-\d+(?:-[A-Za-z0-9._-]+)?$)/.test(activeSession)) {
    warns.push(`active_session "${activeSession}" não segue o formato sessions/sNNN-slug (nem sessions/<CARD>, ex. sessions/OXE-294)`);
  }
  if (!fs.existsSync(scoped.sessionRoot)) {
    warns.push(`active_session aponta para ${activeSession}, mas a pasta da sessão não existe em .oxe/`);
    return warns;
  }
  if (!fs.existsSync(scoped.sessionManifest)) warns.push(`Sessão ativa ${activeSession} sem SESSION.md`);
  if (!fs.existsSync(base.sessionsIndex)) warns.push('Sessão ativa definida, mas .oxe/SESSIONS.md não existe');
  return warns;
}

/**
 * @param {string} target
 * @returns {string[]}
 */
function installationCompletenessWarnings(target) {
  const p = oxePaths(target);
  /** @type {string[]} */
  const warns = [];
  if (!fs.existsSync(p.oxe)) return warns;
  // Lazy scaffolding: o núcleo do `.oxe/` é só STATE.md, config.json e README.md.
  // Os demais artefatos/pastas (global/, sessions/, capabilities/, investigations/,
  // EXECUTION-RUNTIME.md, CHECKPOINTS.md, ACTIVE-RUN.json, runs/, OXE-EVENTS.ndjson)
  // nascem sob demanda no primeiro uso do workflow correspondente. A simples
  // ausência NÃO é um problema — não emitir avisos por isso. Inconsistências
  // reais (STATE diz X mas o artefato não existe) são detectadas em runtimeWarnings.
  // Azure é opt-in explícito: se o contexto está habilitado mas o inventário não
  // foi sincronizado, isso é um sinal legítimo e permanece como aviso.
  if (azure.isAzureContextEnabled(target)) {
    const azurePaths = azure.azurePaths(target);
    if (!fs.existsSync(azurePaths.root)) warns.push('.oxe/cloud/azure/ ausente');
    if (!fs.existsSync(azurePaths.operationsDir)) warns.push('.oxe/cloud/azure/operations/ ausente');
    if (!fs.existsSync(azurePaths.profile)) warns.push('.oxe/cloud/azure/profile.json ausente');
    if (!fs.existsSync(azurePaths.authStatus)) warns.push('.oxe/cloud/azure/auth-status.json ausente');
  }
  return warns;
}

/**
 * @param {string} stateText
 * @param {ReturnType<typeof scopedOxePaths>} p
 * @returns {string[]}
 */
function runtimeWarnings(stateText, p) {
  /** @type {string[]} */
  const warns = [];
  const checkpointPending = /\*\*checkpoint_status:\*\*\s*`?pending_approval`?/i.test(stateText);
  const runtimeBlocked = /\*\*runtime_status:\*\*\s*`?(blocked|waiting_approval|failed)`?/i.test(stateText);
  if (checkpointPending && !fs.existsSync(p.checkpoints)) {
    warns.push('STATE.md indica checkpoint pendente, mas o índice de checkpoints não existe');
  }
  if (runtimeBlocked && !fs.existsSync(p.runtime)) {
    warns.push('STATE.md indica runtime bloqueado, mas EXECUTION-RUNTIME.md não existe');
  }
  if (fs.existsSync(p.runtime)) {
    const raw = fs.readFileSync(p.runtime, 'utf8');
    if (!/##\s*Checkpoints/i.test(raw)) warns.push('EXECUTION-RUNTIME.md sem seção "Checkpoints"');
    if (!/##\s*Agentes ativos/i.test(raw)) warns.push('EXECUTION-RUNTIME.md sem seção "Agentes ativos"');
    if (!/Run ID/i.test(raw)) warns.push('EXECUTION-RUNTIME.md sem referência explícita de Run ID');
    if (!/Tracing operacional/i.test(raw)) warns.push('EXECUTION-RUNTIME.md sem seção "Tracing operacional"');
  }
  // ACTIVE-RUN.json / OXE-EVENTS.ndjson nascem sob demanda quando o runtime roda
  // pela primeira vez. A ausência é estado normal pré-execução — não avisar.
  const runState = operational.readRunState(path.dirname(p.oxe), p.activeSession || null);
  const checkpointRows = [];
  if (fs.existsSync(p.checkpoints)) {
    const checkpointText = fs.readFileSync(p.checkpoints, 'utf8');
    for (const line of checkpointText.split('\n')) {
      const match = line.match(/^\|\s*(CP-[^|]+)\|\s*[^|]*\|\s*[^|]*\|\s*[^|]*\|\s*([^|]+)\|/i);
      if (!match) continue;
      checkpointRows.push({ id: match[1].trim(), status: match[2].trim() });
    }
  }
  for (const warn of operational.runtimeStateWarnings(runState, checkpointRows)) warns.push(warn);
  return warns;
}

/**
 * @param {ReturnType<typeof scopedOxePaths>} p
 * @returns {string[]}
 */
function capabilityWarnings(p) {
  /** @type {string[]} */
  const warns = [];
  if (fs.existsSync(p.capabilitiesDir) && !fs.existsSync(p.capabilitiesIndex)) {
    warns.push('Existem capabilities em .oxe/capabilities/, mas .oxe/CAPABILITIES.md não existe');
  }
  for (const warn of operational.capabilityCatalogWarnings(path.dirname(p.oxe))) warns.push(warn);
  return warns;
}

/**
 * @param {ReturnType<typeof scopedOxePaths>} p
 * @returns {string[]}
 */
function investigationWarnings(p) {
  /** @type {string[]} */
  const warns = [];
  if (fs.existsSync(p.investigationsDir) && !fs.existsSync(p.investigationsIndex)) {
    warns.push('Existe pasta de investigações, mas falta o índice INVESTIGATIONS.md');
  }
  return warns;
}

/**
 * @param {string} stateText
 * @param {ReturnType<typeof scopedOxePaths>} p
 * @returns {string[]}
 */
function planReviewWarnings(stateText, p) {
  /** @type {string[]} */
  const warns = [];
  const reviewStatus = parsePlanReviewStatus(stateText);
  if (fs.existsSync(p.plan) && !reviewStatus) {
    warns.push('PLAN.md existe, mas STATE.md não declara plan_review_status');
  }
  if (reviewStatus && !fs.existsSync(p.planReview)) {
    warns.push('STATE.md declara revisão do plano, mas PLAN-REVIEW.md não existe');
  }
  if (reviewStatus === 'needs_revision' || reviewStatus === 'rejected') {
    warns.push(`Plano em estado ${reviewStatus} — revisão adicional necessária antes de executar`);
  }
  return warns;
}

/**
 * Próximo passo único (espelha o workflow next.md).
 * @param {string} target
 * @param {{ discuss_before_plan?: boolean }} cfg
 */
/**
 * Programa por fases (1.19): com PROGRAM.json, o próximo passo é o da fase ativa — "Fase 2/4 —
 * planejar" — e nunca reaproveita o PLAN/run da fase anterior. Programa concluído → roteamento normal.
 */
/**
 * Bench B60: a defect CR reopened F4 and nobody told the human — the next three steps (plan/execute/verify of "F5")
 * ran on F4 for nothing. A reopened phase (status ≠ closed, with a reopen in its history) leads the reason, and the
 * step carries `alert` so hosts and agents show it before acting.
 */
function suggestProgramStep(target, activeSession, activeRun) {
  const step = suggestProgramStepInner(target, activeSession, activeRun);
  if (!step || !step.program || !step.program.phase) return step;
  try {
    const st = operational.runtimeProgramStatus(target, activeSession);
    const ph = st && st.state && Array.isArray(st.state.phases) ? st.state.phases.find((p) => p.id === step.program.phase) : null;
    const last = ph && ph.status !== 'closed' && ph.status !== 'pending' && Array.isArray(ph.history) ? [...ph.history].reverse().find((h) => h && h.reopened_at) : null;
    if (last) {
      const alert = `${ph.id} foi REABERTA${last.cr ? ` por ${last.cr}` : ''} em ${String(last.reopened_at).slice(0, 16).replace('T', ' ')} (fechada antes em ${String(last.closed_at || '').slice(0, 10) || '—'}): avise o usuário antes de seguir — nenhuma outra fase começa enquanto ${ph.id} não fechar de novo`;
      return { ...step, alert, reason: `⚠ ${alert}. ${step.reason}` };
    }
  } catch { /* the alert is auxiliary */ }
  return step;
}

function suggestProgramStepInner(target, activeSession, activeRun) {
  let status;
  try {
    status = operational.runtimeProgramStatus(target, activeSession);
  } catch {
    return null;
  }
  if (!status || !status.exists || !status.progress || !status.progress.phase) return null;
  const { state, progress } = status;
  const phase = progress.phase;
  const label = `Fase ${progress.index}/${progress.total} — ${phase.id} (${phase.title})`;
  const programArtifacts = ['.oxe/program/PROGRAM.json'];
  if (!state.active_phase || phase.status === 'pending') {
    return {
      step: 'program-start',
      cursorCmd: `oxe-cc runtime program start --phase ${phase.id}`,
      reason: `${label}: pronta para iniciar (${progress.closed} fase(s) fechada(s)).`,
      artifacts: programArtifacts,
      program: { phase: phase.id, index: progress.index, total: progress.total },
    };
  }
  const program = { phase: phase.id, index: progress.index, total: progress.total };
  let openChanges = [];
  try {
    openChanges = operational.runtimeChanges(target, activeSession).filter((cr) => cr.status === 'open' && cr.class !== 'new_scope' && (!cr.phase || cr.phase === phase.id));
  } catch {
    openChanges = [];
  }
  if (openChanges.length && phase.status !== 'executing') {
    return {
      step: 'plan',
      cursorCmd: '/oxe-plan --replan',
      reason: `${label}: ${openChanges.length} change request(s) aberto(s) — ${openChanges.map((cr) => `${cr.id} ${cr.class}`).join(', ')}. Planeje o teste de aceite que resolve cada um (resolves) e só as tarefas impactadas.`,
      artifacts: ['.oxe/program/changes.ndjson'],
      program,
    };
  }
  if (phase.status === 'planning') {
    // Só o PLAN.json declara a fase: um PLAN.md antigo é o plano da fase anterior.
    const planJsonPath = path.join(path.dirname(status.paths.plan || path.join(target, '.oxe', 'PLAN.md')), 'PLAN.json');
    let planPhase = null;
    try {
      planPhase = JSON.parse(fs.readFileSync(planJsonPath, 'utf8')).phase || null;
    } catch {
      planPhase = null;
    }
    if (planPhase === phase.id) {
      // Bench B27/B44: on the manual path the phase stays `planning` until a verify; finished work goes to verify.
      let work = null;
      try { work = operational.runtimePhaseWork(target, activeSession); } catch { work = null; }
      if (work && work.complete) {
        return { step: 'verify', cursorCmd: '/oxe-verify', reason: `${label}: todas as tarefas da fase concluídas — verificar (o verify roda os critérios e a regressão das fases anteriores).`, artifacts: ['.oxe/PLAN.json', ...programArtifacts], program };
      }
      return { step: 'execute', cursorCmd: '/oxe-execute', reason: `${label}: plano da fase pronto — executar.`, artifacts: ['.oxe/PLAN.json'], program };
    }
    // 1.21.2: a draft RFC of the phase, or rfc.required with risk, is decided before the plan.
    let rfc = null;
    try { rfc = require('./oxe-journey.cjs').rfcStep(target, activeSession, phase, { label, program }); } catch { rfc = null; }
    if (rfc) return rfc;
    return {
      step: 'plan',
      cursorCmd: '/oxe-plan',
      reason: `${label}: planejar só esta fase (A*: ${phase.acceptance.join(', ') || '—'}) e gravar PLAN.json com "phase": "${phase.id}".`,
      artifacts: programArtifacts,
      program,
    };
  }
  if (phase.status === 'executing') {
    // delivery.close "ci": the work done, the phase closes on its CI (no final verify)
    let ciClose = null;
    try { ciClose = require('./oxe-journey.cjs').ciCloseStep(target, activeSession, phase, { label, program }); } catch { ciClose = null; }
    if (ciClose) return ciClose;
    // item 1: every task of the phase done → the verify (it moves the phase to verifying), never execute again
    let work = null;
    try { work = operational.runtimePhaseWork(target, activeSession); } catch { work = null; }
    if (work && work.complete) {
      return { step: 'verify', cursorCmd: '/oxe-verify', reason: `${label}: todas as tarefas da fase concluídas — verificar (o verify roda os critérios e a regressão das fases anteriores).`, artifacts: ['.oxe/PLAN.json', ...programArtifacts], program };
    }
    return { step: 'execute', cursorCmd: '/oxe-execute', reason: `${label}: em execução — concluir as tarefas pendentes; depois /oxe-verify.`, artifacts: programArtifacts, program };
  }
  if (phase.status === 'verifying') {
    // delivery.close "ci" set while the phase was already verifying (R42): the CI close decides here too
    let ciCloseV = null;
    try { ciCloseV = require('./oxe-journey.cjs').ciCloseStep(target, activeSession, phase, { label, program }); } catch { ciCloseV = null; }
    if (ciCloseV) return ciCloseV;
    const runChecks = activeRun && Array.isArray(activeRun.verification_check_results) ? activeRun.verification_check_results : [];
    const onlyManualPending = activeRun && activeRun.status === 'blocked' && runChecks.length > 0
      && runChecks.every((c) => c.status === 'pass' || (c.status === 'skip' && c.skip_reason === 'needs_structured_check'));
    if (onlyManualPending) {
      const manual = runChecks.filter((c) => c.status === 'skip').map((c) => String(c.acceptance_ref || c.check_id).toUpperCase());
      return {
        step: 'signoff',
        cursorCmd: `oxe-cc runtime signoff --phase ${phase.id} --criteria ${manual.join(',')} --by <quem>`,
        reason: `${label}: checks automáticos verdes; falta o UAT/aceite humano de ${manual.join(', ')} (sign-off com evidência).`,
        artifacts: programArtifacts,
        program,
      };
    }
    // Bench B32/B35: a passed verify with the plan's tasks not done leaves the run `running` — say which tasks and
    // the command, instead of "verify reprovou".
    if (activeRun && activeRun.status === 'running' && activeRun.verification_status === 'passed') {
      let work = null;
      try { work = operational.runtimePhaseWork(target, activeSession); } catch { work = null; }
      const pending = work && Array.isArray(work.pending) ? work.pending : [];
      if (pending.length) {
        return {
          step: 'commit-task',
          // lean 1.1: one command does the rest (commit of each task with OXE-Task, done, handoff draft, close)
          cursorCmd: 'oxe-cc phase close',
          reason: `${label}: verify verde, mas ${pending.join(', ')} sem commit OXE-Task no PLAN.json — rode oxe-cc phase close (commita as tarefas pendentes, marca done e fecha a fase; sem agente).`,
          artifacts: ['.oxe/PLAN.json', ...programArtifacts],
          program,
        };
      }
    }
    if (activeRun && (activeRun.status === 'completed' || (activeRun.verification_status === 'passed' && (() => { try { return operational.runtimePhaseWork(target, activeSession).complete; } catch { return false; } })()))) {
      // 1.21.2: with delivery.mode "pr", the green verify goes PR → CI/merge → deploy before the close.
      let delivery = null;
      try { delivery = require('./oxe-journey.cjs').deliveryStep(target, activeSession, phase, { label, program }); } catch { delivery = null; }
      if (delivery) return delivery;
      // 1.23.1 (bench 29/11/2026): a close that is going to fail on missing human evidence is not the next step
      let human = [];
      try { human = operational.pendingHumanEvidence(target, activeSession, phase); } catch { human = []; }
      if (human.length) {
        return {
          step: 'signoff',
          cursorCmd: `oxe-cc runtime signoff --phase ${phase.id} --criteria ${human.join(',')} --by <quem> --evidence <caminho|url>`,
          reason: `${label}: verify verde, mas ${human.join(', ')} pedem evidência humana explícita (a SPEC marca esses critérios como julgamento ou prova extra) — o program close reprova sem ela. Quem assina é uma pessoa, não o agente.`,
          artifacts: programArtifacts,
          program,
        };
      }
      return {
        step: 'program-close',
        cursorCmd: 'oxe-cc runtime program close',
        reason: `${label}: verify verde — fechar a fase (regressão, contratos e commit).`,
        artifacts: programArtifacts,
        program,
      };
    }
    return {
      step: 'execute',
      cursorCmd: '/oxe-execute',
      reason: `${label}: verify reprovou (${activeRun ? activeRun.status : 'sem run'}) — corrigir e verificar de novo; regressões de fases anteriores contam.`,
      artifacts: programArtifacts,
      program,
    };
  }
  return null;
}

function suggestNextStep(target, cfg = {}) {
  const base = oxePaths(target);
  const stateText = fs.existsSync(base.state) ? fs.readFileSync(base.state, 'utf8') : '';
  const activeSession = parseActiveSession(stateText);
  const p = resolvedReadableOxePaths(target, activeSession);
  const discussBefore = Boolean(cfg.discuss_before_plan);
  const threshold = normalizePlanConfidenceThreshold(cfg.plan_confidence_threshold);
  const has = (/** @type {string} */ f) => fs.existsSync(f);
  const mapsComplete = EXPECTED_CODEBASE_MAPS.every((f) => has(path.join(p.codebase, f)));
  const azureActive = azure.isAzureContextEnabled(target, cfg);
  const activeRun = operational.readRunState(target, activeSession);
  const workspaceInfo = detectWorkspaceMode(target);

  if (!has(p.oxe) || !has(p.state)) {
    return {
      step: 'scan',
      // 1.21.2: never a legacy command as the first step (/oxe-scan is /oxe-spec --refresh now)
      cursorCmd: 'oxe-cc init-oxe',
      reason: 'Pasta .oxe/ ou STATE.md ausente — inicialize com oxe-cc init-oxe; depois /oxe diz o próximo passo',
      artifacts: ['.oxe/'],
    };
  }

  const phase = parseStatePhase(stateText);
  if (shouldSuppressExecutionWorkspaceGates(workspaceInfo.workspaceMode, phase, activeSession, activeRun)) {
    const release = require('./oxe-release.cjs');
    const readiness = release.inspectReleaseReadiness(target, { packageRoot: target });
    return {
      step: 'doctor',
      cursorCmd: 'oxe-cc doctor --release --write-manifest',
      reason: readiness.ok
        ? 'Repositório do pacote OXE detectado — o próximo passo operacional é validar/publicar a release, não replanejar um workspace de entrega.'
        : `Repositório do pacote OXE detectado — trate primeiro os blockers de release (${readiness.blockers[0] || 'release readiness incompleta'}).`,
      artifacts: [
        '.oxe/release/release-manifest.json',
        '.oxe/release/runtime-smoke-report.json',
        '.oxe/release/runtime-real-report.json',
        '.oxe/release/recovery-fixture-report.json',
        '.oxe/release/multi-agent-soak-report.json',
        '.oxe/release/multi-agent-real-report.json',
      ],
    };
  }

  // OXB-C20 #6: an active (or recently completed on this branch) `.oxe/quick/` record takes precedence over
  // a stale/closed `PROGRAM.json` from an older phase in reused worktrees.
  let activeQuick = null;
  try { activeQuick = require('./oxe-quick.cjs').activeOnWorktree(target); } catch { activeQuick = null; }
  if (activeQuick && activeQuick.state === 'open') {
    const q = activeQuick.quick;
    return {
      step: 'quick',
      cursorCmd: 'oxe-cc quick done --verify "<comando>"',
      reason: `Quick ${q.id}${q.key ? ` (${q.key})` : ''} aberto — conclua as alterações e feche com oxe-cc quick done --verify "<comando>" (ou /oxe-verify)`,
      artifacts: ['.oxe/QUICK.md', '.oxe/quick/current.json'],
    };
  }
  // a quick done on this branch: only a delivery still pending (PR, CI/merge, deploy) comes before the rest; the closed
  // cycle is said below (closedQuick), after recovery / upstream / program
  if (activeQuick && activeQuick.state === 'done') {
    const qd = quickDeliveryStep(target, activeSession, activeQuick.quick, p, cfg);
    if (qd && !qd.delivered) return qd;
  }
  // 1.21.2: guided recovery — a pause, a failed checkpoint, an open spec gap, a deferral or a red verify comes first,
  // with the exact command out of it (the happy path below assumed nothing had failed)
  let recovery = null;
  try { recovery = require('./oxe-recovery.cjs').recoveryStep(target, activeSession); } catch { recovery = null; }
  if (recovery) return recovery;

  // 1.21.2: the upstream of the guided journey — MCP queue, grill, spec approval, ALM stories/tasks.
  let upstream = null;
  try { upstream = require('./oxe-journey.cjs').upstreamStep(target, activeSession, cfg); } catch { upstream = null; }
  if (upstream) return upstream;

  const programStep = suggestProgramStep(target, activeSession, activeRun);
  if (programStep) return programStep;

  // item 9: a QUICK.md whose quick is closed (done, promoted, abandoned) is no longer "quick active": without this the
  // step fell to "/oxe-execute" forever after `quick done` / `quick promote`
  const closedQuick = closedQuickOf(target, p);
  // a SPEC written after the closed quick is the next demand already under way: the normal routing follows it
  const mtimeOf = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  const specAfterQuick = closedQuick && has(p.spec) && mtimeOf(p.spec) > mtimeOf(p.quick) + 1000;
  if (closedQuick && !has(p.plan) && !specAfterQuick) {
    const q = closedQuick;
    const qd = q.status === 'done' ? quickDeliveryStep(target, activeSession, q, p, cfg) : null;
    if (qd && !qd.delivered) return qd;
    let openCr = null;
    try { openCr = openChangeStep(target, activeSession, 'Quick entregue'); } catch { openCr = null; }
    if (openCr) return openCr;
    const what = q.status === 'done' ? (qd && qd.how ? `entregue (${qd.how})` : 'concluído sem commit (nada precisou mudar)') : q.status === 'abandoned' ? 'abandonado' : q.status;
    return {
      step: 'next',
      cursorCmd: '/oxe-spec',
      reason: `Quick ${q.id}${q.key ? ` (${q.key})` : ''} ${what} — ciclo fechado. Nova demanda: /oxe-spec (ou /oxe-quick para tarefa pequena).`,
      artifacts: ['.oxe/QUICK.md', `.oxe/quick/${q.id}.json`],
      delivered: q.status === 'done',
    };
  }

  let closedProgram = null;
  try {
    const ps = operational.runtimeProgramStatus(target, activeSession);
    if (ps && ps.exists && ps.progress && ps.progress.total > 0 && ps.progress.closed === ps.progress.total && !ps.progress.phase) {
      closedProgram = ps;
    }
  } catch { closedProgram = null; }
  if (closedProgram && phase !== 'quick_active') {
    // item 8: a CR / defect opened after the program closed (one that did not reopen a phase) is the next step
    let openCr = null;
    try { openCr = openChangeStep(target, activeSession, `Programa concluído (${closedProgram.progress.closed}/${closedProgram.progress.total})`); } catch { openCr = null; }
    if (openCr) return openCr;
    return {
      step: 'next',
      cursorCmd: '/oxe-spec',
      reason: `Programa concluído (${closedProgram.progress.closed}/${closedProgram.progress.total} fase(s) fechada(s)) — use /oxe-spec ou /oxe-quick para nova entrega.`,
      artifacts: ['.oxe/program/PROGRAM.json', '.oxe/STATE.md'],
      delivered: true,
    };
  }

  // item 3: right after init-oxe the next step is the spec, never /oxe again (the /oxe → /oxe loop). The /oxe-spec
  // maps the codebase itself when the repo has code (--refresh is inside it).
  if (!has(p.quick) && !has(p.spec) && !has(p.plan)) {
    return {
      step: 'spec',
      cursorCmd: '/oxe-spec',
      reason: 'Projeto inicializado e sem SPEC/PLAN — comece pela spec com /oxe-spec (descoberta uma pergunta por vez); para uma tarefa pequena e pontual, /oxe-quick.',
      artifacts: ['.oxe/STATE.md', '.oxe/SPEC.md'],
    };
  }

  // Com PLAN pronto, mapas ausentes não justificam scan (greenfield nunca tem codebase a mapear). Item 4: nem com a
  // SPEC aprovada (o contexto já foi lido para escrevê-la), nem num repo sem código (greenfield).
  let specApprovedNow = false;
  try { const ap = operational.specApproval(target, activeSession); specApprovedNow = Boolean(ap && !ap.changed_since); } catch { specApprovedNow = false; }
  if (!mapsComplete && !has(p.quick) && !has(p.plan) && !specApprovedNow && looksBrownfield(target)) {
    return {
      step: 'scan',
      cursorCmd: '/oxe-spec --refresh',
      reason: 'Mapas do codebase incompletos e sem QUICK.md — atualize o contexto (/oxe-spec --refresh)',
      artifacts: ['.oxe/codebase/'],
    };
  }

  if (azureActive) {
    const azureHealth = azure.azureDoctor(target, cfg, {
      autoInstall: false,
      write: false,
    });
    if (!azureHealth.authStatus || !azureHealth.authStatus.login_active) {
      return {
        step: 'azure-auth',
        cursorCmd: 'npx oxe-cc azure auth login',
        reason: 'Contexto Azure ativo, mas sem sessão Azure CLI autenticada',
        artifacts: ['.oxe/cloud/azure/profile.json', '.oxe/cloud/azure/auth-status.json'],
      };
    }
    if (!azureHealth.profile || !azureHealth.profile.subscription_id) {
      return {
        step: 'azure-auth',
        cursorCmd: 'npx oxe-cc azure auth set-subscription --subscription <id-ou-nome>',
        reason: 'Contexto Azure ativo, mas a subscription operacional ainda não está definida',
        artifacts: ['.oxe/cloud/azure/profile.json', '.oxe/cloud/azure/auth-status.json'],
      };
    }
    const maxAgeHours = cfg.azure && cfg.azure.inventory_max_age_hours != null
      ? Number(cfg.azure.inventory_max_age_hours)
      : 24;
    const syncedAt = Date.parse(String(azureHealth.inventory && azureHealth.inventory.synced_at || ''));
    const staleInventory =
      !azureHealth.inventory ||
      (maxAgeHours > 0 && !Number.isNaN(syncedAt) && ((Date.now() - syncedAt) / (1000 * 60 * 60)) > maxAgeHours);
    if (staleInventory) {
      return {
        step: 'azure-sync',
        cursorCmd: 'npx oxe-cc azure sync',
        reason: 'Contexto Azure ativo, mas o inventário está ausente ou stale',
        artifacts: ['.oxe/cloud/azure/inventory.json', '.oxe/cloud/azure/INVENTORY.md'],
      };
    }
  }

  if (!closedQuick && (phase === 'quick_active' || (has(p.quick) && !has(p.plan)))) {
    return {
      step: 'execute',
      cursorCmd: '/oxe-execute',
      reason: 'Modo QUICK ativo ou PLAN ausente — execute passos do QUICK.md, depois /oxe-verify; se o trabalho cresceu, use /oxe-spec',
      artifacts: ['.oxe/QUICK.md', '.oxe/STATE.md'],
    };
  }


  if (!has(p.spec)) {
    return {
      step: 'spec',
      cursorCmd: '/oxe-spec',
      reason: 'Sem SPEC.md — defina o contrato antes do plano (ou /oxe-quick para trabalho pontual)',
      artifacts: ['.oxe/SPEC.md'],
    };
  }

  // item 4: SPEC aprovada com ROADMAP de 2+ fases e sem programa → program init (spec.md, depois da aprovação)
  let programInit = null;
  try { programInit = require('./oxe-journey.cjs').programInitStep(target, activeSession); } catch { programInit = null; }
  if (programInit) return programInit;

  if (discussBefore && !has(p.discuss)) {
    return {
      step: 'discuss',
      cursorCmd: '/oxe-discuss',
      reason: 'discuss_before_plan está ativo e DISCUSS.md não existe — alinhe decisões antes do plano',
      artifacts: ['.oxe/DISCUSS.md'],
    };
  }

  if (!has(p.plan)) {
    // item 18: with rfc advisory, the RFC the grill asked for is named in the plan step (it never blocks it)
    let rfcHint = null;
    try { rfcHint = require('./oxe-journey.cjs').grillRfcHint(target, activeSession, cfg); } catch { rfcHint = null; }
    return {
      step: 'plan',
      cursorCmd: '/oxe-plan',
      reason: `SPEC existe mas PLAN.md não — gere o plano com verificação por tarefa${rfcHint ? ` (${rfcHint})` : ''}`,
      artifacts: ['.oxe/PLAN.md'],
    };
  }

  const selfEval = parsePlanSelfEvaluation(p.plan);
  const lean = isLeanCeremony(target, cfg);
  const selfEvalWarnings = planSelfEvaluationWarningsFromInfo(selfEval, threshold, lean);
  if (!hasExecutablePlanSelfEvaluation(selfEval, threshold, lean)) {
    return {
      step: 'plan',
      cursorCmd: '/oxe-plan --replan',
      reason: selfEvalWarnings[0]
        ? `${selfEvalWarnings[0]} — replaneje antes de executar`
        : `O plano atual ainda não passou no gate executável (> ${threshold}%)`,
      artifacts: ['.oxe/PLAN.md', '.oxe/STATE.md'],
    };
  }

  const executionRationality = rationality.buildExecutionRationality({
    lean: isLeanCeremony(target, cfg),
    plan: p.plan,
    planAgents: p.planAgents,
    implementationPackJson: p.implementationPackJson,
    implementationPackMd: p.implementationPackMd,
    referenceAnchors: p.referenceAnchors,
    fixturePackJson: p.fixturePackJson,
    fixturePackMd: p.fixturePackMd,
    spec: p.spec,
    visualInputsJson: p.visualInputsJson,
    visualInputsMd: p.visualInputsMd,
  });
  if (
    shouldEnforceExecutionRationalityGate(phase)
    && executionRationality.applicable
    && !executionRationality.executionRationalityReady
  ) {
    const reason = executionRationality.criticalExecutionGaps[0]
      || 'Artefatos racionais de execução ainda não estão íntegros';
    return {
      step: 'plan',
      cursorCmd: '/oxe-plan --replan',
      reason: `${reason} — replaneje antes de executar`,
      artifacts: [
        '.oxe/PLAN.md',
        '.oxe/IMPLEMENTATION-PACK.json',
        '.oxe/REFERENCE-ANCHORS.md',
        '.oxe/FIXTURE-PACK.json',
      ],
    };
  }

  const reviewStatus = parsePlanReviewStatus(stateText);
  if (phase === 'plan_ready' && (reviewStatus === 'needs_revision' || reviewStatus === 'rejected')) {
    return {
      step: 'plan',
      cursorCmd: '/oxe-plan --replan',
      reason: `Revisão do plano em estado ${reviewStatus} — ajuste o plano antes de executar`,
      artifacts: ['.oxe/PLAN.md', '.oxe/PLAN-REVIEW.md', '.oxe/STATE.md'],
    };
  }
  // item 6: plan_review_status is only written by the dashboard; the review is a step only when the project asks for
  // it (review.plan_required: true in the config) or a review was started (draft / in_review)
  const reviewRequired = Boolean(cfg.review && typeof cfg.review === 'object' && cfg.review.plan_required === true);
  if (phase === 'plan_ready' && ((reviewRequired && !reviewStatus) || reviewStatus === 'draft' || reviewStatus === 'in_review')) {
    return {
      step: 'dashboard',
      cursorCmd: '/oxe-dashboard',
      reason: 'Plano pronto, mas ainda não passou por revisão/aprovação visual',
      artifacts: ['.oxe/PLAN.md', '.oxe/PLAN-REVIEW.md', '.oxe/STATE.md'],
    };
  }
  if (activeRun && activeRun.status === 'waiting_approval') {
    return {
      step: 'dashboard',
      cursorCmd: '/oxe-dashboard',
      reason: 'ACTIVE-RUN está aguardando aprovação formal antes de continuar',
      artifacts: ['.oxe/ACTIVE-RUN.json', '.oxe/CHECKPOINTS.md', '.oxe/OXE-EVENTS.ndjson'],
    };
  }
  if (activeRun && activeRun.status === 'paused') {
    return {
      step: 'execute',
      cursorCmd: '/oxe-execute',
      reason: 'ACTIVE-RUN está pausado — retome a execução a partir do cursor atual',
      artifacts: ['.oxe/ACTIVE-RUN.json', '.oxe/EXECUTION-RUNTIME.md'],
    };
  }

  if (/\*\*checkpoint_status:\*\*\s*`?pending_approval`?/i.test(stateText)) {
    return {
      step: 'execute',
      cursorCmd: '/oxe-execute',
      reason: 'Há checkpoint pendente de aprovação — resolva a aprovação antes de avançar a execução',
      artifacts: ['.oxe/CHECKPOINTS.md', '.oxe/STATE.md'],
    };
  }

  // item 1 (sem programa): todas as tarefas do PLAN.json feitas → /oxe-verify, não /oxe-execute de novo
  let planWork = null;
  try { planWork = operational.runtimePhaseWork(target, activeSession); } catch { planWork = null; }
  if (!has(p.verify) && planWork && planWork.complete) {
    return {
      step: 'verify',
      cursorCmd: '/oxe-verify',
      reason: 'Todas as tarefas do plano concluídas — rode /oxe-verify (valida os critérios e fecha o ciclo com a retro automática)',
      artifacts: ['.oxe/PLAN.json', '.oxe/VERIFY.md'],
    };
  }

  if (!has(p.verify)) {
    return {
      step: 'execute',
      cursorCmd: '/oxe-execute',
      reason: 'PLAN.md existe e VERIFY.md ainda não — execute a onda atual no agente; depois rode /oxe-verify',
      artifacts: ['.oxe/PLAN.md', '.oxe/STATE.md'],
    };
  }

  const verifyText = fs.readFileSync(p.verify, 'utf8');
  const phaseLow = (phase || '').toLowerCase();
  // the STATE template of init-oxe lists every phase in one legend line ("`plan_ready` | … | `verify_failed`"): that
  // line is not the state — only a line naming verify_failed alone counts (or the parsed phase)
  const failedLine = stateText.split(/\r?\n/).some((l) => /\bverify_failed\b/i.test(l) && !/\|/.test(l));
  if (phaseLow === 'verify_failed' || failedLine) {
    return {
      step: 'plan',
      cursorCmd: '/oxe-plan',
      reason: 'STATE indica verify_failed — leia VERIFY.md e SUMMARY.md, corrija ou replaneje (--replan)',
      artifacts: ['.oxe/VERIFY.md', '.oxe/PLAN.md'],
    };
  }

  const gapM = verifyText.match(/##+\s*Gaps\s*\n([\s\S]*?)(?=\n##+\s[^#]|$)/im);
  if (gapM) {
    const gb = gapM[1].trim();
    const low = gb.toLowerCase();
    const negligible =
      gb.length < 12 ||
      /^(nenhum|none|n\/a)\b|^-\s*nenhum|^sem gaps\b|^não há gaps\b|^não ha gaps\b/m.test(low);
    if (!negligible) {
      return {
        step: 'plan',
        cursorCmd: '/oxe-plan',
        reason: 'VERIFY.md lista gaps com conteúdo — trate ou replaneje; atualize SUMMARY.md se aplicável',
        artifacts: ['.oxe/VERIFY.md'],
      };
    }
  }

  if (/\b(falhou|fail)\b/i.test(verifyText) && /\|\s*(não|no|false)\s*\|/i.test(verifyText)) {
    return {
      step: 'plan',
      cursorCmd: '/oxe-plan',
      reason: 'VERIFY.md indica verificações não aprovadas — corrija ou replaneje',
      artifacts: ['.oxe/VERIFY.md'],
    };
  }

  // Item 2: verify verde sem programa → entregar (/oxe-ship); a retro é automática no /oxe-verify, não um passo.
  return deliveryCycleStep(target, activeSession, p, cfg, planWork);
}

/**
 * Sem programa, depois de um verify verde: a entrega do ciclo (SPEC/PLAN inteiro) e o seu fechamento.
 * - um PLAN (ou SPEC) escrito depois do VERIFY é o ciclo seguinte já em curso: execute / verify / plan;
 * - um CR aberto (defeito, spec_gap, constraint) → /oxe-plan --replan;
 * - delivery.mode "pr": PR → CI/merge → deploy (oxe-journey deliveryStep, sem fase);
 * - local: /oxe-ship (commit local, .oxe/commit-record.json);
 * - entregue → ciclo fechado: step "next", /oxe-spec (ou /oxe-quick) para a próxima demanda.
 */
function deliveryCycleStep(target, activeSession, p, cfg, planWork) {
  const mtimeOf = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  const verifyAt = mtimeOf(p.verify);
  const planAt = mtimeOf(p.plan);
  if (planAt > verifyAt + 2000) {
    return planWork && planWork.complete
      ? { step: 'verify', cursorCmd: '/oxe-verify', reason: 'Plano novo depois do último verify, com as tarefas concluídas — rode /oxe-verify', artifacts: ['.oxe/PLAN.json', '.oxe/VERIFY.md'] }
      : { step: 'execute', cursorCmd: '/oxe-execute', reason: 'Plano novo depois do último verify — execute as tarefas; depois /oxe-verify', artifacts: ['.oxe/PLAN.md', '.oxe/STATE.md'] };
  }
  if (mtimeOf(p.spec) > verifyAt + 2000) {
    return { step: 'plan', cursorCmd: '/oxe-plan', reason: 'SPEC nova depois da última entrega — planeje a nova demanda com /oxe-plan', artifacts: ['.oxe/SPEC.md', '.oxe/PLAN.md'] };
  }
  let openCr = null;
  try { openCr = openChangeStep(target, activeSession, 'Verify verde'); } catch { openCr = null; }
  if (openCr) return openCr;
  const journeyLib = require('./oxe-journey.cjs');
  const merged = { ...(readJsonFileSafe(path.join(target, 'oxe.config.json')).data || {}), ...(readJsonFileSafe(path.join(target, '.oxe', 'config.json')).data || {}), ...(cfg || {}) };
  const mode = journeyLib.deliveryMode(merged);
  const closedStep = (how) => ({
    step: 'next',
    cursorCmd: '/oxe-spec',
    reason: `Ciclo entregue (${how}) — nada pendente. Nova demanda: /oxe-spec (ou /oxe-quick para tarefa pequena).`,
    artifacts: ['.oxe/VERIFY.md', '.oxe/STATE.md'],
    delivered: true,
  });
  if (mode.mode === 'pr') {
    const since = planAt ? new Date(planAt - 1000).toISOString() : null;
    let d = null;
    try { d = journeyLib.deliveryStep(target, activeSession, { id: null, started_at: since }, { label: 'Verify verde', cfg: merged }); } catch { d = null; }
    if (d) return d;
    return closedStep(`PR com merge${mode.deploy_env ? ` e deploy em ${mode.deploy_env}` : ''}`);
  }
  const record = path.join(target, '.oxe', 'commit-record.json');
  if (fs.existsSync(record) && mtimeOf(record) + 1000 >= verifyAt) {
    const rec = readJsonFileSafe(record).data || {};
    return closedStep(`commit local${rec.sha ? ` ${String(rec.sha).slice(0, 9)}` : ''}`);
  }
  return {
    step: 'ship',
    cursorCmd: '/oxe-ship',
    reason: 'Verify verde — entregar com /oxe-ship (sem delivery.mode "pr" é o commit local com a mensagem de SPEC/PLAN/VERIFY, --local; a retro já rodou no verify)',
    artifacts: ['.oxe/VERIFY.md', '.oxe/commit-record.json'],
  };
}

/**
 * Achados 1 e 6 (revisão 21/11): a entrega de um quick concluído, pelo `delivery.mode`.
 * - null: nada do quick a entregar (sem commits), ou uma demanda mais nova já em curso — SPEC/PLAN escritos depois do
 *   `closed_at` — ou um `/oxe-ship --local` (commit-record.json) posterior: o roteamento normal segue;
 * - local (padrão): os commits do quick já são a entrega local → `{ delivered: true, how }` (ciclo fechado);
 * - pr: sem PR → `oxe-cc quick promote --open-pr` (só numa branch ≠ base; na base, criar a branch antes); com PR →
 *   o mesmo caminho do deliveryStep: CI/merge (`ship status`), deploy quando `deploy_env`, e só então fechado.
 */
function quickDeliveryStep(target, activeSession, q, p, cfg = {}) {
  if (!q || q.status !== 'done') return null;
  const commits = Array.isArray(q.commits) ? q.commits.length : 0;
  if (!commits && !q.pr) return null;
  const closedAt = Date.parse(q.closed_at || q.started_at || '') || 0;
  const mtimeOf = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  if (closedAt && ((p.spec && mtimeOf(p.spec) > closedAt + 1000) || (p.plan && mtimeOf(p.plan) > closedAt + 1000))) return null;
  const label = `Quick ${q.id}${q.key ? ` (${q.key})` : ''}`;
  const record = path.join(target, '.oxe', 'commit-record.json');
  if (closedAt && mtimeOf(record) >= closedAt) {
    const rec = readJsonFileSafe(record).data || {};
    return { delivered: true, how: `commit local${rec.sha ? ` ${String(rec.sha).slice(0, 9)}` : ''}` };
  }
  const journeyLib = require('./oxe-journey.cjs');
  const merged = { ...(readJsonFileSafe(path.join(target, 'oxe.config.json')).data || {}), ...(readJsonFileSafe(path.join(target, '.oxe', 'config.json')).data || {}), ...(cfg || {}) };
  const mode = journeyLib.deliveryMode(merged);
  if (mode.mode !== 'pr') return { delivered: true, how: `${commits} commit(s) local(is)` };
  const artifacts = ['.oxe/QUICK.md', `.oxe/quick/${q.id}.json`];
  let d = null;
  try { d = journeyLib.deliveryStep(target, activeSession, { id: null, started_at: q.started_at || null }, { label, cfg: merged, quick: q.id }); } catch { d = null; }
  if (d && d.step === 'ship') {
    // a PR in the record but no QuickPromoted event (older record): it is open until the merge is recorded
    if (q.pr) return { step: 'ship-wait', cursorCmd: 'oxe-cc ship status', reason: `${label}: PR aberto (${q.pr}) — acompanhe o CI e o merge; oxe-cc ship status confere de novo.`, artifacts };
    const qlib = require('./oxe-quick.cjs');
    const branch = qlib.currentBranchOf(target);
    const base = qlib.baseBranchOf(target, merged);
    if (branch && branch === base) {
      return { step: 'ship', cursorCmd: '/oxe-ship', reason: `${label} concluído na branch base (${base}) com delivery.mode "pr" — o PR precisa de uma branch: crie-a com os commits do quick (git switch -c <branch>) e rode oxe-cc quick promote --open-pr; para entregar só localmente, /oxe-ship --local.`, artifacts };
    }
    return { step: 'ship', cursorCmd: 'oxe-cc quick promote --open-pr', reason: `${label} concluído na branch ${branch || 'atual'} — abra o PR com oxe-cc quick promote --open-pr (--dry-run para revisar antes); depois CI, merge${mode.deploy_env ? ` e deploy em ${mode.deploy_env}` : ''}.`, artifacts };
  }
  if (d) return { ...d, artifacts };
  return { delivered: true, how: `PR${q.pr ? ` ${q.pr}` : ''} com merge${mode.deploy_env ? ` e deploy em ${mode.deploy_env}` : ''}` };
}

/** Item 8: um CR aberto (não new_scope) é o próximo passo — cobrir com teste de aceite e replanejar só o impactado. */
function openChangeStep(target, activeSession, label) {
  let open = [];
  try { open = operational.runtimeChanges(target, activeSession).filter((cr) => cr && cr.status === 'open' && cr.class !== 'new_scope'); } catch { open = []; }
  if (!open.length) return null;
  return {
    step: 'plan',
    cursorCmd: '/oxe-plan --replan',
    reason: `${label}, mas há ${open.length} change request(s) aberto(s) — ${open.slice(0, 4).map((cr) => `${cr.id} ${cr.class}`).join(', ')}. Planeje o teste de aceite que reproduz/resolve cada um (resolves) e só as tarefas impactadas.`,
    artifacts: ['.oxe/program/changes.ndjson'],
  };
}

/** Item 9: o quick do QUICK.md (pelo cabeçalho <!-- oxe-quick: Q-… -->) quando já não está aberto; null senão. */
function closedQuickOf(target, p) {
  try {
    if (!p.quick || !fs.existsSync(p.quick)) return null;
    const m = /<!--\s*oxe-quick:\s*(Q-\d{8}-[a-z0-9]{4})/.exec(fs.readFileSync(p.quick, 'utf8'));
    if (!m) return null;
    const rec = require('./oxe-quick.cjs').read(target, m[1]);
    return rec && rec.status && rec.status !== 'open' ? rec : null;
  } catch { return null; }
}

/** Item 4: há código no repo além do .oxe/ e de documentos (brownfield) — só então um scan faz sentido. */
function looksBrownfield(target) {
  try {
    const skip = /^(?:\..*|node_modules|README.*|LICENSE.*|CHANGELOG.*|.*\.md)$/i;
    return fs.readdirSync(target).some((n) => !skip.test(n));
  } catch { return false; }
}

/**
 * @param {string} target
 */
function buildHealthReport(target) {
  const contextEngine = require('./oxe-context-engine.cjs');
  const runtimeSemantics = require('./oxe-runtime-semantics.cjs');
  const { config, path: cfgPath, parseError } = loadOxeConfigMerged(target);
  const shape = validateConfigShape(config);
  const base = oxePaths(target);
  let stateText = '';
  if (fs.existsSync(base.state)) {
    try {
      stateText = fs.readFileSync(base.state, 'utf8');
    } catch {
      stateText = '';
    }
  }
  const activeSession = parseActiveSession(stateText);
  const p = resolvedReadableOxePaths(target, activeSession);
  const phase = parseStatePhase(stateText);
  const workspaceInfo = detectWorkspaceMode(target);
  const gitignoredLocalSessionInPackage =
    workspaceInfo.workspaceMode === 'product_package'
    && Boolean(activeSession)
    && !fs.existsSync(scopedOxePaths(target, activeSession).sessionRoot)
    && isSessionDirGitignored(target, activeSession);
  const scanDate = parseLastScanDate(stateText);
  const stale = isStaleScan(scanDate, Number(config.scan_max_age_days) || 0);
  const compactDate = parseLastCompactDate(stateText);
  const staleCompact = isStaleScan(compactDate, Number(config.compact_max_age_days) || 0);
  const retroDate = parseLastRetroDate(stateText);
  const staleLessons = isStaleLessons(retroDate, Number(config.lessons_max_age_days) || 0);
  const phaseWarn = (phase && !gitignoredLocalSessionInPackage) ? phaseCoherenceWarnings(phase, p) : [];
  const runtimeWarn = gitignoredLocalSessionInPackage ? [] : runtimeWarnings(stateText, p);
  const sumWarn = verifyGapsWithoutSummaryWarning(p.verify, p.summary);
  const specReq = Array.isArray(config.spec_required_sections) ? config.spec_required_sections : [];
  const specWarn = specSectionWarnings(p.spec, specReq.map(String));
  const threshold = normalizePlanConfidenceThreshold(config.plan_confidence_threshold);
  const capabilityWarn = capabilityWarnings(p);
  const investigationWarn = investigationWarnings(p);
  const parsedPlanSelfEvaluation = parsePlanSelfEvaluation(p.plan);
  const leanCeremony = isLeanCeremony(target, config);
  const activeRun = operational.readRunState(target, activeSession);
  const executionRationality = rationality.buildExecutionRationality({
    lean: leanCeremony,
    plan: p.plan,
    planAgents: p.planAgents,
    implementationPackJson: p.implementationPackJson,
    implementationPackMd: p.implementationPackMd,
    referenceAnchors: p.referenceAnchors,
    fixturePackJson: p.fixturePackJson,
    fixturePackMd: p.fixturePackMd,
    spec: p.spec,
    visualInputsJson: p.visualInputsJson,
    visualInputsMd: p.visualInputsMd,
  });
  const suppressExecutionWorkspaceGates = shouldSuppressExecutionWorkspaceGates(
    workspaceInfo.workspaceMode,
    phase,
    activeSession,
    activeRun,
    { gitignoredLocalSession: gitignoredLocalSessionInPackage }
  );
  let unrunCiWarn = [];
  try {
    const si = require('./oxe-suite-impact.cjs');
    const planJsonSibling = p.plan ? path.join(path.dirname(p.plan), 'PLAN.json') : null;
    const planDocHealth = planJsonSibling ? readJsonFileSafe(planJsonSibling).data : null;
    unrunCiWarn = si.unrunFrozenAcceptanceCiMessages(si.findUnrunFrozenAcceptanceCi(target, planDocHealth));
  } catch { unrunCiWarn = []; }
  const executionPlanWarn = [
    ...planWaveWarningsFixed(p.plan, Number(config.plan_max_tasks_per_wave) || 0),
    ...planTaskAceiteWarnings(p.plan),
    ...planSelfEvaluationWarningsFromInfo(parsedPlanSelfEvaluation, threshold, leanCeremony),
    ...executionRationalityWarningsFromSummary(executionRationality),
    ...planAgentsWarnings(target),
    ...unrunCiWarn,
  ];
  const planWarn = suppressExecutionWorkspaceGates ? [] : executionPlanWarn;
  const sessionWarn = gitignoredLocalSessionInPackage ? [] : sessionWarnings(target, activeSession);
  const installWarn = installationCompletenessWarnings(target);
  const copilot = copilotIntegrationReport(target);
  const copilotWarn = copilot.warnings;
  const codex = codexIntegrationReport(target);
  const codexWarn = codex.warnings;
  const reviewWarn = suppressExecutionWorkspaceGates ? [] : planReviewWarnings(stateText, p);
  const planSelfEvaluation = {
    ...parsedPlanSelfEvaluation,
    best_plan_current: parsedPlanSelfEvaluation.bestPlan === 'sim'
      ? true
      : parsedPlanSelfEvaluation.bestPlan === 'não'
        ? false
        : null,
    threshold,
    executable: hasExecutablePlanSelfEvaluation(parsedPlanSelfEvaluation, threshold, leanCeremony),
  };
  const releaseReadiness = workspaceInfo.workspaceMode === 'product_package'
    ? require('./oxe-release.cjs').inspectReleaseReadiness(target, { packageRoot: target })
    : null;
  const eventsSummary = operational.summarizeEvents(operational.readEvents(target, activeSession));
  const memoryLayers = operational.buildMemoryLayers(target, activeSession);
  const enterpriseRuntime = summarizeEnterpriseRuntime(target, activeRun, activeSession, config);
  const azureActive = azure.isAzureContextEnabled(target, config);
  const azureReport = azureActive
    ? azure.azureDoctor(target, config, {
        autoInstall: false,
        write: false,
      })
    : null;
  const azureInventorySyncedAt = azureReport && azureReport.inventory ? azureReport.inventory.synced_at || null : null;
  const azureInventoryMaxAgeHours = config.azure && config.azure.inventory_max_age_hours != null
    ? Number(config.azure.inventory_max_age_hours)
    : 24;
  let azureInventoryStale = { stale: false, hours: null };
  if (azureInventorySyncedAt) {
    const syncedAt = Date.parse(String(azureInventorySyncedAt));
    if (!Number.isNaN(syncedAt)) {
      const ageHours = Math.floor((Date.now() - syncedAt) / (1000 * 60 * 60));
      azureInventoryStale = {
        stale: azureInventoryMaxAgeHours > 0 ? ageHours > azureInventoryMaxAgeHours : false,
        hours: ageHours,
      };
    }
  } else if (azureActive) {
    azureInventoryStale = { stale: true, hours: null };
  }
  const next = suggestNextStep(target, {
    discuss_before_plan: config.discuss_before_plan,
    plan_confidence_threshold: threshold,
    azure: config.azure,
    // only the keys the config has: an undefined key would hide the file's value where the config is merged again
    ...(config.review !== undefined ? { review: config.review } : {}),
    ...(config.delivery !== undefined ? { delivery: config.delivery } : {}),
    ...(config.rfc !== undefined ? { rfc: config.rfc } : {}),
  });
  /** @type {string[]} */
  const contextWarn = [];
  /** @type {Record<string, unknown>} */
  const contextPacks = {};
  /** @type {Record<string, unknown>} */
  const packFreshness = {};
  /** @type {{ project: string | null, session: string | null, phase: string | null }} */
  let activeSummaryRefs = { project: null, session: null, phase: null };
  /** @type {{ primaryWorkflow: string | null, primaryScore: number | null, primaryStatus: string | null, byWorkflow: Record<string, unknown> }} */
  let contextQuality = {
    primaryWorkflow: null,
    primaryScore: null,
    primaryStatus: null,
    byWorkflow: {},
  };
  // Bloco A — resolução de paths e refs de summaries
  try {
    const ctxPaths = contextEngine.contextPaths(target, activeSession);
    activeSummaryRefs = {
      project: ctxPaths.projectSummaryJson,
      session: ctxPaths.sessionSummaryJson,
      phase: ctxPaths.phaseSummaryJson,
    };
  } catch (err) {
    contextWarn.push(`Contexto — falha ao resolver paths (contextPaths): ${err instanceof Error ? err.message : String(err)}`);
  }
  // Bloco B — inspeção de context packs por workflow
  try {
    const contextMaterialized = fs.existsSync(base.contextIndex);
    const candidateWorkflows = Array.from(
      new Set(
        ['dashboard', next.step, phase === 'planning' ? 'plan' : null, phase === 'executing' ? 'execute' : null, phase === 'verifying' ? 'verify' : null]
          .filter(Boolean)
          .map(String)
      )
    ).filter((workflow) => Boolean(runtimeSemantics.getWorkflowContract(workflow)));
    for (const workflow of candidateWorkflows) {
      let pack;
      try {
        pack = contextEngine.inspectContextPack(target, { workflow, activeSession });
      } catch (err) {
        contextWarn.push(`Context pack ${workflow} — falha na inspeção: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      contextPacks[workflow] = {
        path: pack.path || contextEngine.resolvePackFile(target, workflow, activeSession),
        context_tier: pack.context_tier,
        semantics_hash: pack.semantics_hash,
        read_order: pack.read_order,
        selected_artifacts: (pack.selected_artifacts || []).map((artifact) => ({
          alias: artifact.alias,
          path: artifact.path,
          exists: artifact.exists,
          required: artifact.required,
          using_fallback: artifact.using_fallback,
          scope: artifact.scope,
          summary: artifact.summary,
        })),
        gaps: pack.gaps,
        conflicts: pack.conflicts,
        fallback_required: pack.fallback_required,
        freshness: pack.freshness,
        context_quality: pack.context_quality,
      };
      packFreshness[workflow] = pack.freshness;
      contextQuality.byWorkflow[workflow] = pack.context_quality;
      if (contextMaterialized && pack.fallback_required) {
        contextWarn.push(`Context pack ${workflow} exige fallback explícito para leitura direta.`);
      }
      if (contextMaterialized && pack.freshness && pack.freshness.stale) {
        contextWarn.push(`Context pack ${workflow} stale (${pack.freshness.reason}).`);
      }
    }
    if (contextPacks.dashboard) {
      contextQuality.primaryWorkflow = 'dashboard';
      contextQuality.primaryScore = contextPacks.dashboard.context_quality.score;
      contextQuality.primaryStatus = contextPacks.dashboard.context_quality.status;
    } else {
      const firstWorkflow = Object.keys(contextPacks)[0] || null;
      if (firstWorkflow) {
        contextQuality.primaryWorkflow = firstWorkflow;
        contextQuality.primaryScore = contextPacks[firstWorkflow].context_quality.score;
        contextQuality.primaryStatus = contextPacks[firstWorkflow].context_quality.status;
      }
    }
  } catch (err) {
    contextWarn.push(`Contexto — falha ao inspecionar context packs: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (suppressExecutionWorkspaceGates) {
    for (const key of Object.keys(contextPacks)) delete contextPacks[key];
    for (const key of Object.keys(packFreshness)) delete packFreshness[key];
    contextWarn.length = 0;
    activeSummaryRefs = { project: null, session: null, phase: null };
    contextQuality = {
      primaryWorkflow: 'release',
      primaryScore: null,
      primaryStatus: 'not_applicable',
      byWorkflow: {},
    };
  }
  const semanticsManifest = readJsonFileSafe(base.runtimeSemanticsManifest);
  const semanticsAudit = runtimeSemantics.auditRuntimeTargets(target);
  /** @type {string[]} */
  const semanticsWarn = [];
  const semanticTargetsPresent = [
    path.join(target, '.github', 'prompts'),
    path.join(target, 'commands', 'oxe'),
    path.join(target, '.cursor', 'commands'),
  ].some((dirPath) => fs.existsSync(dirPath));
  if (semanticTargetsPresent && !semanticsManifest.ok) {
    semanticsWarn.push('runtime-semantics.json ausente ou inválido — rode `npx oxe-cc update` para sincronizar o manifest semântico.');
  }
  if (semanticsManifest.error) {
    semanticsWarn.push(`runtime-semantics.json inválido: ${semanticsManifest.error}`);
  }
  if (semanticsManifest.data && semanticsManifest.data.contract_version && semanticsManifest.data.contract_version !== runtimeSemantics.CONTRACT_VERSION) {
    semanticsWarn.push(
      `Manifest semântico em versão ${semanticsManifest.data.contract_version}; esperado ${runtimeSemantics.CONTRACT_VERSION}.`
    );
  }
  if (semanticsAudit.registryIssues.length) {
    semanticsWarn.push(...semanticsAudit.registryIssues);
  }
  if (semanticsAudit.mismatches.length) {
    semanticsWarn.push(`${semanticsAudit.mismatches.length} wrapper(s) com drift semântico detectado.`);
  }
  const semanticsDrift = {
    ok: semanticsWarn.length === 0 && semanticsAudit.ok,
    contractVersion: runtimeSemantics.CONTRACT_VERSION,
    manifestPath: base.runtimeSemanticsManifest,
    manifest: semanticsManifest.data,
    audit: {
      ok: semanticsAudit.ok,
      warnings: semanticsAudit.warnings,
      mismatchCount: semanticsAudit.mismatches.length,
      mismatches: semanticsAudit.mismatches,
      targets: Object.fromEntries(
        Object.entries(semanticsAudit.targets || {}).map(([name, value]) => [
          name,
          {
            path: value.path,
            checked: value.checked,
            missing: value.missing,
          },
        ])
      ),
    },
  };
  const hardFailure = Boolean(parseError) || sessionWarn.some((w) => /não existe|sem SESSION\.md/i.test(w));
  const planWarningCount = suppressExecutionWorkspaceGates ? 0 : planWarn.length;
  const warningCount =
    phaseWarn.length +
    runtimeWarn.length +
    reviewWarn.length +
    enterpriseRuntime.enterpriseWarnings.length +
    specWarn.length +
    planWarningCount +
    capabilityWarn.length +
    investigationWarn.length +
    sessionWarn.length +
    installWarn.length +
    copilotWarn.length +
    codexWarn.length +
    contextWarn.length +
    semanticsWarn.length +
    (azureReport ? azureReport.warnings.length : 0) +
    (sumWarn ? 1 : 0);
  const healthStatus = hardFailure ? 'broken' : warningCount > 0 ? 'warning' : 'healthy';

  return {
    workspaceMode: workspaceInfo.workspaceMode,
    configPath: cfgPath,
    configParseError: parseError,
    unknownConfigKeys: shape.unknownKeys,
    typeErrors: shape.typeErrors,
    phase,
    activeSession,
    scanDate,
    stale,
    compactDate,
    staleCompact,
    retroDate,
    staleLessons,
    phaseWarn,
    runtimeWarn,
    reviewWarn,
    capabilityWarn,
    investigationWarn,
    sessionWarn,
    installWarn,
    copilotWarn,
    contextWarn,
    semanticsWarn,
    copilot,
    codexWarn,
    codex,
    summaryGapWarn: sumWarn,
    specWarn,
    planWarn,
    planSelfEvaluation,
    implementationPackReady: executionRationality.implementationPackReady,
    referenceAnchorsReady: executionRationality.referenceAnchorsReady,
    fixturePackReady: executionRationality.fixturePackReady,
    visualInputReadiness: executionRationality.visualInputReadiness,
    visualInputsReady: executionRationality.visualInputsReady,
    executionRationalityReady: executionRationality.executionRationalityReady,
    criticalExecutionGaps: executionRationality.criticalExecutionGaps,
    executionRationality,
    planConfidenceThreshold: threshold,
    planConfidenceExecutable: planSelfEvaluation.executable,
    planReviewStatus: parsePlanReviewStatus(stateText),
    activeRun,
    eventsSummary,
    memoryLayers,
    runtimeMode: enterpriseRuntime.runtimeMode,
    fallbackMode: enterpriseRuntime.fallbackMode,
    verificationSummary: enterpriseRuntime.verificationSummary,
    residualRiskSummary: enterpriseRuntime.residualRiskSummary,
    evidenceCoverage: enterpriseRuntime.evidenceCoverage,
    pendingGates: enterpriseRuntime.pendingGates,
    gateQueue: enterpriseRuntime.gateQueue,
    policyDecisionSummary: enterpriseRuntime.policyDecisionSummary,
    policyCoverage: enterpriseRuntime.policyCoverage,
    quotaSummary: enterpriseRuntime.quotaSummary,
    auditSummary: enterpriseRuntime.auditSummary,
    promotionSummary: enterpriseRuntime.promotionSummary,
    promotionReadiness: enterpriseRuntime.promotionReadiness,
    recoveryState: enterpriseRuntime.recoveryState,
    multiAgent: enterpriseRuntime.multiAgent,
    providerCatalog: enterpriseRuntime.providerCatalog,
    enterpriseWarn: enterpriseRuntime.enterpriseWarnings,
    azureActive,
    azure: azureReport
      ? {
          profile: azureReport.profile,
          authStatus: azureReport.authStatus,
          inventorySummary: azureReport.inventorySummary,
          inventoryPath: azureReport.paths.inventory,
          operationsPath: azureReport.paths.operationsDir,
          inventorySyncedAt: azureInventorySyncedAt,
          inventoryStale: azureInventoryStale,
          pendingOperations: azure.listAzureOperations(target).filter((operation) => operation.phase === 'waiting_approval').length,
          lastOperation: azure.listAzureOperations(target)[0] || null,
          warnings: azureReport.warnings,
        }
      : null,
    contextPacks,
    contextQuality,
    semanticsDrift,
    releaseReadiness,
    packFreshness,
    activeSummaryRefs,
    healthStatus,
    next,
    scanFocusGlobs: config.scan_focus_globs,
    scanIgnoreGlobs: config.scan_ignore_globs,
  };
}

/**
 * Compact, stable projection of `buildHealthReport` for host integrations
 * (IDEs, OXESpace). Versioned independently via `oxeSummarySchema` so a host
 * can depend on a small, cheap payload instead of parsing the full ~100KB
 * status. Pure — pass in a report from `buildHealthReport`.
 * @param {ReturnType<typeof buildHealthReport>} report
 */
function buildStatusSummary(report) {
  const next = (report && report.next) || {};
  const gaps = Array.isArray(report && report.criticalExecutionGaps) ? report.criticalExecutionGaps.length : 0;
  const planWarn = report && report.planSelfEvaluation && Array.isArray(report.planSelfEvaluation.warnings)
    ? report.planSelfEvaluation.warnings.length
    : 0;
  return {
    oxeSummarySchema: 1,
    workspaceMode: (report && report.workspaceMode) || 'oxe_project',
    phase: (report && report.phase) || null,
    healthStatus: (report && report.healthStatus) || null,
    activeSession: (report && report.activeSession) || null,
    nextStep: next.step || null,
    cursorCmd: next.cursorCmd || null,
    reason: next.reason || null,
    eventsCount: report && report.eventsSummary && typeof report.eventsSummary.total === 'number' ? report.eventsSummary.total : 0,
    warningsCount: gaps + planWarn,
  };
}

/**
 * Per-agent OXE skills/integration status for a workspace. Lets a host detect
 * when an agent lacks the `/oxe-*` skills BEFORE launching it — directly
 * addresses the "Failed to load N skills" failure seen in agent CLIs. Reuses
 * the tested copilot/codex integration reports plus a filesystem check of the
 * Copilot CLI skills home (~/.copilot/skills).
 * @param {string} target
 */
function agentSkillsReport(target) {
  const agents = [];

  const cp = copilotIntegrationReport(target);
  agents.push({
    agent: 'copilot-vscode',
    detected: cp.detected,
    skillsInstalled: cp.promptSource === 'workspace',
    skillsPath: cp.workspace.promptsDir,
    status: cp.status,
    issues: cp.warnings || [],
  });

  const cx = codexIntegrationReport(target);
  agents.push({
    agent: 'codex',
    detected: cx.detected,
    skillsInstalled: Boolean(cx.skillsReady),
    skillsPath: cx.skillsRoot,
    status: cx.status,
    issues: cx.warnings || [],
  });

  const cliSkillsRoot = path.join(copilotLegacyHome(), 'skills');
  const cliSkillDirs = listOxeSkillDirs(cliSkillsRoot);
  const cliInstalled = cliSkillDirs.length > 0;
  agents.push({
    agent: 'copilot-cli',
    detected: cliInstalled,
    skillsInstalled: cliInstalled,
    skillsPath: cliSkillsRoot,
    status: cliInstalled ? 'healthy' : 'not_installed',
    issues: cliInstalled ? [] : ['Skills OXE ausentes em ~/.copilot/skills — rode `oxe install --copilot-cli` e depois `/skills reload`'],
  });

  return agents;
}

module.exports = {
  ALLOWED_CONFIG_KEYS,
  EXECUTION_PROFILES,
  VERIFICATION_DEPTHS,
  INSTALL_PROFILES,
  INSTALL_REPO_LAYOUTS,
  INSTALL_OBJECT_KEYS,
  EXPECTED_CODEBASE_MAPS,
  expandExecutionProfile,
  loadOxeConfigMerged,
  validateConfigShape,
  parseStatePhase,
  parseLastScanDate,
  parseLastCompactDate,
  parseLastRetroDate,
  parseActiveSession,
  parsePlanReviewStatus,
  isStaleScan,
  isStaleLessons,
  copilotWorkspacePaths,
  copilotLegacyPaths,
  copilotIntegrationReport,
  codexIntegrationPaths,
  codexIntegrationReport,
  normalizePlanConfidenceThreshold,
  isExecutablePlanConfidence,
  hasExecutablePlanSelfEvaluation,
  isLeanCeremony,
  PLAN_CEREMONIES,
  planAgentsWarnings,
  installationCompletenessWarnings,
  parsePlanSelfEvaluation,
  planSelfEvaluationWarnings,
  executionRationalityWarningsFromSummary,
  runtimeWarnings,
  planReviewWarnings,
  capabilityWarnings,
  investigationWarnings,
  phaseCoherenceWarnings,
  verifyGapsWithoutSummaryWarning,
  specSectionWarnings,
  planWaveWarningsFixed,
  planTaskAceiteWarnings,
  detectWorkspaceMode,
  shouldSuppressExecutionWorkspaceGates,
  suggestNextStep,
  deliveryCycleStep,
  openChangeStep,
  resolvedReadableOxePaths,
  buildHealthReport,
  buildStatusSummary,
  agentSkillsReport,
  buildExecutionRationality: rationality.buildExecutionRationality,
  oxePaths,
  scopedOxePaths,
};
