#!/usr/bin/env node
'use strict';

/**
 * OXB-119: tool guards for the program's agent sessions — they block BEFORE the action, instead of a rule living only
 * in prose. Installed per project, opt-in (`oxe-cc install --guards`), as the host's pre-tool hook. The hook receives the
 * tool call as JSON on stdin ({ tool_name, tool_input, cwd }) and blocks with exit code 2 and the reason on stderr.
 *
 *   (a) a write (Write / Edit / MultiEdit / NotebookEdit, or a shell redirection/`tee`) outside the project root
 *       (or the task worktree the session runs in);
 *   (b) a read of a `policy_rules` path rule's `deny_read` glob by ANY tool that puts content in the conversation:
 *       Read, Grep, Glob, and the shell (cat/type/less/head/tail/grep/rg, `git show ref:path`, `$( … )`, `bash -c`);
 *   (c) a command matching a `policy_rules` command rule's `deny` regex;
 *   (d) a heavy command (`guards.heavy`, regexes) not wrapped by `guards.heavy_wrapper`;
 *   and a mutating git command (checkout / switch / stash / reset / clean / restore) inside `guards.protected_checkouts`.
 *
 * Fails closed: an internal error blocks and says so. Every block is a `PolicyBlocked` event in .oxe/OXE-EVENTS.ndjson.
 */

const fs = require('fs');
const path = require('path');

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'NotebookRead']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Shell']);

const norm = (p) => path.resolve(String(p || '')).replace(/\\/g, '/').toLowerCase();
const inside = (root, p) => { const r = norm(root); const x = norm(p); return x === r || x.startsWith(`${r}/`); };

function globRe(glob) {
  let re = '';
  const g = String(glob).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i];
    if (c === '*') { if (g[i + 1] === '*') { re += '.*'; i += 1; if (g[i + 1] === '/') i += 1; } else re += '[^/]*'; }
    else if (c === '?') re += '[^/]';
    else re += /[.+^${}()|[\]\\]/.test(c) ? `\\${c}` : c;
  }
  return new RegExp(`(^|/)${re}($|/)`, 'i');
}

const asPatterns = (v) => (Array.isArray(v) ? v : v != null ? [v] : []).filter((s) => typeof s === 'string' && s.trim() !== '').map((s) => s.trim());

function findProjectRoot(start) {
  let dir = path.resolve(start || process.cwd());
  for (;;) {
    if (fs.existsSync(path.join(dir, '.oxe'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(start || process.cwd());
    dir = up;
  }
}

function loadConfig(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, '.oxe', 'config.json'), 'utf8')); } catch { return {}; }
}

/** Path-like tokens of a shell command (incl. `git show ref:path`, quoted args, inside $( ) and bash -c "…"). */
function shellPaths(cmd) {
  const out = new Set();
  const text = String(cmd || '');
  for (const m of text.matchAll(/(?:^|[\s'"=(:])((?:[A-Za-z]:)?[\w.~@-]*[\\/][^\s'"`;|&)<>]+|[\w.-]+\.[A-Za-z0-9]{1,8})(?=$|[\s'"`;|&)<>])/g)) out.add(m[1]);
  for (const m of text.matchAll(/git\s+show\s+[^\s:]+:([^\s'"`;|&]+)/g)) out.add(m[1]);
  return [...out];
}

function writeTargetsOfShell(cmd) {
  const out = [];
  for (const m of String(cmd || '').matchAll(/(?:^|[^>&0-9=-])(?:\d+)?>>?\s*["']?([^\s"'`;|&]+)/g)) {
    if (!/^&?\d+$/.test(m[1]) && m[1] !== '/dev/null' && m[1].toLowerCase() !== 'nul') out.push(m[1]);
  }
  for (const m of String(cmd || '').matchAll(/\btee\s+(?:-[A-Za-z]+\s+)*(?:--\s+)?["']?([^\s"'`;|&]+)/g)) out.push(m[1]);
  return out;
}

/**
 * 1.23.1 (bench 29/11/2026): approvals belong to a person. The agent approved its own SPEC criteria (sign-offs
 * N1–N24 with `--by po`) because the CLI accepts any `--by`. A pre-tool hook only sees the AGENT's tool calls — what
 * the person runs in their own terminal, or with `!` in Claude Code, never passes through it — so blocking these
 * commands here leaves them to the person without blocking the person.
 */
const HUMAN_ONLY = [
  { id: 'spec_approve', re: /\bspec\s+approve\b/i, what: 'aprovar a SPEC' },
  { id: 'signoff', re: /\bruntime\s+signoff\b|\bsignoff\s+--phase\b/i, what: 'assinar o aceite humano' },
  { id: 'decision_confirm', re: /\bdecision\s+confirm\b/i, what: 'confirmar uma decisão' },
  { id: 'gate_resolve', re: /\bgates?\s+resolve\b/i, what: 'resolver um gate' },
  { id: 'accept_exception', re: /\s--accept-[a-z-]+\b/i, what: 'aceitar uma exceção (--accept-*)' },
  // 1.23.1 (OxeSpace 29/11): approving a change to a FROZEN acceptance test (`oxe-cc cr approve <id> --by po|tl`)
  { id: 'test_cr_approve', re: /\bcr\s+approve\b/i, what: 'aprovar a mudança de um teste congelado (cr approve)' },
  // a decision recorded in the PO's / TL's name (`oxe-cc decision "<texto>" --by po|tl`); the agent proposes with
  // `decision add --proposed` instead. The subcommands (add, list, status, …) keep their own rules.
  { id: 'decision_by_person', re: /\bdecision\s+(?!(?:add|list|status|import|publish|confirm)\b)[\s\S]*?--by[\s=]+["']?(?:po|tl|product-owner|tech-lead)\b/i, what: 'registrar uma decisão em nome do PO/TL' },
];
// an invocation of the OXE CLI: `oxe-cc`, `npx oxe-cc[@v]`, or `node …/oxe-cc/bin/oxe-cc.js`
const OXE_CLI = /(?:^|[\s;&|(/\\"'])oxe-cc(?:@[\w.-]+)?(?:\.cmd)?(?=[\s"']|$)|oxe-cc[\\/]bin[\\/]oxe-cc\.js/i;

/** @returns {{ block: boolean, rule?: string, reason?: string }} for a shell command run by the agent. */
function humanOnly(cmd, guards = {}) {
  if (guards.human_only === false) return { block: false };
  const text = String(cmd || '');
  if (!OXE_CLI.test(text)) return { block: false };
  const hit = HUMAN_ONLY.find((r) => r.re.test(text));
  if (!hit) return { block: false };
  return { block: true, rule: `human_only:${hit.id}`, reason: `${hit.what} é decisão da pessoa, não do agente. Mostre o comando ao usuário e peça que ele mesmo rode (no Claude Code: ! ${text.trim()}) — não tente de outro jeito.` };
}

/**
 * The decision for one tool call. @returns {{ block: boolean, rule?: string, reason?: string }}
 */
function decide(call, ctx) {
  const tool = String(call.tool_name || '');
  const input = call.tool_input || {};
  const cwd = call.cwd || ctx.root;
  const rules = Array.isArray(ctx.config.policy_rules) ? ctx.config.policy_rules.filter((r) => r && typeof r === 'object') : [];
  const guards = ctx.config.guards || {};
  const root = guards.root ? path.resolve(ctx.root, guards.root) : ctx.root;
  const denyRead = rules.filter((r) => r.kind === 'path').flatMap((r) => asPatterns(r.deny_read).map((pat) => ({ id: r.id || pat, re: globRe(pat), message: r.message || pat })));
  const denyWrite = rules.filter((r) => r.kind === 'path').flatMap((r) => asPatterns(r.deny_write).map((pat) => ({ id: r.id || pat, re: globRe(pat), message: r.message || pat })));
  const denyCmd = rules.filter((r) => r.kind === 'command').flatMap((r) => asPatterns(r.deny).map((pat) => ({ id: r.id || pat, re: new RegExp(pat, 'i'), message: r.message || pat })));
  const abs = (p) => (path.isAbsolute(p) ? p : path.resolve(cwd, p));
  // a directory path ("…/oxespace") must match "…/oxespace/**" too
  const forms = (p) => { const a = norm(abs(p)); const b = String(p).replace(/\\/g, '/').toLowerCase(); return [a, `${a}/`, b, `${b}/`]; };
  const matchPath = (list, p) => list.find((r) => forms(p).some((x) => r.re.test(x)));

  if (WRITE_TOOLS.has(tool)) {
    const target = input.file_path || input.notebook_path || input.path;
    if (target) {
      if (!inside(root, abs(target))) return { block: true, rule: 'write_outside_root', reason: `escrita fora da raiz do projeto/worktree (${root}): ${target}` };
      const w = matchPath(denyWrite, target);
      if (w) return { block: true, rule: w.id, reason: `regra ${w.id}: escrita proibida em ${target} — ${w.message}` };
    }
  }
  if (READ_TOOLS.has(tool)) {
    for (const p of [input.file_path, input.path, input.pattern && tool === 'Glob' ? input.pattern : null].filter(Boolean)) {
      const r = matchPath(denyRead, p);
      if (r) return { block: true, rule: r.id, reason: `regra ${r.id}: leitura proibida de ${p} — ${r.message}` };
    }
  }
  if (SHELL_TOOLS.has(tool)) {
    const cmd = String(input.command || '');
    const human = humanOnly(cmd, guards);
    if (human.block) return human;
    const c = denyCmd.find((r) => r.re.test(cmd));
    if (c) return { block: true, rule: c.id, reason: `regra ${c.id}: comando proibido — ${c.message}` };
    for (const p of shellPaths(cmd)) {
      const r = matchPath(denyRead, p);
      if (r) return { block: true, rule: r.id, reason: `regra ${r.id}: o comando lê ${p} — ${r.message}` };
    }
    for (const t of writeTargetsOfShell(cmd)) {
      if (!inside(root, abs(t))) return { block: true, rule: 'write_outside_root', reason: `o comando escreve fora da raiz (${root}): ${t}` };
    }
    for (const prot of guards.protected_checkouts || []) {
      const protDir = path.resolve(ctx.root, prot);
      for (const gm of cmd.matchAll(/\bgit\s+((?:-[^\s;|&]+(?:\s+(?!-)(?:"[^"]*"|'[^']*'|[^\s;|&'"]+))?\s+)*)(checkout|switch|stash|reset|clean|restore)\b/g)) {
        const flagPart = gm[1] || '';
        const cMatch = /(?:^|\s)-C\s+(?:"([^"]+)"|'([^']+)'|([^\s"']+))/.exec(flagPart);
        const cArg = cMatch ? (cMatch[1] || cMatch[2] || cMatch[3]) : null;
        const gitTarget = cArg ? abs(cArg) : cwd;
        if (inside(protDir, gitTarget)) {
          return { block: true, rule: 'protected_checkout', reason: `checkout protegido (${prot}): git ${gm[2]} não é permitido aqui` };
        }
      }
    }
    if (/\bgit\s+push\b/.test(cmd) && !/\b--delete\b/.test(cmd)) {
      const ic = require('./oxe-integration-checks.cjs');
      const parked = ic.findTrackedParkedAcceptance(cwd);
      if (parked.length) {
        return { block: true, rule: 'parked_acceptance_tracked', reason: ic.formatParkedAcceptanceError(parked) };
      }
    }
    const heavy = (guards.heavy || []).find((h) => { try { return new RegExp(h, 'i').test(cmd); } catch { return false; } });
    if (heavy && guards.heavy_wrapper && !cmd.trim().startsWith(guards.heavy_wrapper)) {
      return { block: true, rule: 'heavy_without_lock', reason: `comando pesado (${heavy}) sem o wrapper de lock — rode: ${guards.heavy_wrapper} ${cmd.trim()}` };
    }
  }
  return { block: false };
}

function recordBlock(root, call, d) {
  try {
    const file = path.join(root, '.oxe', 'OXE-EVENTS.ndjson');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ type: 'PolicyBlocked', timestamp: new Date().toISOString(), payload: { tool: call.tool_name, rule: d.rule, reason: d.reason } })}\n`);
  } catch { /* the block still holds */ }
}

function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; }
  const argv = process.argv.slice(2);
  const pi = argv.indexOf('--project');
  try {
    const call = JSON.parse(raw || '{}');
    const root = pi >= 0 ? path.resolve(argv[pi + 1]) : findProjectRoot(call.cwd);
    const config = loadConfig(root);
    if (config.guards && config.guards.enabled === false) process.exit(0);
    // --human-only: the narrow hook `guards install` puts by default (only the approvals rule)
    const d = argv.includes('--human-only')
      ? (SHELL_TOOLS.has(String(call.tool_name || '')) ? humanOnly((call.tool_input || {}).command, config.guards || {}) : { block: false })
      : decide(call, { root, config });
    if (d.block) {
      recordBlock(root, call, d);
      process.stderr.write(`OXE guard: ${d.reason}\n`);
      process.exit(2);
    }
    process.exit(0);
  } catch (err) {
    // fail closed
    process.stderr.write(`OXE guard: erro interno, ação bloqueada por segurança (${err && err.message ? err.message : err})\n`);
    process.exit(2);
  }
}

/**
 * 1.23.1: puts (or removes) the narrow approvals hook — `oxe-guard.cjs --human-only` as a PreToolUse on the shell
 * tools — in <projectDir>/.claude/settings.json, keeping every other setting. Idempotent. With the full guards
 * (`guards install --claude-guards`) the rule is already inside them, so the narrow hook is left out.
 * @returns {{ changed: boolean, file: string }}
 */
function ensureApprovalGuard(projectDir, { remove = false } = {}) {
  const file = path.join(projectDir, '.claude', 'settings.json');
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { settings = {}; }
  const pre = settings.hooks && Array.isArray(settings.hooks.PreToolUse) ? settings.hooks.PreToolUse : [];
  const cmdOf = (x) => String((x && x.command) || '');
  const isNarrow = (h) => h && Array.isArray(h.hooks) && h.hooks.some((x) => cmdOf(x).includes('oxe-guard.cjs') && cmdOf(x).includes('--human-only'));
  const isFull = (h) => h && Array.isArray(h.hooks) && h.hooks.some((x) => cmdOf(x).includes('oxe-guard.cjs') && !cmdOf(x).includes('--human-only'));
  const rest = pre.filter((h) => !isNarrow(h));
  const want = !remove && !pre.some(isFull);
  const slash = (p) => p.split(path.sep).join('/');
  const script = slash(path.join(__dirname, 'oxe-guard.cjs'));
  const command = `node "${script}" --human-only --project "${slash(path.resolve(projectDir))}"`;
  const next = want ? [...rest, { matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command }] }] : rest;
  if (JSON.stringify(next) === JSON.stringify(pre)) return { changed: false, file };
  settings.hooks = { ...(settings.hooks || {}), PreToolUse: next };
  if (!settings.hooks.PreToolUse.length) delete settings.hooks.PreToolUse;
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  return { changed: true, file };
}

/**
 * 1.23.1 (bench 29/11/2026): a change request typed into `/oxe` was implemented straight in the conversation — no
 * CR, no commit, a frozen test edited — although the router workflow forbids it in its first lines. A rule in a
 * prompt is advice; the origin guard (a Stop hook, `oxe-origin-guard.cjs`) is not, and in the lean bench v2 it turned
 * the same request into CR + quick + commit. It shipped only with `--claude-guards`; this puts it with the Claude
 * install too. Idempotent; keeps every other Stop hook; `remove` takes it out.
 * @returns {{ changed: boolean, file: string }}
 */
function ensureOriginGuard(projectDir, { remove = false } = {}) {
  const file = path.join(projectDir, '.claude', 'settings.json');
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { settings = {}; }
  const stop = settings.hooks && Array.isArray(settings.hooks.Stop) ? settings.hooks.Stop : [];
  const ours = (h) => h && Array.isArray(h.hooks) && h.hooks.some((x) => String((x && x.command) || '').includes('oxe-origin-guard.cjs'));
  const rest = stop.filter((h) => !ours(h));
  const slash = (p) => p.split(path.sep).join('/');
  const command = `node "${slash(path.join(__dirname, 'oxe-origin-guard.cjs'))}" --project "${slash(path.resolve(projectDir))}"`;
  const next = remove ? rest : [...rest, { hooks: [{ type: 'command', command }] }];
  if (JSON.stringify(next) === JSON.stringify(stop)) return { changed: false, file };
  settings.hooks = { ...(settings.hooks || {}), Stop: next };
  if (!settings.hooks.Stop.length) delete settings.hooks.Stop;
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  return { changed: true, file };
}

if (require.main === module) main();

module.exports = { decide, humanOnly, HUMAN_ONLY, ensureApprovalGuard, ensureOriginGuard, shellPaths, writeTargetsOfShell, globRe, findProjectRoot };
