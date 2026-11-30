'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const quick = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-quick.cjs'));
const CLI = path.join(__dirname, '..', 'bin', 'oxe-cc.js');

// oxespace-9a 30/11: on a fresh clone with no user.name/user.email anywhere, `quick commit -m "..." --all --plain`
// printed only "FAIL git commit: Author identity unknown". Now quick commit refuses before staging, saying how to set
// the identity (never setting it), and quick <KEY> / quick open warn. The machine's own identity must not leak in:
// HOME/USERPROFILE point at an empty dir, GIT_CONFIG_GLOBAL at an empty file, GIT_CONFIG_NOSYSTEM=1.

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };

const MSG = 'sem identidade git neste repositório (falta user.name/user.email): rode git config user.name "<nome>" e git config user.email "<email>" (só aqui) ou com --global (todos os repositórios); depois repita o quick commit';

function bareEnv(extra = {}) {
  const home = tmp('oxe-1232-id-home-');
  const globalCfg = path.join(home, 'empty.gitconfig');
  fs.writeFileSync(globalCfg, '');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)|EMAIL|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE)$/i.test(k)) delete env[k];
  return { ...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: globalCfg, GIT_CONFIG_NOSYSTEM: '1', NO_COLOR: '1', OXE_NO_PROMPT: '1', ...extra };
}

function repo(env, identity = null) {
  const dir = tmp('oxe-1232-id-');
  const git = (...args) => { const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, env }); if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main');
  git('config', 'commit.gpgsign', 'false');
  if (identity) { git('config', 'user.name', identity.name); git('config', 'user.email', identity.email); }
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), '{}');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.oxe/\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# app\n');
  // the clone's history: one commit by someone else, through -c (nothing persisted in any config)
  git('add', '-A');
  git('-c', 'user.name=Upstream', '-c', 'user.email=up@example.com', 'commit', '-q', '-m', 'base');
  return { dir, git };
}

const cli = (dir, env, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', windowsHide: true, env, timeout: 60_000 });

describe('1.23.2 quick — git identity', () => {
  it('identityGap: nothing anywhere → both keys; repo-local, global config or the env vars count', () => {
    const env = bareEnv();
    const { dir, git } = repo(env);
    assert.deepEqual(quick.identityGap(dir, { env }), ['user.name', 'user.email']);
    assert.equal(quick.identityWarning(dir, { env }), MSG);
    git('config', 'user.name', 'Dev');
    assert.deepEqual(quick.identityGap(dir, { env }), ['user.email']);
    assert.match(quick.identityWarning(dir, { env }), /^sem identidade git neste repositório \(falta user\.email\): /);
    git('config', 'user.email', 'dev@example.com');
    assert.deepEqual(quick.identityGap(dir, { env }), []);
    assert.equal(quick.identityWarning(dir, { env }), null);

    // global (the GIT_CONFIG_GLOBAL file) counts
    const env2 = bareEnv();
    fs.writeFileSync(env2.GIT_CONFIG_GLOBAL, '[user]\n\tname = G\n\temail = g@example.com\n');
    assert.deepEqual(quick.identityGap(repo(env2).dir, { env: env2 }), []);

    // env vars: author AND committer are both needed, as git needs both
    const env3 = bareEnv({ GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com' });
    const r3 = repo(env3).dir;
    assert.deepEqual(quick.identityGap(r3, { env: env3 }), ['user.name', 'user.email']);
    const env4 = { ...env3, GIT_COMMITTER_NAME: 'C', GIT_COMMITTER_EMAIL: 'c@example.com' };
    assert.deepEqual(quick.identityGap(r3, { env: env4 }), []);
  });

  it('quick commit with no identity: refused with the how-to line, nothing staged, nothing committed, identity never set', () => {
    const env = bareEnv();
    const { dir, git } = repo(env);
    const open = cli(dir, env, 'quick', 'OXE-1', 'primeiro quick num clone novo', '--plain');
    assert.equal(open.status, 0, open.stderr + open.stdout);
    // opening does not commit: it opens, and says the commit will fail
    assert.match(open.stdout, /aberto: Q-/);
    assert.ok(open.stdout.includes(MSG), open.stdout);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    const c = cli(dir, env, 'quick', 'commit', '-m', 'feat: primeiro (OXE-1)', '--all', '--plain');
    assert.notEqual(c.status, 0);
    const out = c.stdout + c.stderr;
    assert.ok(out.includes(MSG), out);
    assert.ok(!/Author identity unknown/.test(out), out);
    assert.equal(git('diff', '--cached', '--name-only'), '', 'refused before staging');
    assert.equal(git('rev-list', '--count', 'HEAD'), '1', 'no commit');
    assert.equal(spawnSync('git', ['config', '--get', 'user.name'], { cwd: dir, env }).status, 1, 'user.name never set');
    assert.equal(spawnSync('git', ['config', '--get', 'user.email'], { cwd: dir, env }).status, 1, 'user.email never set');
    assert.equal(fs.readFileSync(env.GIT_CONFIG_GLOBAL, 'utf8'), '', 'global never written');

    // once the person sets it here, the same command goes through
    git('config', 'user.name', 'Dev');
    git('config', 'user.email', 'dev@example.com');
    const ok = cli(dir, env, 'quick', 'commit', '-m', 'feat: primeiro (OXE-1)', '--all', '--plain');
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(git('log', '-1', '--format=%an <%ae>%n%B'), /^Dev <dev@example\.com>[\s\S]*OXE-Quick: Q-/);
  });

  it('quick open (stack) warns too; with an identity, quick <KEY> prints no warning', () => {
    const env = bareEnv();
    const { dir } = repo(env);
    assert.equal(cli(dir, env, 'quick', 'OXE-2', 'primeiro card do stack', '--plain').status, 0);
    const st = cli(dir, env, 'quick', 'open', 'OXE-3', 'segundo card do stack', '--plain');
    assert.equal(st.status, 0, st.stderr + st.stdout);
    assert.ok(st.stdout.includes(MSG), st.stdout);
    const js = JSON.parse(cli(dir, env, 'quick', 'OXE-3', '--json').stdout);
    assert.equal(js.identity_warning, MSG);

    const env2 = bareEnv();
    const ok = repo(env2, { name: 'Dev', email: 'dev@example.com' });
    const r = cli(ok.dir, env2, 'quick', 'OXE-4', 'quick com identidade local', '--plain');
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(!r.stdout.includes('sem identidade git'), r.stdout);
  });

  it('--dry-run of quick commit does not need the identity (nothing is committed)', () => {
    const env = bareEnv();
    const { dir } = repo(env);
    quick.start(dir, { key: 'OXE-5', objective: 'ensaio sem identidade git', env });
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    const out = quick.commit(dir, { message: 'feat: ensaio (OXE-5)', all: true, dryRun: true, env });
    assert.equal(out.dry_run, true);
    assert.throws(() => quick.commit(dir, { message: 'feat: real (OXE-5)', all: true, env }), (e) => e.message === MSG);
  });
});
