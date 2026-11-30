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

// oxespace-00, 29/11 (lane L): `alm comment --text-file <md>` posted the Markdown raw (backticks literal in Jira).
describe('alm comment — Markdown vira ADF', () => {
  it('**negrito**, `código`, listas e blocos ``` chegam como marcas e nós ADF', async () => {
    const { lane } = mainWithLane();
    const calls = [];
    const http = async (method, url, headers, body) => { calls.push({ method, url, body }); return { status: 201, json: {} }; };
    const md = ['Causa: **regex** em `oxe-quick.cjs:317`', '', '- item um', '- item dois', '', '```js', 'const a = 1;', '```'].join('\n');
    await op.runtimeAlm(lane, null, { action: 'comment', ref: 'OXE-513', text: md, apply: true, http, env, sleep: async () => {} });
    const doc = calls.find((c) => c.method === 'POST').body.body;
    const p = doc.content[0].content;
    assert.ok(p.some((n) => n.text === 'regex' && n.marks[0].type === 'strong'));
    assert.ok(p.some((n) => n.text === 'oxe-quick.cjs:317' && n.marks[0].type === 'code'));
    assert.ok(!JSON.stringify(doc).includes('`'), 'sem crase literal');
    assert.equal(doc.content[1].type, 'bulletList');
    assert.deepEqual(doc.content[2], { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'const a = 1;' }] });
  });
});

// oxespace-00, 29/11 (lane A): the result line was followed by the whole comment text, so the lane missed the OK,
// reran `alm comment` and posted a duplicate on OXE-572.
describe('alm comment — resultado na última linha e sem duplicata', () => {
  it('o mesmo texto no mesmo card não é postado de novo; --force posta; outro texto posta', async () => {
    const { lane } = mainWithLane();
    const posts = [];
    const http = async (method, url, headers, body) => { if (method === 'POST') posts.push(url); return { status: 201, json: {} }; };
    const base = { action: 'comment', ref: 'OXE-572', apply: true, http, env, sleep: async () => {} };
    const a = await op.runtimeAlm(lane, null, { ...base, text: 'relatório longo\nlinha 2' });
    assert.equal(a.commented, true);
    const b = await op.runtimeAlm(lane, null, { ...base, text: 'relatório longo\nlinha 2' });
    assert.equal(b.duplicate, true);
    assert.equal(posts.length, 1);
    await op.runtimeAlm(lane, null, { ...base, text: 'relatório longo\nlinha 2', force: true });
    await op.runtimeAlm(lane, null, { ...base, text: 'outro texto' });
    assert.equal(posts.length, 3);
  });

  it('pela CLI, com texto de várias linhas, a última linha é o resultado', () => {
    const { lane } = mainWithLane();
    const CLI = path.join(__dirname, '..', 'bin', 'oxe-cc.js');
    const pre = path.join(os.tmpdir(), `oxe-1231-fetch-${process.pid}.cjs`);
    fs.writeFileSync(pre, "globalThis.fetch = async () => ({ status: 201, headers: { get: () => null }, text: async () => '{}', json: async () => ({}) });\n");
    dirs.push(pre);
    const r = spawnSync(process.execPath, ['-r', pre, CLI, 'alm', 'comment', 'OXE-572', '--text', 'primeira linha do relatório\nsegunda\nterceira', '--apply'], { cwd: lane, encoding: 'utf8', env: { ...process.env, ...env, OXE_PLAIN: '1', OXE_ALM_USER_ENV: '0' } });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const last = r.stdout.trim().split(/\r?\n/).at(-1);
    assert.match(last, /OXE-572: comentado · primeira linha do relatório$/);
  });
});
