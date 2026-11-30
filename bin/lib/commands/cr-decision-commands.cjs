'use strict';

/**
 * 1.23.1 (OxeSpace 29/11, release v1.6.3) — what the PO and the tech lead did by hand during that release:
 *
 *   oxe-cc cr open|approve|list|show|apply      the CR for changing a FROZEN acceptance test (bin/lib/oxe-test-cr.cjs)
 *   oxe-cc decision "<texto>" --by po|tl …      a decision on the card (the existing `decision add|status|…` stay in
 *                                               ship-grill-commands.cjs; this only takes the bare form)
 *
 * Both approvals are the person's: `cr approve` and `decision "<texto>" --by po|tl` are in oxe-guard HUMAN_ONLY.
 * Card comments are a dry run unless --apply, and go through `runtimeAlm` (alm.writer, alm.require_apply, MCP queue).
 */

const fs = require('fs');
const path = require('path');
const { createCommandRegistry, FALL_THROUGH } = require('../oxe-command-registry.cjs');

const DECISION_SUBS = ['add', 'list', 'status', 'import', 'publish', 'confirm'];
const CR_SUBS = ['open', 'approve', 'list', 'show', 'apply'];

function programDirOf(oxeOperational, dir) {
  let p = null;
  try { p = oxeOperational.resolveRuntimeArtifactPaths(dir, null).programDir; } catch { p = null; }
  return p || path.join(dir, '.oxe', 'program');
}

/** A card comment: planned (no --apply) or posted through `alm comment`. */
async function cardComment(deps, dir, card, text, o) {
  if (!card) return null;
  if (!o.apply) return { planned: { key: card, comment: text } };
  return deps.oxeOperational.runtimeAlm(dir, null, { action: 'comment', ref: card, text, apply: true, http: deps.http, env: deps.env, sleep: deps.sleep });
}

/** `oxe-cc cr …` as a function (the CLI and the tests). */
async function runCr(dir, o, deps) {
  const testCr = require('../oxe-test-cr.cjs');
  const programDir = programDirOf(deps.oxeOperational, dir);
  if (o.sub === 'open') {
    return { cr: testCr.open({ projectRoot: dir, programDir, ref: o.ref, tests: o.tests, assertions: o.assertions, reason: o.reason, card: o.card, by: o.by }) };
  }
  if (o.sub === 'approve') {
    if (!o.ref) throw new Error('uso: oxe-cc cr approve <id> --by po|tl [--note "…"] [--apply]');
    const out = testCr.approve({ projectRoot: dir, programDir, id: o.ref, by: o.by, note: o.note });
    try { deps.oxeOperational.appendEvent(dir, null, { type: 'TestCrApproved', payload: { id: out.cr.id, by: out.approval.by, tests: out.cr.tests, card: out.cr.card || null } }); } catch { /* the record is in changes.ndjson */ }
    const alm = out.cr.card ? await cardComment(deps, dir, out.cr.card, testCr.approvalComment(out.cr, out.approval), o) : null;
    return { ...out, alm };
  }
  if (o.sub === 'apply') {
    return deps.oxeOperational.runtimeApplyTestCrs(dir, null, { id: o.ref || null });
  }
  if (o.sub === 'show') {
    const cr = testCr.find(programDir, o.ref);
    if (!cr) throw new Error(`${o.ref || '(sem id)'}: CR de teste inexistente (oxe-cc cr list)`);
    return { cr };
  }
  const all = testCr.list(programDir);
  return { crs: o.pending ? all.filter((c) => c.status === 'pending') : all };
}

/** `oxe-cc decision "<texto>" --by po|tl [--card KEY] [--adr] [--apply]` as a function. */
async function runDecisionNote(dir, o, deps) {
  const role = require('../oxe-test-cr.cjs').approverRole(o.by);
  if (!role) throw new Error('quem decidiu? --by po | tl (o agente propõe com: oxe-cc decision add --title "…" --proposed)');
  const text = String(o.text || '').trim();
  if (text.length < 4) throw new Error('escreva a decisão: oxe-cc decision "<texto>" --by po|tl --card <KEY>');
  const card = o.card ? String(o.card).trim().toUpperCase() : null;
  if (card && !/^[A-Z][A-Z0-9]*-\d+$/.test(card)) throw new Error(`--card ${o.card}: use a chave do card (ex.: OXE-561)`);
  if (o.apply && !card) throw new Error('--apply comenta no card: informe --card <KEY>');
  const first = text.split(/(?<=[.!?])\s+|\n/)[0];
  const title = first.length > 120 ? `${first.slice(0, 117).trimEnd()}…` : first;
  const rec = deps.oxeOperational.runtimeDecision(dir, null, { action: 'add', title, text: text !== title ? text : null, by: role, card, source: card ? `card ${card}` : 'oxe-cc decision' });
  const d = rec.decision;
  let adr = rec.adr || null;
  if (o.adr) {
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(path.join(dir, '.oxe', 'config.json'), 'utf8')); } catch { cfg = {}; }
    const adrDir = require('../oxe-adr.cjs').adrDir(cfg) || 'docs/adr';
    adr = deps.oxeOperational.runtimeDecision(dir, null, { action: 'publish', adrDir }).adr;
    const abs = path.join(dir, adr.dir);
    const file = fs.existsSync(abs) ? fs.readdirSync(abs).find((f) => f.startsWith(`${d.id}-`)) : null;
    adr = { ...adr, file: file ? `${adr.dir}/${file}` : null };
  }
  const label = role.toUpperCase();
  const comment = [`**Decisão (${label})**`, text, `— ${label}, ${String(d.at).slice(0, 10)} · ${d.id}`].join('\n');
  const alm = await cardComment(deps, dir, card, comment, o);
  return { decision: d, adr, comment, alm };
}

function createCrDecisionCommandRegistry(deps = {}) {
  const { colors = {}, oxeOperational } = deps;
  const { green = '', yellow = '', dim = '', red = '', reset = '' } = colors;
  const fail = (err) => { console.error(`  ${red}✗${reset} ${err && err.message ? err.message : err}`); process.exitCode = 1; };
  const almLine = (alm) => {
    if (!alm) return;
    if (alm.planned) console.log(`  ${yellow}(simulação)${reset} comentaria em ${alm.planned.key}:\n${alm.planned.comment.split('\n').map((l) => `    ${l}`).join('\n')}\n  ${dim}nada foi gravado no ALM; para gravar, rode com --apply${reset}`);
    else if (alm.queued) console.log(`  ${dim}⇢ ${alm.key}: comentário na fila do MCP (oxe-cc alm queue)${reset}`);
    else if (alm.commented) console.log(`  ${green}✓${reset} ${alm.key}: comentado`);
  };

  async function crHandler(argv) {
    if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
      console.log(`
  oxe-cc cr open [<KEY|CR-id>] --test <arquivo> [--test …] [--assertion "<nome ou linhas>"]… --reason "<por quê>" [--card <KEY>]
                                                        CR pendente para mudar teste(s) congelado(s)
  oxe-cc cr approve <id> --by po|tl [--note "…"] [--apply]
                                                        aprovação da PESSOA (o hook bloqueia o agente): grava quem/quando e
                                                        carimba o cabeçalho de cada teste; --apply comenta no card
  oxe-cc cr list [--pending] · cr show <id>             CRs de teste (pendente | aprovado) e o que já foi registrado
  oxe-cc cr apply [<id>]                                registra agora (plan amend-test) a mudança dos testes de CRs aprovados;
                                                        o runtime commit-task faz isso sozinho na checagem de adulteração
`);
      return;
    }
    const sub = CR_SUBS.includes(argv[0]) ? argv[0] : null;
    if (!sub) { console.error(`${red}Uso:${reset} oxe-cc cr open|approve|list|show|apply … (oxe-cc cr --help)`); process.exitCode = 1; return; }
    const o = { sub, dir: process.cwd(), json: false, tests: [], assertions: [] };
    const positional = [];
    for (let i = 1; i < argv.length; i += 1) {
      const a = argv[i];
      if (a === '--json') o.json = true;
      else if (a === '--apply') o.apply = true;
      else if (a === '--pending') o.pending = true;
      else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
      else if (a === '--test' && argv[i + 1]) o.tests.push(String(argv[++i]));
      else if (a === '--assertion' && argv[i + 1]) o.assertions.push(String(argv[++i]));
      else if (['--reason', '--card', '--by', '--note'].includes(a) && argv[i + 1]) o[a.slice(2)] = String(argv[++i]);
      else if (!a.startsWith('-')) positional.push(a);
      else { console.error(`${red}Opção desconhecida:${reset} ${a}`); process.exitCode = 1; return; }
    }
    o.ref = positional[0] || null;
    try {
      const out = await runCr(o.dir, o, { oxeOperational });
      if (o.json) { console.log(JSON.stringify({ oxeTestCrSchema: 1, ...out }, null, 2)); return; }
      const scope = (cr) => (cr.assertions && cr.assertions.length ? cr.assertions.join('; ') : 'arquivo inteiro');
      if (sub === 'open') {
        console.log(`  ${green}✓${reset} ${out.cr.id} pendente — ${out.cr.tests.join(', ')} · escopo: ${scope(out.cr)}${out.cr.card ? ` · ${out.cr.card}` : ''}`);
        console.log(`  ${dim}aprovação da pessoa (PO ou TL), no terminal dela: oxe-cc cr approve ${out.cr.id} --by po|tl${out.cr.card ? ' --apply' : ''}${reset}`);
      } else if (sub === 'approve') {
        console.log(`  ${green}✓${reset} ${out.cr.id} aprovado por ${out.approval.by.toUpperCase()} em ${out.approval.at.slice(0, 10)}`);
        for (const s of out.stamped) console.log(`    ${s.skipped ? `${yellow}!${reset} ${s.file}: carimbo não aplicado (${s.skipped})` : `${s.file}: ${s.changed ? 'cabeçalho OXE-CR carimbado' : 'cabeçalho já estava em dia'}`}`);
        console.log(`  ${dim}a mudança no teste congelado é aceita no runtime commit-task (registrada como plan amend-test --reason ${out.cr.id})${reset}`);
        almLine(out.alm);
      } else if (sub === 'apply') {
        if (!out.applied.length) console.log(`  nada a registrar${out.touched ? ' (os testes dos CRs aprovados não mudaram desde o último registro)' : ' (nenhum CR aprovado cita teste congelado deste plano)'}`);
        for (const a of out.applied) console.log(`  ${green}✓${reset} ${a.file}: registrado sob ${a.id} (sha ${a.sha256.slice(0, 12)})`);
      } else {
        const crs = out.cr ? [out.cr] : out.crs;
        if (!crs.length) console.log(`  Nenhum CR de teste${o.pending ? ' pendente' : ''}.`);
        for (const cr of crs) {
          console.log(`  ${String(cr.id).padEnd(14)} ${cr.status === 'approved' ? `${green}aprovado${reset} (${String(cr.approved_by).toUpperCase()} ${String(cr.approved_at).slice(0, 10)})` : `${yellow}pendente${reset}`}  ${cr.tests.join(', ')}${cr.card ? `  · ${cr.card}` : ''}`);
          if (out.cr) {
            console.log(`    escopo: ${scope(cr)}\n    motivo: ${cr.reason}\n    aberto por ${cr.by} em ${String(cr.at).slice(0, 10)}${cr.approval_note ? `\n    nota: ${cr.approval_note}` : ''}`);
            for (const a of cr.applied) console.log(`    registrado: ${a.file} (sha ${String(a.sha256).slice(0, 12)}, ${String(a.at).slice(0, 10)})`);
          }
        }
      }
    } catch (err) { fail(err); }
  }

  async function decisionHandler(argv) {
    const first = argv[0];
    // only the bare form: `decision "<texto>" …`; subcommands, flags and a project folder go to the existing handler
    if (!first || first.startsWith('-') || DECISION_SUBS.includes(first) || fs.existsSync(path.resolve(first))) return FALL_THROUGH;
    if (argv.includes('--help') || argv.includes('-h')) return FALL_THROUGH;
    const o = { dir: process.cwd(), json: false, text: first };
    for (let i = 1; i < argv.length; i += 1) {
      const a = argv[i];
      if (a === '--json') o.json = true;
      else if (a === '--apply') o.apply = true;
      else if (a === '--adr') o.adr = true;
      else if (a === '--dir' && argv[i + 1]) o.dir = path.resolve(argv[++i]);
      else if (['--by', '--card'].includes(a) && argv[i + 1]) o[a.slice(2)] = String(argv[++i]);
      else { console.error(`${red}Opção desconhecida:${reset} ${a} (oxe-cc decision "<texto>" --by po|tl --card <KEY> [--adr] [--apply])`); process.exitCode = 1; return; }
    }
    try {
      const out = await runDecisionNote(o.dir, o, { oxeOperational });
      if (o.json) { console.log(JSON.stringify({ oxeDecisionSchema: 1, ...out }, null, 2)); return; }
      console.log(`  ${green}✓${reset} ${out.decision.id} — ${out.decision.title} (por ${String(out.decision.by).toUpperCase()}${out.decision.card ? ` · ${out.decision.card}` : ''})`);
      if (out.adr && out.adr.error) console.log(`  ${yellow}!${reset} ADRs não publicados: ${out.adr.error}`);
      else if (out.adr && out.adr.file) console.log(`  ${dim}ADR:${reset} ${out.adr.file}`);
      else if (out.adr && out.adr.written && out.adr.written.length) console.log(`  ${dim}ADRs:${reset} ${out.adr.written.length} arquivo(s) atualizado(s) em ${out.adr.dir}/`);
      almLine(out.alm);
    } catch (err) { fail(err); }
  }

  return createCommandRegistry([
    { name: 'cr', handler: crHandler },
    { name: 'decision', handler: decisionHandler },
  ]);
}

module.exports = { createCrDecisionCommandRegistry, runCr, runDecisionNote };
