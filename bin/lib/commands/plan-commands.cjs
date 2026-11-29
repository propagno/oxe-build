'use strict';

/**
 * 1.23.1: Extracted `plan` (help, staleness/refresh, amend-test, append, skeleton, build/check-role, merge, mutate,
 * pack sync/fix/ready, scope add, verify add/move/drop/prune, task fold/supersede/edit, reopen, done, lint, visual)
 * and `verify` CLI commands from `bin/oxe-cc.js`, verbatim, registered via `oxe-command-registry.cjs`.
 */

const fs = require('fs');
const path = require('path');
const { createCommandRegistry, FALL_THROUGH } = require('../oxe-command-registry.cjs');

function createPlanCommandRegistry(deps = {}) {
  const colors = deps.colors || {};
  const green = colors.green || '';
  const yellow = colors.yellow || '';
  const dim = colors.dim || '';
  const red = colors.red || '';
  const reset = colors.reset || '';
  const {
    normalizeSessionArg,
    oxeHealth,
    oxeOperational,
    parsePlanArgs,
    parseVerifyArgs,
    printBanner,
    runPlanVisual,
    runVerifyMatrix,
    usage,
    useAnsiColors,
  } = deps;

  async function dispatchPlanVerify(command, argv) {
    // OXB-C21 #4: support --help/-h on all second-level `plan <subcmd>` subcommands
    if (command === 'plan' && argv[0] !== 'amend-test' && (argv.includes('--help') || argv.includes('-h'))) {
      const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : '';
      console.log(`\n  oxe-cc plan ${sub || '<subcomando>'} [opções]
  Subcomandos disponíveis:
    oxe-cc plan lint [--dir <pasta>] [--session <id>] [--precheck-tests|--precheck-e2e|--no-precheck] [--json]
    oxe-cc plan amend-test <path> --reason "<CR-id>" [--by <papel>] [--program <nome>] [--session <id>] [--force] [--json]
    oxe-cc plan append <arquivo.json> [--dir <pasta>] [--json]
    oxe-cc plan mutate [A1,A2] [--max 24] [--timeout <s>] [--json]   força dos testes congelados por critério (1: P0 fraco; 2: não medido)
    oxe-cc plan build | skeleton | merge | staleness | refresh | reopen | done
    oxe-cc plan pack sync|rebuild|fix · scope add · verify add|move|drop|prune · task fold|supersede|edit\n`);
      return;
    }

    // OXB-126: staleness of the plan against the code that landed since it was written.
    if (command === 'plan' && (argv[0] === 'staleness' || argv[0] === 'refresh')) {
      const o = { dir: process.cwd(), json: false, stamp: false, tasks: null };
      for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--stamp') o.stamp = true;
        else if (a === '--tasks' && argv[i + 1]) o.tasks = String(argv[++i]);
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (!a.startsWith('-')) o.dir = path.resolve(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      try {
        if (argv[0] === 'refresh' && !o.tasks) throw new Error('use: oxe-cc plan refresh --tasks T3[,T7]');
        const out = oxeOperational.runtimePlanStaleness(o.dir, null, { stamp: o.stamp, refresh: argv[0] === 'refresh' ? o.tasks : null });
        if (o.json) { console.log(JSON.stringify({ oxePlanStalenessSchema: 1, ...out }, null, 2)); return; }
        if (out.stamped) console.log(`  ${green}✓${reset} PLAN.json base_sha = ${out.stamped.slice(0, 10)}`);
        else if (out.refreshed) console.log(`  ${green}✓${reset} revisadas contra ${String(out.head).slice(0, 10)}: ${out.refreshed.join(', ') || '—'}`);
        else if (!out.stale.length) console.log(`  ${green}✓${reset} o plano está em dia com o código`);
        else { console.log(`  ${yellow}${out.stale.length} ponto(s) do plano mudaram depois dele${reset} — o execute recusa:`); for (const x of out.stale) console.log(`    ${x.task}: ${x.file || ''} ${x.why}`); process.exitCode = 1; }
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // OXB-205: surgical amendment of a frozen acceptance test sha256 for audited CRs, preserving done tasks.
    if (command === 'plan' && argv[0] === 'amend-test') {
      const rest = argv.slice(1);
      if (rest.includes('--help') || rest.includes('-h')) {
        console.log(`\n  oxe-cc plan amend-test <path> --reason "<CR-id>" [--by <papel>] [--program <nome>] [--session <id>] [--force] [--dir <pasta>] [--json]
  Atualiza o sha256 de um teste de aceite congelado em PLAN.json e no acceptance_lock da run ativa (com registro de CR).\n`);
        return;
      }
      const o = { dir: process.cwd(), session: null, json: false, file: '', reason: '', by: '', force: false };
      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i];
        if (a === '--reason' && rest[i + 1]) o.reason = String(rest[++i]);
        else if (a === '--by' && rest[i + 1]) o.by = String(rest[++i]);
        else if (a === '--dir' && rest[i + 1]) o.dir = path.resolve(rest[++i]);
        else if (a === '--session' && rest[i + 1]) o.session = String(rest[++i]).replace(/\\/g, '/');
        else if (a === '--force') o.force = true;
        else if (a === '--json') o.json = true;
        else if (a === '--file' && rest[i + 1]) o.file = String(rest[++i]);
        else if (a === '--program' && rest[i + 1]) o.program = String(rest[++i]);
        else if (a.startsWith('-')) { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
        else if (!o.file) o.file = String(a);
        else o.dir = path.resolve(a);
      }
      o.session = normalizeSessionArg(o.dir, o.session);
      if (!o.session) {
        try {
          const statePath = oxeHealth.oxePaths(o.dir).state;
          o.session = oxeHealth.parseActiveSession(fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : '') || null;
        } catch { o.session = null; }
      }
      try {
        const out = oxeOperational.runtimePlanAmendTest(o.dir, o.session, {
          file: o.file,
          reason: o.reason,
          by: o.by || undefined,
          force: o.force,
          ...(o.program ? { program: o.program } : {}),
        });
        if (o.json) {
          console.log(JSON.stringify({ oxePlanAmendTestSchema: 1, ...out }, null, 2));
        } else {
          const c = useAnsiColors();
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${out.file}: sha256 atualizado (${out.previous_sha256 ? String(out.previous_sha256).slice(0, 10) : '—'} → ${String(out.sha256).slice(0, 10)}) · motivo=${out.reason} · ${out.preserved_done_tasks} tarefa(s) done preservada(s)`);
          // OXB-C28-7: the amended PLAN.json is in the owner's worktree — commit it there
          if (out.owner_program) console.log(`    programa dono: ${out.owner_program} — ${out.owner_plan} emendado em ${out.owner_root} (commite lá)`);
        }
        process.exit(0);
      } catch (err) {
        if (o.json) console.log(JSON.stringify({ oxePlanAmendTestSchema: 1, ok: false, error: err && err.message ? err.message : String(err) }, null, 2));
        else console.error(`${red}✗${reset} ${err && err.message ? err.message : err}`);
        process.exit(1);
      }
    }

    if (command === 'plan' && argv[0] === 'append') {
      const rest = argv.slice(1);
      const o = { dir: process.cwd(), session: null, json: false };
      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i];
        if (a === '--from' && rest[i + 1]) o.from = String(rest[++i]);
        else if (a === '--by' && rest[i + 1]) o.by = String(rest[++i]);
        else if (a === '--reason' && rest[i + 1]) o.reason = String(rest[++i]);
        else if (a === '--dir' && rest[i + 1]) o.dir = path.resolve(rest[++i]);
        else if (a === '--session' && rest[i + 1]) o.session = String(rest[++i]).replace(/\\/g, '/');
        else if (a === '--json') o.json = true;
        else if (a.startsWith('-')) { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
        else o.dir = path.resolve(a);
      }
      if (!o.session) {
        try {
          const statePath = oxeHealth.oxePaths(o.dir).state;
          o.session = oxeHealth.parseActiveSession(fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : '') || null;
        } catch { o.session = null; }
      }
      if (o.from && !path.isAbsolute(o.from)) o.from = path.resolve(process.cwd(), o.from);
      try {
        const out = oxeOperational.runtimePlanAppend(o.dir, o.session, o);
        if (o.json) console.log(JSON.stringify({ oxePlanAppendSchema: 1, ok: true, ...out }, null, 2));
        else {
          const c = useAnsiColors();
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} lote ${out.batch}: ${out.tasks.map((t) => `${t.id}${t.from_id ? ` (${t.from_id})` : ''} onda ${t.wave}`).join(', ')}${out.pack_updated ? ' (+IMPLEMENTATION-PACK.json)' : ''}`);
          for (const w of out.warnings) console.log(`  ${c ? yellow : ''}!${c ? reset : ''} ${w}`);
          console.log('  Um execute em andamento termina o próprio grafo; o próximo oxe-cc runtime execute roda o lote (as tarefas feitas são puladas).');
        }
        process.exit(0);
      } catch (err) {
        if (o.json) console.log(JSON.stringify({ oxePlanAppendSchema: 1, ok: false, error: err.message }, null, 2));
        else console.error(`${red}✗${reset} ${err.message}`);
        process.exit(1);
      }
    }

    // OXB-086: oxe-cc plan merge a.json b.json [--key rid] [--out .oxe/PLAN.json] [--force] [--json]
    // OXB-097 / OXB-098: build the plan trio from role files; check a role file before handing it over.
    // OXB-154: the compile skeleton of the pending tasks.
    if (command === 'plan' && argv[0] === 'skeleton') {
      const o = { dir: process.cwd(), json: false };
      for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--tasks' && argv[i + 1]) o.tasks = String(argv[++i]);
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      try {
        const out = oxeOperational.runtimePlanSkeleton(o.dir, null, o);
        if (o.json) { console.log(JSON.stringify({ oxePlanSkeletonSchema: 1, ...out }, null, 2)); return; }
        for (const f of out.planned) console.log(`  ${out.dry_run ? '~' : green + '✓' + reset} ${f.path}: ${f.stubs.join(', ')}`);
        for (const m of out.missing_signature) console.log(`  ${yellow}!${reset} ${m}`);
        if (!out.planned.length) console.log('  nada a gerar (os símbolos já existem ou faltam assinaturas)');
        else if (!out.dry_run) console.log('  Próximo: commite o esqueleto antes do runtime execute (os testes congelados passam a compilar)');
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    if (command === 'plan' && (argv[0] === 'build' || argv[0] === 'check-role')) {
      const o = { dir: process.cwd(), json: false, files: [], force: false, autoCloseImports: false };
      for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--force') o.force = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--auto-close-imports') o.autoCloseImports = true;
        else if (a === '--fix-stale-paths') o.fixStalePaths = true;
        else if (a === '--pair-as-deps') o.pairAsDeps = true;
        else if (a === '--allow-dirty') o.allowDirty = true;
        else if (a === '--from') { while (argv[i + 1] && !argv[i + 1].startsWith('-')) o.files.push(path.resolve(argv[++i])); }
        else if (['--phase', '--ref', '--key'].includes(a) && argv[i + 1]) o[a.slice(2)] = String(argv[++i]);
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (!a.startsWith('-')) o.files.push(path.resolve(a));
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      try {
        const out = argv[0] === 'check-role'
          ? oxeOperational.runtimePlanBuild(o.dir, null, { action: 'check-role', file: o.files[0], ref: o.ref, autoCloseImports: o.autoCloseImports, fixStalePaths: o.fixStalePaths })
          : oxeOperational.runtimePlanBuild(o.dir, null, { files: o.files, phase: o.phase, ref: o.ref, force: o.force, dryRun: o.dryRun, key: o.key, autoCloseImports: o.autoCloseImports, fixStalePaths: o.fixStalePaths, pairAsDeps: o.pairAsDeps, allowDirty: o.allowDirty });
        if (o.json) { console.log(JSON.stringify({ oxePlanBuildSchema: 1, ...out }, null, 2)); if (out.errors.length) process.exitCode = 1; return; }
        for (const w of out.warnings) console.log(`  ${yellow}!${reset} ${w}`);
        for (const e of out.errors) console.log(`  ${red}✗${reset} ${e}`);
        if (argv[0] === 'check-role') { if (!out.errors.length) console.log(`  ${green}✓${reset} ${path.basename(o.files[0])}: pronto para o TL`); }
        else if (out.ok) console.log(`  ${green}✓${reset} ${out.plan.tasks.length} tarefas em ${Math.max(...out.plan.tasks.map((t) => t.wave))} onda(s) → ${out.written.join(', ') || '(dry-run)'}`);
        if (out.errors.length) process.exitCode = 1;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    if (command === 'plan' && argv[0] === 'merge') {
      const rest = argv.slice(1);
      const files = [];
      let key = 'rid';
      let out = null;
      let force = false;
      let json = false;
      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i];
        if (a === '--key' && rest[i + 1]) key = String(rest[++i]);
        else if (a === '--out' && rest[i + 1]) out = path.resolve(rest[++i]);
        else if (a === '--force') force = true;
        else if (a === '--json') json = true;
        else if (a.startsWith('-')) { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
        else files.push(path.resolve(a));
      }
      if (files.length < 2) { console.error(`${red}Use:${reset} oxe-cc plan merge backend.json frontend.json [--key rid] [--out .oxe/PLAN.json] [--force]`); process.exit(1); }
      const mergeLib = require('../oxe-plan-merge.cjs');
      const planJsonLib = require('../oxe-plan-json.cjs');
      let result;
      try {
        // re-merging over the current PLAN.json keeps its ids and its done tasks (a new task takes the next free id)
        let existing = null;
        if (out && fs.existsSync(out)) { try { existing = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { existing = null; } }
        result = mergeLib.mergeRolePlans(files.map((file) => ({ file, doc: mergeLib.readRolePlan(file) })), { key, existing });
      } catch (err) {
        console.error(`${red}✗${reset} ${err.message}`);
        process.exit(1);
      }
      const lintErrors = result.errors.length ? [] : planJsonLib.validatePlanJson(result.plan);
      const errors = [...result.errors, ...lintErrors];
      const c = useAnsiColors();
      if (!errors.length && out) {
        if (fs.existsSync(out) && !force) { console.error(`${red}✗${reset} ${path.relative(process.cwd(), out) || out} já existe — use --force para substituir`); process.exit(1); }
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, `${JSON.stringify(result.plan, null, 2)}\n`, 'utf8');
      }
      if (json || !out) {
        console.log(JSON.stringify(json ? { oxePlanMergeSchema: 1, ok: errors.length === 0, errors, warnings: result.warnings, map: result.map, plan: result.plan } : result.plan, null, 2));
        for (const w of json ? [] : result.warnings) console.error(`  ${c ? yellow : ''}!${c ? reset : ''} ${w}`);
        for (const e of json ? [] : errors) console.error(`  ${c ? red : ''}✗${c ? reset : ''} ${e}`);
      } else {
        for (const w of result.warnings) console.log(`  ${c ? yellow : ''}!${c ? reset : ''} ${w}`);
        for (const e of errors) console.log(`  ${c ? red : ''}✗${c ? reset : ''} ${e}`);
        if (!errors.length) {
          const waves = Math.max(...result.plan.tasks.map((t) => t.wave));
          console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${result.plan.tasks.length} tarefas em ${waves} onda(s) → ${path.relative(process.cwd(), out) || out}`);
          console.log(`  ${Object.entries(result.map).map(([k, id]) => `${k}→${id}`).join(' · ')}`);
          console.log(`  Próximo: oxe-cc plan lint`);
        }
      }
      process.exit(errors.length ? 1 : 0);
    }

    // oxe-cc plan pack fix T<n> --symbol <arquivo>#<nome> (--internal | --member-of <Classe> | --remove) --by --reason
    // strength of the frozen tests, per criterion
    if (command === 'plan' && argv[0] === 'mutate') {
      const o = { dir: process.cwd(), session: null, json: false, criteria: [] };
      for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (a === '--session' && argv[i + 1]) o.session = String(argv[++i]).replace(/\\/g, '/');
        else if (a === '--max' && Number(argv[i + 1]) > 0) o.max = Number(argv[++i]);
        else if (a === '--timeout' && Number(argv[i + 1]) > 0) o.timeoutMs = Number(argv[++i]) * 1000;
        else if (/^[AG]\d+(\.\d+)?(,[AG]\d+(\.\d+)?)*$/i.test(a)) o.criteria.push(...a.split(','));
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      if (!o.session) {
        try { o.session = oxeHealth.parseActiveSession(fs.readFileSync(oxeHealth.oxePaths(o.dir).state, 'utf8')) || null; } catch { o.session = null; }
      }
      try {
        const out = await oxeOperational.runtimePlanMutate(o.dir, o.session, o);
        process.exitCode = out.exit;
        if (o.json) { console.log(JSON.stringify({ oxePlanMutateSchema: 1, ...out }, null, 2)); return; }
        console.log(`  Força dos testes congelados: ${out.killed}/${out.mutants} mutante(s) detectado(s)`);
        for (const c of out.criteria) {
          const mark = c.unmeasured || !c.killed ? (c.risk === 'P0' ? `${red}✗${reset}` : `${yellow}!${reset}`) : `${green}✓${reset}`;
          console.log(`    ${mark} ${c.id}${c.risk ? ` (${c.risk})` : ''}: ${c.unmeasured ? `não medido — ${c.unmeasured}` : `${c.killed}/${c.mutants}`}`);
        }
        for (const s of out.survived.slice(0, 10)) console.log(`    sobreviveu: ${s.file}:${s.line}  ${s.after}`);
        if (out.weak.length) console.log(`  ${red}✗${reset} P0 com teste que não detecta nada: ${out.weak.join(', ')} — reforce o teste por oxe-cc plan amend-test`);
        else if (out.exit === 2) console.log(`  ${yellow}!${reset} não medido${out.unmeasured.length ? ` em P0: ${out.unmeasured.join(', ')}` : ''}: isto não é um verde`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    if (command === 'plan' && argv[0] === 'pack' && (argv[1] === 'sync' || argv[1] === 'rebuild')) {
      const o = { dir: process.cwd(), session: null, json: false, dryRun: false };
      for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (a === '--session' && argv[i + 1]) o.session = String(argv[++i]).replace(/\\/g, '/');
        else if (['--by', '--reason'].includes(a) && argv[i + 1] != null) o[a.slice(2)] = String(argv[++i]);
        else if (/^T\d+$/i.test(a) && !o.task) o.task = a.toUpperCase();
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      try {
        const out = oxeOperational.runtimePlanPackSync(o.dir, o.session, o);
        if (o.json) { console.log(JSON.stringify({ oxePlanPackSyncSchema: 1, ...out }, null, 2)); return; }
        const tag = out.dry_run ? `${yellow}(simulação)${reset} ` : `${green}✓${reset} `;
        console.log(`  ${tag}${out.task}: entrada do ${out.pack} ${out.action === 'rebuilt' ? 'reconstruída' : 'criada'} (${out.after.exact_paths.length} paths · ${out.after.symbols.length} symbols · ${out.after.expected_checks.length} checks)`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    if (command === 'plan' && argv[0] === 'pack' && argv[1] === 'fix') {
      const o = { dir: process.cwd(), json: false };
      for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--internal') o.internal = true;
        else if (a === '--remove') o.remove = true;
        else if (a === '--add') o.add = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (a === '--member-of' && argv[i + 1]) o.memberOf = String(argv[++i]);
        else if (['--symbol', '--by', '--reason', '--cr', '--signature'].includes(a) && argv[i + 1]) o[a.slice(2)] = String(argv[++i]);
        else if (/^T\d+$/i.test(a) && !o.task) o.task = a.toUpperCase();
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      try {
        const out = oxeOperational.runtimePlanPackFix(o.dir, null, o);
        if (o.json) { console.log(JSON.stringify({ oxePlanPackFixSchema: 1, ...out }, null, 2)); return; }
        console.log(`  ${green}✓${reset} ${out.task} ${out.symbol}: ${out.change === 'add' ? 'acrescentado ao pack' : out.change === 'member' ? `membro de ${out.member_of} (não é export)` : out.change === 'internal' ? 'não é export (fica no pack como interno)' : out.change === 'signature' ? `assinatura ${out.signature}` : 'removido do pack'} · por ${out.by}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // OXB-C25: oxe-cc plan pack ready --by <papel> [--reason "…"] [--dry-run] [--json]
    if (command === 'plan' && argv[0] === 'pack' && argv[1] === 'ready') {
      const o = { dir: process.cwd(), session: null, json: false, dryRun: false };
      for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (a === '--session' && argv[i + 1]) o.session = String(argv[++i]).replace(/\\/g, '/');
        else if (['--by', '--reason'].includes(a) && argv[i + 1] != null) o[a.slice(2)] = String(argv[++i]);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      try {
        const out = oxeOperational.runtimePlanPackReady(o.dir, o.session, o);
        if (o.json) { console.log(JSON.stringify({ oxePlanPackReadySchema: 1, ...out }, null, 2)); return; }
        console.log(`  ${out.dry_run ? `${yellow}(simulação)${reset} ` : `${green}✓${reset} `}${out.pack}: ready ${out.changed ? 'marcado' : out.dry_run ? 'pode ser marcado' : 'já estava marcado'} (${out.tasks} tarefa(s), por ${out.by})`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // oxe-cc plan scope add T<n> <arquivo…> (--cr CR-n | --auto-cr) --by <papel> --reason "…": widens a task's files during a phase,
    // recorded in the CR (OxeSpace 14/11, CR-03 + OXB-222-04: --auto-cr creates an audited CR and reopens done tasks atomically)
    if (command === 'plan' && argv[0] === 'scope' && argv[1] === 'add') {
      const o = { dir: process.cwd(), session: null, json: false, autoCr: false, paths: [] };
      for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--auto-cr') o.autoCr = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (a === '--session' && argv[i + 1]) o.session = String(argv[++i]).replace(/\\/g, '/');
        else if (a === '--task' && argv[i + 1]) o.task = String(argv[++i]).toUpperCase();
        else if (a === '--add-file' && argv[i + 1]) o.paths.push(String(argv[++i]));
        else if (['--cr', '--by', '--reason'].includes(a) && argv[i + 1]) o[a.slice(2)] = String(argv[++i]);
        else if (/^T\d+$/i.test(a) && !o.task) o.task = a.toUpperCase();
        else if (!a.startsWith('-')) o.paths.push(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      try {
        const out = oxeOperational.runtimePlanScopeAdd(o.dir, o.session, o);
        if (o.json) { console.log(JSON.stringify({ oxePlanScopeSchema: 1, ...out }, null, 2)); return; }
        console.log(out.added.length ? `  ${green}✓${reset} ${out.task}: +${out.added.join(', ')} no escopo (${out.cr}${out.auto_cr_created ? ' auto' : ''}, por ${out.by})${out.reopened ? ' [reaberta]' : ''}${out.pack_updated ? ' (+IMPLEMENTATION-PACK.json)' : ''}` : `  ${dim}= ${out.task}: já no escopo${reset}`);
        if (out.existed.length) console.log(`  ${dim}já estavam: ${out.existed.join(', ')}${reset}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    if (command === 'plan' && argv[0] === 'verify' && argv[1] === 'add') {
      const o = { dir: process.cwd(), session: null, json: false, dryRun: false, commands: [], suites: [] };
      for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (a === '--session' && argv[i + 1]) o.session = String(argv[++i]).replace(/\\/g, '/');
        else if (a === '--command' && argv[i + 1] != null) o.commands.push(String(argv[++i]));
        else if (a === '--suite' && argv[i + 1] != null) o.suites.push(String(argv[++i]));
        else if (['--cr', '--by', '--reason'].includes(a) && argv[i + 1] != null) o[a.slice(2)] = String(argv[++i]);
        else if (/^T\d+$/i.test(a) && !o.task) o.task = a.toUpperCase();
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      try {
        const out = oxeOperational.runtimePlanVerifyAdd(o.dir, o.session, o);
        if (o.json) { console.log(JSON.stringify({ oxePlanVerifyAddSchema: 1, ...out }, null, 2)); return; }
        const tag = out.dry_run ? `${yellow}(simulação)${reset} ` : `${green}✓${reset} `;
        console.log(out.added.length
          ? `  ${tag}${out.task}: +${out.added.length} verify (${out.added.join(' ; ')})${out.pack_updated ? ' (+IMPLEMENTATION-PACK.json)' : ''}`
          : `  ${dim}= ${out.task}: comando já estava no verify${reset}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // OXB-C1 (#8): oxe-cc plan verify move T<n> "<segmento>" --to <T<m>|KEY> --cr CR-n --by <papel> [--reason "…"] [--dry-run]
    //              oxe-cc plan verify drop T<n> "<segmento>" --by <papel> --reason "…" [--cr CR-n] [--dry-run]
    if (command === 'plan' && argv[0] === 'verify' && (argv[1] === 'move' || argv[1] === 'drop')) {
      const act = argv[1];
      const o = { dir: process.cwd(), session: null, json: false, dryRun: false, action: act };
      const pos = [];
      for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (a === '--session' && argv[i + 1]) o.session = String(argv[++i]).replace(/\\/g, '/');
        else if (['--to', '--cr', '--by', '--reason', '--segment'].includes(a) && argv[i + 1] != null) o[a.slice(2)] = String(argv[++i]);
        else if (!a.startsWith('-')) pos.push(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      if (pos[0] && /^T\d+$/i.test(pos[0])) o.task = pos.shift().toUpperCase();
      if (!o.segment && pos.length) o.segment = pos.join(' ');
      if (!o.session) {
        try {
          const statePath = oxeHealth.oxePaths(o.dir).state;
          o.session = oxeHealth.parseActiveSession(fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : '') || null;
        } catch { o.session = null; }
      }
      try {
        const out = oxeOperational.runtimePlanVerifyEdit(o.dir, o.session, o);
        if (o.json) { console.log(JSON.stringify({ oxePlanVerifyEditSchema: 1, ...out }, null, 2)); return; }
        const tag = out.dry_run ? `${yellow}(simulação)${reset} ` : `${green}✓${reset} `;
        if (act === 'move') {
          console.log(`  ${tag}${out.task} → ${out.to} (${out.to_kind === 'task' ? 'tarefa' : 'card ALM'}): movido \`${out.extracted.join(' && ')}\` (${out.cr}, por ${out.by})`);
        } else {
          console.log(`  ${tag}${out.task}: removido \`${out.extracted.join(' && ')}\` do verify (${out.cr ? `${out.cr}, ` : ''}por ${out.by}: ${out.reason})`);
        }
        if (out.dry_run) console.log(`  ${dim}nada gravado; sem --dry-run grava no PLAN.json, changes.ndjson e OXE-EVENTS.ndjson${reset}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // oxe-cc plan verify prune --later-owned --by --reason [--dry-run] (OxeSpace 15/11, OxeChat F4 install: G38 applied)
    if (command === 'plan' && argv[0] === 'verify' && argv[1] === 'prune') {
      const o = { dir: process.cwd(), json: false };
      for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--later-owned') o.laterOwned = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (['--by', '--reason'].includes(a) && argv[i + 1] != null) o[a.slice(2)] = String(argv[++i]);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      try {
        const out = oxeOperational.runtimePlanVerifyPrune(o.dir, null, o);
        if (o.json) { console.log(JSON.stringify({ oxePlanVerifyPruneSchema: 1, ...out }, null, 2)); return; }
        if (!out.changes.length) console.log(`  ${dim}= nenhum teste de tarefa posterior nos verifies (G38 limpo)${reset}`);
        for (const c of out.changes) console.log(`  ${out.dry_run ? `${yellow}(simulação)${reset} ` : `${green}✓${reset} `}${c.task}: − ${c.removed.join(', ')}`);
        if (out.dry_run && out.changes.length) console.log(`  ${dim}nada gravado; sem --dry-run grava no PLAN.json (com by/reason em edits[])${reset}`);
        else if (out.remaining) console.log(`  ${yellow}!${reset} ainda ${out.remaining} achado(s) G38 (rode plan lint)`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // oxe-cc plan task fold T<n> --into T<m> --cr CR-n --by --reason (OxeSpace 15/11, OxeCode F6 CR-F6-14)
    if (command === 'plan' && argv[0] === 'task' && argv[1] === 'fold') {
      const o = { dir: process.cwd(), json: false };
      for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (['--into', '--cr', '--by', '--reason'].includes(a) && argv[i + 1] != null) o[a.slice(2)] = String(argv[++i]);
        else if (/^T\d+$/i.test(a) && !o.task) o.task = a.toUpperCase();
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      try {
        const out = oxeOperational.runtimePlanTaskFold(o.dir, null, o);
        if (o.json) { console.log(JSON.stringify({ oxePlanTaskFoldSchema: 1, ...out }, null, 2)); return; }
        console.log(`  ${green}✓${reset} ${out.task} fundida em ${out.into} (${out.cr}, por ${out.by})`);
        const m = out.moved;
        console.log(`    files +${m.files.length} · critérios ${m.acceptance.join(', ') || '—'} · verify +${m.verify.length}${out.pack ? ' · contrato do pack' : ''}`);
        if (out.rewired.length) console.log(`    dependentes religados: ${out.rewired.join(', ')} → ${out.into}`);
        if (out.entries.length) console.log(`    testes congelados agora de ${out.into}: ${out.entries.join(', ')}`);
        if (out.closed_deferred.length) console.log(`    adiamentos fechados: ${out.closed_deferred.join(', ')} (merged_into:${out.into})`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // oxe-cc plan task supersede T10,T11 --by-phase "…" --by --reason [--cr CR-n] [--dry-run] (OxeSpace 15/11, OxeChat F4)
    if (command === 'plan' && argv[0] === 'task' && argv[1] === 'supersede') {
      const o = { dir: process.cwd(), json: false };
      for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (a === '--by-phase' && argv[i + 1] != null) o.byPhase = String(argv[++i]);
        else if (['--cr', '--by', '--reason'].includes(a) && argv[i + 1] != null) o[a.slice(2)] = String(argv[++i]);
        else if (/^T\d+(,T\d+)*$/i.test(a)) o.tasks = [o.tasks, a].filter(Boolean).join(',');
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      try {
        const out = oxeOperational.runtimePlanTaskSupersede(o.dir, null, o);
        if (o.json) { console.log(JSON.stringify({ oxePlanTaskSupersedeSchema: 1, ...out }, null, 2)); return; }
        console.log(`  ${green}✓${reset} ${out.dry_run ? '(dry-run) ' : ''}${out.tasks.join(', ')} substituída(s) por ${out.by_phase} — nunca agendadas, nunca reabertas`);
        console.log(`    critérios fora delas: ${out.criteria.join(', ') || '—'} · testes congelados mantidos (superseded_tests): ${out.tests_kept.join(', ') || '—'}`);
        for (const c of out.verify_changes) console.log(`    verify de ${c.task}: sem ${out.files.join(', ')}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // oxe-cc plan task edit T<n> [--wave n] [--depends-on T1,T2|none] [--add-paths a,b] [--remove-paths a,b] [--notes "…"] --by --reason
    // (OxeSpace 14/11, Celular F3: no hand edit of an executing PLAN.json)
    if (command === 'plan' && argv[0] === 'task' && argv[1] === 'edit') {
      const o = { dir: process.cwd(), json: false };
      for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (['--cr', '--by', '--reason', '--wave', '--notes'].includes(a) && argv[i + 1] != null) o[a.slice(2)] = String(argv[++i]);
        else if (a === '--depends-on' && argv[i + 1] != null) o.dependsOn = String(argv[++i]);
        else if (a === '--budget-usd' && argv[i + 1] != null) o.budgetUsd = String(argv[++i]);
        else if (a === '--add-paths' && argv[i + 1] != null) o.addPaths = [...(Array.isArray(o.addPaths) ? o.addPaths : []), ...String(argv[++i]).split(',')].filter(Boolean);
        else if ((a === '--add-verify' || a === '--verify') && argv[i + 1] != null) o.addVerify = [...(Array.isArray(o.addVerify) ? o.addVerify : []), String(argv[++i])];
        else if (a === '--remove-paths' && argv[i + 1] != null) o.removePaths = String(argv[++i]);
        else if (/^T\d+$/i.test(a) && !o.task) o.task = a.toUpperCase();
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      try {
        const out = oxeOperational.runtimePlanTaskEdit(o.dir, null, o);
        if (o.json) { console.log(JSON.stringify({ oxePlanTaskEditSchema: 1, ...out }, null, 2)); return; }
        const b = out.before;
        const n = out.after;
        const added = n.files.filter((f) => !b.files.includes(f));
        const removed = b.files.filter((f) => !n.files.includes(f));
        const diff = [
          b.wave !== n.wave ? `onda ${b.wave ?? '—'} → ${n.wave}` : null,
          b.depends_on.join(',') !== n.depends_on.join(',') ? `depende de ${b.depends_on.join(', ') || '—'} → ${n.depends_on.join(', ') || '—'}` : null,
          added.length ? `escopo +${added.join(', ')}` : null,
          removed.length ? `escopo −${removed.join(', ')}` : null,
          out.added_verify && out.added_verify.length ? `verify +${out.added_verify.join(' ; ')}` : null,
          b.notes !== n.notes ? 'notas atualizadas' : null,
        ].filter(Boolean);
        console.log(`  ${green}✓${reset} ${out.task}: ${diff.join(' · ') || 'sem mudança'} (por ${out.by})${out.pack_updated ? ' (+IMPLEMENTATION-PACK.json)' : ''}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    if (command === 'plan' && argv[0] === 'reopen') {
      // oxe-cc plan reopen T<n> [--dir <pasta>] [--session <s>] [--by <papel>] [--json]
      const rest = argv.slice(1);
      let dir = process.cwd();
      let task = null;
      let session = null;
      let by = null;
      let json = false;
      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i];
        if (a === '--dir' && rest[i + 1]) dir = path.resolve(rest[++i]);
        else if (a === '--session' && rest[i + 1]) session = String(rest[++i]).replace(/\\/g, '/');
        else if (a === '--by' && rest[i + 1]) by = String(rest[++i]);
        else if (a === '--json') json = true;
        else if (a === '--plain') continue;
        else if (/^T\d+$/i.test(a) && !task) task = a.toUpperCase();
        else if (!a.startsWith('-')) dir = path.resolve(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      try {
        const out = oxeOperational.runtimePlanReopen(dir, session, { task, by });
        if (json) { console.log(JSON.stringify({ oxePlanReopenSchema: 1, ...out }, null, 2)); return; }
        const details = [
          out.cleared_run_state ? 'completedWorkItems limpo' : null,
          out.closed_deferred && out.closed_deferred.length ? `adiamento fechado (${out.closed_deferred.join(', ')})` : null,
        ].filter(Boolean);
        const msg = out.changed
          ? `reaberta (o próximo execute a refaz)${details.length ? ` · ${details.join(' · ')}` : ''}`
          : 'não estava done';
        console.log(`  ${out.changed ? '✓' : '·'} ${out.task} ${msg}`);
        process.exit(0);
      } catch (err) {
        console.error(`${red}✗${reset} ${err && err.message ? err.message : err}`);
        process.exit(1);
      }
    }

    if (command === 'plan' && argv[0] === 'done') {
      // oxe-cc plan done T<n> [--commit <sha>] [--session <s>] [pasta]
      const rest = argv.slice(1);
      let dir = process.cwd();
      let task = null;
      let commit = null;
      let session = null;
      let force = false;
      let reason = null;
      let by = null;
      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i];
        if (a === '--commit' && rest[i + 1]) commit = String(rest[++i]);
        else if (a === '--force') force = true;
        else if (a === '--reason' && rest[i + 1]) reason = String(rest[++i]);
        else if (a === '--by' && rest[i + 1]) by = String(rest[++i]);
        else if (a === '--session' && rest[i + 1]) session = String(rest[++i]).replace(/\\/g, '/');
        else if (a === '--dir' && rest[i + 1]) dir = path.resolve(rest[++i]);
        else if (/^T\d+$/.test(a)) task = a;
        else if (!a.startsWith('-')) dir = path.resolve(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      try {
        const out = oxeOperational.runtimePlanDone(dir, session, { task, commit, force, reason, by });
        const c = useAnsiColors();
        console.log(`  ${c ? green : ''}✓${c ? reset : ''} ${out.task} ${out.changed ? 'marcada done' : 'já estava done'}${out.commit ? ` · checkpoint ${out.commit.slice(0, 8)}` : ''}${out.forced ? ' · sem commit (--force, motivo registrado)' : ''}`);
        process.exit(0);
      } catch (err) {
        console.error(`${red}✗${reset} ${err && err.message ? err.message : err}`);
        process.exit(1);
      }
    }

    if (command === 'plan' && argv[0] === 'lint') {
      // oxe-cc plan lint [--json] [--session <s>] [--max-tasks-per-wave N] [pasta]
      const rest = argv.slice(1);
      let dir = process.cwd();
      let session = null;
      let json = false;
      let full = false;
      let maxTasksPerWave = 0;
      let dryVerify = false;
      let noPreflight = false;
      // OXB-084: --resume (skip commands already run on the same tree), --only T5,T6, --changed, --quiet.
      let resume = false;
      let dryVerifyAnyway = false;
      let changed = false;
      let quiet = false;
      let only = null;
      let mutation = false;
      let mutationMax = 0;
      let review = false;
      let planRead = false;
      let planReadRole = null;
      let reviewWaive = null;
      let reviewBy = null;
      let reviewReason = null;
      let precheckTests = null;
      let precheckE2e = false;
      let noPrecheck = false;
      let precheckRuns = 0;
      let precheckTimeoutMs = 0;
      let annotateFileSize = true;
      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i];
        if (a === '--json') json = true;
        else if (a === '--full') full = true;
        else if (a === '--no-file-size-notes') annotateFileSize = false;
        else if (a === '--precheck-tests') { precheckTests = true; noPrecheck = false; }
        else if (a === '--precheck-e2e') { precheckE2e = true; noPrecheck = false; }
        else if (a === '--no-precheck') { noPrecheck = true; precheckTests = false; }
        else if ((a === '--precheck-runs' && rest[i + 1]) || a.startsWith('--precheck-runs=')) {
          const raw = a.includes('=') ? a.slice('--precheck-runs='.length) : rest[++i];
          precheckRuns = Number(raw) || 0;
          if (!noPrecheck && precheckTests === null) precheckTests = true;
        }
        else if ((a === '--precheck-timeout' && rest[i + 1]) || a.startsWith('--precheck-timeout=')) {
          const raw = a.includes('=') ? a.slice('--precheck-timeout='.length) : rest[++i];
          const secs = Number(raw);
          if (!Number.isFinite(secs) || secs <= 0) {
            console.error(`${red}Valor inválido para --precheck-timeout:${reset} ${raw} (informe segundos > 0)`);
            process.exit(1);
          }
          precheckTimeoutMs = Math.round(secs * 1000);
          if (!noPrecheck && precheckTests === null) precheckTests = true;
        }
        else if (a === '--precheck-timeout') {
          console.error(`${red}Falta o valor em segundos para:${reset} --precheck-timeout`);
          process.exit(1);
        }
        else if (a === '--mutation') mutation = true;
        else if (a === '--review') review = true;
        else if (a === '--read') planRead = true;
        else if (a === '--role' && rest[i + 1]) planReadRole = String(rest[++i]);
        else if (a === '--waive' && rest[i + 1]) { reviewWaive = String(rest[++i]); review = true; }
        else if (a === '--by' && rest[i + 1]) reviewBy = String(rest[++i]);
        else if (a === '--reason' && rest[i + 1]) reviewReason = String(rest[++i]);
        else if (a === '--mutation-max' && rest[i + 1]) { mutation = true; mutationMax = Number(rest[++i]) || 0; }
        else if (a === '--dry-verify') dryVerify = true;
        else if (a === '--no-preflight') noPreflight = true;
        else if (a === '--resume') { resume = true; dryVerify = true; }
        else if (a === '--dry-verify-anyway') { dryVerifyAnyway = true; dryVerify = true; }
        else if (a === '--changed') { changed = true; dryVerify = true; }
        else if (a === '--quiet') quiet = true;
        else if (a === '--only' && rest[i + 1]) { only = String(rest[++i]).split(',').map((s) => s.trim()).filter(Boolean); dryVerify = true; }
        else if (a === '--session' && rest[i + 1]) session = String(rest[++i]).replace(/\\/g, '/');
        else if (a === '--max-tasks-per-wave' && rest[i + 1]) maxTasksPerWave = Number(rest[++i]) || 0;
        else if (a === '--dir' && rest[i + 1]) dir = path.resolve(rest[++i]);
        else if (!a.startsWith('-')) dir = path.resolve(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      if (!session) {
        try {
          const statePath = oxeHealth.oxePaths(dir).state;
          session = oxeHealth.parseActiveSession(fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : '') || null;
        } catch {
          session = null;
        }
      }
      // OXB-181: the context-free read of the spec and plan (separate processes) → PLAN-READ.md/.json.
      if (planRead) {
        try {
          const out = await oxeOperational.runtimePlanRead(dir, session, { role: planReadRole });
          if (json) { console.log(JSON.stringify({ oxePlanReadSchema: 1, ...out }, null, 2)); }
          else {
            for (const r of out.roles) {
              console.log(`  ${r.role}: ${r.status === 'ran' ? 'rodou' : `não rodou (${r.reason})`} · altos abertos: ${r.open_high.join(', ') || '—'}`);
              if (r.summary && r.summary.delivers) console.log(`    entrega (leitor): ${r.summary.delivers}`);
            }
            console.log('  → .oxe/PLAN-READ.md');
          }
          if (out.roles.some((r) => r.status !== 'ran' || r.open_high.length)) process.exitCode = 1;
        } catch (err) { console.error(`${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
        return;
      }
      let result;
      try {
        // Progress goes to stderr, so --json on stdout stays parseable.
        const onProgress = quiet ? null : (line) => process.stderr.write(`  ${line}\n`);
        const effectivePrecheck = noPrecheck ? false : precheckTests;
        result = oxeOperational.runtimePlanLint(dir, session, { maxTasksPerWave, dryVerify, preflight: !noPreflight, onProgress, resume, changed, only, dryVerifyAnyway, mutation, mutationMax, review, reviewWaive, by: reviewBy, reason: reviewReason, precheckTests: effectivePrecheck, noPrecheck, precheckE2e, precheckRuns, precheckTimeoutMs, annotateFileSize });
      } catch (err) {
        console.error(`${red}✗${reset} ${err && err.message ? err.message : err}`);
        process.exit(1);
      }
      if (json) {
        if (full) {
          console.log(JSON.stringify({ oxePlanLintSchema: 1, ...result }, null, 2));
        } else {
          const allWarnings = Array.isArray(result.warnings) ? result.warnings : [];
          const compactWarnings = allWarnings.slice(0, 25);
          const { suite_impact: rawImpact, ...restLint } = result;
          const compactPayload = {
            oxePlanLintSchema: 1,
            compact: true,
            ...restLint,
            warnings: compactWarnings,
            ...(allWarnings.length > compactWarnings.length
              ? { warnings_total: allWarnings.length, warnings_truncated: allWarnings.length - compactWarnings.length }
              : {}),
            ...(Array.isArray(rawImpact)
              ? {
                  suite_impact: {
                    count: rawImpact.length,
                    tasks: rawImpact.map((s) => ({
                      task: s && s.task ? s.task : null,
                      suites: Array.isArray(s && s.suites) ? s.suites.length : 0,
                    })),
                  },
                }
              : {}),
          };
          console.log(JSON.stringify(compactPayload, null, 2));
        }
      } else {
        const c = useAnsiColors();
        console.log(`  ${c ? dim : ''}Fonte:${c ? reset : ''} ${result.source} · ${result.tasks} tarefas${result.phase ? ` · fase ${result.phase}` : ''}`);
        if (result.precheck && Array.isArray(result.precheck.notes)) {
          for (const n of result.precheck.notes) console.log(`  ${c ? dim : ''}ℹ${c ? reset : ''} ${n}`);
        }
        if (Array.isArray(result.file_size_notes_updated) && result.file_size_notes_updated.length) {
          console.log(`  ${c ? dim : ''}ℹ${c ? reset : ''} notas de limite de tamanho gravadas em PLAN.json (${result.file_size_notes_updated.join(', ')})`);
        }
        for (const e of result.errors) console.log(`  ${c ? red : ''}✗${c ? reset : ''} ${e}`);
        for (const w of result.warnings) console.log(`  ${c ? yellow : ''}!${c ? reset : ''} ${w}`);
        console.log(result.ok ? `  ${c ? green : ''}✓ plan lint ok${c ? reset : ''}` : `  ${c ? red : ''}✗ plan lint: ${result.errors.length} erro(s)${c ? reset : ''}`);
      }
      process.exit(result.ok ? 0 : 1);
    }

    if (command === 'plan') {
      const planOpts = parsePlanArgs(argv);
      if (planOpts.help) {
        console.log(`
  oxe-cc plan lint [--json] [--precheck-tests|--no-precheck] [--dir <pasta>]   valida PLAN.json, packs, aceites congelados e gates
  oxe-cc plan done T<n> [--commit <sha>] [--force --reason "…"]                marca tarefa concluída no PLAN.json (exige commit OXE-Task)
  oxe-cc plan reopen T<n> [--by <papel>] [--session <s>] [--json]              reabre tarefa, limpa completedWorkItems e fecha adiamento
  oxe-cc plan scope add T<n> <arquivo…> --cr CR-n --by <papel> --reason "…"    amplia escopo da tarefa via CR aberto
  oxe-cc plan task edit|fold|supersede …                                       edita, agrupa ou substitui tarefa do PLAN.json
  oxe-cc plan verify add|move|drop|prune … · amend-test · append · skeleton · build · merge · pack sync|rebuild|fix · staleness · refresh
  oxe-cc plan --visual [--dir <pasta>]                                         abre visualização do plano
`);
        process.exit(0);
      }
      if (planOpts.parseError) { printBanner(); console.error(`${red}Opção desconhecida:${reset} ${planOpts.unknownFlag}`); usage(); process.exit(1); }
      if (!planOpts.visual) { printBanner(); console.error(`${yellow}Use oxe-cc plan --visual${reset}`); process.exit(1); }
      printBanner();
      if (!fs.existsSync(planOpts.dir)) { console.error(`${yellow}Diretório não encontrado: ${planOpts.dir}${reset}`); process.exit(1); }
      runPlanVisual(planOpts);
      return;
    }

    if (command === 'verify') {
      const verifyOpts = parseVerifyArgs(argv);
      if (verifyOpts.help) { printBanner(); usage(); process.exit(0); }
      if (verifyOpts.parseError) { printBanner(); console.error(`${red}Opção desconhecida:${reset} ${verifyOpts.unknownFlag}`); usage(); process.exit(1); }
      if (!verifyOpts.matrix) { printBanner(); console.error(`${yellow}Use oxe-cc verify --matrix${reset}`); process.exit(1); }
      printBanner();
      if (!fs.existsSync(verifyOpts.dir)) { console.error(`${yellow}Diretório não encontrado: ${verifyOpts.dir}${reset}`); process.exit(1); }
      runVerifyMatrix(verifyOpts);
      return;
    }

    return FALL_THROUGH;
  }

  return createCommandRegistry([
    { name: 'plan', handler(argv) { return dispatchPlanVerify('plan', argv); } },
    { name: 'verify', handler(argv) { return dispatchPlanVerify('verify', argv); } },
  ]);
}

module.exports = { createPlanCommandRegistry };
