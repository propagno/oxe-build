'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const quick = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-quick.cjs'));

// oxespace-00, 28/11: the merge train pushed its own "Merge branch 'main' into <car>" onto a car that already had main.
// Merging it locally brings no file change, and `quick commit` refused it ("nada para commitar"), so the push was not
// fast-forward and force-push is not allowed. With MERGE_HEAD set the merge commit itself is the change.
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const git = (dir, ...args) => { const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-merge-'));
  dirs.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Dev');
  git(dir, 'config', 'user.email', 'dev@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(dir, '.oxe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), '{}');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.oxe/\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# app\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

/** car has main merged; the train's merge of main into the car (same tree) comes from origin */
function emptyMergeInProgress(dir) {
  git(dir, 'switch', '-q', '-c', 'car');
  fs.writeFileSync(path.join(dir, 'car.txt'), 'car\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'car work');
  git(dir, 'switch', '-q', 'main');
  fs.writeFileSync(path.join(dir, 'main.txt'), 'main\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'main moves');
  // the train's commit: main merged into the car
  git(dir, 'switch', '-q', '-c', 'train', 'car');
  git(dir, 'merge', '-q', '--no-edit', 'main');
  // the local car merges main too (its own merge, same content)
  git(dir, 'switch', '-q', 'car');
  git(dir, 'merge', '-q', '--no-edit', 'main');
  // now bring the train's merge: a content-free merge left in progress
  git(dir, 'merge', '--no-ff', '--no-commit', 'train');
  assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: dir }).status, 0);
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '');
}

describe('quick commit — merge em andamento', () => {
  it('grava o merge sem mudança de arquivo, com dois pais e os trailers do quick', () => {
    const dir = repo();
    emptyMergeInProgress(dir);
    const rec = quick.start(dir, { key: 'OXE-500', objective: 'trazer o merge do trem para o carro' });
    const r = quick.commit(dir, { message: "Merge branch 'train' into car", all: true });
    assert.equal(r.merge, true);
    assert.deepEqual(r.files, []);
    assert.equal(git(dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3, 'merge commit com dois pais');
    assert.match(git(dir, 'log', '-1', '--format=%B'), new RegExp(`OXE-Quick: ${rec.id}`));
    assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: dir }).status, 1, 'merge concluído');
    assert.equal(git(dir, 'merge-base', '--is-ancestor', 'train', 'HEAD'), '', 'o push do carro passa a ser fast-forward sobre o trem');
  });

  it('com caminhos explícitos, o merge é gravado inteiro (git recusa commit parcial durante merge)', () => {
    const dir = repo();
    emptyMergeInProgress(dir);
    quick.start(dir, { key: 'OXE-501', objective: 'trazer o merge do trem para o carro' });
    const r = quick.commit(dir, { message: "Merge branch 'train' into car", paths: ['car.txt'] });
    assert.equal(r.merge, true);
    assert.equal(git(dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3);
  });

  it('sem merge em andamento, diff vazio continua recusado', () => {
    const dir = repo();
    quick.start(dir, { key: 'OXE-502', objective: 'nada para gravar neste quick' });
    assert.throws(() => quick.commit(dir, { message: 'vazio', all: true }), /nada para commitar/);
  });
});

// oxespace-00, 29/11 (lane L): every lane appended evidence with `gh pr edit --body-file` after the promote.
describe('quick promote — --body-file e --title no ensaio', () => {
  it('o texto extra vai depois das seções geradas, que ficam inteiras; o ensaio mostra o --title', () => {
    const dir = repo();
    git(dir, 'switch', '-q', '-c', 'feat');
    quick.start(dir, { key: 'OXE-503', objective: 'anexar a evidência ao PR do quick' });
    fs.writeFileSync(path.join(dir, 'x.txt'), 'x\n');
    quick.commit(dir, { message: 'fix: primeiro commit (OXE-503)', all: true });
    const out = quick.promote(dir, { dryRun: true, openPr: true, base: 'main', title: 'Título manual (OXE-503)', bodyExtra: '## Evidência\n\n- run 123 verde', fetch: false });
    assert.equal(out.title, 'Título manual (OXE-503)');
    const i = (s) => out.body.indexOf(s);
    assert.ok(i('Fecha OXE-503') === 0 && i('## Objetivo') > 0 && i('## Rastreabilidade OXE') > 0 && i('## Commits') > 0, out.body);
    assert.ok(i('## Evidência') > i('## Commits'), 'texto extra depois das seções geradas');
    assert.ok(out.body.endsWith('- run 123 verde'));
  });
});

// oxespace-00, 29/11 (lane T): with OXE-553 open, `quick commit -m "fix: … (OXE-554)"` went out with OXE-553's trailers.
describe('quick commit — a mensagem de outro card é recusada', () => {
  it('assunto que cita outro card e não o do quick aberto: recusa com o caminho; o do próprio card, ou --other-card, passa', () => {
    const dir = repo();
    quick.start(dir, { key: 'OXE-553', objective: 'estabilizar o CI da trilha T' });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    assert.throws(() => quick.commit(dir, { message: 'fix(ci): outra coisa (OXE-554)', all: true }), /cita OXE-554, mas o quick aberto é .*OXE-553[\s\S]*quick done[\s\S]*worktree por card/);
    assert.equal(git(dir, 'log', '--oneline').split('\n').length, 1, 'nada commitado');
    const ok = quick.commit(dir, { message: 'fix(ci): estabiliza (OXE-553)', all: true });
    assert.match(ok.message, /OXE-Card: OXE-553/);
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    assert.ok(quick.commit(dir, { message: 'fix(ci): relacionado ao OXE-554', all: true, otherCard: true }).sha);
    fs.writeFileSync(path.join(dir, 'c.txt'), 'c\n');
    assert.ok(quick.commit(dir, { message: 'chore: sem chave no assunto', all: true }).sha);
  });
});

// oxespace-00, 29/11 (lane O): partial deliveries swapped "Fecha" for "Refs" by hand after every promote.
describe('quick promote --partial', () => {
  it('o corpo diz "Parte de <KEY>", e o alm pr-merged lê como parcial (não fecha o card) mesmo com o trailer OXE-Card', () => {
    const dir = repo();
    git(dir, 'switch', '-q', '-c', 'feat');
    quick.start(dir, { key: 'OXE-551', objective: 'primeira parte da entrega' });
    fs.writeFileSync(path.join(dir, 'p.txt'), 'p\n');
    const c = quick.commit(dir, { message: 'feat: parte 1 (OXE-551)', all: true });
    const out = quick.promote(dir, { dryRun: true, openPr: true, base: 'main', partial: true, fetch: false });
    assert.ok(out.body.startsWith('Parte de OXE-551'), out.body.slice(0, 40));
    assert.ok(!/Fecha OXE-551/.test(out.body));
    const prs = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-alm-prs.cjs'));
    const m = prs.prMarkers(['feat: parte 1 (OXE-551)', out.body, c.message], { provider: 'jira', p: { project: 'OXE' } });
    assert.ok(m.partial.includes('OXE-551') && !m.closes.includes('OXE-551'), JSON.stringify(m));
    assert.ok(quick.promote(dir, { dryRun: true, openPr: true, base: 'main', fetch: false }).body.startsWith('Fecha OXE-551'), 'sem a flag continua Fecha');
  });
});

// oxespace 29/11 (backlog item 14): extra trailers on every quick commit, from config.
describe('quick.commit_trailers', () => {
  it('acrescenta as linhas Nome: valor do config depois dos trailers do quick; ignora o que não é trailer', () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, '.oxe', 'config.json'), JSON.stringify({ quick: { commit_trailers: ['Co-Authored-By: Claude <noreply@anthropic.com>', 'isto não é trailer'] } }));
    quick.start(dir, { key: 'OXE-600', objective: 'trailers configuráveis no commit' });
    fs.writeFileSync(path.join(dir, 't.txt'), 't\n');
    const r = quick.commit(dir, { message: 'feat: trailers (OXE-600)', all: true });
    const body = git(dir, 'log', '-1', '--format=%B');
    assert.match(body, /OXE-Quick: Q-[\s\S]*OXE-Card: OXE-600[\s\S]*Co-Authored-By: Claude <noreply@anthropic\.com>/);
    assert.doesNotMatch(body, /isto não é trailer/);
    assert.match(r.message, /Co-Authored-By/);
  });
});

// oxespace 29/11: in a lane worktree without .oxe/STATE.md the last line of `quick done` was the init-oxe hint, so a
// script reading tail -1 could not tell success from failure.
describe('quick done — o resultado é a última linha', () => {
  it('sem STATE.md, a última linha é o "concluído" e não aparece a dica de init-oxe', () => {
    const dir = repo();
    const CLI = path.join(__dirname, '..', 'bin', 'oxe-cc.js');
    const env = { ...process.env, OXE_NO_PROMPT: '1', OXE_PLAIN: '1' };
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args, '--dir', dir], { cwd: dir, encoding: 'utf8', env });
    assert.equal(run('quick', 'OXE-700', 'fechar pela CLI e ler a última linha').status, 0);
    fs.writeFileSync(path.join(dir, 'z.txt'), 'z\n');
    assert.equal(run('quick', 'commit', '-m', 'fix: z (OXE-700)', '--all').status, 0);
    const done = run('quick', 'done');
    assert.equal(done.status, 0, done.stderr);
    const lines = done.stdout.trim().split(/\r?\n/);
    assert.match(lines.at(-1), /OXE-700\) concluído/);
    assert.doesNotMatch(done.stdout, /init-oxe/);
  });
});

// oxespace-00, 29/11 (lane D): a quick opened from the MAIN checkout went to main's .oxe/quick; the lane worktree's
// quick commit then had no quick and no clue where it was.
describe('quick — onde o quick foi registrado', () => {
  it('start diz o checkout e se é o principal com worktrees; commit numa worktree sem quick aponta o card aberto no outro checkout', () => {
    const dir = repo();
    const lane = path.join(path.dirname(dir), `${path.basename(dir)}-lane`);
    git(dir, 'worktree', 'add', '-q', '-b', 'lane-d', lane);
    dirs.push(lane);
    fs.mkdirSync(path.join(lane, '.oxe'), { recursive: true });
    fs.writeFileSync(path.join(lane, '.oxe', 'config.json'), '{}');
    const s = quick.start(dir, { key: 'OXE-505', objective: 'aberto no checkout errado de propósito' });
    assert.equal(s.location.main_checkout, true);
    assert.equal(s.location.other_worktrees, 1);
    fs.writeFileSync(path.join(lane, 'w.txt'), 'w\n');
    assert.throws(() => quick.commit(lane, { message: 'fix: w (OXE-505)', all: true }), (err) => /nenhum quick aberto nesta worktree/.test(err.message) && err.message.includes(`OXE-505 está aberto em outro checkout (${path.basename(dir)}`));
    const fromLane = quick.start(lane, { key: 'OXE-506', objective: 'aberto na worktree certa' });
    assert.equal(fromLane.location.main_checkout, false);
  });
});

// oxespace-9a, 30/11 (OXB-4): a mistyped cd opened a quick from a plain folder inside the home directory's
// repository; it commented and moved the card and overwrote another quick's current.json there.
describe('quick — só abre na raiz de uma worktree numa branch', () => {
  it('uma subpasta do repositório é recusada antes de gravar; --allow-subdir aceita', () => {
    const dir = repo();
    const sub = path.join(dir, 'pasta');
    fs.mkdirSync(path.join(sub, '.oxe'), { recursive: true });
    assert.throws(() => quick.start(sub, { key: 'OXE-581', objective: 'aberto na pasta errada de propósito' }), /não é a raiz de uma worktree[\s\S]*Nada foi gravado/);
    assert.equal(fs.existsSync(path.join(sub, '.oxe', 'quick')), false);
    const ok = quick.start(sub, { key: 'OXE-581', objective: 'projeto numa subpasta, pedido', allowSubdir: true });
    assert.equal(ok.location.path, path.join(path.resolve(sub), '.oxe', 'quick'));
  });
  it('HEAD destacado é recusado; um git init sem commits é aceito', () => {
    const dir = repo();
    git(dir, 'checkout', '-q', '--detach');
    assert.throws(() => quick.start(dir, { key: 'OXE-582', objective: 'num HEAD destacado de propósito' }), /HEAD destacado/);
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1232-fresh-'));
    dirs.push(fresh);
    git(fresh, 'init', '-q');
    fs.mkdirSync(path.join(fresh, '.oxe'), { recursive: true });
    assert.equal(quick.start(fresh, { key: 'OXE-583', objective: 'repositório novo sem commits' }).key, 'OXE-583');
  });
});

// oxespace-00, 30/11 (OXE-585): a --body-file that already says "Fecha OXE-585" got a second "Fecha" line.
describe('quick promote — --body-file com Fecha não duplica', () => {
  it('a linha Fecha gerada sai quando o texto extra já fecha o mesmo card', () => {
    const dir = repo();
    git(dir, 'switch', '-q', '-c', 'feat-585');
    quick.start(dir, { key: 'OXE-585', objective: 'corpo do PR escrito à mão' });
    fs.writeFileSync(path.join(dir, 'y.txt'), 'y\n');
    quick.commit(dir, { message: 'fix: corpo manual (OXE-585)', all: true });
    const out = quick.promote(dir, { dryRun: true, openPr: true, base: 'main', fetch: false, bodyExtra: 'Fecha OXE-585\n\n## Notas\n\n- revisado' });
    assert.equal(out.body.split('\n').filter((l) => /^Fecha OXE-585\b/.test(l.trim())).length, 1, out.body);
    assert.ok(out.body.includes('## Commits'));
  });
});
