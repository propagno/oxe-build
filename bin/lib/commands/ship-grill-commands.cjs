'use strict';

/**
 * 1.23.1: Extracted `ship` (check-origin, commit-msg, known-failure, help and the ship stages), `grill`
 * (help, publish/report, the grill itself), `report` and `decision` CLI commands from `bin/oxe-cc.js`, verbatim,
 * registered via `oxe-command-registry.cjs`.
 */

const path = require('path');
const { createCommandRegistry, FALL_THROUGH } = require('../oxe-command-registry.cjs');

function createShipGrillCommandRegistry(deps = {}) {
  const colors = deps.colors || {};
  const green = colors.green || '';
  const yellow = colors.yellow || '';
  const dim = colors.dim || '';
  const red = colors.red || '';
  const reset = colors.reset || '';
  const {
    oxeOperational,
  } = deps;

  // 1.23.1: what `ship status` adds about the train — the ejected PRs and the stack (never fails the status)
  function trainExtras(dir, prs, o) {
    try {
      const x = require('../oxe-ship-queue.cjs').statusExtras(dir, prs, { refresh: o.refresh });
      return { train_ejected: x.ejected, pr_stack: x.stack };
    } catch { return { train_ejected: [], pr_stack: [] }; }
  }
  function printTrainExtras(out) {
    for (const e of out.train_ejected || []) console.log(`  ${yellow}!${reset} #${e.pr} ejetado pelo trem${e.reason ? `: ${e.reason}` : ''} — oxe-cc ship requeue ${e.pr}`);
    for (const s of out.pr_stack || []) console.log(`  ${dim}pilha:${reset} #${s.pr} ${s.waiting ? `espera #${s.after}${s.base_state ? ` (${s.base_state.toLowerCase()})` : ''}` : `livre (#${s.after} mergeado)`}`);
  }

  async function dispatchShipGrill(command, argv) {
    // G11: oxe-cc ship check-origin [<#PR>|<range>] — every commit names its origin (OXE-Task / OXE-Quick) or is exempt
    if (command === 'ship' && argv[0] === 'check-origin') {
      if (argv.includes('--help') || argv.includes('-h')) {
        console.log(`\n  oxe-cc ship check-origin [<#PR>|<range>] [--config <arquivo>] [--dir <pasta>] [--json]
  Confere se todo commit do PR ou range tem origem rastreável (OXE-Task, OXE-Quick ou isenção em origin.exempt).\n`);
        return;
      }
      const o = { dir: process.cwd(), json: false, target: null };
      for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (a === '--config' && argv[i + 1]) o.config = String(argv[++i]);
        else if (!a.startsWith('-') && !o.target) o.target = a;
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      try {
        const out = oxeOperational.runtimeCheckOrigin(o.dir, null, o);
        if (out.since && !o.json) console.log(`  ${dim}corte: só commits depois de ${out.since} (origin.since)${reset}`);
        if (!o.json) for (const p of out.config_problems || []) console.log(`  ${red}✗${reset} ${p}`);
        if (!o.json) for (const u of out.exempt_commits_used || []) console.log(`  ${yellow}!${reset} isenção pontual usada: ${u.sha.slice(0, 12)} — ${u.reason}`);
        if (!o.json) for (const u of out.quick_unrecorded || []) console.log(`  ${yellow}!${reset} quick sem registro: ${u.sha.slice(0, 12)} — ${u.reason}`);
        if ((out.config_problems || []).length) process.exitCode = 1;
        if (o.json) { console.log(JSON.stringify({ oxeOriginSchema: 1, ...out }, null, 2)); if (!out.ok) process.exitCode = 1; return; }
        const where = out.pr ? `PR #${out.pr}` : out.range;
        console.log(`  ${out.ok ? `${green}✓${reset}` : `${red}✗${reset}`} origem de ${out.commits} commit(s) em ${where}: ${['task', 'quick', 'quick_unrecorded', 'exempt', 'missing'].filter((k) => out.by_kind[k]).map((k) => [k, out.by_kind[k]]).map(([k, n]) => `${n} ${{ task: 'do execute', quick: 'de quick', quick_unrecorded: 'quick sem registro', exempt: 'isento(s)', missing: 'sem origem' }[k] || k}`).join(' · ') || 'nenhum'}`);
        for (const v of out.violations) console.log(`      ${red}✗${reset} ${v.sha.slice(0, 9)} ${v.subject} — ${v.reason}`);
        if (!out.ok) { console.log(`  ${dim}isenções só em origin.exempt (oxe.config.json versionado, .oxe/config.json ou --config): merges ${out.exempt.merges ? 'sim' : 'não'} · autores ${out.exempt.authors.join(', ') || '—'} · caminhos ${out.exempt.paths.join(', ') || '—'}${reset}`); process.exitCode = 1; }
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // G11: the commit-msg hook (installed by oxe-cc guards install): oxe-cc ship commit-msg <file>
    if (command === 'ship' && argv[0] === 'commit-msg') {
      let dir = process.cwd();
      let file = null;
      for (let i = 1; i < argv.length; i += 1) { if (argv[i] === '--dir' && argv[i + 1]) dir = path.resolve(argv[++i]); else if (!file) file = argv[i]; }
      try {
        const out = oxeOperational.runtimeCommitMsg(dir, null, { file: path.resolve(dir, file || '.git/COMMIT_EDITMSG') });
        if (out.appended) process.stderr.write(`  oxe: trailers do quick acrescentados: ${out.appended.join(' · ')}\n`);
        if (out.warning) process.stderr.write(`  oxe: ${out.warning}\n`);
        if (!out.ok) { process.stderr.write(`  oxe: ${out.reason}\n`); process.exitCode = 1; }
      } catch (err) { process.stderr.write(`  oxe: ${err && err.message ? err.message : err}\n`); process.exitCode = 1; }
      return;
    }

    if (command === 'ship' && argv[0] === 'known-failure' && (argv.includes('--help') || argv.includes('-h'))) {
      console.log(`
  oxe-cc ship known-failure add "<teste>" --item <KEY> [--pr <n do conserto>] [--note "…"]   registra no repositório (todas as worktrees)
  oxe-cc ship known-failure list [--offline] [--json]                                       as em vigor; wt:KF-n são de .oxe/program desta worktree
  oxe-cc ship known-failure move <KF-n|wt:KF-n> --item <KEY> [--pr <n>] [--reason "…"]      leva a falha para o card certo (no repositório)
  oxe-cc ship known-failure remove <KF-n|wt:KF-n> [--reason "…"]                            tira uma entrada (só ela)
  oxe-cc ship known-failure prune                                                           tira as expiradas (PR do conserto mergeado)
`);
      return;
    }

    if (command === 'ship' && argv[0] === 'known-failure') {
      const sub = ['add', 'list', 'remove', 'prune', 'move'].includes(argv[1]) ? argv[1] : 'list';
      const o = { dir: process.cwd(), json: false };
      const pos = [];
      for (let i = sub === argv[1] ? 2 : 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--offline') o.offline = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (['--item', '--pr', '--note', '--by', '--reason'].includes(a) && argv[i + 1]) o[a.slice(2)] = String(argv[++i]);
        else if (!a.startsWith('-')) pos.push(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      try {
        const kf = require('../oxe-known-failures.cjs');
        const paths = oxeOperational.resolveRuntimeArtifactPaths(o.dir, null);
        const programDir = paths.programDir || path.join(o.dir, '.oxe', 'program');
        // G5: the repository's store (every worktree of this clone); a worktree's older entries stay readable
        const repo = kf.repoDir(o.dir);
        const store = repo || programDir;
        const prState = o.offline ? undefined : require('../oxe-ship-pr.cjs').prState(require('child_process').spawnSync, o.dir);
        // wt:KF-n is an entry of THIS worktree's .oxe/program: removed there, alone (append-only; the others stay)
        const target = (id) => (String(id || '').startsWith('wt:') ? { dir: programDir, id: String(id).slice(3) } : { dir: store, id: String(id || '') });
        let out;
        if (sub === 'move') {
          if (!o.item) throw new Error('use: oxe-cc ship known-failure move <KF-n|wt:KF-n> --item <KEY> [--pr <n>]');
          const t = target(pos[0]);
          const cur = kf.list(t.dir).find((k) => k.id === t.id);
          if (!cur) throw new Error(`${pos[0]}: falha conhecida inexistente (oxe-cc ship known-failure list)`);
          kf.remove(t.dir, t.id, { reason: o.reason || `movida para ${o.item}` });
          const moved = kf.add(store, { pattern: cur.pattern, item: o.item, pr: o.pr || cur.pr, note: o.note || cur.note, by: o.by });
          out = { ...moved, moved_from: pos[0], previous_item: cur.item, scope: repo ? 'repo' : 'worktree' };
        } else {
          out = sub === 'add' ? { ...kf.add(store, { pattern: pos[0], item: o.item, pr: o.pr, note: o.note, by: o.by }), scope: repo ? 'repo' : 'worktree' }
            : sub === 'remove' ? kf.remove(target(pos[0]).dir, target(pos[0]).id, { reason: o.reason })
            : sub === 'prune' ? kf.prune(o.dir, { prState })
              : { known: kf.listAll(o.dir, programDir, { prState }) };
        }
        if (o.json) { console.log(JSON.stringify({ oxeKnownFailuresSchema: 1, ...out }, null, 2)); return; }
        if (sub === 'move') console.log(`  ${green}✓${reset} ${out.moved_from} (${out.previous_item}) → ${out.id}: "${out.pattern}" → ${out.item}${out.pr ? ` (PR ${out.pr})` : ''}`);
        else if (sub === 'add') console.log(`  ${green}✓${reset} ${out.id}: "${out.pattern}" → ${out.item}${out.pr ? ` (PR ${out.pr})` : ''} · ${out.scope === 'repo' ? 'no repositório (todas as worktrees)' : 'nesta pasta (fora de git)'}`);
        else if (sub === 'remove') console.log(`  ${green}✓${reset} ${out.id} removida`);
        else if (sub === 'prune') console.log(out.pruned.length ? out.pruned.map((k) => `  ${green}✓${reset} ${k.id} "${k.pattern}" expirou: ${k.why}`).join('\n') : '  nenhuma falha conhecida expirada');
        else if (!out.known.length) console.log('  nenhuma falha conhecida registrada');
        else for (const k of out.known) console.log(`  ${k.id}  "${k.pattern}" → ${k.item}${k.pr ? ` · PR ${k.pr}` : ''}${k.note ? ` · ${k.note}` : ''}${k.scope === 'worktree' ? ' · (worktree antiga)' : ''}${k.expired ? ` · ${yellow}expirou: ${k.expired_by}${reset}` : ''}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // oxespace 30/11: `ship watch` — one line per train event (merge, eject with its reason, CI, labels), and with
    // --auto-ready the re-mark of pr:ready on a moved head once its CI is green
    if (command === 'ship' && argv[0] === 'watch') {
      if (argv.includes('--help') || argv.includes('-h')) {
        console.log(`
  oxe-cc ship watch [--prs 1306,1310] [--interval 60] [--once] [--auto-ready] [--json]
      Vigia o trem: sem --prs, todo PR aberto com o rótulo da fila. Uma linha por evento: mergeado, ejetado (motivo do
      comentário "merge-train: left the queue:" e o job que falhou, de gh run view --log-failed), head novo, CI verde ou
      vermelho no head, rótulo posto ou tirado. Sai quando nenhum PR vigiado está aberto; --once faz uma rodada só.
      --auto-ready: PR na fila (ou ejetado) com head novo e CI todo verde nesse head → pr:ready de novo pelo caminho do
      ship queue (com o marcador); o ejetado volta pela ship requeue. Sem a flag nada é rotulado nem remarcado.
      Lotes do trem (branch train/batch-N, sem PR de lote): uma linha por lote ativo com os PRs, o run de CI (nome,
      id, link), há quanto tempo roda e os jobs pendentes ou que falharam; cada PR sai como "no lote N" ou "esperando";
      lote montado, verde, vermelho e apagado viram eventos. Config: ship.merge_train.batch_prefix (padrão
      train/batch-; false desliga) e ship.merge_train.batch_message_re. Sem branch de lote, nenhuma linha de lote.
`);
        return;
      }
      const o = { dir: process.cwd(), json: false, intervalSec: 60 };
      for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--once') o.once = true;
        else if (a === '--auto-ready') o.autoReady = true;
        else if (a === '--prs' && argv[i + 1]) o.prs = String(argv[++i]).split(/[,\s]+/).map((x) => Number(x.replace(/^#/, ''))).filter((x) => Number.isInteger(x) && x > 0);
        else if (a === '--interval' && argv[i + 1]) o.intervalSec = Math.max(5, Number(argv[++i]) || 60);
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else { console.error(`${red}Opção desconhecida:${reset} ${a} (oxe-cc ship watch --help)`); process.exitCode = 1; return; }
      }
      try {
        const w = require('../oxe-ship-watch.cjs');
        const out = w.watch(o.dir, { ...o, log: (line, e) => { if (o.json) console.log(JSON.stringify(e)); else console.log(`  ${line}`); } });
        if (out.events.some((e) => e.type === 'ready_due' && !e.ok)) process.exitCode = 1;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // 1.23.1 (OxeSpace 29/11): the merge train from the PR side — queue, requeue after an eject, stacked PRs
    if (command === 'ship' && ['queue', 'requeue', 'stack'].includes(argv[0])) {
      const sub = argv[0];
      if (argv.includes('--help') || argv.includes('-h')) {
        console.log(`
  oxe-cc ship queue <pr> [--after <pr-base>] [--apply]   CI verde no head → pr:ready → marcador verde → rótulo da fila → acorda o trem
  oxe-cc ship requeue <pr> [--apply]                     depois de ejetado: ff da branch local (sem force), CI no head novo, pr:ready e fila
  oxe-cc ship stack [list] · stack <pr> --after <pr-base> · stack <pr> --drop
                                                         PRs empilhados (no repositório: todas as worktrees); a fila espera o merge da base
  O pr:ready (ready_cmd ou scripts/pr-ready.mjs, sem argumentos) roda na worktree da branch do PR, no head do PR, com OXE_CC;
  o rótulo da fila só entra com o marcador .claude/pr-ready/<sha>.json verde no checkout principal (quando existe ou ready_marker).
  Sem --apply: só o plano. Config: ship.merge_train (queue_label, ready_label, ready_cmd, ready_marker, wake_cmd, workflow, merge_pattern).
  Push num PR na fila: o hook pre-push recusa; OXE_ALLOW_QUEUED_PUSH=1 OXE_QUEUED_PUSH_REASON="…" deixa passar e registra o motivo
  (<git common dir>/oxe/queued-pushes.ndjson); depois, ship requeue <pr> --apply espera o CI desse head e refaz o pr:ready.
`);
        return;
      }
      const o = { dir: process.cwd(), json: false };
      for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--apply') o.apply = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--drop') o.drop = true;
        else if (a === '--after' && argv[i + 1]) o.after = String(argv[++i]).replace(/^#/, '');
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (/^#?\d+$/.test(a) && !o.pr) o.pr = a.replace(/^#/, '');
        else if (a === 'list' && sub === 'stack') o.list = true;
        else { console.error(`${red}Opção desconhecida:${reset} ${a} (oxe-cc ship ${sub} --help)`); process.exitCode = 1; return; }
      }
      if (o.dryRun) o.apply = false;
      const q = require('../oxe-ship-queue.cjs');
      try {
        if (sub === 'stack') {
          if (o.pr && (o.after || o.drop)) {
            const out = o.drop ? q.dropStack(o.dir, o.pr) : q.recordStack(o.dir, o.pr, o.after);
            if (o.json) { console.log(JSON.stringify({ oxePrStackSchema: 1, ...out }, null, 2)); return; }
            console.log(o.drop ? `  ${out.removed ? `${green}✓${reset} #${out.pr} não espera mais nenhuma base` : `#${out.pr} não estava empilhado`}` : `  ${green}✓${reset} #${out.pr} espera #${out.after} · ${dim}${out.file}${reset}`);
            return;
          }
          if (o.pr && !o.list) { console.error(`${red}Uso:${reset} oxe-cc ship stack <pr> --after <pr-base> | --drop`); process.exitCode = 1; return; }
          const rows = q.stackStatus(o.dir, {});
          if (o.json) { console.log(JSON.stringify({ oxePrStackSchema: 1, stack: rows, file: q.stackFile(o.dir) }, null, 2)); return; }
          if (!rows.length) console.log('  nenhum PR empilhado');
          for (const r of rows) console.log(`  #${r.pr} ${r.waiting ? `espera #${r.after}${r.base_state ? ` (${r.base_state.toLowerCase()})` : ''}` : `${green}livre${reset}: #${r.after} já mergeado`}`);
          return;
        }
        if (!o.pr) { console.error(`${red}Uso:${reset} oxe-cc ship ${sub} <pr>${sub === 'queue' ? ' [--after <pr-base>]' : ''} [--apply]`); process.exitCode = 1; return; }
        const out = sub === 'queue' ? q.queue(o.dir, o.pr, o) : q.requeue(o.dir, o.pr, o);
        if (o.json) { console.log(JSON.stringify({ oxeShipQueueSchema: 1, ...out }, null, 2)); if (!out.ok) process.exitCode = 1; return; }
        if (out.stacked) console.log(`  ${green}✓${reset} #${out.stacked.pr} espera #${out.stacked.after} (registrado)`);
        if (sub === 'requeue' && out.branch_state && out.branch_state.state === 'ejected') console.log(`  ejetado pelo trem${out.reason ? `: ${out.reason}` : ''} · o trem empurrou ${out.branch_state.merges.join('; ')}`);
        if (out.ci && out.ci.ok) console.log(`  ${green}✓${reset} CI verde no head ${String(out.ci.head || '').slice(0, 12)} (${out.ci.passed} check(s))`);
        for (const s of out.steps) {
          const mark = s.skipped || (s.skip && out.dry_run) ? `${dim}·${reset}` : s.ok === true ? `${green}✓${reset}` : s.ok === false ? `${red}✗${reset}` : `${yellow}(simulação)${reset}`;
          console.log(`  ${mark} ${s.step.padEnd(7)} ${s.skip ? s.skip : s.display}${s.error ? ` — ${red}${s.error}${reset}` : ''}`);
        }
        if (out.refused) { console.log(`  ${red}✗${reset} ${out.refused.message}`); process.exitCode = 1; return; }
        if (out.dry_run) console.log(`  ${dim}[ensaio] nada foi feito — --apply executa os passos acima, um por vez${reset}`);
        else if (!out.ok) process.exitCode = 1;
        else console.log(`  ${green}✓${reset} #${out.pr} ${sub === 'requeue' ? 'reenfileirado' : 'na fila'}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    if (command === 'ship' && (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help')) {
      console.log(`
  oxe-cc ship status [--offline]                         a entrega da fase: PRs promovidos, CI, deploys, próximo passo
  oxe-cc ship status --pr <n> | --card <KEY> | --repo   CI de um PR, dos PRs de um card ou de todos os abertos (com os rótulos do trem)
        [--comment [--apply]]                            põe o veredito no PR ("CI (OXE)", atualizado no lugar)
  oxe-cc ship known-failure add "<teste>" --item <KEY> [--pr <n>] · list [--offline] · remove <KF-n> · prune
                                                         falhas conhecidas do REPOSITÓRIO (todas as worktrees); expiram no merge do PR do conserto
  oxe-cc ship check-origin [<#PR>|<a..b>] [--json]       todo commit tem origem (OXE-Task / OXE-Quick) ou isenção de origin.exempt
  oxe-cc ship commit-msg <arquivo>                       o hook commit-msg (instalado pelo oxe-cc guards install)
  oxe-cc ship queue <pr> [--after <pr-base>] [--apply]   CI verde no head → pr:ready → rótulo da fila → acorda o trem (sem --apply: o plano)
  oxe-cc ship requeue <pr> [--apply]                     PR ejetado: ff da branch local (sem force), CI no head novo, pr:ready e fila de novo
  oxe-cc ship stack [list] · stack <pr> --after <pr-base> · stack <pr> --drop
                                                         PRs empilhados: a fila espera o merge da base
  oxe-cc ship watch [--prs 1306,1310] [--interval 60] [--once] [--auto-ready]
                                                         vigia o trem: uma linha por evento (merge, ejeção e motivo, CI, rótulos);
                                                         --auto-ready refaz o pr:ready num head novo com CI verde;
                                                         lotes train/batch-N: PRs, run, tempo, jobs pendentes; PR "no lote N"/"esperando"

  Push num PR na fila do trem: o pre-push recusa. OXE_ALLOW_QUEUED_PUSH=1 OXE_QUEUED_PUSH_REASON="…" deixa passar
  (o motivo fica em <git common dir>/oxe/queued-pushes.ndjson); depois: oxe-cc ship requeue <pr> --apply.

  O veredito: verde · rodando · falha conhecida (rerun: gh run rerun <id> --failed) · VERMELHO (falha nova) · sem leitura.
  Workflow: /oxe-ship. Config: ship.train_labels (padrão na-fila, no-batch, fix-main) · ship.merge_train.
`);
      return;
    }

    if (command === 'ship') {
      const o = { dir: process.cwd(), json: false, refresh: true };
      for (let i = argv[0] === 'status' ? 1 : 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--offline') o.refresh = false;
        else if (a === '--repo') o.repo = true;
        else if (a === '--comment') o.comment = true;
        else if (a === '--apply') o.apply = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (['--pr', '--card', '--limit'].includes(a) && argv[i + 1]) o[a.slice(2)] = String(argv[++i]);
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        // a number is a PR (#799 / 799), never a folder (OxeSpace 14/11: "799" was read as a path)
        else if (/^#?\d+$/.test(a) && !o.pr) o.pr = a.replace(/^#/, '');
        else if (/^[A-Z][A-Z0-9]*-\d+$/.test(a) && !o.card) o.card = a;
        else if (!a.startsWith('-')) o.dir = path.resolve(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a} (oxe-cc ship --help)`); process.exit(1); }
      }
      if (o.pr || o.card || o.repo) {
        try {
          const out = oxeOperational.runtimeShipPr(o.dir, null, o);
          Object.assign(out, trainExtras(o.dir, out.prs.map((p) => p.pr), o));
          if (o.json) { console.log(JSON.stringify({ oxeShipPrSchema: 1, ...out }, null, 2)); if (out.prs.some((p) => p.ci && p.ci.state === 'regression')) process.exitCode = 1; return; }
          const V = { green: `${green}verde${reset}`, pending: `${yellow}rodando${reset}`, known_flake: `${yellow}falha conhecida${reset}`, regression: `${red}VERMELHO${reset}`, unknown: 'sem leitura' };
          const what = out.selector.pr ? `PR #${out.selector.pr}` : out.selector.card ? `PRs do ${out.selector.card}` : 'PRs abertos do repositório';
          console.log(`  ${what}: ${out.prs.length} · ${out.known} falha(s) conhecida(s) em vigor${out.expired.length ? ` · ${out.expired.length} expirada(s) (oxe-cc ship known-failure prune)` : ''}`);
          if (!out.prs.length) console.log(`  ${dim}nenhum PR aberto encontrado${out.selector.card ? ` que cite ${out.selector.card} no título, na descrição ou no branch` : ''}${reset}`);
          for (const p of out.prs) {
            console.log(`  #${p.pr} ${p.title}${p.draft ? ' (rascunho)' : ''}${p.train.length ? ` · trem: ${p.train.join(', ')}` : ''} · ${p.ci ? V[p.ci.state] || p.ci.state : String(p.state).toLowerCase()}`);
            for (const f of (p.ci && p.ci.failed) || []) console.log(`      run ${f.run || '—'} · ${f.checks.join(', ')}${f.known.length ? ` → ${f.known.map((k) => `${k.id} "${k.pattern}" (${k.item}${k.pr ? `, PR ${k.pr}` : ''})`).join('; ')}` : ` → ${red}sem falha conhecida${reset}`}`);
            if (p.ci && p.ci.suggestion) console.log(`      não é regressão: ${p.ci.suggestion}`);
            if (p.ci && p.ci.state === 'regression') console.log(`      ${dim}leia o log: gh run view <id> --log-failed; se for flake já acompanhado: oxe-cc ship known-failure add "<teste>" --item <KEY> --pr <n do conserto>${reset}`);
          }
          for (const c of out.comments || []) console.log(c.error ? `  ${red}✗${reset} #${c.pr}: ${c.error}` : c.planned ? `  ${yellow}(simulação)${reset} comentaria o veredito em #${c.pr}; para gravar: --comment --apply` : `  ${green}✓${reset} veredito ${c.updated ? 'atualizado' : 'comentado'} em #${c.pr}`);
          printTrainExtras(out);
          if (out.prs.some((p) => p.ci && p.ci.state === 'regression')) process.exitCode = 1;
        } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
        return;
      }
      try {
        const out = oxeOperational.runtimeDeliveryStatus(o.dir, null, o);
        Object.assign(out, trainExtras(o.dir, out.prs.filter((p) => !p.merged).map((p) => p.pr), o));
        if (o.json) { console.log(JSON.stringify({ oxeShipSchema: 1, ...out }, null, 2)); return; }
        console.log(`  Entrega: ${out.mode === 'pr' ? `por PR${out.deploy_env ? ` · deploy em ${out.deploy_env}` : ''}` : 'local (commit do close)'}${out.phase ? ` · fase ${out.phase.id} (${out.phase.status})` : ''}`);
        for (const p of out.prs) {
          console.log(`  ${p.merged ? `${green}✓${reset} merge` : `${yellow}…${reset} aberto`} ${p.task}: ${p.pr}${p.ci ? ` · CI ${{ green: 'verde', pending: 'rodando', known_flake: 'falha conhecida', regression: 'VERMELHO', unknown: '?' }[p.ci.state]}` : ''}`);
          if (p.ci && p.ci.state === 'known_flake') console.log(`      ${p.ci.failed.map((f) => f.known.map((k) => `${k.pattern} → ${k.item}${k.pr ? ` (PR ${k.pr})` : ''}`).join('; ')).join(' | ')}
      não é regressão: ${p.ci.suggestion}`);
          if (p.ci && p.ci.state === 'regression') console.log(`      ${red}falha nova${reset} em ${p.ci.failed.map((f) => f.checks.join(', ')).join(' | ')} — leia o log (gh run view <id> --log-failed); se for flake já acompanhado: oxe-cc ship known-failure add "<teste>" --item <chave>`);
        }
        for (const d of out.deploys) console.log(`  ${d.ok ? `${green}✓${reset}` : `${red}✗${reset}`} deploy ${d.env} ${d.version || ''}`);
        printTrainExtras(out);
        if (!out.prs.length && out.mode === 'pr') console.log('  nenhum PR aberto nesta fase ainda');
        if (out.next) console.log(`  Próximo passo: ${out.next.cursorCmd} — ${out.next.reason}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // 1.21.2: the grill — the spec's discovery as a decision tree, one question at a time (references/grill.md).
    if (command === 'grill' && (argv.includes('--help') || argv.includes('-h'))) {
      console.log([
        '',
        '  oxe-cc grill <subcomando> [--card OXE-n] — a descoberta como árvore de decisões, uma pergunta por vez',
        '',
        '    start --type <feature|bugfix|ui|…>                       inicia (ou retoma) o grill',
        '    ask --branch <ramo> --question "…" --recommended "…" [--why "…"] [--options "a | b"] [--affects A3,US-2] [--decision]',
        '        ambiguidade de comportamento: --case "<cenário> => <resultado de a> | <de b>" (repetível) [--need "<cenário> => <o que o papel precisa>"]',
        '    answer Q-n ok|<n>|<letra> | --text "…" [--source "decisão registrada: …"]   registra a resposta (e a fonte dela)',
        '    fact --branch <ramo> --text "…" --source <arquivo:linha|card>       o que o card ou o código já responde',
        '    defer Q-n --reason "…" · confirm <ramo> [--empty] · term "<termo>" --definition "…" · conflict Q-a,Q-b · resolve C-n',
        '    status · close · export',
        '    publish --card OXE-n [--apply]   grava perguntas e respostas no card (comentário "Grooming (OXE)") e o move para Em grooming (só do Backlog; só o escritor)',
        '    report [--card OXE-n] [--out docs/grooming-quality.md]   a qualidade do input (card) e do output (spec)',
        '',
        '  --card OXE-n: o grooming de um card do Jira (.oxe/alm/grill/OXE-n/), separado do grill do projeto.',
        '  Exemplo: oxe-cc grill start --type bugfix --card OXE-120 && oxe-cc grill ask --card OXE-120 --branch problem --question "Qual o sintoma?" --recommended "…"',
        '',
      ].join('\n'));
      return;
    }
    // oxe-cc report failure-cost [--since <data>] [--gap-minutes 30] [--json] [--dir <projeto>]
    if (command === 'report') {
      const o = { dir: process.cwd(), json: false };
      if (argv[0] !== 'failure-cost') { console.error(`${red}Uso:${reset} oxe-cc report failure-cost [--since <data|ISO>] [--gap-minutes 30] [--json] [--dir <projeto>]`); process.exitCode = 1; return; }
      for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (a === '--since' && argv[i + 1]) o.since = String(argv[++i]);
        else if (a === '--gap-minutes' && argv[i + 1]) o.gapMinutes = Number(argv[++i]);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      try {
        const out = oxeOperational.runtimeFailureCost(o.dir, null, o);
        if (o.json) { console.log(JSON.stringify({ oxeFailureCostSchema: 1, ...out }, null, 2)); return; }
        console.log(require('../oxe-failure-cost.cjs').render(out));
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    if (command === 'grill' && (argv[0] === 'publish' || argv[0] === 'report')) {
      const o = { dir: process.cwd(), json: false, action: argv[0] };
      for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--plain') o.plain = true;
        else if (a === '--apply') o.apply = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (['--card', '--out'].includes(a) && argv[i + 1]) o[a.slice(2)] = String(argv[++i]);
        else if (!a.startsWith('-')) o.dir = path.resolve(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      try {
        const out = await oxeOperational.runtimeGrooming(o.dir, null, o);
        if (o.json) { console.log(JSON.stringify({ oxeGroomingSchema: 1, ...out }, null, 2)); return; }
        if (o.action === 'report') {
          const t = out.total;
          console.log(`  ${t.cards} card(s) · ${t.questions} pergunta(s) · fatos ${t.facts} · decisão do usuário ${t.user_decision} · coordenação ${t.coordination} · sem base ${t.no_basis} · ruído ${t.noise} · defasado ${t.stale} · ${t.criteria} CA · lint reprovado ${t.lint_failed}`);
          console.log(`  ${dim}relatório: ${out.file}${reset}`);
        } else if (out.dry_run) console.log(`${out.text}\n\n  ${dim}[ensaio] nada gravado — --apply publica no card (só o escritor)${reset}`);
        else console.log(`  ${green}✓${reset} ${out.key}: Grooming (OXE) ${out.updated ? 'atualizado' : 'publicado'} (${out.questions} pergunta(s), ${out.open} em aberto, ${out.facts} fato(s))${out.moved && !out.moved.skipped && !out.moved.error ? ' · movido para Em grooming' : out.moved && out.moved.state ? ` · fica em "${out.moved.state}"` : ''}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    if (command === 'grill') {
      const SUBS = ['start', 'ask', 'answer', 'fact', 'mark', 'defer', 'confirm', 'term', 'conflict', 'resolve', 'status', 'close', 'export', 'promote', 'import'];
      const sub = SUBS.includes(argv[0]) ? argv[0] : 'status';
      const o = { dir: process.cwd(), json: false };
      const positional = [];
      for (let i = sub === argv[0] ? 1 : 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (['--type', '--title', '--branch', '--question', '--options', '--recommended', '--why', '--affects', '--depends', '--choice', '--text', '--by', '--source', '--reason', '--definition', '--synonyms', '--note', '--card', '--playback', '--from'].includes(a) && argv[i + 1] != null) o[a.slice(2)] = String(argv[++i]);
        else if (['--case', '--need'].includes(a) && argv[i + 1] != null) (o[a.slice(2)] = o[a.slice(2)] || []).push(String(argv[++i]));
        else if (a === '--decision') o.decision = true;
        else if (a === '--stale') o.stale = true;
        else if (a === '--late') o.late = argv[i + 1] && !argv[i + 1].startsWith('-') ? String(argv[++i]) : true;
        else if (a === '--restart') o.restart = true;
        else if (a === '--force') o.force = true;
        else if (a === '--empty') o.empty = true;
        else if (a === '--none') o.none = true;
        else if (!a.startsWith('-')) positional.push(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      if (['answer', 'defer', 'resolve', 'mark'].includes(sub)) { o.id = positional[0]; if (sub === 'answer' && positional[1] && o.choice == null && o.text == null) o.choice = positional[1]; }
      else if (sub === 'confirm') o.branch = positional[0] || o.branch;
      else if (sub === 'term') o.term = positional[0];
      else if (sub === 'conflict') o.ids = positional[0];
      else if (sub === 'promote' && positional[0] && !o.card) o.card = positional[0];
      else if (sub === 'import' && positional[0] && !o.from) o.from = positional[0];
      else if (sub === 'start' && positional[0] && !o.type) o.type = positional[0];
      try {
        const out = oxeOperational.runtimeGrill(o.dir, null, { action: sub, ...o });
        if (o.json) { console.log(JSON.stringify({ oxeGrillSchema: 1, ...out }, null, 2)); return; }
        const g = out.grill || out;
        if (sub === 'promote') {
          console.log(`  ${green}✓${reset} grill do card ${out.card} promovido de ${out.from} para ${out.to}`);
        } else if (sub === 'import') {
          console.log(`  ${green}✓${reset} grill importado (${out.type}): ${out.facts_imported} fato(s), ${out.questions_imported} pergunta(s), ${out.terms_imported} termo(s) — ramos mantidos unconfirmed (confirme via playback)`);
        } else if (sub === 'ask') {
          // Bench B05: in headless/SDK runs the human never saw the question (it lived only in the argv); the block below
          // is what the agent repeats in its reply, verbatim.
          console.log(`  ${green}?${reset} ${out.id} (${out.branch}) registrada. Mostre ao usuário, na sua resposta:`);
          console.log('');
          console.log(`  ${out.id} — ${out.question}`);
          (out.options || []).forEach((opt, idx) => console.log(`    ${String.fromCharCode(97 + idx)}) ${opt}${opt === out.recommended ? '  ← recomendada' : ''}`));
          for (const line of require('../oxe-grill-cases.cjs').render(out)) console.log(line);
          console.log(`  Recomendada: ${out.recommended}${out.why ? ` — ${out.why}` : ''}`);
          console.log('  (responda "ok" para a recomendada, a letra de outra opção ou a sua resposta)');
        }
        else if (sub === 'answer') {
          console.log(`  ${green}✓${reset} ${out.id}: ${out.answer} (${out.decided_by === 'recommended' ? 'recomendada aceita' : 'outra resposta'}${out.source ? ` · fonte: ${out.source}` : ''})${out.reopened.length ? `  ${yellow}reabertas: ${out.reopened.join(', ')}${reset}` : ''}`);
          if (out.examples === null) console.log(`  ${yellow}!${reset} resposta fora das opções: os casos não viraram exemplo — pergunte de novo com os casos da resposta nova`);
          for (const e of out.examples || []) console.log(`    exemplo ${e.id}: ${e.scenario} => ${e.expect} (cite ${e.id} no critério e no título do teste)`);
        }
        else if (sub === 'mark') console.log(`  ${green}✓${reset} ${out.id} marcado: ${out.late ? `achado depois do grooming${out.late_at ? ` (no ${out.late_at})` : ''}` : 'card defasado em relação ao código'}`);
        else if (sub === 'fact') console.log(`  ${green}✓${reset} ${out.id} (${out.branch}) fato registrado · fonte ${out.source}`);
        else if (sub === 'close' || sub === 'export') {
          console.log(`  ${green}✓${reset} grill ${sub === 'close' ? 'fechado' : 'exportado'}${out.glossary ? ` · glossário em ${out.glossary}` : ''} · ${out.decisions_recorded.length} decisão(ões) registrada(s)${out.decisions_recorded.length ? ` (${out.decisions_recorded.map((d) => `${d.grill}→${d.decision}`).join(', ')})` : ''}`);
          if (out.assumptions.length) console.log(`  suposições para a SPEC: ${out.assumptions.map((x) => x.id).join(', ')}`);
        } else if (sub === 'start') console.log(`  ${green}✓${reset} grill ${out.resumed ? 'retomado' : 'iniciado'} (${out.type})`);
        else if (sub === 'defer') console.log(`  ${green}✓${reset} ${out.id} adiada — vira suposição explícita na SPEC`);
        else if (sub === 'term') console.log(`  ${green}✓${reset} ${out.none ? 'sem termos de domínio declarado' : `termo "${out.term}" registrado`}`);
        else if (sub === 'conflict') console.log(`  ${yellow}!${reset} ${out.id}: contradição entre ${out.ids.join(' e ')} — bloqueia o close até ser resolvida`);
        else if (sub === 'resolve') console.log(`  ${green}✓${reset} ${out.id} resolvida`);
        if (sub === 'status' || sub === 'start' || sub === 'confirm') {
          console.log(`  Grill ${g.type || '—'} · ${g.closed ? 'fechado' : 'aberto'} · ${g.file}`);
          for (const b of g.branches) console.log(`    ${b.confirmed ? `${green}✓${reset}` : b.open.length ? `${yellow}?${reset}` : '·'} ${b.title.padEnd(40)} ${b.decided} decidida(s)${b.open.length ? ` · aberta(s): ${b.open.join(', ')}` : ''}${b.blocking ? '' : ` ${dim}(opcional)${reset}`}`);
          if (g.next_branch) console.log(`  próximo ramo: ${g.next_branch}`);
          if (!g.closed && g.blockers.length && sub === 'status') console.log(`  falta para fechar: ${g.blockers.length} item(ns) (oxe-cc grill status --json)`);
        }
        if (out.card_notice) {
          console.log(`  ${yellow}!${reset} ${out.card_notice}`);
        }
      } catch (err) {
        console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
      }
      return;
    }

    if (command === 'decision') {
      if (argv.includes('--help') || argv.includes('-h')) {
        console.log(`
  oxe-cc decision list [--json] [--dir <pasta>]                                           lista decisões e alternativas recusadas
  oxe-cc decision add --title "…" [--text "…"] [--phase F<n>] [--alt "texto::motivo"]   registra decisão D-NN (e atualiza ADRs)
  oxe-cc decision status <D-NN> <active|superseded|retired> --reason "…" [--superseded-by D-…]
  oxe-cc decision add … --proposed                                                     decisão proposta pelo agente (o plan lint bloqueia até a confirmação)
  oxe-cc decision confirm <D-NN> --by <quem decidiu>                                   confirma uma decisão proposta
  oxe-cc decision import [--from DISCUSS.md] · publish [--out docs/adr]
`);
        return;
      }
      const SUBS = ['add', 'list', 'status', 'import', 'publish', 'confirm'];
      const sub = SUBS.includes(argv[0]) ? argv[0] : 'list';
      const o = { dir: process.cwd(), json: false };
      const positional = [];
      for (let i = sub === argv[0] ? 1 : 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--proposed') o.proposed = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (['--title', '--text', '--phase', '--by', '--check', '--criteria', '--context', '--consequences', '--supersedes', '--reason', '--from'].includes(a) && argv[i + 1]) o[a.slice(2)] = String(argv[++i]);
        else if (a === '--superseded-by' && argv[i + 1]) o.supersededBy = String(argv[++i]);
        else if (a === '--out' && argv[i + 1]) o.adrDir = String(argv[++i]);
        else if (a === '--alt' && argv[i + 1]) (o.alternatives = o.alternatives || []).push(String(argv[++i]));
        else if (!a.startsWith('-')) positional.push(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      // `decision status <id> <active|superseded|retired>`; elsewhere a positional is the project dir.
      if (sub === 'status') { o.id = positional[0]; o.status = positional[1]; if (positional[2]) o.dir = path.resolve(positional[2]); }
      else if (sub === 'confirm') {
        // bench B11/B40: the human's confirmation of a decision the agent proposed
        o.id = positional[0]; o.status = 'active'; o.reason = o.reason || 'confirmada'; if (positional[1]) o.dir = path.resolve(positional[1]);
        if (!o.id || !o.by) { console.error(`${red}Uso:${reset} oxe-cc decision confirm <D-NN> --by <quem decidiu>`); process.exit(1); }
      }
      else if (positional[0]) o.dir = path.resolve(positional[0]);
      if (sub === 'status' && (!o.id || !o.status)) { console.error(`${red}Uso:${reset} oxe-cc decision status <id> <active|superseded|retired> --reason "…" [--superseded-by D-…] [--by <papel>]`); process.exit(1); }
      try {
        const out = oxeOperational.runtimeDecision(o.dir, null, { ...o, action: sub === 'confirm' ? 'status' : sub });
        if (o.json) { console.log(JSON.stringify({ oxeDecisionSchema: 1, ...out }, null, 2)); return; }
        const adrLine = (adr) => {
          if (!adr) return;
          if (adr.error) console.log(`  ${yellow}!${reset} ADRs não publicados: ${adr.error}`);
          else if (adr.written.length) console.log(`  ${dim}ADRs:${reset} ${adr.written.length} arquivo(s) atualizado(s) em ${adr.dir}/`);
        };
        if (sub === 'add') {
          console.log(`  ${green}✓${reset} ${out.decision.id} — ${out.decision.title}${out.decision.status === 'proposed' ? ` (proposta por ${out.decision.by} — confirmar: oxe-cc decision confirm ${out.decision.id} --by <quem decidiu>)` : ''}${out.decision.check ? ` (evidência: \`${out.decision.check}\` no verify da fase)` : ''}${out.decision.supersedes ? ` · substitui ${out.decision.supersedes}` : ''}`);
          adrLine(out.adr);
        } else if (sub === 'status') {
          console.log(`  ${green}✓${reset} ${out.status.id} → ${out.status.status}${out.status.reason ? ` (${out.status.reason})` : ''}`);
          adrLine(out.adr);
        } else if (sub === 'import') {
          console.log(`  ${green}✓${reset} importadas do DISCUSS.md: ${out.imported.length ? out.imported.join(', ') : 'nenhuma nova'}${out.skipped.length ? ` · já no registro: ${out.skipped.join(', ')}` : ''}`);
          if (out.conflicts.length) console.log(`  ${yellow}!${reset} ids já usados por outra decisão (não importados): ${out.conflicts.join(', ')} — renumere no DISCUSS.md ou registre com oxe-cc decision add`);
          adrLine(out.adr);
        } else if (sub === 'publish') {
          console.log(`  ${green}✓${reset} ADRs em ${out.adr.dir}/: ${out.adr.written.length} atualizado(s), ${out.adr.unchanged} sem mudança`);
        } else if (!out.decisions.length) console.log('  Nenhuma decisão registrada.');
        else for (const d of out.decisions) {
          const st = d.status && d.status !== 'active' ? `  (${d.status}${d.superseded_by ? ` → ${d.superseded_by}` : ''})` : '';
          console.log(`  ${d.id.padEnd(12)} ${d.phase || '—'}  ${d.title}${d.check ? '  [check]' : ''}${st}`);
          for (const a of d.alternatives || []) console.log(`  ${''.padEnd(12)}   ✗ ${a.text} — ${a.reason} (por ${a.by}${a.link ? `, ${a.link}` : ''})`);
        }
      } catch (err) {
        console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`);
        process.exitCode = 1;
      }
      return;
    }

    return FALL_THROUGH;
  }

  return createCommandRegistry([
    { name: 'ship', handler(argv) { return dispatchShipGrill('ship', argv); } },
    { name: 'grill', handler(argv) { return dispatchShipGrill('grill', argv); } },
    { name: 'report', handler(argv) { return dispatchShipGrill('report', argv); } },
    { name: 'decision', handler(argv) { return dispatchShipGrill('decision', argv); } },
  ]);
}

module.exports = { createShipGrillCommandRegistry };
