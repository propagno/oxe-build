'use strict';

/**
 * 1.21.2 — G9, the quick as a CLI with a verifiable record (user rule relayed 14/11: "nada pode ser implementado se
 * não vier do quick-win ou do oxe-execute"). `oxe-cc quick <KEY> "<objetivo>"` opens a quick: a record in
 * .oxe/quick/<id>.json (who, when, which card, the objective = the mini-spec), the QUICK.md header for the /oxe-quick
 * workflow, and the trailers every commit of it carries (OXE-Quick / OXE-Card, appended by the commit-msg hook).
 * `quick done` closes it with the commits found by the trailer and the verification that was run. Pure file + git.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const dirOf = (root) => path.join(root, '.oxe', 'quick');
const fileOf = (root, id) => path.join(dirOf(root), `${id}.json`);
const currentFile = (root) => path.join(dirOf(root), 'current.json');
const ID_RE = /^Q-\d{8}-[a-z0-9]{4}$/;

function newId(now = new Date()) {
  const d = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `Q-${d}-${crypto.randomBytes(3).toString('hex').slice(0, 4)}`;
}

/**
 * OxeSpace 15/11 (t30, F5): quick records vanished from a worktree's untracked .oxe/quick (a re-created .oxe, a
 * synced folder) and check-origin then refused commits `quick commit` made. Every record is mirrored in the git COMMON
 * dir (`git rev-parse --git-common-dir`/oxe/quick), shared by all the worktrees of the repo and never touched by a
 * checkout; a record missing locally is read — and restored — from there.
 */
const mirrorCache = new Map();
const mirrorBackfilled = new Set();
/**
 * Resolves `<git-common-dir>/oxe/quick`.
 * OXB-G01: when `options.readOnly` is true (e.g. `ship check-origin`), strictly read-only —
 * NEVER calls `fs.mkdirSync` or copies/writes any file inside `.git/`.
 */
function mirrorDirOf(root, options = {}) {
  const readOnly = Boolean(options && options.readOnly);
  const key = path.resolve(root);
  let dir = mirrorCache.get(key) || null;
  if (!dir) {
    try {
      const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: root, encoding: 'utf8', windowsHide: true });
      const out = r.status === 0 ? String(r.stdout || '').trim() : '';
      if (out) dir = path.join(path.resolve(root, out), 'oxe', 'quick');
    } catch { dir = null; }
    if (!dir) return null; // not cached: a repo initialised later is found next time
    mirrorCache.set(key, dir);
  }
  if (readOnly) {
    return fs.existsSync(dir) ? dir : null;
  }
  if (!mirrorBackfilled.has(key)) {
    mirrorBackfilled.add(key);
    // cross-review 15/11: the records made BEFORE the mirror existed go in once (backfill), or a sibling worktree that
    // only sees the mirror would read them as lost
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const f of fs.readdirSync(dirOf(root))) {
        if (!ID_RE.test(f.replace(/\.json$/, '')) || fs.existsSync(path.join(dir, f))) continue;
        try { fs.copyFileSync(path.join(dirOf(root), f), path.join(dir, f)); } catch { /* */ }
      }
    } catch { /* no local records */ }
  }
  return dir;
}

function read(root, id, options = {}) {
  if (!ID_RE.test(String(id || ''))) return null;
  try { return JSON.parse(fs.readFileSync(fileOf(root, id), 'utf8')); } catch { /* not here: the mirror */ }
  const m = mirrorDirOf(root, options);
  if (!m) return null;
  try {
    const text = fs.readFileSync(path.join(m, `${id}.json`), 'utf8');
    const rec = JSON.parse(text);
    // restore the local copy (best effort) unless readOnly
    if (!options.readOnly) {
      try { fs.mkdirSync(dirOf(root), { recursive: true }); fs.writeFileSync(fileOf(root, id), text); } catch { /* */ }
    }
    return rec;
  } catch { return null; }
}

function write(root, rec) {
  if (!rec || !ID_RE.test(String(rec.id || ''))) throw new Error(`quick id inválido: ${rec && rec.id}`);
  fs.mkdirSync(dirOf(root), { recursive: true });
  const text = `${JSON.stringify(rec, null, 2)}\n`;
  fs.writeFileSync(fileOf(root, rec.id), text);
  const m = mirrorDirOf(root);
  if (m) { try { fs.mkdirSync(m, { recursive: true }); fs.writeFileSync(path.join(m, `${rec.id}.json`), text); } catch { /* auxiliar */ } }
}

/** A quick record exists here or in the repo's mirror (the check-origin question). Read-only (OXB-G01). */
function exists(root, id) {
  if (!ID_RE.test(String(id || ''))) return false;
  if (fs.existsSync(fileOf(root, id))) return true;
  const m = mirrorDirOf(root, { readOnly: true });
  return Boolean(m && fs.existsSync(path.join(m, `${id}.json`)));
}

/**
 * 1.23.1 (oxespace 29/11, quick stack): one PR carries 4–7 cards, so a branch may hold several open quicks. The
 * per-worktree pointer `current.json` keeps `id` (the active quick, read by every old caller) and gains `stack`, the
 * ids of the open quicks of this worktree in opening order. An old pointer with only `id` is a stack of one.
 */
function readPointer(root) {
  try {
    const p = JSON.parse(fs.readFileSync(currentFile(root), 'utf8')) || {};
    const ids = Array.isArray(p.stack) ? p.stack.filter((id) => ID_RE.test(String(id))) : [];
    if (p.id && ID_RE.test(String(p.id)) && !ids.includes(p.id)) ids.push(p.id);
    return { id: p.id && ID_RE.test(String(p.id)) ? p.id : null, stack: ids };
  } catch { return { id: null, stack: [] }; }
}

function writePointer(root, id, stack) {
  const ids = [...new Set((stack || []).filter(Boolean))];
  if (!ids.length) { try { fs.unlinkSync(currentFile(root)); } catch { /* */ } return; }
  const active = id && ids.includes(id) ? id : ids[ids.length - 1];
  fs.mkdirSync(dirOf(root), { recursive: true });
  // a stack of one is written in the old shape, so a single-quick worktree looks exactly as before
  const body = ids.length > 1 ? { id: active, stack: ids } : { id: active };
  fs.writeFileSync(currentFile(root), `${JSON.stringify(body, null, 2)}\n`);
}

/** The open quicks of this worktree's stack, in opening order (closed ones are skipped). */
function stackOf(root) {
  const { stack } = readPointer(root);
  return stack.map((id) => read(root, id)).filter((r) => r && r.status === 'open');
}

/** Drops a quick from the stack; the active one becomes the last opened that is still open. */
function dropFromStack(root, id) {
  const p = readPointer(root);
  const left = p.stack.filter((x) => x !== id).filter((x) => { const r = read(root, x); return r && r.status === 'open'; });
  writePointer(root, p.id === id ? null : p.id, left);
}

/** The open quick of this project (the active one of the stack), or null. */
function current(root) {
  const p = readPointer(root);
  const rec = p.id ? read(root, p.id) : null;
  if (rec && rec.status === 'open') return rec;
  // the active one was closed by another path: the last open quick of the stack
  const open = stackOf(root);
  return open.length ? open[open.length - 1] : null;
}

/** A quick of the stack by card key or quick id; null when not there. */
function findInStack(root, ref) {
  const r = String(ref || '').trim();
  if (!r) return null;
  const up = r.toUpperCase();
  return stackOf(root).find((q) => q.id === r || (q.key && String(q.key).toUpperCase() === up)) || null;
}

const stackLabel = (stack) => stack.map((r) => `${r.key || '—'} (${r.id})`).join(', ');

/** `quick switch <KEY|Q-id>`: makes a quick of the stack the active one. */
function switchTo(root, ref) {
  const stack = stackOf(root);
  if (!stack.length) throw new Error('nenhum quick aberto (oxe-cc quick <KEY> "<objetivo>")');
  const rec = findInStack(root, ref);
  if (!rec) throw new Error(`${ref} não está no stack desta worktree: ${stackLabel(stack)}`);
  writePointer(root, rec.id, readPointer(root).stack);
  return { ...rec, active: true, stack: stack.map((r) => ({ id: r.id, key: r.key, objective: r.objective, active: r.id === rec.id })) };
}

/** The card keys a commit subject names (CR-/US-/Q- ids are not cards). */
function subjectKeys(message) {
  const subject = String(message || '').split(/\r?\n/)[0];
  return [...new Set((subject.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) || []).map((k) => k.toUpperCase()))].filter((k) => !/^(CR|US|Q)-/.test(k));
}

/**
 * The quick a commit message belongs to: the stack quick whose card the subject names, else the active one. Refuses a
 * subject naming two open cards, and a card that is not open here (the guard of oxespace 29/11, lane T, generalized).
 * `lenient` (the commit-msg hook) never throws: an ambiguous or foreign subject falls back to the active quick.
 */
function routeMessage(root, message, opts = {}) {
  const active = current(root);
  if (!active) return null;
  if (opts.otherCard) return active;
  const keys = subjectKeys(message);
  if (!keys.length) return active;
  const stack = stackOf(root);
  const hits = stack.filter((r) => r.key && keys.includes(String(r.key).toUpperCase()));
  if (hits.length === 1) return hits[0];
  if (opts.lenient) return active;
  if (hits.length > 1) throw new Error(`a mensagem cita ${hits.map((r) => r.key).join(' e ')}, abertos neste stack: um commit por card (separe os arquivos de cada card em commits próprios)`);
  if (stack.length > 1) throw new Error(`a mensagem cita ${keys.join(', ')}, que não está no stack desta branch: ${stackLabel(stack)}. Abra com oxe-cc quick open ${keys[0]} "<objetivo>", ou, se a menção é proposital, passe --other-card`);
  if (active.key) throw new Error(`a mensagem cita ${keys.join(', ')}, mas o quick aberto é ${active.id} (${active.key}): o commit sairia com os trailers de ${active.key}. Feche o quick aberto (oxe-cc quick done) e abra o de ${keys[0]}, ou use uma worktree por card; se a menção é proposital, passe --other-card`);
  return active;
}

const trailers = (rec) => [`OXE-Quick: ${rec.id}`, ...(rec.key ? [`OXE-Card: ${rec.key}`] : [])];
/**
 * oxespace 29/11: `quick.commit_trailers` in .oxe/config.json — extra trailers on every quick commit, e.g.
 * ["Co-Authored-By: Claude <noreply@anthropic.com>"]. Only `Name: value` lines; anything else is ignored.
 */
function extraTrailers(root) {
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(path.join(root, '.oxe', 'config.json'), 'utf8')); } catch { cfg = null; }
  const list = cfg && cfg.quick && Array.isArray(cfg.quick.commit_trailers) ? cfg.quick.commit_trailers : [];
  return list.map((t) => String(t).trim()).filter((t) => /^[A-Za-z][\w-]*:\s+\S/.test(t));
}

/** The QUICK.md of a new quick: the objective is the mini-spec; the workflow fills the steps and the verification. */
function quickMd(rec) {
  return [
    `<!-- oxe-quick: ${rec.id}${rec.key ? ` · card ${rec.key}` : ''} · aberto ${rec.started_at} -->`,
    `# Quick ${rec.id}${rec.key ? ` — ${rec.key}` : ''}`, '',
    '## Contexto', '', rec.key ? `Card ALM: ${rec.key} · worktree: \`${rec.worktree || '.'}\`${rec.branch ? ` · branch: \`${rec.branch}\`` : ''}` : `Worktree: \`${rec.worktree || '.'}\`${rec.branch ? ` · branch: \`${rec.branch}\`` : ''}`, '',
    '## Objetivo', '', rec.objective, '',
    '## Passos', '', '1. (o /oxe-quick preenche: passos curtos, cada um rastreável ao Verificar)', '',
    '## Verificar', '', '- (o comando ou a checagem que prova o objetivo; rode com: oxe-cc quick done --verify "<comando>")', '',
    '## Origem dos commits', '', `Todo commit deste quick leva: ${trailers(rec).map((t) => `\`${t}\``).join(' e ')} (o hook commit-msg do \`oxe-cc guards install\` acrescenta sozinho).`, '',
    'Plano formal existente?: não',
    'Promover para spec/plan?: não', '',
  ].join('\n');
}

function currentBranchOf(root, spawn = spawnSync) {
  try {
    const r = spawn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
    if (r.status === 0) {
      const b = String(r.stdout || '').trim();
      return b && b !== 'HEAD' ? b : null;
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * Opens a quick. `key`: the card (OXE-135) or null without ALM; `objective`: one sentence (≥ 8 chars). The same card
 * with a quick already open resumes it; another open quick refuses unless `replace`.
 */
/**
 * oxespace 29/11 (lane D): where a quick is recorded — this checkout and its branch — and whether it is the MAIN
 * checkout while other worktrees exist (a lane that opens its quick from the main checkout attaches it to main's branch).
 */
function locationOf(root, branch) {
  const git = (args) => { const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }); return r.status === 0 ? String(r.stdout || '').trim() : ''; };
  const top = git(['rev-parse', '--show-toplevel']);
  const gitDir = git(['rev-parse', '--absolute-git-dir']);
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const worktrees = git(['worktree', 'list', '--porcelain']).split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length;
  const norm = (p) => path.resolve(p || '.').toLowerCase();
  const main = Boolean(gitDir && common && norm(gitDir) === norm(common));
  // OXB-4: `path` is where the record was written (this folder's .oxe/quick), not the repository's top level
  return { path: dirOf(path.resolve(root)), repo: top || null, branch: branch || null, main_checkout: main, other_worktrees: Math.max(0, worktrees - 1) };
}

/**
 * oxespace-9a 30/11: on a fresh clone with no user.name/user.email anywhere, `quick commit` printed only
 * "FAIL git commit: Author identity unknown". The effective identity of THIS repository — git config (local, then
 * global, then system), author.* / committer.* config, and the
 * GIT_AUTHOR_* / GIT_COMMITTER_* (and EMAIL) env vars, as git itself reads them. The identity is never set nor
 * copied from anywhere: the message tells the person how.
 * @returns {string[]} the missing keys ('user.name', 'user.email'); [] when author and committer are both known
 */
function identityGap(root, opts = {}) {
  const spawn = opts.spawn || spawnSync;
  const env = opts.env || process.env;
  // one read: `git config --list` in system → global → local order; the last value of a key wins, as with --get
  const r = spawn('git', ['config', '--list', '-z'], { cwd: root, encoding: 'utf8', windowsHide: true, env });
  const values = new Map();
  for (const entry of r && r.status === 0 ? String(r.stdout || '').split('\0') : []) {
    const nl = entry.indexOf('\n');
    if (nl > 0) values.set(entry.slice(0, nl).toLowerCase(), entry.slice(nl + 1));
  }
  const cfg = (k) => String(values.get(k) || '').trim();
  const has = (v) => Boolean(String(v || '').trim());
  const userName = cfg('user.name');
  const userEmail = cfg('user.email');
  const authorName = has(env.GIT_AUTHOR_NAME) || has(cfg('author.name')) || has(userName);
  const committerName = has(env.GIT_COMMITTER_NAME) || has(cfg('committer.name')) || has(userName);
  const authorEmail = has(env.GIT_AUTHOR_EMAIL) || has(cfg('author.email')) || has(userEmail) || has(env.EMAIL);
  const committerEmail = has(env.GIT_COMMITTER_EMAIL) || has(cfg('committer.email')) || has(userEmail) || has(env.EMAIL);
  const missing = [];
  if (!authorName || !committerName) missing.push('user.name');
  if (!authorEmail || !committerEmail) missing.push('user.email');
  return missing;
}

function identityMessage(missing) {
  return `sem identidade git neste repositório (falta ${missing.join('/')}): rode git config user.name "<nome>" e git config user.email "<email>" (só aqui) ou com --global (todos os repositórios); depois repita o quick commit`;
}

/** The warning line for `quick <KEY>` / `quick open`: opening does not commit, so it never refuses. null when known. */
function identityWarning(root, opts = {}) {
  try {
    const missing = identityGap(root, opts);
    return missing.length ? identityMessage(missing) : null;
  } catch { return null; }
}

function start(root, input = {}) {
  const idWarn = identityWarning(root, { env: input.env });
  const withId = (out) => (idWarn ? { ...out, identity_warning: idWarn } : out);
  return withId(startQuick(root, input));
}

function startQuick(root, input = {}) {
  const objective = String(input.objective || '').trim();
  const key = input.key ? String(input.key).toUpperCase() : null;
  if (input.stack && !key) throw new Error('o stack separa os commits pela chave do card: oxe-cc quick open <KEY> "<objetivo>"');
  const open = current(root);
  if (open && (open.key === key || (!key && !objective)) && !input.replace) return { resumed: true, ...open, trailers: trailers(open) };
  // 1.23.1: the same card further down the stack resumes it and makes it active
  const inStack = open && key && !input.replace ? findInStack(root, key) : null;
  if (inStack) {
    if (!input.dryRun) writePointer(root, inStack.id, readPointer(root).stack);
    return { resumed: true, ...inStack, trailers: trailers(inStack) };
  }
  if (objective.length < 8) throw new Error('informe o objetivo do quick em uma frase: oxe-cc quick <KEY> "<objetivo>"');
  const branch = currentBranchOf(root, input.spawn || spawnSync);
  // oxespace-9a 30/11 (OXB-4): a mistyped cd ran `quick OXE-581 … --apply` from C:\Users\dudu-\Estudos, a plain folder
  // inside the home directory's repository (no commits, so no branch). The quick opened, commented and moved the card,
  // and its record overwrote another quick's current.json there. A quick needs a branch to commit on: refused before
  // anything is written (record or ALM). A fresh `git init` (unborn branch) is fine: its first commit is the quick's.
  {
    const sp = input.spawn || spawnSync;
    const git = (args) => { const r = sp('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }); return r && r.status === 0 ? String(r.stdout || '').trim() : ''; };
    const top = git(['rev-parse', '--show-toplevel']);
    const nothing = 'Nada foi gravado no ALM nem em .oxe/';
    if (!top) throw new Error(`${path.resolve(root)} não é um repositório git — rode na worktree da frente (cd <worktree>) ou passe --dir <worktree>. ${nothing}`);
    const same = (a, b) => path.resolve(a).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(b).replace(/[\\/]+$/, '').toLowerCase();
    if (!same(top, root) && !input.allowSubdir) throw new Error(`${path.resolve(root)} não é a raiz de uma worktree: está dentro do repositório ${top}. Rode na worktree da frente (cd <worktree>) ou passe --dir <worktree>; para um projeto OXE numa subpasta do repositório, use --allow-subdir. ${nothing}`);
    if (!branch && !git(['symbolic-ref', '--quiet', '--short', 'HEAD'])) throw new Error(`${path.resolve(root)} está com o HEAD destacado — um quick commita numa branch: git switch -c <branch> (ou a branch da frente) e repita. ${nothing}`);
  }
  // 1.23.1 (quick stack): another card on the SAME branch joins the branch's stack (`quick open`, or `quick <KEY>` when
  // both quicks name a card); another branch, or a quick with no card, keeps the old refusal
  const sameBranch = Boolean(open && open.branch && branch && open.branch === branch);
  const stacking = Boolean(open && !input.replace && sameBranch && key && open.key);
  if (open && !input.replace && !stacking) throw new Error(`o quick ${open.id}${open.key ? ` (${open.key})` : ''} está aberto${open.branch && branch && !sameBranch ? ` na branch ${open.branch}` : ''}: feche com oxe-cc quick done, ou abra outro com --replace`);
  // a new quick on a card whose last quick was abandoned links back to it
  const prevAbandoned = key ? list(root).find((r) => r.key === key && r.status === 'abandoned') : null;
  const worktree = path.basename(path.resolve(root));
  const rec = { schema: 1, id: newId(input.now), key, objective, by: input.by || null, worktree, branch, started_at: new Date().toISOString(), status: 'open', commits: [], verify: null, closed_at: null, ...(prevAbandoned ? { follows: prevAbandoned.id } : {}) };
  // a stacked quick keeps the first one's QUICK.md and gets its own mini-spec next to its record
  if (stacking) rec.quick_md = path.posix.join('.oxe', 'quick', `${rec.id}.md`);
  // --dry-run: validated, nothing written (no record, no QUICK.md, no current)
  if (input.dryRun) return { resumed: false, dry_run: true, ...rec, trailers: trailers(rec), would_replace: open && !stacking ? open.id : null, ...(stacking ? { would_stack: stackOf(root).map((r) => r.id) } : {}) };
  if (open && input.replace) {
    write(root, { ...open, status: 'replaced', closed_at: new Date().toISOString() });
    require('./oxe-agent-coord.cjs').tryAutoLease(root, 'release', { agent_id: `quick:${open.id}`, task: open.id }, { spawn: input.spawn || spawnSync });
  }
  write(root, rec);
  const prev = readPointer(root).stack.filter((id) => !(open && input.replace && id === open.id));
  writePointer(root, rec.id, stacking || (open && input.replace) ? [...prev, rec.id] : [rec.id]);
  const mdFile = stacking ? path.join(root, rec.quick_md) : input.quickFile;
  if (mdFile) {
    fs.mkdirSync(path.dirname(mdFile), { recursive: true });
    fs.writeFileSync(mdFile, quickMd(rec));
  }
  require('./oxe-agent-coord.cjs').tryAutoLease(root, 'register', {
    agent_id: `quick:${rec.id}`,
    provider: input.by || 'oxe-quick',
    role: 'quick',
    task: rec.id,
    branch,
    write_set: Array.isArray(input.write_set) ? input.write_set : [],
  }, { spawn: input.spawn || spawnSync });
  return { resumed: false, ...rec, trailers: trailers(rec), location: locationOf(root, branch), ...(stacking ? { stacked: true, stack: stackOf(root).map((r) => r.id) } : {}) };
}

/**
 * The commits of a quick, found by its trailer in every local and remote branch plus HEAD (OxeSpace 14/11, OXE-149:
 * 4 commits in two branches were counted as 1 from HEAD). Not `--all`: a stash commit is not the quick's.
 */
function commitsOf(root, id, spawn = spawnSync) {
  if (!ID_RE.test(String(id || ''))) return [];
  const r = spawn('git', ['log', '--format=%H%x1f%s', '-E', `--grep=^OXE-Quick: ${id}$`, 'HEAD', '--branches', '--remotes'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return [];
  return String(r.stdout || '').split(/\r?\n/).filter(Boolean).map((l) => { const [sha, subject] = l.split('\x1f'); return { sha, subject }; });
}

/**
 * Closes the open quick: the commits found by its trailer, the verification (command + exit + tail of the output, run
 * by the CLI) and the result. A quick with no commit closes only with `noCommit` (nothing needed to change).
 */
/** Git for Windows' bash, when installed (the usual paths, then PATH); null otherwise. */
function gitBash() {
  const candidates = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  const w = spawnSync('where', ['bash'], { encoding: 'utf8', windowsHide: true });
  const first = w.status === 0 ? String(w.stdout || '').split(/\r?\n/).find((l) => /git/i.test(l) && /bash\.exe$/i.test(l.trim())) : null;
  return first ? first.trim() : null;
}

/**
 * 1.23.1 (oxespace 29/11): `quick done --ci <run-id|#pr|url>` — under a CI-only policy the GitHub Actions result is
 * the verification. `ref`: a run id (digits), a run URL (…/actions/runs/<id>), a PR (`#123`) or a PR URL (…/pull/123).
 */
function parseCiRef(ref) {
  const s = String(ref || '').trim();
  let m = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)/i.exec(s);
  if (m) return { kind: 'run', id: m[2], repo: m[1] };
  m = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(s);
  if (m) return { kind: 'pr', id: m[2], repo: m[1] };
  m = /^#(\d+)$/.exec(s);
  if (m) return { kind: 'pr', id: m[1], repo: null };
  if (/^\d+$/.test(s)) return { kind: 'run', id: s, repo: null };
  return null;
}

const CI_OK = new Set(['success', 'skipped', 'neutral']);

/**
 * Resolves a CI reference with `gh` and judges it against the quick branch's HEAD. Returns the evidence
 * `{ kind: 'ci', run, url, head, ok: true, jobs }` or throws with the reason (red jobs, still pending, head mismatch).
 * `ghSpawn` is injectable (tests use a fake gh); git runs through `spawn`.
 */
function ciEvidence(root, ref, opts = {}) {
  const parsed = parseCiRef(ref);
  if (!parsed) throw new Error(`--ci espera o id do run, a URL do run, #<PR> ou a URL do PR: "${ref}"`);
  const spawn = opts.spawn || spawnSync;
  const gh = opts.ghSpawn || spawn;
  const headRes = spawn('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
  const head = headRes && headRes.status === 0 ? String(headRes.stdout || '').trim() : '';
  if (!head) throw new Error('--ci: não deu para ler o HEAD da branch (git rev-parse HEAD)');
  const repoArgs = parsed.repo ? ['--repo', parsed.repo] : [];
  const ghJson = (args) => {
    const r = gh('gh', [...args, ...repoArgs], { cwd: root, encoding: 'utf8', windowsHide: true });
    if (!r || r.status !== 0) throw new Error(`--ci: gh ${args.slice(0, 2).join(' ')} falhou: ${String((r && (r.stderr || r.stdout)) || 'gh indisponível').trim().split('\n')[0]}`);
    try { return JSON.parse(String(r.stdout || '')); } catch { throw new Error(`--ci: resposta do gh ${args.slice(0, 2).join(' ')} não é JSON`); }
  };
  let checks; let sha; let url; let label;
  if (parsed.kind === 'run') {
    const run = ghJson(['run', 'view', parsed.id, '--json', 'headSha,status,conclusion,jobs,url']);
    sha = String(run.headSha || '');
    url = run.url || String(ref);
    label = `run ${parsed.id}`;
    const jobs = Array.isArray(run.jobs) ? run.jobs : [];
    checks = jobs.map((j) => ({ name: j.name, done: String(j.status || '').toLowerCase() === 'completed', conclusion: String(j.conclusion || '').toLowerCase() }));
    if (String(run.status || '').toLowerCase() !== 'completed' && checks.every((c) => c.done)) checks.push({ name: label, done: false, conclusion: '' });
    if (!checks.length) checks.push({ name: label, done: String(run.status || '').toLowerCase() === 'completed', conclusion: String(run.conclusion || '').toLowerCase() });
  } else {
    const pr = ghJson(['pr', 'view', parsed.id, '--json', 'headRefOid,statusCheckRollup,url']);
    sha = String(pr.headRefOid || '');
    url = pr.url || String(ref);
    label = `PR #${parsed.id}`;
    const rollup = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
    checks = rollup.map((c) => (c && (c.__typename === 'StatusContext' || (c.state && !c.status))
      ? { name: c.context || c.name, done: !['PENDING', 'EXPECTED'].includes(String(c.state || '').toUpperCase()), conclusion: String(c.state || '').toLowerCase() }
      : { name: c.name || c.workflowName, done: String(c.status || '').toUpperCase() === 'COMPLETED', conclusion: String(c.conclusion || '').toLowerCase() }));
    if (!checks.length) throw new Error(`--ci: ${label} não tem nenhum check — não há o que provar`);
  }
  const pending = checks.filter((c) => !c.done);
  if (pending.length) throw new Error(`--ci: ${label} ainda não terminou (${pending.map((c) => c.name).join(', ')}): espere o CI e repita`);
  const red = checks.filter((c) => !CI_OK.has(c.conclusion));
  if (red.length) throw new Error(`--ci: ${label} não está verde: ${red.map((c) => `${c.name} (${c.conclusion || 'sem conclusão'})`).join(', ')}`);
  if (!sha || sha.toLowerCase() !== head.toLowerCase()) throw new Error(`--ci: ${label} rodou em ${sha ? sha.slice(0, 9) : '(sem sha)'}, mas o HEAD da branch é ${head.slice(0, 9)}: faça push e use o CI deste HEAD`);
  return { kind: 'ci', run: parsed.kind === 'pr' ? `#${parsed.id}` : parsed.id, url, head, ok: true, jobs: checks.length };
}

/** One line on how a quick was verified (QUICK.md, the card, the PR body). */
function verifyText(v) {
  if (!v) return null;
  const ci = v.kind === 'ci' ? v : v.ci || null;
  const parts = [];
  if (v.command) parts.push(`\`${v.command}\` → ${v.ok ? 'passou' : `falhou (exit ${v.exit})`}`);
  if (ci) parts.push(`verificado pelo CI: ${ci.url} em ${String(ci.head || '').slice(0, 7)}`);
  return parts.join(' · ');
}

function done(root, input = {}) {
  // 1.23.1: `quick done <KEY|Q-id>` closes one quick of the stack; plain `quick done`, the active one
  let rec = input.id ? read(root, input.id) : null;
  if (!rec && input.ref) {
    rec = ID_RE.test(String(input.ref)) ? read(root, input.ref) : findInStack(root, input.ref);
    if (!rec) { const st = stackOf(root); throw new Error(`${input.ref} não está aberto nesta worktree${st.length ? `: ${stackLabel(st)}` : ''}`); }
  }
  if (!rec && !input.id) rec = current(root);
  if (!rec) throw new Error('nenhum quick aberto (oxe-cc quick <KEY> "<objetivo>")');
  if (rec.status !== 'open') throw new Error(`${rec.id} já está ${rec.status}`);
  // OxeSpace 14/11 (OXE-158): --verify is run by the shell; prose in it ("a -> b") became a redirect and left a stray
  // file. A prose arrow is refused before anything runs.
  if (input.verify && /(^|\s)[-=]>(\s|$)/.test(String(input.verify))) throw new Error(`--verify roda no shell: "${String(input.verify).slice(0, 80)}" parece texto ("->" vira redirecionamento e cria um arquivo). Passe só o comando (ex.: --verify "npx vitest run x.test.ts") e escreva o resto no commit`);
  const spawn = input.spawn || spawnSync;
  const commits = commitsOf(root, rec.id, spawn);
  if (!commits.length && !input.noCommit) throw new Error(`${rec.id}: nenhum commit com "OXE-Quick: ${rec.id}" — commite com o trailer (o hook commit-msg acrescenta) ou feche com --no-commit se nada precisou mudar`);
  // --dry-run: the commits found, the verification it would run; nothing run, nothing written
  // --ci: the CI run (or the PR's checks) on this HEAD is the evidence; read-only, so a dry run resolves it too
  const ci = input.ci ? ciEvidence(root, input.ci, { spawn, ghSpawn: input.ghSpawn }) : null;
  if (input.dryRun) return { ...rec, dry_run: true, commits, closed: null, would_verify: input.verify || null, ...(ci ? { would_ci: ci } : {}) };
  let verify = null;
  if (input.verify) {
    // OxeSpace 15/11: on Windows `shell: true` is cmd.exe — a POSIX-quoted chain ('…' && …) broke (exit 127,
    // "'node: command not found"). With POSIX syntax and Git's bash present, the verify runs in bash.
    const bash = process.platform === 'win32' && /'|\$\(|\$[A-Za-z_{]|\bexport\s/.test(String(input.verify)) ? (input.bashPath !== undefined ? input.bashPath : gitBash()) : null;
    const r = bash
      ? spawn(bash, ['-c', input.verify], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 })
      : spawn(input.verify, { cwd: root, encoding: 'utf8', shell: true, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    const outText = `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n');
    verify = { command: input.verify, exit: r.status, ok: r.status === 0, tail: outText.slice(-12).join('\n'), ...(ci ? { ci } : {}) };
    if (!verify.ok) {
      write(root, { ...rec, verify, last_failed_verify_at: new Date().toISOString() });
      return { ...rec, verify, closed: false, commits };
    }
  } else if (ci) verify = ci;
  const closed = { ...rec, status: 'done', commits, verify, closed_at: new Date().toISOString(), by_close: input.by || null };
  write(root, closed);
  dropFromStack(root, rec.id);
  require('./oxe-agent-coord.cjs').tryAutoLease(root, 'release', { agent_id: `quick:${rec.id}`, task: rec.id }, { spawn });
  const left = stackOf(root);
  const marked = markClosed(root, closed, { ...input, keepState: left.length > 0 });
  if (left.length) marked.stack_left = left.map((r) => ({ id: r.id, key: r.key }));
  return { ...closed, closed: true, ...marked };
}

/**
 * Jornada (item 9): `quick done` fecha também o QUICK.md (status no cabeçalho e na seção) e a fase do STATE.md
 * (`quick_active` → `quick_done`), senão o próximo passo continuava em /oxe-execute. Só toca o QUICK.md deste quick
 * (o cabeçalho `<!-- oxe-quick: <id>`) e só a fase `quick_active`; o resto do STATE fica como está.
 */
function markClosed(root, rec, input = {}) {
  const out = { quick_md_closed: false, state_closed: false };
  const quickFile = rec.quick_md ? path.join(root, rec.quick_md) : input.quickFile || path.join(root, '.oxe', 'QUICK.md');
  try {
    const text = fs.readFileSync(quickFile, 'utf8');
    if (new RegExp(`<!--\\s*oxe-quick:\\s*${rec.id}\\b`).test(text) && !/<!--\s*oxe-quick-status:/.test(text)) {
      const nl = text.includes('\r\n') ? '\r\n' : '\n';
      const verifyLine = rec.verify ? (rec.verify.kind === 'ci' ? verifyText(rec.verify) : `verificação \`${rec.verify.command}\` ${rec.verify.ok ? 'passou' : `falhou (exit ${rec.verify.exit})`}${rec.verify.ci ? ` · ${verifyText(rec.verify.ci)}` : ''}`) : 'sem verificação informada';
      const status = [`<!-- oxe-quick-status: done · ${rec.closed_at} -->`, '', '## Status', '', `Concluído em ${rec.closed_at} · ${rec.commits.length} commit(s) · ${verifyLine}. Próximo: oxe-cc status (com delivery.mode "pr": oxe-cc quick promote --open-pr numa branch, depois CI/merge; local: os commits do quick já são a entrega).`, ''].join(nl);
      fs.writeFileSync(quickFile, `${text.replace(/\s*$/, '')}${nl}${nl}${status}`);
      out.quick_md_closed = true;
    }
  } catch { /* sem QUICK.md: só o registro */ }
  // other quicks of the stack still open: the phase stays quick_active
  if (input.keepState) return out;
  const stateFile = input.stateFile || path.join(root, '.oxe', 'STATE.md');
  try {
    const st = fs.readFileSync(stateFile, 'utf8');
    const re = /(##\s*Fase atual\s*(?:\r?\n)+\s*`)quick_active(`)/i;
    if (re.test(st)) { fs.writeFileSync(stateFile, st.replace(re, '$1quick_done$2')); out.state_closed = true; }
  } catch { /* sem STATE */ }
  return out;
}

/**
 * `quick commit -m "<mensagem>" [<arquivos…> | --all]`: the commit of the open quick, made by the CLI with its
 * trailers, so a hand commit is never the hole in the origin gate. Without files or --all, what is staged.
 */
/**
 * oxespace 29/11 (lane D): open quicks recorded in OTHER checkouts of this repository (the git-common-dir mirror), e.g.
 * a quick opened from the main checkout while the work happens in a lane worktree.
 */
function openElsewhere(root) {
  const here = path.basename(path.resolve(root));
  return list(root).filter((r) => r.status === 'open' && !r.local && r.worktree && r.worktree !== here);
}

function commit(root, input = {}) {
  if (!current(root)) {
    const keys = subjectKeys(input.message);
    const away = openElsewhere(root).filter((r) => !keys.length || (r.key && keys.includes(String(r.key).toUpperCase())));
    const hint = away.length ? ` — ${away.map((r) => `${r.key || r.id} está aberto em outro checkout (${r.worktree}${r.branch ? `, branch ${r.branch}` : ''})`).join('; ')}: feche-o lá (oxe-cc quick cancel --reason "aberto no checkout errado") e abra aqui com oxe-cc quick ${away[0].key || '<KEY>'} "<objetivo>"` : '';
    throw new Error(`nenhum quick aberto nesta worktree (oxe-cc quick <KEY> "<objetivo>")${hint}`);
  }
  const message = String(input.message || '').trim();
  if (message.length < 4) throw new Error('informe a mensagem do commit (-m "<mensagem>")');
  // oxespace-9a 30/11: no git identity here → refuse before staging anything, saying how to set it (never set it)
  if (!input.dryRun) {
    const missing = identityGap(root, { env: input.env });
    if (missing.length) throw new Error(identityMessage(missing));
  }
  // oxespace 29/11 (lane T): `quick OXE-554` was refused (OXE-553 open) and the next `quick commit -m "fix: … (OXE-554)"`
  // went silently under OXE-553's trailers. 1.23.1: the subject's card picks the quick of the stack; two open cards,
  // or a card not open here, are refused (routeMessage)
  const rec = routeMessage(root, message, { otherCard: Boolean(input.otherCard) });
  const spawn = input.spawn || spawnSync;
  const originMod = require('./oxe-origin.cjs');
  const git = (args) => {
    const r = spawn('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${String(r.stderr || r.stdout || '').trim().split('\n')[0]}`);
    return String(r.stdout || '');
  };
  const parsePorcelainLine = (l) => {
    const body = l.slice(3);
    const target = l.startsWith('R') || l.startsWith('C') ? body.split(' -> ').pop() : body;
    return originMod.unquoteGitPath(target);
  };
  if (input.dryRun) {
    // --dry-run: what would be committed and the message with the trailers; nothing staged, nothing committed
    const files = input.all ? git(['status', '--porcelain']).split(/\r?\n/).filter((l) => l.length > 3).map(parsePorcelainLine).filter(Boolean)
      : input.paths && input.paths.length ? input.paths : git(['diff', '--cached', '--name-only']).split(/\r?\n/).map((l) => originMod.unquoteGitPath(l)).filter(Boolean);
    return { id: rec.id, key: rec.key, dry_run: true, files, message: originMod.appendTrailers(message, [...trailers(rec), ...extraTrailers(root)]).trim() };
  }
  const hasExplicitPaths = Boolean(!input.all && input.paths && input.paths.length);
  const normRel = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
  let otherStaged = [];
  if (hasExplicitPaths) {
    const preStaged = git(['diff', '--cached', '--name-only']).split(/\r?\n/).map((l) => normRel(originMod.unquoteGitPath(l))).filter(Boolean);
    const wantedSet = new Set(input.paths.map(normRel));
    otherStaged = preStaged.filter((p) => !wantedSet.has(p));
  }
  if (input.all) git(['add', '-A']);
  else if (hasExplicitPaths) {
    // a path deleted in this commit (OxeSpace 14/11): `git add` refuses it once `git rm` staged the deletion; stage the
    // deletion if it is not staged yet, and nothing if it already is
    const present = input.paths.filter((p) => fs.existsSync(path.join(root, p)));
    const gone = input.paths.filter((p) => !present.includes(p));
    if (present.length) git(['add', '--', ...present]);
    if (gone.length) git(['rm', '-q', '--cached', '--ignore-unmatch', '--', ...gone]);
  }
  const stagedAll = git(['diff', '--cached', '--name-only']).split(/\r?\n/).map((l) => originMod.unquoteGitPath(l)).filter(Boolean);
  const staged = hasExplicitPaths
    ? stagedAll.filter((p) => input.paths.map(normRel).includes(normRel(p)))
    : stagedAll;
  // oxespace 28/11: a merge in progress (MERGE_HEAD) is recorded even with an empty diff — the merge train's own merge
  // of main into a car brings no change when the car already has main, and without it the push is not fast-forward.
  // A merge commit is always whole: git refuses a partial commit (`--only <paths>`) during a merge.
  const merging = spawn('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).status === 0;
  if (!staged.length && !merging) throw new Error('nada para commitar: passe os arquivos, --all, ou faça git add antes');
  const full = originMod.appendTrailers(message, [...trailers(rec), ...extraTrailers(root)]);
  const tmp = path.join(dirOf(root), `.commit-${rec.id}.txt`);
  fs.mkdirSync(dirOf(root), { recursive: true });
  fs.writeFileSync(tmp, full);
  // OXB-C2 #2: when explicit paths are given, commit ONLY those paths (`--only -- <paths>`) so unrelated staged files
  // (e.g. a leftover LF rewrite in index) are never swept into the quick commit.
  const commitArgs = hasExplicitPaths && !merging ? ['commit', '-q', '-F', tmp, '--only', '--', ...input.paths] : ['commit', '-q', '-F', tmp];
  try { git(commitArgs); } finally { try { fs.unlinkSync(tmp); } catch { /* */ } }
  const sha = git(['rev-parse', 'HEAD']).trim();
  return { id: rec.id, key: rec.key, sha, files: staged, message: full.trim(), ...(merging ? { merge: true } : {}), ...(otherStaged.length ? { other_staged: otherStaged } : {}) };
}

/**
 * `quick cancel --reason "…" [--evidence <url|path>]` (G32): closes the open quick as `abandoned`, never "done" —
 * a quick that did not reproduce, or was dropped. The card is commented, never moved forward.
 */
function cancel(root, input = {}) {
  const rec = input.id ? read(root, input.id) : input.ref ? (ID_RE.test(String(input.ref)) ? read(root, input.ref) : findInStack(root, input.ref)) : current(root);
  if (!rec) throw new Error(input.ref ? `${input.ref} não está aberto nesta worktree` : 'nenhum quick aberto (oxe-cc quick status)');
  if (rec.status !== 'open') throw new Error(`${rec.id} já está ${rec.status}`);
  const reason = String(input.reason || '').trim();
  if (reason.length < 8) throw new Error('informe o motivo em uma frase (--reason "…"): fica no registro e no card');
  const closed = { ...rec, status: 'abandoned', commits: commitsOf(root, rec.id, input.spawn || spawnSync), cancel: { reason, evidence: input.evidence ? String(input.evidence) : null, by: input.by || null }, closed_at: new Date().toISOString() };
  if (input.dryRun) return { ...closed, dry_run: true, status: rec.status, would_status: 'abandoned' };
  write(root, closed);
  dropFromStack(root, rec.id);
  require('./oxe-agent-coord.cjs').tryAutoLease(root, 'release', { agent_id: `quick:${rec.id}`, task: rec.id }, { spawn: input.spawn || spawnSync });
  return { ...closed, cancelled: true };
}

function list(root, opts = {}) {
  const localIds = new Set();
  const ids = new Set();
  const take = (dir, targetSet) => { try { for (const f of fs.readdirSync(dir)) { const id = f.replace(/\.json$/, ''); if (ID_RE.test(id)) targetSet.add(id); } } catch { /* */ } };
  take(dirOf(root), localIds);
  for (const id of localIds) ids.add(id);
  const includeAll = opts && opts.local === true ? false : true;
  if (includeAll) {
    const m = mirrorDirOf(root);
    if (m) take(m, ids);
  }
  const open = current(root);
  const openId = open ? open.id : null;
  return [...ids].map((id) => {
    const rec = read(root, id);
    if (!rec) return null;
    return { ...rec, local: localIds.has(id), active: id === openId };
  }).filter(Boolean).sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
}

/** The ALM comment of a quick: the mini-spec at the start, the commits and the verification at the end. */
function cardComment(rec, phase) {
  if (phase === 'cancel') return [`Quick ${rec.id} abandonado (OXE)`, '', `Objetivo: ${rec.objective}`, '', `Motivo: ${rec.cancel.reason}`, ...(rec.cancel.evidence ? ['', `Evidência: ${rec.cancel.evidence}`] : []), '', 'O card não avança por este quick.'].join('\n');
  if (phase === 'start') return [`Quick ${rec.id} (OXE)`, '', `Objetivo: ${rec.objective}`, '', `Commits deste quick levam ${trailers(rec).join(' e ')}.`].join('\n');
  return [`Quick ${rec.id} concluído (OXE)`, '', `Objetivo: ${rec.objective}`, '',
    rec.commits.length ? `Commits (${rec.commits.length}):\n${rec.commits.map((c) => `- ${c.sha.slice(0, 9)} ${c.subject}`).join('\n')}` : 'Sem commit: nada precisou mudar.',
    '', rec.verify ? `Verificação: ${verifyText(rec.verify)}` : 'Verificação: não informada (quick done --verify "<comando>" ou --ci <run|#PR>)'].join('\n');
}

/**
 * The base branch a quick PR targets: `delivery.base` of the config, else the remote's default (`origin/HEAD`), else
 * `main`. Read-only (one git call).
 */
function baseBranchOf(root, cfg = null, spawn = spawnSync) {
  const d = cfg && cfg.delivery && typeof cfg.delivery === 'object' ? cfg.delivery : null;
  if (d && d.base) return String(d.base);
  try {
    const r = spawn('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
    const ref = r && r.status === 0 ? String(r.stdout || '').trim() : '';
    if (ref) return ref.replace(/^origin\//, '');
  } catch { /* no remote */ }
  return 'main';
}

/**
 * Returns the quick relevant to this worktree: either the currently open quick (`.oxe/quick/current.json`)
 * or a locally recorded `done` quick whose commits sit at HEAD (and not yet promoted to a PR).
 */
function activeOnWorktree(root, spawn = spawnSync) {
  const open = current(root);
  if (open) return { state: 'open', quick: open };
  const localDir = dirOf(root);
  if (!fs.existsSync(localDir)) return null;
  let headSha = null;
  let headMsg = '';
  try {
    const r = spawn('git', ['log', '-1', '--format=%H%x1f%B'], { cwd: root, encoding: 'utf8', windowsHide: true });
    if (r.status === 0) {
      const [h, ...rest] = String(r.stdout || '').split('\x1f');
      headSha = (h || '').trim() || null;
      headMsg = rest.join('\x1f');
    }
  } catch { /* ignore */ }
  const branch = currentBranchOf(root, spawn);
  const localRecs = [];
  try {
    for (const f of fs.readdirSync(localDir)) {
      const id = f.replace(/\.json$/, '');
      if (!ID_RE.test(id)) continue;
      const rec = read(root, id);
      if (rec && rec.status === 'done') localRecs.push(rec);
    }
  } catch { /* ignore */ }
  localRecs.sort((a, b) => String(b.closed_at || b.started_at || '').localeCompare(String(a.closed_at || a.started_at || '')));
  for (const rec of localRecs) {
    if (rec.pr) continue;
    const headHasTrailer = headMsg && new RegExp(`^OXE-Quick:\\s*${rec.id}$`, 'm').test(headMsg);
    const headInCommits = headSha && Array.isArray(rec.commits) && rec.commits.some((c) => c && c.sha === headSha);
    const sameBranch = branch && rec.branch && rec.branch === branch;
    if (headHasTrailer || headInCommits || sameBranch) return { state: 'done', quick: rec };
  }
  return null;
}

const PR_TITLE_MAX = 80;

/**
 * Cuts at a word boundary, never inside a bracket pair: an open `(`/`[`/`{` without its closer is dropped with what
 * follows it, then trailing punctuation goes and `…` marks the cut. Text that fits is returned as is.
 */
function shortenTitle(text, max = PR_TITLE_MAX) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  let cut = s.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  if (sp > max / 2) cut = cut.slice(0, sp);
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const stack = [];
  for (let i = 0; i < cut.length; i += 1) {
    const ch = cut[i];
    if (ch === '(' || ch === '[' || ch === '{') stack.push(i);
    else if (pairs[ch] && stack.length && cut[stack[stack.length - 1]] === pairs[ch]) stack.pop();
  }
  if (stack.length) cut = cut.slice(0, stack[0]);
  cut = cut.replace(/[\s,;:.\-–—]+$/, '');
  return `${cut}…`;
}

/**
 * PR title: `--title` wins; then the quick's first commit subject when it already names the key (the repo's own
 * convention, e.g. `fix(e2e): … (OXE-494)`); else `<KEY>: <objective>`. Always <= 80 chars, cut cleanly.
 */
function prTitleOf(rec, commits, explicit) {
  if (explicit && String(explicit).trim()) return String(explicit).trim();
  // commitsOf is `git log` order (newest first): the quick's first commit is the last one
  const first = (commits || []).map((c) => String((c && c.subject) || '').trim()).filter(Boolean).pop();
  if (first && rec.key && first.includes(rec.key)) return shortenTitle(first);
  return shortenTitle(`${rec.key || 'quick'}: ${rec.objective}`);
}

/**
 * 1.23.1 (quick stack): the quicks whose commits sit in `range` (the PR), by their OXE-Quick trailer, in opening order,
 * each with its commits of the range (newest first, like commitsOf). Quicks with no record are skipped.
 */
function quicksInRange(root, range, spawn = spawnSync) {
  const r = spawn('git', ['log', '--format=%H%x1f%s%x1f%B%x1e', range], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (!r || r.status !== 0) return [];
  const byId = new Map();
  const oldest = new Map();
  let i = 0;
  for (const chunk of String(r.stdout || '').split('\x1e')) {
    i += 1;
    const [sha, subject, msg] = chunk.replace(/^\s+/, '').split('\x1f');
    if (!sha || !msg) continue;
    const m = /^OXE-Quick:\s*(Q-\d{8}-[a-z0-9]{4})\s*$/m.exec(msg);
    if (!m) continue;
    if (!byId.has(m[1])) byId.set(m[1], []);
    byId.get(m[1]).push({ sha: sha.trim(), subject });
    oldest.set(m[1], i);
  }
  return [...byId.entries()].map(([id, commits]) => ({ rec: read(root, id), commits })).filter((c) => c.rec)
    .sort((a, b) => String(a.rec.started_at).localeCompare(String(b.rec.started_at)) || oldest.get(b.rec.id) - oldest.get(a.rec.id));
}

/**
 * OXB-C20 #7: `oxe-cc quick promote [--id <Q-...>] [--open-pr] [--base main] [--draft] [--dry-run] [--force]`:
 * checks commit origin, pushes the current branch and opens a PR with `Fecha <KEY>` + quick verification summary.
 */
function promote(root, input = {}) {
  const spawn = input.spawn || spawnSync;
  let rec = input.id ? read(root, input.id) : null;
  if (!rec) {
    const act = activeOnWorktree(root, spawn);
    rec = act ? act.quick : null;
  }
  if (!rec) {
    const localDir = dirOf(root);
    const localIds = fs.existsSync(localDir)
      ? fs.readdirSync(localDir).map((f) => f.replace(/\.json$/, '')).filter((id) => ID_RE.test(id))
      : [];
    const localRecs = localIds.map((id) => read(root, id)).filter((r) => r && (r.status === 'done' || r.status === 'open'))
      .sort((a, b) => String(b.closed_at || b.started_at || '').localeCompare(String(a.closed_at || a.started_at || '')));
    rec = localRecs[0] || null;
  }
  if (!rec) throw new Error('nenhum quick local encontrado para promover (abra com oxe-cc quick <KEY> "<objetivo>" ou informe --id Q-...)');
  const branch = currentBranchOf(root, spawn);
  const base = String(input.base || baseBranchOf(root, input.config || null, spawn));
  if (branch && branch === base && input.openPr && !input.dryRun) {
    throw new Error(`você está na branch base (${base}): crie uma branch para o quick antes de abrir o PR`);
  }
  const commits = Array.isArray(rec.commits) && rec.commits.length ? rec.commits : commitsOf(root, rec.id, spawn);
  // OXB-C31-5 (152perf, OXE-386 #1059): the origin check ran against the LOCAL main, 4245 commits behind in the
  // program worktrees, and refused 84 commits the PR never carried. Like runtime promote (OXB-157): the range starts
  // at <remote>/<base> when it exists; the PR still targets <base>.
  const warnings = [];
  const notes = [];
  let rangeBase = base;
  if (!/^[0-9a-f]{7,40}$/i.test(base) && !base.includes('/')) {
    const git = (args) => spawn('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }) || {};
    const remotes = String((git(['remote']).stdout) || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (remotes.includes('origin')) {
      if (input.fetch !== false) git(['fetch', '-q', 'origin', base]);
      const remoteRef = `origin/${base}`;
      const has = git(['rev-parse', '--verify', '-q', `${remoteRef}^{commit}`]);
      if (has.status === 0 && String(has.stdout || '').trim()) {
        rangeBase = remoteRef;
        const behind = Number(String((git(['rev-list', '--count', `refs/heads/${base}..${remoteRef}`]).stdout) || '').trim()) || 0;
        // oxespace 29/11: informational only — the range already uses the remote ref, nothing is wrong
        if (behind > 0) notes.push(`main local ${behind} commit(s) atrás de ${remoteRef}; o check-origin já usa ${remoteRef}..HEAD`);
      }
    }
  }
  let origin = null;
  try {
    const originLib = require('./oxe-origin.cjs');
    // oxe-origin.check reads `target` (a range or #PR); the spawn only when injected — a mocked spawn turns off the
    // lookup of the records mirrored for the sibling worktrees (the same rule as ship check-origin)
    origin = originLib.check(root, { target: `${rangeBase}..HEAD`, ...(input.spawn ? { spawn: input.spawn } : {}) });
  } catch (err) {
    origin = { ok: true, skipped: true, reason: err.message };
  }
  // `--partial` alone: every card is partial; `--partial KEY1,KEY2`: only those (1.23.1, per card)
  const partialKeys = Array.isArray(input.partial) ? input.partial.map((k) => String(k).toUpperCase())
    : typeof input.partial === 'string' ? input.partial.split(',').map((k) => k.trim().toUpperCase()).filter(Boolean) : null;
  const isPartial = (key) => (partialKeys ? partialKeys.includes(String(key).toUpperCase()) : Boolean(input.partial));
  const closeLine = (key) => `${isPartial(key) ? 'Parte de' : 'Fecha'} ${key}`;
  // 1.23.1 (quick stack): the quicks whose commits are in the PR range; two or more make a multi-card PR
  const cards = input.id ? [] : quicksInRange(root, `${rangeBase}..HEAD`, spawn);
  const multi = cards.length > 1;
  let title;
  let bodyLines;
  if (!multi) {
    title = prTitleOf(rec, commits, input.title);
    bodyLines = [
      // oxespace 29/11 (lane O): a partial delivery keeps the card open — "Parte de <KEY>" is what alm pr-merged reads as
      // partial (it only comments the PR link, even with the OXE-Card trailer), instead of "Fecha <KEY>"
      ...(rec.key ? [closeLine(rec.key), ''] : []),
      '## Objetivo',
      '',
      rec.objective,
      '',
      '## Rastreabilidade OXE',
      '',
      `- \`OXE-Quick: ${rec.id}\``,
      ...(rec.key ? [`- \`OXE-Card: ${rec.key}\``] : []),
      ...(rec.verify ? [`- Verificação: ${verifyText(rec.verify)}`] : []),
      ...(commits.length ? ['', '## Commits', '', ...commits.map((c) => `- \`${String(c.sha).slice(0, 9)}\` ${c.subject}`)] : []),
    ];
  } else {
    rec = cards[0].rec;
    const keyed = cards.filter((c) => c.rec.key);
    title = input.title && String(input.title).trim() ? String(input.title).trim()
      : shortenTitle(`${keyed.map((c) => c.rec.key).join(', ') || 'quick'}: ${rec.objective}`);
    bodyLines = [
      // one line per card: alm pr-merged closes the "Fecha" ones and only comments the "Parte de" ones
      ...(keyed.length ? [...keyed.map((c) => closeLine(c.rec.key)), ''] : []),
      '## Objetivo',
      '',
      ...cards.map((c) => `- ${c.rec.key ? `${c.rec.key}: ` : ''}${c.rec.objective}`),
      '',
      '## Rastreabilidade OXE',
      '',
      ...cards.map((c) => `- \`OXE-Quick: ${c.rec.id}\`${c.rec.key ? ` · \`OXE-Card: ${c.rec.key}\`` : ''}${c.rec.verify ? ` · Verificação: ${verifyText(c.rec.verify)}` : ''}`),
      '',
      '## Commits',
      ...cards.flatMap((c) => ['', `### ${c.rec.key || c.rec.id}`, '', ...c.commits.map((x) => `- \`${String(x.sha).slice(0, 9)}\` ${x.subject}`)]),
    ];
  }
  // oxespace 29/11: `--body-file` (evidence, run ids, merge notes) goes under the generated part, which stays whole
  if (input.bodyExtra && String(input.bodyExtra).trim()) {
    // oxespace 30/11 (OXE-585): a body file that already says "Fecha OXE-585" got a second "Fecha" from the generated
    // part; a Fecha/Parte de/Refs line for a key the body file names is dropped from the generated part
    const extra = String(input.bodyExtra).trim();
    const LINK_RE = /^\s*[-*]?\s*(Fecha|Fixes|Closes|Parte de|Refs?)\s+([A-Z][A-Z0-9]+-\d+)\b/i;
    const named = new Set(extra.split('\n').map((l) => LINK_RE.exec(l)).filter(Boolean).map((m) => m[2].toUpperCase()));
    for (let i = bodyLines.length - 1; i >= 0; i--) { const m = LINK_RE.exec(String(bodyLines[i])); if (m && named.has(m[2].toUpperCase())) bodyLines.splice(i, 1); }
    bodyLines.push('', extra);
  }
  const body = bodyLines.join('\n');
  const multiOut = multi ? { cards: cards.map((c) => ({ id: c.rec.id, key: c.rec.key, status: c.rec.status, commits: c.commits.length, partial: c.rec.key ? isPartial(c.rec.key) : false })) } : {};
  const allCommits = multi ? cards.reduce((n, c) => n + c.commits.length, 0) : commits.length;
  if (input.dryRun || !input.openPr) {
    return {
      promoted: false,
      dry_run: Boolean(input.dryRun),
      planned: true,
      id: rec.id,
      key: rec.key,
      branch,
      base,
      title,
      body,
      commits: allCommits,
      ...multiOut,
      origin,
      range_base: rangeBase,
      warnings,
      notes,
    };
  }
  if (origin && origin.ok === false && !input.force) {
    throw new Error(`ship check-origin reprovou ${(origin.violations || []).length} commit(s) sem origem na branch (${(origin.violations || []).slice(0, 3).map((v) => String(v.sha || '').slice(0, 9)).filter(Boolean).join(', ') || rangeBase + '..HEAD'}; intervalo ${rangeBase}..HEAD) — corrija ou use --force`);
  }
  const pushRes = spawn('git', ['push', '-u', 'origin', branch || 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (pushRes.status !== 0) {
    throw new Error(`git push falhou: ${(pushRes.stderr || pushRes.stdout || '').trim()}`);
  }
  const ghArgs = ['pr', 'create', '--base', base, '--title', title, '--body', body, ...(input.draft ? ['--draft'] : [])];
  const prRes = spawn('gh', ghArgs, { cwd: root, encoding: 'utf8', windowsHide: true });
  if (prRes.status !== 0) {
    throw new Error(`gh pr create falhou: ${(prRes.stderr || prRes.stdout || '').trim()}`);
  }
  const prUrl = String(prRes.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  const promotedAt = new Date().toISOString();
  for (const r of multi ? cards.map((c) => read(root, c.rec.id) || c.rec) : [rec]) write(root, { ...r, pr: prUrl || null, promoted_at: promotedAt });
  return {
    promoted: true,
    id: rec.id,
    key: rec.key,
    branch,
    base,
    title,
    body,
    pr: prUrl || null,
    commits: allCommits,
    ...multiOut,
    origin,
    range_base: rangeBase,
    warnings,
  };
}

module.exports = { start, done, commit, identityGap, identityWarning, cancel, promote, switchTo, stackOf, findInStack, routeMessage, subjectKeys, ciEvidence, parseCiRef, verifyText, quicksInRange, shortenTitle, prTitleOf, current, activeOnWorktree, baseBranchOf, currentBranchOf, list, read, exists, mirrorDirOf, trailers, commitsOf, quickMd, cardComment, newId, ID_RE };
