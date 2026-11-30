'use strict';

/**
 * 1.23.1: Extracted `alm` (help, intake/doctor/version/usage/priority, metrics, refine and the other alm
 * subcommands), `docs` and `trace` CLI commands from `bin/oxe-cc.js`, verbatim, registered via
 * `oxe-command-registry.cjs`.
 */

const fs = require('fs');
const path = require('path');
const { createCommandRegistry, FALL_THROUGH } = require('../oxe-command-registry.cjs');
// oxespace 29/11: text from the user or from the ALM (summaries, comments) passes the plain writer as is
const { verbatim: vb } = require('../oxe-cli-output.cjs');

function createAlmCommandRegistry(deps = {}) {
  const colors = deps.colors || {};
  const cyan = colors.cyan || '';
  const green = colors.green || '';
  const yellow = colors.yellow || '';
  const dim = colors.dim || '';
  const red = colors.red || '';
  const reset = colors.reset || '';
  const {
    oxeHealth,
    oxeOperational,
  } = deps;

  async function dispatchAlmDocsTrace(command, argv) {
    // 1.21.2: ALM (Jira / Azure DevOps).
    // 1.21.2: alm metrics — time per column, lead/cycle time, throughput, WIP (read-only).
    // 1.21.2: every `alm` command is logged (.oxe/alm/usage.ndjson: command, ok, ms, error) — the stress report.
    if (command === 'alm' && !argv.includes('--help') && !argv.includes('-h')) {
      const di = argv.indexOf('--dir');
      const usageDir = di >= 0 && argv[di + 1] ? path.resolve(argv[di + 1]) : process.cwd();
      const sub = argv[0] && !argv[0].startsWith('-') ? (['refine', 'version'].includes(argv[0]) && argv[1] && !argv[1].startsWith('-') && !/^[A-Z][A-Z0-9]+-\d+$/.test(argv[1]) ? `${argv[0]} ${argv[1]}` : argv[0]) : 'status';
      const t0 = Date.now();
      let lastError = null;
      const origError = console.error;
      console.error = (...a) => { lastError = a.map(String).join(' ').replace(/\x1b\[[0-9;]*m/g, '').trim(); origError(...a); };
      process.once('exit', (code) => {
        require('../oxe-alm-admin.cjs').logUsage(usageDir, { cmd: `alm ${sub}`, ok: (code || process.exitCode || 0) === 0, ms: Date.now() - t0, error: (code || process.exitCode) ? lastError : null, dry_run: argv.includes('--dry-run') });
      });
    }

    // 1.21.2: help for the alm group and each subcommand (alm --help, alm <sub> --help).
    if (command === 'alm' && (argv.includes('--help') || argv.includes('-h'))) {
      const H = {
        // oxespace-9a 30/11: the block of .oxe/config.json from the board's real columns, without an agent
        setup: ['oxe-cc alm setup --provider jira --project <CHAVE> [--board <id>] [--site https://x.atlassian.net] [--force] [--dry-run|--apply]', 'monta o bloco "alm" do .oxe/config.json lendo os status do projeto e as colunas do quadro (só leitura no Jira): propõe alm.states e alm.track pelas colunas reais, com o motivo de cada etapa e as colunas sem etapa. Sem --apply só mostra o bloco e não grava nada; com --apply mescla no config.json (backup antes, as outras chaves ficam), roda as checagens do alm doctor e não troca um alm.states existente sem --force. Credenciais só pelas variáveis de ambiente (JIRA_SITE, JIRA_EMAIL, JIRA_API_TOKEN), nunca no arquivo. Por enquanto só jira', 'oxe-cc alm setup --provider jira --project OT --board 3'],
        status: ['oxe-cc alm status', 'provedor, transporte, itens ligados, pendências e fila do MCP', 'oxe-cc alm status'],
        doctor: ['oxe-cc alm doctor [--update-secret]', 'só leitura: credenciais, projeto, tipos de item, cada etapa de alm.states existe no Jira, as colunas do quadro estão na ordem e o último run do workflow alm.sync_workflow (padrão jira-sync.yml, lido pelo gh) não teve 401/403/404 do Jira. --update-secret grava o token local no secret do repositório (gh secret set, valor por stdin)', 'oxe-cc alm doctor'],
        priority: ['oxe-cc alm priority <CHAVE> <nome> [--dry-run]', 'troca a prioridade de um card (validada contra as prioridades do Jira, conferida por GET; só o escritor)', 'oxe-cc alm priority OXE-292 High'],
        intake: ['oxe-cc alm intake --type story|task|bug|epic --summary "…" [--epic OXE-n] [--version 1.5.2] [--labels a,b] [--from <arquivo.md|url>] [--ref <id>] [--priority <nome>] [--no-program-labels] [--ensure-version] [--fix-lint] [--force-lint] [--apply|--dry-run] · oxe-cc alm intake --template story|bug|task|epic', 'item novo fora do PRD/PLAN (estudo, pedido, bug de HML): nasce na primeira coluna com o esqueleto do tipo, vai para o registro e é conferido por GET (só o escritor). A versão de --version precisa existir no projeto (--ensure-version a cria antes); --template imprime o markdown que o lint aceita e não grava nada; --fix-lint normaliza no arquivo o separador antes de "Teste:". Por padrão leva os rótulos do programa ativo (alm.labels e ref-<alm.program>-<ref>); --no-program-labels deixa só ref-<ref> e os de --labels, para um card que não é do programa', 'oxe-cc alm intake --type bug --summary "A lateral pisca no Windows" --epic OXE-5 --version 1.5.2 --dry-run'],
        push: ['oxe-cc alm push [--stories-only|--tasks-only] [--dry-run] [--rebuild-ledger] [--first-push]', 'histórias do PRD e tarefas do PLAN viram itens, sem duplicar; com stories_source "alm" só liga a cards existentes', 'oxe-cc alm push --tasks-only --dry-run'],
        sync: ['oxe-cc alm sync [--dry-run]', 'move os itens pelas etapas do ciclo (eventos do OXE), nunca para trás', 'oxe-cc alm sync --dry-run'],
        move: ['oxe-cc alm move <US-n|Tn|chave> <etapa> [--comment "…"] [--apply]', 'move um item à mão (etapas: intake grooming refinement ready in_progress review verified queued integrated staging accepted released)', 'oxe-cc alm move OXE-20 review --comment "PR #801"'],
        label: ['oxe-cc alm label <chave> [--add <rótulo>[,<rótulo>]] [--remove <rótulo>[,<rótulo>]] --apply', 'acrescenta ou tira rótulos de um card (ex.: guarda-chuva, needs-info respondido), sem repetir', 'oxe-cc alm label OXE-189 --remove needs-info --apply'],
        link: ['oxe-cc alm link <US-n|Tn> <chave> · oxe-cc alm link <chave> --pr <n> [--repo <url>] --apply · oxe-cc alm link <chave> --relates <chave>[,<chave>] --apply', 'liga um ref do OXE a um item que já existe; com --pr, liga o card ao PR que o entregou (link remoto no Jira, hyperlink no Azure; repositório de alm.docs.repo)', 'oxe-cc alm link OXE-11 --pr 771 --apply'],
        comment: ['oxe-cc alm comment <ref|chave> (--text "…" | --text-file <arquivo.md>) [--apply | --dry-run]', 'comenta num item (vale também para sessões que só leem; numa sessão leitora vira pedido para o escritor). --text-file lê o texto em UTF-8, sem depender das aspas e da página de código do shell', 'oxe-cc alm comment OXE-20 --text "visto na revisão" --apply'],
        evidence: ['oxe-cc alm evidence <KEY> --file <relatório.md|relatório.json> [--title "…"] [--apply]', 'evidência de desempenho no card: UMA seção "Evidência de desempenho (OXE)", substituída a cada publicação (não repete comentário). .md vai como está; .json (linhas ou {rows, runs}) vira tabela com Antes/Depois/Δ e as execuções como links. --title cria uma subseção (mesmo título substitui). Sem --apply só simula', 'oxe-cc alm evidence OXE-561 --file perf.json --title "Cold start" --apply'],
        search: ['oxe-cc alm search "<texto ou JQL>" [--max 20] [--json]', 'só leitura: procura cards do projeto antes de um intake (duplicata). Texto livre busca em título e descrição; o que parece JQL (campo = / ~ / in / order by) vira JQL restrita a este projeto', 'oxe-cc alm search "lateral pisca"'],
        defect: ['oxe-cc alm defect --title "…" --origin <US-n|Fn-Tn> [--cr CR-n] [--ref BUG-n]', 'defeito depois do deploy, ligado à origem e ao CR', 'oxe-cc alm defect --title "não chega offline" --origin US-1 --cr CR-4'],
        queue: ['oxe-cc alm queue [--json]', 'transporte MCP: a fila de operações que o agente executa', 'oxe-cc alm queue --json'],
        ack: ['oxe-cc alm ack <id> [--key <chave>] [--error "…"]', 'transporte MCP: confirma (ou registra a falha de) uma operação da fila', 'oxe-cc alm ack ensure:US-1 --key OXE-48'],
        refine: ['oxe-cc alm refine <KEY…> [--jql "…"] [--max-cards 15] [--claim] [--reset] · refine lint <KEY…> [--spec <programa|caminho>] · refine apply <KEY…> [--spec <programa|caminho>] [--confirm-overwrite] [--keep-status] · refine import <KEY…> [--spec <programa|caminho>] --by <papel> [--phase Fn] [--risk P2] [--dry-run]', 'relê cards para um spec guiado por tipo (coleta só lê; apply só o escritor); import leva os CA para a SPEC (do programa indicado ou encontrado)', 'oxe-cc alm refine OXE-20 OXE-103 && oxe-cc alm refine lint OXE-20 --spec base-polish'],
        metrics: ['oxe-cc alm metrics [--jql "…"] [--max N] [--json]', 'tempo por coluna, lead/cycle time, vazão semanal, WIP e gargalo (só leitura)', 'oxe-cc alm metrics'],
        version: ['oxe-cc alm version ensure <nome> [--dry-run] · oxe-cc alm version <chave> <versão|none> [--comment "…"] --apply', 'garante a versão-alvo no projeto (cria se faltar); ou troca/remove (none) a versão de correção de um card (só o escritor)', 'oxe-cc alm version OXE-10 1.5.3 --apply'],
        summary: ['oxe-cc alm summary <chave> "<título>" [--comment "…"] --apply', 'troca o título de um card existente (só o escritor)', 'oxe-cc alm summary OXE-160 "Menu com 8 itens" --apply'],
        supersede: ['oxe-cc alm supersede <antigo> --by <novo>[,<novo>] [--comment "…"] [--close-to <status> | --no-close] --apply', 'liga o card antigo aos novos (supersedes/Duplicate/Relates), comenta e o fecha num status done que não é de release (só o escritor)', 'oxe-cc alm supersede OXE-61 --by OXE-166 --no-close --apply'],
        pending: ['oxe-cc alm pending [apply] [--apply]', 'os pedidos que sessões leitoras gravaram (comentário, movimento); apply drena no escritor, uma vez, e sincroniza', 'oxe-cc alm pending apply --apply'],
        usage: ['oxe-cc alm usage [--json]', 'o relatório de uso dos comandos alm (.oxe/alm/usage.ndjson): execuções, falhas, tempo', 'oxe-cc alm usage'],
      };
      const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : null;
      if (sub && H[sub]) {
        const [u, what, ex] = H[sub];
        // the write mode of THIS project, said in every subcommand's help (oxespace 28/11: the example wrote nothing)
        let mode = '';
        try {
          const hd = argv.indexOf('--dir');
          const proj = hd >= 0 && argv[hd + 1] ? path.resolve(argv[hd + 1]) : process.cwd();
          const almCfg = (oxeHealth.loadOxeConfigMerged(proj).config || {}).alm || {};
          if (almCfg.dry_run === true) mode = 'Escrita neste projeto: desligada (alm.dry_run: true) — tudo é simulação.';
          else if (almCfg.require_apply === true) mode = 'Escrita neste projeto: simulação por padrão (alm.require_apply: true) — grave com --apply; --dry-run só simula.';
          else mode = 'Escrita neste projeto: grava direto (alm.require_apply ausente ou false) — --dry-run simula; --apply é aceito.';
        } catch { mode = 'Escrita: com alm.require_apply: true é simulação até passar --apply; --dry-run sempre simula.'; }
        // setup writes .oxe/config.json, never the ALM: the ALM write mode does not apply to it
        const readOnlySub = ['status', 'doctor', 'queue', 'metrics', 'usage', 'setup'].includes(sub);
        console.log(`\n  ${u}\n\n  ${what}\n\n  Exemplo: ${ex}\n${readOnlySub ? '' : `  ${mode}\n`}  Todos aceitam --dir <projeto> e --json; escrita no ALM só com OXE_ALM_WRITER (alm.writer). Config: oxe/templates/CONFIG.md, seção ALM.\n`);
      } else {
        console.log('\n  oxe-cc alm <subcomando> — Jira / Azure DevOps (REST ou MCP)\n');
        for (const [k, [, what]] of Object.entries(H)) console.log(`    ${k.padEnd(9)} ${what}`);
        console.log('\n  Começar: oxe-cc alm setup --provider jira --project <CHAVE> (bloco alm pelas colunas do quadro) · /oxe-alm (setup guiado por um agente)\n  Relacionados: oxe-cc trace [publish] (rastreabilidade)\n  oxe-cc alm <subcomando> --help mostra uso e exemplo. Config: oxe/templates/CONFIG.md, seção ALM.\n');
      }
      return;
    }

    // `alm version <KEY> <versão>` (a card's fix version) goes to the alm handler below; `alm version ensure` stays here
    const almVersionSet = command === 'alm' && argv[0] === 'version' && /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(argv[1] || '');
    if (command === 'alm' && ['intake', 'doctor', 'version', 'usage', 'priority', 'setup'].includes(argv[0]) && !almVersionSet) {
      const action = argv[0];
      const o = { dir: process.cwd(), json: false };
      let i = action === 'version' && argv[1] === 'ensure' ? 2 : 1;
      if (action === 'version' && argv[1] !== 'ensure') { console.error(`${red}Uso:${reset} oxe-cc alm version ensure <nome>`); process.exitCode = 1; return; }
      for (; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--apply') o.apply = true;
        else if (a === '--no-program-labels' && action === 'intake') o.noProgramLabels = true;
        // 1.23.1: the apply re-runs the refine lint of --from and refuses on failure; this creates the card anyway
        else if (a === '--force-lint' && action === 'intake') o.forceLint = true;
        // oxespace 30/11: create a missing --version first; normalize the "Teste:" separator of --from; print the skeleton
        else if (a === '--ensure-version' && action === 'intake') o.ensureVersion = true;
        else if (a === '--fix-lint' && action === 'intake') o.fixLint = true;
        else if (a === '--template' && action === 'intake' && argv[i + 1]) o.template = String(argv[++i]);
        else if (a === '--update-secret' && action === 'doctor') o.updateSecret = true;
        // oxespace-9a 30/11: alm setup
        else if (a === '--force' && action === 'setup') o.force = true;
        else if (['--provider', '--project', '--board', '--site'].includes(a) && action === 'setup' && argv[i + 1]) o[a.slice(2)] = String(argv[++i]);
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (['--type', '--summary', '--epic', '--version', '--labels', '--from', '--ref', '--release-date', '--priority'].includes(a) && argv[i + 1]) o[a === '--release-date' ? 'releaseDate' : a.slice(2)] = String(argv[++i]);
        else if (!a.startsWith('-') && action === 'version' && !o.name && !fs.existsSync(a)) o.name = a;
        // alm priority <KEY> <nome> (OXE-292)
        else if (!a.startsWith('-') && action === 'priority' && !o.key) o.key = a;
        else if (!a.startsWith('-') && action === 'priority' && !o.name) o.name = a;
        else if (!a.startsWith('-') && fs.existsSync(a)) o.dir = path.resolve(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
      }
      if (o.template) {
        try {
          const md = require('../oxe-alm-refine.cjs').intakeTemplate(o.template);
          if (o.json) console.log(JSON.stringify({ oxeAlmAdminSchema: 1, action, template: o.template, markdown: md }, null, 2));
          else process.stdout.write(`${md}
`);
        } catch (err) { console.error(`  ${red}✗${reset} ${err.message}`); process.exitCode = 1; }
        return;
      }
      try {
        const out = await oxeOperational.runtimeAlmAdmin(o.dir, null, { action, ...o });
        if (o.json) { console.log(JSON.stringify({ oxeAlmAdminSchema: 1, action, ...out }, null, 2)); if (out.ok === false) process.exitCode = 1; return; }
        if (action === 'setup') {
          // oxespace-9a 30/11: each mapping with its reason and the columns left out, so the human can adjust
          if (out.site_note) console.log(`  ${yellow}!${reset} ${out.site_note}`);
          if (out.needs_board) {
            console.log(`  o projeto ${out.project} tem ${out.boards.length} quadros; escolha um com --board <id>:`);
            for (const b of out.boards) console.log(`    ${String(b.id).padEnd(6)} ${vb(b.name || '—')}${b.type ? ` ${dim}(${b.type})${reset}` : ''}`);
            console.log(`  nada gravado — rode de novo com --board <id>`);
            process.exitCode = 1;
            return;
          }
          const cat = { new: 'a fazer', indeterminate: 'em andamento', done: 'concluído' };
          console.log(`  ${out.project} · quadro ${out.board.id}${out.board.name ? ` "${vb(out.board.name)}"` : ''} · ${out.columns.length} coluna(s)`);
          for (const m of out.mappings) console.log(`  ${green}→${reset} ${m.stage.padEnd(11)} "${vb(m.column)}"${m.status !== m.column ? ` (status "${vb(m.status)}")` : ''}${m.category ? ` ${dim}[${cat[m.category] || m.category}]${reset}` : ''} — ${m.reason}`);
          for (const u of out.unmapped) console.log(`  ${yellow}?${reset} ${'sem etapa'.padEnd(11)} "${vb(u.column)}"${u.category ? ` ${dim}[${cat[u.category] || u.category}]${reset}` : ''} — ${u.reason}`);
          console.log(`  track: ${out.track.length ? out.track.join(', ') : '(nenhuma etapa)'}${out.states.in_progress ? '' : ` ${yellow}— nenhuma coluna virou in_progress; ajuste alm.states/alm.track${reset}`}`);
          if (out.refused) {
            console.log(`  ${red}✗${reset} .oxe/config.json já tem alm.states diferente; nada gravado. Diferença (atual → proposto):`);
            for (const d of out.diff) console.log(`      ${d}`);
            console.log(`  ajuste à mão, ou rode com --force para trocar alm.states e alm.track pelos propostos`);
            process.exitCode = 1;
            return;
          }
          console.log(`\n  "alm": ${JSON.stringify(out.block, null, 2).split('\n').join('\n  ')}\n`);
          if (out.diff && out.diff.length) { console.log(`  alm.states (atual → proposto, --force):`); for (const d of out.diff) console.log(`      ${d}`); }
          if (out.dry_run) { console.log(`  ensaio: nada gravado em .oxe/config.json — rode de novo com --apply para gravar o bloco acima`); return; }
          console.log(out.unchanged ? `  ${dim}= .oxe/config.json já tem este bloco alm: nada gravado${reset}` : `  ${green}✓${reset} bloco alm gravado em .oxe/config.json${out.backup ? ` (backup: ${out.backup})` : ''}`);
          console.log('  checagens do alm doctor:');
          for (const c of out.doctor.checks) console.log(`  ${c.ok ? `${green}✓${reset}` : c.info ? `${yellow}!${reset}` : `${red}✗${reset}`} ${c.name}: ${c.detail}`);
          if (!out.doctor.ok) process.exitCode = 1;
        } else if (action === 'doctor') {
          for (const c of out.checks) console.log(`  ${c.ok ? `${green}✓${reset}` : c.info ? `${yellow}!${reset}` : `${red}✗${reset}`} ${c.name}: ${c.detail}`);
          if (!out.ok) process.exitCode = 1;
        } else if (action === 'usage') {
          if (!out.commands.length) console.log('  nenhum comando alm registrado ainda (.oxe/alm/usage.ndjson)');
          for (const c of out.commands) console.log(`  ${c.cmd.padEnd(22)} ${String(c.runs).padStart(4)} execução(ões) · ${c.failed} falha(s) · mediana ${c.median_ms ?? '—'} ms${c.last_error ? `\n      ${dim}última falha: ${c.last_error}${reset}` : ''}`);
        } else if (action === 'priority') {
          console.log(out.planned ? `  ${yellow}[ensaio]${reset} ${out.key}: prioridade → ${out.planned.priority}` : out.confirmed ? `  ${green}✓${reset} ${out.key}: prioridade ${out.priority} (conferida)` : `  ${yellow}!${reset} ${out.key}: pedi ${out.priority}, a leitura devolveu ${out.read_back || '—'}`);
          if (!out.planned && !out.confirmed) process.exitCode = 1;
        } else if (action === 'version') console.log(out.exists ? `  ${dim}= versão ${out.version} já existe${out.released ? ' (lançada)' : ''}${reset}` : out.planned ? `  ${yellow}[ensaio]${reset} criaria a versão ${out.version}` : `  ${green}✓${reset} versão ${out.version} criada`);
        else if (out.planned) {
          console.log(`  ${yellow}[ensaio]${reset} criaria ${out.planned.type} "${vb(out.planned.summary)}"${out.planned.epic ? ` · épico ${out.planned.epic}` : ''}${out.planned.version ? ` · versão ${out.planned.version}` : ''}${out.planned.priority ? ` · prioridade ${out.planned.priority}` : ''} · rótulos ${out.planned.labels.join(', ')} · ${out.planned.description_lines} linha(s) de descrição (ref ${out.ref})${out.offline ? ' · conferido offline (sem credencial)' : ''}`);
          if (out.planned.type_note) console.log(`  ${yellow}!${reset} ${out.planned.type_note}`);
          if (out.planned.version_note) { console.log(`  ${o.ensureVersion ? yellow : red}${o.ensureVersion ? '!' : '✗'}${reset} ${out.planned.version_note}`); if (!o.ensureVersion) process.exitCode = 1; }
          if (out.lint_fixed) console.log(`  ${green}✓${reset} --fix-lint: separador de "Teste:" normalizado em ${out.lint_fixed} critério(s) de ${o.from}`);
          if (out.lint) {
            console.log(`  ${out.lint.ok ? `${green}✓${reset}` : `${red}✗${reset}`} lint do arquivo (refine): ${out.lint.criteria} critério(s)${out.lint.needs_info ? ' · com "A confirmar" (needs-info)' : ''}`);
            for (const e of out.lint.errors) console.log(`      ${red}✗${reset} ${e}`);
            for (const w of out.lint.warnings) console.log(`      ${yellow}!${reset} ${w}`);
            if (!out.lint.ok) process.exitCode = 1;
          }
          // OXB-C28-8: the last line says the rehearsal wrote nothing and how to write
          console.log(`  ensaio: nada gravado — rode de novo com --apply para criar o card${out.lint && !out.lint.ok ? ' (depois de corrigir o lint acima)' : ''}`);
        } else {
          if (out.lint_fixed) console.log(`  ${green}✓${reset} --fix-lint: separador de "Teste:" normalizado em ${out.lint_fixed} critério(s) de ${o.from}`);
          if (out.version_created) console.log(`  ${green}✓${reset} versão ${out.version_created} criada no projeto (--ensure-version)`);
          console.log(out.reused ? `  ${dim}= ${out.ref} já existe: ${out.key}${reset}` : `  ${green}✓${reset} ${out.ref} → ${out.key} (${out.status || 'criado'})${o.summary ? ` "${vb(o.summary)}"` : ''}${out.confirmed ? '' : ` ${yellow}(releitura não confirmou)${reset}`}${out.type_note ? `\n  ${yellow}!${reset} ${out.type_note}` : ''}`);
          // oxespace 29/11 (item 12): the last stdout line is the key alone, so a script can `tail -1`
          if (out.key) console.log(out.key);
        }
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    if (command === 'alm' && argv[0] === 'metrics') {
      const o = { dir: process.cwd(), json: false };
      for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (a === '--jql' && argv[i + 1]) o.jql = String(argv[++i]);
        else if (a === '--max' && argv[i + 1]) o.max = Number(argv[++i]);
        else if (!a.startsWith('-') && fs.existsSync(a)) o.dir = path.resolve(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      try {
        const m = await oxeOperational.runtimeAlmMetrics(o.dir, null, o);
        if (o.json) { const { card_list, ...rest } = m; console.log(JSON.stringify({ oxeAlmMetricsSchema: 1, ...rest, cards_detail: card_list }, null, 2)); return; }
        console.log(`  ${require('../oxe-alm-metrics.cjs').cardsLabel(m)} · lead time mediana ${m.lead_time.median_days ?? '—'} d (p85 ${m.lead_time.p85_days ?? '—'}) · cycle time mediana ${m.cycle_time.median_days ?? '—'} d (p85 ${m.cycle_time.p85_days ?? '—'})`);
        if (m.bottleneck) console.log(`  gargalo: ${m.bottleneck.column} (mediana ${m.bottleneck.median_days} d por card)`);
        for (const col of m.columns) console.log(`    ${String(col.column).padEnd(28)} agora ${String(col.now).padStart(3)}${col.wip_limit ? ` / ${col.wip_limit}` : ''}${col.over_wip ? ` ${yellow}acima do WIP${reset}` : ''} · mediana ${col.median_days ?? '—'} d · p85 ${col.p85_days ?? '—'} d`);
        if (m.throughput.length) console.log(`  vazão: ${m.throughput.slice(-6).map((w) => `${w.week} ${w.done}`).join(' · ')}`);
        if (m.unmapped.length) console.log(`  ${yellow}!${reset} colunas sem etapa em alm.states: ${m.unmapped.join(', ')}`);
        console.log(`  ${dim}relatório: ${m.file}${reset}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // what the refine did (or would do) to the card's column: always said, never silent (OXB-G14)
    const refineMoveText = (m) => m.error ? `${red}✗${reset} não moveu para ${m.stage}: ${m.error}`
      : m.skipped ? `${yellow}!${reset} não moveu: ${m.why}`
        : m.planned ? `moveria para "${m.state}"${m.from ? ` (hoje em "${m.from}")` : ''}`
          : m.changed === false ? `${dim}já em "${m.state}"${reset}` : `${green}→${reset} movido para "${m.state}"`;

    // 1.21.2: alm refine — the Jira cards re-read into a guided spec (story / bug / task / epic), lint, apply.
    if (command === 'alm' && argv[0] === 'refine') {
      const action = ['lint', 'apply', 'import'].includes(argv[1]) ? argv[1] : 'collect';
      const o = { dir: process.cwd(), json: false, keys: [] };
      for (let i = action === argv[1] ? 2 : 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--confirm-overwrite') o.confirmOverwrite = true;
        else if (a === '--keep-status') o.keepStatus = true;
        else if (a === '--reset') o.reset = true;
        else if (a === '--claim') o.claim = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--apply') o.apply = true;
        else if (['--risk', '--phase', '--by', '--spec'].includes(a) && argv[i + 1]) o[a.slice(2)] = String(argv[++i]);
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (a === '--jql' && argv[i + 1]) o.jql = String(argv[++i]);
        else if (a === '--max-cards' && argv[i + 1]) o.maxCards = Number(argv[++i]);
        else if (!a.startsWith('-') && !/^[A-Z][A-Z0-9]+-\d+$/i.test(a) && fs.existsSync(a)) o.dir = path.resolve(a);
        else if (!a.startsWith('-')) o.keys.push(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      try {
        if (action === 'import') {
          const imp = oxeOperational.runtimeAlmRefineImport(o.dir, null, o);
          if (o.json) { console.log(JSON.stringify({ oxeAlmRefineImportSchema: 1, ...imp }, null, 2)); if (imp.refused) process.exitCode = 1; return; }
          if (imp.refused) {
            console.log(`  ${red}✗${reset} ${imp.reason}`);
            for (const cmd of imp.commands) console.log(`      ${cmd}`);
            process.exitCode = 1;
            return;
          }
          for (const r of imp.results) {
            for (const p of r.proposals || []) console.log(`  ${yellow}?${reset} ${r.key} ${p.ca} ≠ ${p.a}: ${p.why}\n      ${p.command}`);
            if (r.error) { console.log(`  ${red}✗${reset} ${r.key}: ${r.error}`); process.exitCode = 1; continue; }
            for (const a of r.added) console.log(`  ${green}+${reset} ${r.key} ${a.ca} → ${a.a}${imp.dry_run ? ' (ensaio)' : ''}`);
            for (const l of r.linked) console.log(`  ${dim}= ${r.key} ${l.ca} ↔ ${l.a}${reset}`);
            for (const p of r.problems) { console.log(`  ${yellow}!${reset} ${r.key}: ${p}`); }
          }
          if (imp.phase) console.log(`  ${green}✓${reset} fase ${imp.phase}: critérios adicionados`);
          if (imp.phase_warning) console.log(`  ${yellow}!${reset} ${imp.phase_warning}`);
          console.log(`  ${dim}${imp.dry_run ? 'ensaio: nada gravado' : `SPEC: ${imp.spec}`}${reset}`);
          return;
        }
        const out = await oxeOperational.runtimeAlmRefine(o.dir, null, { action, ...o });
        if (o.json) { console.log(JSON.stringify({ oxeAlmRefineSchema: 1, ...out }, null, 2)); if (out.results.some((r) => r.error || r.ok === false)) process.exitCode = 1; return; }
        for (const r of out.results) {
          if (r.error) { console.log(`  ${red}✗${reset} ${r.key}: ${r.error}`); process.exitCode = 1; continue; }
          if (action === 'collect') console.log(`  ${green}✓${reset} ${r.key} (${r.kind}${r.already_refined ? ', já tem spec-v1' : ''}) — ${r.summary}
      ${r.comments} comentário(s), ${r.links} ligação(ões), ${r.code_refs} referência(s) a código → ${r.spec}${r.kept ? ' (mantido; --reset recria o esqueleto)' : ''}${r.moved ? `\n      ${refineMoveText(r.moved)}` : ''}`);
          else if (action === 'lint') {
            console.log(`  ${r.ok ? `${green}✓${reset}` : `${red}✗${reset}`} ${r.key} (${r.kind}${r.program ? `, programa ${r.program}` : ''}): ${r.criteria.length} critério(s)${r.needs_info ? ` · ${r.questions.length} pergunta(s) em aberto (needs-info)` : ''}`);
            for (const e of r.errors) console.log(`      ${red}✗${reset} ${e}`);
            for (const w of r.warnings) console.log(`      ${yellow}!${reset} ${w}`);
            if (!r.ok) process.exitCode = 1;
          } else if (r.dry_run) console.log(`  ${yellow}(simulação)${reset} ${r.key}: aplicaria ${r.labels.join(', ')}${r.would && r.would.original_comment ? ' · comentaria o texto original' : ''}${r.questions ? ` · comentaria ${r.questions} pergunta(s)` : ''}${r.moved ? ` · ${refineMoveText(r.moved)}` : ''}`);
          else console.log(r.unchanged ? `  ${dim}= ${r.key}: já aplicado (sha ${r.sha})${reset}` : `  ${green}✓${reset} ${r.key}: spec aplicado (${r.labels.join(', ')})${r.questions ? ` · ${r.questions} pergunta(s) comentadas` : ''}${r.confirmed ? '' : ` ${yellow}(releitura não confirmou)${reset}`}${r.moved ? ` · ${refineMoveText(r.moved)}` : ''}`);
        }
        if (action === 'collect') console.log(`  ${dim}${out.dry_run ? 'só leitura: nada foi gravado no Jira' : 'coleta só leu; --claim moveu os cards acima'}. Próximo: reescreva cada spec seguindo oxe/workflows/references/alm-refine.md, depois oxe-cc alm refine lint${reset}`);
        if (action === 'apply' && out.results.some((r) => r.dry_run)) console.log(`  ${dim}simulação: nada foi gravado no Jira. Para gravar, rode ${out.results.some((r) => r.why_dry) ? 'com --apply (alm.require_apply)' : 'sem --dry-run'}${reset}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    if (command === 'alm') {
      const SUBS = ['status', 'push', 'sync', 'move', 'link', 'label', 'version', 'summary', 'supersede', 'pending', 'defect', 'comment', 'queue', 'ack', 'pr-merged', 'list', 'search', 'evidence'];
      const sub = SUBS.includes(argv[0]) ? argv[0] : 'status';
      const o = { dir: process.cwd(), json: false, dryRun: false };
      const positional = [];
      for (let i = sub === argv[0] ? 1 : 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--apply') o.apply = true;
        else if (a === '--stories-only') o.tasks = false;
        else if (a === '--tasks-only') o.stories = false;
        else if (a === '--rebuild-ledger') o.rebuildLedger = true;
        else if (a === '--first-push') o.firstPush = true;
        else if (a === '--with-prs') o.withPrs = true;
        else if (a === '--state' && argv[i + 1] != null) o.state = String(argv[++i]);
        // 1.23.1: alm comment posts again a text it already posted on the card within alm.comment_dedupe_minutes
        else if (a === '--force' && sub === 'comment') o.force = true;
        else if (a === '--max' && sub === 'search' && argv[i + 1]) o.max = Number(argv[++i]);
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        // the worktree whose .oxe/config.json has the "alm" block (default: inherited as `quick` does)
        else if (a === '--alm-dir' && argv[i + 1]) o.almDir = path.resolve(argv[++i]);
        else if (a === '--by' && sub === 'supersede' && argv[i + 1]) o.newKeys = String(argv[++i]);
        else if (a === '--close-to' && sub === 'supersede' && argv[i + 1]) o.closeTo = String(argv[++i]);
        else if (a === '--no-close' && sub === 'supersede') o.noClose = true;
        // the comment text from a UTF-8 file: no shell quoting, no code page in the way (oxespace 28/11: "›" arrived as ">")
        else if (a === '--file' && sub === 'evidence' && argv[i + 1]) o.file = path.resolve(argv[++i]);
        else if (a === '--text-file' && argv[i + 1]) o.text = fs.readFileSync(path.resolve(argv[++i]), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n').trimEnd();
        else if (['--title', '--origin', '--comment', '--description', '--ref', '--key', '--url', '--error', '--adopted', '--text', '--cr', '--pr', '--repo', '--relates', '--add', '--remove', '--kind'].includes(a) && argv[i + 1]) o[a.slice(2)] = String(argv[++i]);
        else if (!a.startsWith('-')) positional.push(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      if (sub === 'move') { o.ref = positional[0]; o.stage = positional[1]; }
      else if (sub === 'link') { o.ref = positional[0]; o.key = positional[1]; }
      else if (sub === 'label') { o.ref = positional[0]; if (!o.add && positional[1]) o.add = positional[1]; }
      else if (sub === 'pending') { o.sub = positional[0] === 'apply' ? 'apply' : 'list'; }
      else if (sub === 'supersede') {
        o.ref = positional[0];
        if (!o.ref || !o.newKeys) { console.error(`${red}Uso:${reset} oxe-cc alm supersede <ANTIGO> --by <NOVO>[,<NOVO>] [--comment "…"] [--apply | --dry-run] — liga, comenta e fecha o card antigo como substituído; só o escritor`); process.exit(1); }
      }
      else if (sub === 'summary') {
        o.ref = positional[0]; o.summary = positional.slice(1).join(' ');
        if (!o.ref || !o.summary) { console.error(`${red}Uso:${reset} oxe-cc alm summary <KEY> "<título>" [--comment "…"] [--apply | --dry-run] — troca o título de um card existente; só o escritor`); process.exit(1); }
      }
      else if (sub === 'version') {
        o.ref = positional[0]; o.version = positional[1];
        if (!o.ref || !o.version) { console.error(`${red}Uso:${reset} oxe-cc alm version <KEY> <versão> [--comment "…"] [--apply | --dry-run] — troca a versão de correção (fixVersion) de um card existente; só o escritor`); process.exit(1); }
      }
      else if (sub === 'ack') { o.ref = positional[0]; if (positional[1] && !o.key) o.key = positional[1]; }
      else if (sub === 'evidence') { o.ref = positional[0]; }
      else if (sub === 'comment') { o.ref = positional[0]; if (positional[1] && !o.text) o.text = positional.slice(1).join(' '); }
      // alm status OXE-144: a card key, not a folder
      else if (sub === 'status' && positional[0] && /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(positional[0])) o.ref = positional[0].toUpperCase();
      // alm pr-merged 871 / alm list "Na main": a PR number and a board state, not a folder (R42)
      else if (sub === 'pr-merged' && positional[0] && /^#?\d+$/.test(positional[0])) { if (!o.pr) o.pr = positional[0]; }
      else if (sub === 'list' && positional[0]) { if (!o.state) o.state = positional[0]; }
      // 1.23.1: alm search "<texto ou JQL>" — read-only, the words are the query (not a folder)
      else if (sub === 'search' && positional[0]) { o.query = positional.join(' '); }
      else if (positional[0]) o.dir = path.resolve(positional[0]);
      if (sub === 'move' && (!o.ref || !o.stage)) { console.error(`${red}Uso:${reset} oxe-cc alm move <US-n|Tn|chave> <intake|grooming|refinement|ready|in_progress|review|verified|queued|integrated|staging|accepted|released> [--comment "…"]`); process.exit(1); }
      try {
        const out = await oxeOperational.runtimeAlm(o.dir, null, { action: sub, ...o });
        if (o.json) { console.log(JSON.stringify({ oxeAlmSchema: 1, ...out }, null, 2)); return; }
        const tag = out.dry_run ? `${yellow}[ensaio]${reset} ` : '';
        if (sub === 'status' && out.key) {
          console.log(out.configured ? `  ${out.key}: ${out.state || '—'}${out.stage ? ` (${out.stage})` : ''}${out.ref ? ` · ${out.ref}` : ''}` : `  ${out.key}: ${out.why}`);
        } else if (sub === 'status' || sub === 'confirm') {
          console.log(out.configured ? `  ALM: ${out.provider}${out.transport === 'mcp' ? ' via MCP' : ''}${out.auto ? ' (sincroniza sozinho)' : ''} · ${out.links} item(ns) ligado(s) · ${out.pending} pendente(s)${out.queue ? ` · ${out.queue} operação(ões) na fila do MCP (oxe-cc alm queue)` : ''}${out.last_sync ? ` · último sync ${out.last_sync}` : ''}` : '  ALM: nenhum (alm.provider não configurado) — o OXE segue sem ALM.\n  Para ligar: o bloco "alm" do .oxe/config.json (exemplo em oxe/templates/CONFIG.md, seção ALM) ou o setup guiado /oxe-alm; oxe-cc alm --help lista os subcomandos');
          for (const p of out.configured ? out.problems : []) console.log(`  ${yellow}!${reset} ${p}`);
        } else if (sub === 'queue') {
          if (!out.ops.length) console.log('  fila do ALM vazia');
          else {
            console.log(`  ${out.ops.length} operação(ões) para executar em ordem com as ferramentas MCP do ${out.provider === 'jira' ? 'Jira' : 'Azure DevOps'}; depois de cada uma: oxe-cc alm ack <id> [--key <chave>] (falhou: --error "…")`);
            for (const op of out.ops) {
              const where = op.op === 'ensure' ? `${op.type} "${op.title}"${op.parent ? ` · pai ${op.parent}` : op.parent_ref ? ` · pai = item de ${op.parent_ref} (ainda na fila)` : ''}` : op.op === 'transition' ? `${op.key || `item de ${op.ref}`} → "${op.state}"${(op.comments || []).length ? ` + comentário` : ''}` : op.op === 'link' ? `${op.key || op.ref} ${op.type} ${op.other_key || op.other_ref}` : op.op === 'remotelink' ? `${op.key || op.ref}: link para ${op.url}` : op.op === 'comment' ? `${op.key || op.ref}: comentar "${String((op.comments || [])[0] || '').slice(0, 60)}"` : `versão ${op.version} lançada`;
              console.log(`  ${cyan}${op.id}${reset}  ${where}${op.last_error ? `  ${red}(última falha: ${op.last_error})${reset}` : ''}`);
            }
            console.log(`  ${dim}detalhe (busca por rótulo, campos): oxe-cc alm queue --json${reset}`);
          }
        } else if (sub === 'pr-merged') {
          const mark = (c) => (c.skip ? ' (já feito por este PR)' : '');
          for (const c of out.close) console.log(`  ${tag}${out.dry_run ? 'moveria' : 'move'} ${c.key} → integrated${mark(c)}`);
          for (const c of out.comment) console.log(`  ${tag}${out.dry_run ? 'comentaria' : 'comenta'} ${c.key} (parte do card)${mark(c)}`);
          if (out.bare.length) console.log(`  ${yellow}!${reset} chave sem Fecha/Parte de (não movida): ${out.bare.join(', ')}`);
          for (const e of out.errors || []) console.log(`  ${red}✗${reset} ${e}`);
          if (out.dry_run) console.log(`  ${dim}ensaio: nada foi gravado no ALM. Para gravar: oxe-cc alm pr-merged --pr ${out.pr} --apply${reset}`);
          if ((out.errors || []).length) process.exitCode = 1;
        } else if (sub === 'search') {
          console.log(`  ${out.count} card(s) · ${dim}${vb(out.jql)}${reset}`);
          for (const card of out.cards) console.log(`  ${card.key}  ${card.status || '—'}  ${vb(card.summary)}${card.labels.length ? ` ${dim}[${card.labels.join(', ')}]${reset}` : ''}`);
          if (!out.count) console.log(`  ${dim}nenhum card — sem duplicata aparente${reset}`);
        } else if (sub === 'list') {
          console.log(`  ${out.count} card(s) em ${out.states.join(', ')}`);
          for (const card of out.cards) {
            const prsTxt = out.with_prs ? (card.prs.length ? ` · ${card.prs.map((x) => `#${x.pr}${x.kind === 'closes' ? ' fecha' : x.kind === 'partial' ? ' parte' : ''}`).join(', ')}` : ` · ${yellow}sem PR mergeado${reset}`) : '';
            console.log(`  ${card.key}  ${card.status || '—'}  ${vb(card.summary)}${prsTxt}`);
          }
        } else if (sub === 'ack') {
          console.log(out.failed ? `  ${yellow}!${reset} ${out.id}: falha registrada (tentativa ${out.attempts}); continua na fila` : `  ${green}✓${reset} ${out.id} concluída · ${out.remaining} na fila`);
        } else if (sub === 'push') {
          if (out.queued && out.queued.length) console.log(`  ${out.queued.length} item(ns) na fila do MCP (${out.queue} operação(ões)): ${out.queued.map((q) => q.ref).join(', ')} — rode oxe-cc alm queue`);
          for (const p of out.planned || []) console.log(`  ${tag}criaria ${p.kind} ${p.ref}: ${p.title}${p.parent ? ` (pai ${p.parent})` : ''}`);
          for (const c of out.created) console.log(`  ${green}+${reset} ${c.ref} → ${c.key}`);
          if (out.reused.length) console.log(`  ${dim}já existiam: ${out.reused.map((r) => `${r.ref}=${r.key}`).join(', ')}${reset}`);
          for (const f of out.failed) console.log(`  ${red}✗${reset} ${f.ref}: ${f.error}`);
          for (const v of out.versions || []) console.log(v.ok ? `  ${dim}versão ${v.version} aplicada em ${v.key}${reset}` : `  ${yellow}!${reset} versão ${v.version} não ficou em ${v.key}${v.error ? `: ${v.error}` : ''}`);
          if (out.missing) console.log(out.missing.length ? `  registro refeito; sem item no ALM (o próximo alm push cria): ${out.missing.map((m) => m.ref).join(', ')}` : '  registro refeito; todos os itens encontrados');
          if (out.failed.length) process.exitCode = 1;
        } else if (sub === 'sync') {
          for (const p of out.planned || []) console.log(`  ${tag}${p.ref} (${p.key || ''}) → ${p.state || p.stage}`);
          for (const m of out.moved) console.log(`  ${m.changed ? `${green}→${reset}` : `${dim}=${reset}`} ${m.ref} ${m.key}: ${m.state}`);
          for (const s of out.skipped) console.log(`  ${dim}— ${s.ref} (${s.stage}): ${s.why}${reset}`);
          for (const f of out.failed) console.log(`  ${red}✗${reset} ${f.ref} (${f.stage}): ${f.error} — fica pendente para o próximo sync`);
          if (out.version_released) console.log(`  ${green}✓${reset} versão ${out.version_released} lançada`);
          for (const q of out.queued || []) console.log(`  ${cyan}⇢${reset} ${q.ref} → ${q.state || q.stage} (na fila do MCP)`);
          if (!out.moved.length && !(out.planned || []).length && !out.failed.length && !(out.queued || []).length) console.log('  nada a sincronizar');
        } else if (sub === 'pending') {
          const list = o.sub === 'apply' ? (Array.isArray(out.planned) ? out.planned : null) : out.pending;
          if (list) {
            if (!list.length) console.log('  nenhum pedido pendente do ALM');
            for (const p of list) console.log(`  ${tag}${p.id}  ${p.key}: ${p.op === 'move' ? `mover para ${p.stage}` : `comentar (${String(p.text || '').split('\n')[0].slice(0, 60)})`}  ${dim}${p.by || ''} · ${p.at}${reset}`);
            if (o.sub === 'apply' && list.length) console.log(`  ${dim}nada foi gravado no ALM; para gravar: oxe-cc alm pending apply --apply${reset}`);
            else if (list.length) console.log(`  ${dim}o escritor aplica: oxe-cc alm pending apply${reset}`);
          } else {
            for (const a of out.applied) console.log(`  ${green}✓${reset} ${a.id} ${a.key}: ${a.op}${a.result && a.result.skipped ? ` ${dim}(${a.result.why})${reset}` : ''}`);
            for (const f of out.failed) console.log(`  ${red}✗${reset} ${f.id} ${f.key}: ${f.error} — fica pendente`);
            console.log(`  ${out.applied.length} aplicado(s) · ${out.remaining} pendente(s)${out.sync && out.sync.moved ? ` · sync: ${out.sync.moved.filter((m) => m.changed).length} movido(s)` : ''}`);
          }
        } else if (sub === 'supersede') {
          const p = out.planned || out;
          const head = out.planned ? `${yellow}(simulação)${reset} ` : `${green}✓${reset} `;
          console.log(`  ${head}${p.key} substituído por ${p.by.join(', ')} · link "${p.link_type}"${p.links.length ? ` (novo: ${p.links.join(', ')})` : ''}${p.already_linked.length ? ` (já ligado: ${p.already_linked.join(', ')})` : ''}`);
          console.log(`    ${p.close.skipped ? `não fecha: ${p.close.why}` : `fecha por "${p.close.transition}" → "${p.close.to}"${p.close.resolution ? ` (resolution ${p.close.resolution})` : ''}`}${out.applied ? ` · agora em "${out.status}"` : ''}`);
          console.log(`    comentário: ${p.comment}`);
          if (out.planned) console.log(`  ${dim}nada foi gravado no ALM; para gravar, rode com --apply${o.dryRun ? ' e sem --dry-run' : ''}${reset}`);
        } else if (sub === 'evidence') {
          if (out.dry_run) console.log(`  ${yellow}(simulação)${reset} ${out.key}: seção "Evidência de desempenho (OXE)" com ${out.sections} relatório(s):\n${out.text.split('\n').map((l) => `    ${l}`).join('\n')}\n  ${dim}nada foi gravado no ALM; para gravar, rode com --apply${reset}`);
          else console.log(out.queued ? `  ${cyan}⇢${reset} ${out.key}: evidência na fila do MCP (oxe-cc alm queue)` : `  ${green}✓${reset} ${out.key}: evidência de desempenho ${out.replaced ? 'substituída no comentário existente' : out.upserted === false ? 'comentada (comentário novo)' : 'publicada'} · ${out.sections} relatório(s)`);
        } else if (sub === 'comment') {
          // the comment is the user's text: shown as written, never rewritten by the plain writer
          if (out.planned) console.log(`  ${yellow}(simulação)${reset} comentaria em ${out.planned.key}: ${vb(out.planned.comment)}\n  ${dim}nada foi gravado no ALM; para gravar, rode com --apply${o.dryRun ? ' e sem --dry-run' : ''}${reset}`);
          // oxespace 29/11 (lane A): the result is the LAST line and fits on one — the full text echoed after it hid the
          // outcome, the lane reran the command and posted a duplicate. A short excerpt of the first line only.
          else {
            const first = String(o.text || '').split(/\r?\n/)[0];
            const excerpt = first.length > 60 ? `${first.slice(0, 60)}…` : first;
            if (out.duplicate) console.log(`  ${yellow}=${reset} ${out.key}: o mesmo comentário já foi postado às ${out.previous_at} — não repetido (--force posta de novo)`);
            else console.log(out.queued ? `  ${cyan}⇢${reset} ${out.key}: comentário na fila do MCP (oxe-cc alm queue)` : `  ${green}✓${reset} ${out.key}: comentado${excerpt ? ` · ${vb(excerpt)}` : ''}`);
          }
        } else if (sub === 'summary' && !out.planned) {
          console.log(out.ok ? `  ${green}✓${reset} ${out.key}: título "${vb(out.summary)}"${out.commented ? ' · comentado' : ''}` : `  ${red}✗${reset} ${out.key}: o Jira não confirmou o título (agora: "${vb(out.summary || "—")}")`);
          if (!out.ok) process.exitCode = 1;
        } else if (sub === 'version' && !out.planned) {
          console.log(out.ok ? `  ${green}✓${reset} ${out.key}: versão ${out.version}${out.changed ? ` (antes: ${(out.before || []).join(', ') || '—'})` : ' (já era essa)'}${out.commented ? ' · comentado' : ''}` : `  ${red}✗${reset} ${out.key}: o Jira não confirmou a versão ${out.version} (agora: ${(out.versions || []).join(', ') || '—'})`);
          if (!out.ok) process.exitCode = 1;
        } else if (out.planned && !Array.isArray(out.planned)) console.log(`  ${yellow}(simulação)${reset} ${JSON.stringify(out.planned)}
  ${dim}nada foi gravado no ALM; para gravar, rode com --apply${o.dryRun ? ' e sem --dry-run' : ''}${reset}`);
        else console.log(`  ${green}✓${reset} ${JSON.stringify(out)}`);
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // OXB-183: what the closed documents claim, checked against today's code.
    if (command === 'docs') {
      const o = { dir: process.cwd(), json: false, phase: null };
      for (let i = argv[0] === 'check' ? 1 : 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--phase' && argv[i + 1]) o.phase = String(argv[++i]);
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (!a.startsWith('-')) o.dir = path.resolve(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      try {
        const out = oxeOperational.runtimeDocsCheck(o.dir, null, { phase: o.phase });
        if (o.json) console.log(JSON.stringify({ oxeDocsCheckSchema: 1, ...out }, null, 2));
        else if (!out.divergences.length) console.log(`  ${green}✓${reset} ${out.artifacts} artefato(s) fechado(s) conferem com o código`);
        else { console.log(`  ${yellow}${out.divergences.length} divergência(s)${reset} → .oxe/DOCS-CHECK.md`); for (const d of out.divergences.slice(0, 20)) console.log(`    ${d.artifact}: ${d.cite} — ${d.why}${d.now ? ` (agora em ${d.now.join(', ')})` : ''}`); }
        if (out.divergences.length) process.exitCode = 1;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    // OXB-112: decisions as first-class ids.
    // 1.21.2: the traceability graph (one reference per child, the reverse derived) and its orphans.
    if (command === 'trace') {
      const action = argv[0] === 'publish' ? 'publish' : 'build';
      const o = { dir: process.cwd(), json: false };
      for (let i = action === 'publish' ? 1 : 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') o.json = true;
        else if (a === '--plain') o.plain = true;
        else if (a === '--apply') o.apply = true;
        else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
        else if (!a.startsWith('-')) o.dir = path.resolve(a);
        else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exit(1); }
      }
      try {
        const out = await oxeOperational.runtimeTrace(o.dir, null, { action, ...o });
        if (o.json) { console.log(JSON.stringify({ oxeTraceSchema: 1, ...out }, null, 2)); if (out.errors) process.exitCode = 1; return; }
        const n = out.counts;
        console.log(`  Rastreabilidade: ${n.stories} história(s) · ${n.criteria} critério(s) · ${n.decisions} decisão(ões) · ${n.tasks} tarefa(s) · ${n.tests} teste(s) · ${n.changes} CR(s) · ${n.cards} card(s)`);
        if (!out.orphans.length) console.log(`  ${green}✓${reset} nenhuma ponta solta`);
        for (const p of out.orphans) console.log(`  ${p.severity === 'error' ? `${red}✗${reset}` : `${yellow}!${reset}`} ${p.kind} ${p.id}: ${p.why}
      ${dim}${p.fix}${reset}`);
        if (action === 'publish') {
          if (out.dry_run) { for (const p of out.publish) console.log(`  ${dim}[ensaio] ${p.key}: comentário "Documentos (OXE)" com ${p.lines} linha(s)${reset}`); console.log('  ensaio: nada gravado — --apply publica (só a sessão escritora)'); }
          else if (out.queued != null) console.log(`  ${out.queued} comentário(s) na fila do MCP (oxe-cc alm queue)`);
          else for (const p of out.published) console.log(p.error ? `  ${red}✗${reset} ${p.key}: ${p.error}` : `  ${green}✓${reset} ${p.key}: Documentos (OXE) ${p.updated ? 'atualizado' : 'publicado'}`);
        }
        console.log(`  ${dim}grafo: ${out.file}${reset}`);
        if (out.errors) process.exitCode = 1;
      } catch (err) { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; }
      return;
    }

    return FALL_THROUGH;
  }

  return createCommandRegistry([
    { name: 'alm', handler(argv) { return dispatchAlmDocsTrace('alm', argv); } },
    { name: 'docs', handler(argv) { return dispatchAlmDocsTrace('docs', argv); } },
    { name: 'trace', handler(argv) { return dispatchAlmDocsTrace('trace', argv); } },
  ]);
}

module.exports = { createAlmCommandRegistry };
