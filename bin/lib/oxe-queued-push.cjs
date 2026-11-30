'use strict';

/**
 * 1.23.2 — oxespace 30/11 (item 4a): a push to a branch whose PR is already in the merge train's queue invalidates
 * the pr:ready marker (it is per head sha). The `runtime pre-push` hook lives in the shared `.git/hooks`, so it runs
 * in every worktree: it asks gh, once, for the PR of the pushed branch and refuses when the queue label is on it.
 *   - OXE_ALLOW_QUEUED_PUSH=1 + OXE_QUEUED_PUSH_REASON="…" (non-empty) lets it through and appends the reason to
 *     `<git common dir>/oxe/queued-pushes.ndjson`; `ship requeue <pr>` reads it to re-mark pr:ready on the new head.
 *   - no gh, offline, timeout, not authenticated, no PR: the push goes (a network problem never blocks a push).
 * `spawn` (gh) and `gitSpawn` are injectable.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const GH_TIMEOUT_MS = 8000;
const LOG_NAME = 'queued-pushes.ndjson';

/** The branches being pushed (refs/heads/* on the remote side), from the hook's stdin; deletions skipped. */
function pushedBranches(stdinText) {
  const out = [];
  for (const line of String(stdinText || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [, localSha, remoteRef, remoteSha] = parts;
    if (!localSha || /^0+$/.test(localSha)) continue;
    const m = /^refs\/heads\/(.+)$/.exec(remoteRef || '');
    if (!m) continue;
    out.push({ branch: m[1], local_sha: localSha, remote_sha: /^0+$/.test(remoteSha || '') ? null : remoteSha });
  }
  return out;
}

function logFile(root, options = {}) {
  let repo = null;
  try { repo = require('./oxe-known-failures.cjs').repoDir(root, options.gitSpawn || spawnSync); } catch { repo = null; }
  return repo ? path.join(repo, LOG_NAME) : null;
}

/** The recorded authorized pushes (newest last); `pr` filters by number. */
function readLog(root, options = {}) {
  const file = options.file || logFile(root, options);
  if (!file) return [];
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const rows = [];
  for (const l of text.split(/\r?\n/)) {
    if (!l.trim()) continue;
    try { rows.push(JSON.parse(l)); } catch { /* a torn line is skipped */ }
  }
  return options.pr ? rows.filter((r) => Number(r.pr) === Number(options.pr)) : rows;
}

function appendLog(root, row, options = {}) {
  const file = options.file || logFile(root, options);
  if (!file) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  return file;
}

/** One gh call: the PR whose head is `branch`. Null on any failure (no gh, offline, no PR, unreadable). */
function prOfBranch(root, branch, spawn) {
  // oxespace 30/11: a hook has no TTY; GH_PROMPT_DISABLED keeps gh from ever waiting on a prompt
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
  let r;
  try {
    r = spawn('gh', ['pr', 'view', branch, '--json', 'number,labels,state'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: GH_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], env });
  } catch { return null; }
  if (!r || r.error || r.status !== 0) return null;
  try {
    const doc = JSON.parse(String(r.stdout || ''));
    return doc && doc.number ? doc : null;
  } catch { return null; }
}

/**
 * The check. `{ ok, checked: [...], blocked?, allowed_by_override?, message }`. `env` defaults to process.env;
 * `config` to the project's merged config (the queue label is the train's).
 */
function checkQueuedPush(root, stdinText, options = {}) {
  const spawn = options.spawn || spawnSync;
  const env = options.env || process.env;
  const q = require('./oxe-ship-queue.cjs');
  const branches = pushedBranches(stdinText);
  const out = { ok: true, checked: [], message: null };
  if (!branches.length) return out;
  let tc;
  try { tc = q.trainConfig(options.config || q.readConfig(root)); } catch { return out; }
  const label = tc.queue_label;
  // one gh call per pushed branch (one in the usual push)
  for (const b of branches) {
    const pr = prOfBranch(root, b.branch, spawn);
    if (!pr) { out.checked.push({ ...b, pr: null }); continue; }
    const labels = (pr.labels || []).map((l) => String((l && l.name) || l));
    const open = String(pr.state || '').toUpperCase() === 'OPEN';
    const queued = open && labels.includes(label);
    out.checked.push({ ...b, pr: pr.number, queued });
    if (!queued) continue;
    const allow = String(env.OXE_ALLOW_QUEUED_PUSH || '').trim() === '1';
    const reason = String(env.OXE_QUEUED_PUSH_REASON || '').trim();
    if (allow && reason) {
      const row = { at: new Date().toISOString(), pr: pr.number, branch: b.branch, sha: b.local_sha, previous_sha: b.remote_sha, label, reason };
      let file = null;
      try { file = appendLog(root, row, options); } catch { file = null; }
      out.allowed_by_override = [...(out.allowed_by_override || []), { ...row, file }];
      continue;
    }
    out.ok = false;
    out.blocked = { pr: pr.number, branch: b.branch, label };
    out.message = allow
      ? `PR #${pr.number} está na fila do trem (${label}): OXE_ALLOW_QUEUED_PUSH=1 exige um motivo — rode com OXE_QUEUED_PUSH_REASON="…" (não vazio)`
      : `PR #${pr.number} está na fila do trem (${label}): um push agora invalida o pr:ready. Tire da fila antes, ou rode com OXE_ALLOW_QUEUED_PUSH=1 OXE_QUEUED_PUSH_REASON="…"`;
    return out;
  }
  return out;
}

module.exports = { checkQueuedPush, pushedBranches, prOfBranch, readLog, appendLog, logFile, GH_TIMEOUT_MS, LOG_NAME };
