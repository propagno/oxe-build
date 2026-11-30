'use strict';

/**
 * 1.23.1 — OxeSpace 29/11: `oxe-cc lanes …` (lane coordination, backlog item 5) and `oxe-cc release status <versão>`
 * (release readiness board, item 8). The other `release` subcommands (channel) fall through to bin/oxe-cc.js.
 */

const path = require('path');
const { createCommandRegistry, FALL_THROUGH } = require('../oxe-command-registry.cjs');

const LANES_HELP = `
  oxe-cc lanes register [--files <glob,...>] [--card <KEY>[,<KEY>]] [--base <ref>]
      registra a worktree atual: branch, card(s) e os arquivos/globs que ela vai tocar
      (sem --files: git diff --name-only <base>...HEAD mais a árvore de trabalho)
  oxe-cc lanes list [--json]                     todas as lanes (worktree, branch, card, arquivos, atualização); poda as sem worktree
  oxe-cc lanes conflicts [--base origin/main] [--json]
      git merge-tree --write-tree para cada par de branches de lane: conflito textual e caminhos; par que mergeia
      limpo mas toca os mesmos arquivos registrados sai como nota. Sai com 1 quando há conflito
  oxe-cc lanes budget [--set <n>|none [--all]] [--used] [--json]
      despachos de CI por lane (usado/limite); --set muda o limite da lane atual (--all: o padrão de todas);
      --used imprime só o número usado pela lane atual. Padrão: lanes.ci_budget do .oxe/config.json (sem chave: sem limite)
  oxe-cc lanes ci-dispatched [--note "…"] [--json]
      +1 despacho na lane atual (chame depois de gh workflow run); acima do limite avisa e sai com 3 (não bloqueia nada)
  Registro: <git common dir>/oxe/lanes.json (visto por todas as worktrees do clone)
`;

const RELEASE_STATUS_HELP = `
  oxe-cc release status <versão> [--repo owner/repo] [--no-follow-ups] [--alm-dir <pasta>] [--json]
      o que falta para a tag: cards release-blocker (release.blocker_jql, padrão
      fixVersion = "{versão}" AND labels = release-blocker), status no Jira, PRs abertos/mergeados, CI do head de
      cada PR aberto, gate do trem (na fila / pronto / ejetado) e follow-ups abertos (links relates / is blocked by).
      Termina com "pronto para a tag" (sai 0) ou "faltam N: …" (sai 1). Só leitura.
      Gates, assets e versões do quadro: oxe-cc release-readiness --version <X.Y.Z>
`;

function createLanesReleaseCommandRegistry(deps = {}) {
  const colors = deps.colors || {};
  const red = colors.red || '';
  const yellow = colors.yellow || '';
  const green = colors.green || '';
  const dim = colors.dim || '';
  const reset = colors.reset || '';
  const { oxeOperational } = deps;
  const fail = (msg) => { console.error(`  ${red}✗${reset} ${msg}`); process.exitCode = 1; };

  return createCommandRegistry([
    {
      name: 'lanes',
      handler(argv) {
        const SUBS = ['register', 'list', 'conflicts', 'budget', 'ci-dispatched'];
        if (argv.includes('--help') || argv.includes('-h') || (argv[0] && !SUBS.includes(argv[0]))) {
          console.log(LANES_HELP);
          if (argv[0] && !SUBS.includes(argv[0]) && !argv[0].startsWith('-')) process.exitCode = 2;
          return undefined;
        }
        const sub = argv[0] || 'list';
        const o = { dir: process.cwd(), json: false };
        for (let i = 1; i < argv.length; i += 1) {
          const a = argv[i];
          if (a === '--json') o.json = true;
          else if (a === '--all') o.all = true;
          else if (a === '--used') o.usedOnly = true;
          else if (['--files', '--card', '--base', '--set', '--note'].includes(a) && argv[i + 1] != null) o[a.slice(2)] = String(argv[++i]);
          else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
          else { fail(`opção desconhecida: ${a} (oxe-cc lanes --help)`); return undefined; }
        }
        const lanes = require('../oxe-lanes.cjs');
        try {
          if (sub === 'register') {
            const out = lanes.register(o.dir, o);
            if (o.json) { console.log(JSON.stringify({ oxeLanesSchema: 1, ...out }, null, 2)); return undefined; }
            const l = out.lane;
            console.log(`  ${green}✓${reset} lane ${l.branch || '—'}${l.cards.length ? ` · ${l.cards.join(', ')}` : ''} · ${l.files.length} arquivo(s)/glob(s) (${l.files_source === 'diff' ? 'do diff' : 'declarados'})`);
            if (!l.files.length) console.log(`  ${yellow}!${reset} nenhum arquivo: declare com --files "<glob,...>" para os avisos de sobreposição`);
            console.log(`  ${dim}${out.file}${reset}`);
          } else if (sub === 'list') {
            const out = lanes.list(o.dir, o);
            if (o.json) { console.log(JSON.stringify({ oxeLanesSchema: 1, ...out }, null, 2)); return undefined; }
            if (!out.lanes.length) console.log('  nenhuma lane registrada (oxe-cc lanes register na worktree de cada lane)');
            for (const l of out.lanes) console.log(`  ${l.branch || '—'}  ${l.cards.length ? l.cards.join(',') : '—'}  ${l.files.length} arquivo(s)  ${dim}${l.updated_at} · ${l.worktree}${reset}`);
            for (const p of out.pruned) console.log(`  ${dim}podada (worktree sumiu): ${p.branch || '—'} · ${p.worktree}${reset}`);
          } else if (sub === 'conflicts') {
            const out = lanes.conflicts(o.dir, o);
            if (o.json) { console.log(JSON.stringify({ oxeLanesConflictsSchema: 1, ...out }, null, 2)); }
            else {
              console.log(`  ${out.lanes} lane(s) com branch · base ${out.base || '—'}`);
              for (const p of out.pairs) {
                const who = `${p.a.branch} × ${p.b.branch}`;
                if (p.kind === 'conflict') console.log(`  ${red}✗${reset} conflito ${who}: ${p.paths.join(', ') || '(caminhos não informados)'}`);
                else if (p.kind === 'overlap') console.log(`  ${yellow}!${reset} mergeia limpo, mas tocam os mesmos arquivos ${who}: ${p.paths.join(', ')}`);
                else console.log(`  ${yellow}!${reset} ${who}: não deu para mesclar (${p.error || '?'})`);
              }
              for (const s of out.skipped) console.log(`  ${dim}fora: ${s.branch || s.worktree} (${s.why})${reset}`);
              if (!out.pairs.length) console.log(`  ${green}✓${reset} nenhum conflito nem sobreposição entre as lanes`);
            }
            if (!out.ok) process.exitCode = 1;
          } else if (sub === 'budget') {
            const out = lanes.budget(o.dir, o);
            if (o.usedOnly) { console.log(String(out.current ? out.current.used : 0)); return undefined; }
            if (o.json) { console.log(JSON.stringify({ oxeLanesBudgetSchema: 1, ...out }, null, 2)); return undefined; }
            if (out.changed) console.log(`  ${green}✓${reset} limite ${out.changed.scope === 'all' ? 'padrão de todas as lanes' : `da lane ${out.changed.branch}`}: ${out.changed.limit === null ? 'sem limite' : out.changed.limit}`);
            if (!out.rows.length) console.log('  nenhuma lane registrada');
            for (const r of out.rows) console.log(`  ${r.over ? `${red}✗${reset}` : ' '} ${r.branch || '—'}  ${r.used}/${r.limit === null ? '∞' : r.limit}${r.last_at ? `  ${dim}último ${r.last_at}${reset}` : ''}`);
          } else if (sub === 'ci-dispatched') {
            const out = lanes.ciDispatched(o.dir, o);
            if (o.json) console.log(JSON.stringify({ oxeLanesBudgetSchema: 1, ...out }, null, 2));
            else console.log(`  ${out.over ? `${yellow}!${reset}` : `${green}✓${reset}`} ${out.branch || '—'}: ${out.used}/${out.limit === null ? '∞' : out.limit} despacho(s) de CI`);
            if (out.over) {
              console.error(`  ${yellow}!${reset} a lane ${out.branch} passou do orçamento de CI (${out.used} de ${out.limit}) — junte as mudanças antes do próximo despacho`);
              process.exitCode = 3;
            }
          }
        } catch (err) { fail(err && err.message ? err.message : err); }
        return undefined;
      },
    },
    {
      name: 'release',
      async handler(argv) {
        if (argv[0] !== 'status') return FALL_THROUGH;
        if (argv.includes('--help') || argv.includes('-h')) { console.log(RELEASE_STATUS_HELP); return undefined; }
        const o = { dir: process.cwd(), json: false, followUps: true };
        for (let i = 1; i < argv.length; i += 1) {
          const a = argv[i];
          if (a === '--json') o.json = true;
          else if (a === '--no-follow-ups') o.followUps = false;
          else if (a === '--version' && argv[i + 1]) o.version = String(argv[++i]);
          else if (a === '--repo' && argv[i + 1]) o.repo = String(argv[++i]);
          else if (a === '--alm-dir' && argv[i + 1]) o.almDir = path.resolve(argv[++i]);
          else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
          else if (!a.startsWith('-') && !o.version) o.version = a;
          else { fail(`opção desconhecida: ${a} (oxe-cc release status --help)`); return undefined; }
        }
        if (!o.version) { fail('uso: oxe-cc release status <versão> [--json]'); return undefined; }
        const inheritAlm = oxeOperational && typeof oxeOperational.discoverInheritedAlmConfig === 'function'
          ? (root) => { try { return oxeOperational.discoverInheritedAlmConfig(root, null, o.almDir || null); } catch { return null; } }
          : null;
        try {
          const out = await require('../oxe-release-status.cjs').releaseStatus(o.dir, o.version, { ...o, inheritAlm });
          if (o.json) { console.log(JSON.stringify({ oxeReleaseStatusSchema: 1, ...out }, null, 2)); }
          else {
            const CI = { green: `${green}verde${reset}`, red: `${red}vermelho${reset}`, pending: `${yellow}pendente${reset}`, none: `${yellow}sem CI${reset}` };
            const GATE = { queued: 'na fila', ready: 'pronto', ejected: `${red}ejetado${reset}`, none: '—' };
            console.log(`  release ${out.version}: ${out.cards.length} card(s) release-blocker · ${dim}${out.jql}${reset}`);
            for (const c of out.cards) {
              console.log(`  ${c.ready ? `${green}✓${reset}` : `${red}✗${reset}`} ${c.key}  ${c.status || '—'}  ${c.summary}`);
              if (c.merged_prs.length) console.log(`      mergeados: ${c.merged_prs.map((p) => `#${p.pr}`).join(', ')}`);
              for (const p of c.open_prs) console.log(`      aberto #${p.pr}${p.draft ? ' (rascunho)' : ''}  CI ${CI[p.ci]}${p.red.length ? ` (${p.red.join(', ')})` : ''}  gate ${GATE[p.gate]}  ${dim}${p.title}${reset}`);
              if (c.follow_ups && c.follow_ups.length) console.log(`      follow-ups abertos: ${c.follow_ups.map((f) => `${f.key} (${f.relation || '?'}, ${f.status || '?'})`).join(', ')}`);
              // oxespace 30/11: PR state x Jira status category
              // oxespace 30/11: a merge minutes ago with the card behind is the sync catching up, not drift
              if (c.drift && c.drift.kind === 'sync_pending') console.log(`      ${dim}${c.drift.text}${reset}`);
              else if (c.drift) console.log(`      ${yellow}drift:${reset} ${c.drift.text}`);
              if (c.follow_up_text) console.log(`      ${dim}${c.follow_up_text}${reset}`);
            }
            for (const n of out.notes) console.log(`  ${dim}${n}${reset}`);
            for (const e of out.errors) console.log(`  ${yellow}!${reset} ${e}`);
            console.log(out.ready ? `  ${green}✓ pronto para a tag${reset}` : `  ${red}✗${reset} ${out.verdict}`);
            if (out.drift_summary) console.log(`  ${yellow}!${reset} ${out.drift_summary}`);
          }
          if (!out.ready) process.exitCode = 1;
        } catch (err) { fail(err && err.message ? err.message : err); }
        return undefined;
      },
    },
  ]);
}

module.exports = { createLanesReleaseCommandRegistry, LANES_HELP, RELEASE_STATUS_HELP };
