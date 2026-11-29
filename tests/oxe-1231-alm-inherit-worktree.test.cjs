'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const op = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-operational.cjs'));

// oxespace-00, 28/11 (lane I): `alm comment OXE-513` in a lane worktree without the "alm" block failed with
// "ALM não configurado", while `quick` in the same worktree inherited the block from the main worktree.
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const git = (dir, ...args) => { const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const env = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't' };
const ALM = { provider: 'jira', dry_run: false, jira: { site: 'https://example.atlassian.net', project: 'OXE' } };

function mainWithLane() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-inherit-'));
  dirs.push(base);
  const main = path.join(base, 'main');
  fs.mkdirSync(path.join(main, '.oxe'), { recursive: true });
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.name', 'Dev');
  git(main, 'config', 'user.email', 'dev@example.com');
  git(main, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(main, '.gitignore'), '.oxe/\n');
  fs.writeFileSync(path.join(main, 'README.md'), '# app\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'base');
  fs.writeFileSync(path.join(main, '.oxe', 'config.json'), JSON.stringify({ alm: ALM }));
  const lane = path.join(base, 'lane-i');
  git(main, 'worktree', 'add', '-q', '-b', 'lane-i', lane);
  fs.mkdirSync(path.join(lane, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(lane, '.oxe', 'config.json'), JSON.stringify({ profile: 'lean' }));
  return { main, lane };
}

describe('alm — herda o bloco "alm" da worktree principal, como o quick', () => {
  it('alm comment numa worktree sem o bloco comenta pelo ALM da principal', async () => {
    const { lane } = mainWithLane();
    const calls = [];
    const http = async (method, url, headers, body) => { calls.push({ method, url, body }); return { status: 201, json: {} }; };
    const r = await op.runtimeAlm(lane, null, { action: 'comment', ref: 'OXE-513', text: 'visto na trilha ↑ →', apply: true, http, env, sleep: async () => {} });
    assert.equal(r.commented, true);
    const post = calls.find((c) => c.method === 'POST');
    assert.match(post.url, /\/issue\/OXE-513\/comment$/);
    assert.match(JSON.stringify(post.body), /visto na trilha ↑ →/);
  });

  it('alm status mostra de onde o ALM veio', async () => {
    const { main, lane } = mainWithLane();
    const st = await op.runtimeAlm(lane, null, { action: 'status', env });
    assert.equal(st.configured, true);
    assert.equal(path.resolve(st.alm_from), path.resolve(main));
    assert.equal(st.alm_from_kind, 'main');
  });

  it('--alm-dir aponta a pasta explicitamente; um bloco "alm" local prevalece', async () => {
    const { main, lane } = mainWithLane();
    const st = await op.runtimeAlm(lane, null, { action: 'status', env, almDir: main });
    assert.equal(st.alm_from_kind, 'explicit');
    fs.writeFileSync(path.join(lane, '.oxe', 'config.json'), JSON.stringify({ alm: { provider: 'none' } }));
    const local = await op.runtimeAlm(lane, null, { action: 'status', env });
    assert.equal(local.configured, false);
    assert.equal(local.alm_from, undefined);
  });
});
