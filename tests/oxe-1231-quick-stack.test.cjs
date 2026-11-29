'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const quick = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-quick.cjs'));
const op = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-operational.cjs'));

// oxespace 29/11: single PRs carry 4–7 cards in a serial merge train, but one worktree held one open quick. The quick
// stack: several cards on one branch, commits routed by the card in the subject, one PR with a line per card.
const CLI = path.join(__dirname, '..', 'bin', 'oxe-cc.js');
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const git = (dir, ...args) => { const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const cli = (dir, ...args) => spawnSync(process.execPath, [CLI, 'quick', ...args, '--dir', dir], { cwd: dir, encoding: 'utf8', windowsHide: true, env: { ...process.env, NO_COLOR: '1', OXE_NO_PROMPT: '1' } });
const pointer = (dir) => JSON.parse(fs.readFileSync(path.join(dir, '.oxe', 'quick', 'current.json'), 'utf8'));
const touch = (dir, f) => fs.writeFileSync(path.join(dir, f), `${f}${Math.random()}\n`);

function repo(branch = 'feat') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-stack-'));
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
  if (branch) git(dir, 'switch', '-q', '-c', branch);
  return dir;
}

function twoCards() {
  const dir = repo();
  const a = quick.start(dir, { key: 'OXE-801', objective: 'primeiro card do trem', quickFile: path.join(dir, '.oxe', 'QUICK.md') });
  const b = quick.start(dir, { key: 'OXE-802', objective: 'segundo card do trem', quickFile: path.join(dir, '.oxe', 'QUICK.md') });
  return { dir, a, b };
}

describe('quick stack — abrir vários cards numa branch', () => {
  it('quick <KEY2> com outro aberto na MESMA branch entra no stack e vira o ativo; o QUICK.md do primeiro fica', () => {
    const { dir, a, b } = twoCards();
    assert.equal(b.stacked, true);
    assert.deepEqual(b.stack, [a.id, b.id]);
    assert.deepEqual(pointer(dir), { id: b.id, stack: [a.id, b.id] });
    assert.equal(quick.current(dir).id, b.id);
    assert.deepEqual(quick.stackOf(dir).map((r) => r.key), ['OXE-801', 'OXE-802']);
    assert.match(fs.readFileSync(path.join(dir, '.oxe', 'QUICK.md'), 'utf8'), new RegExp(`oxe-quick: ${a.id}`));
    assert.match(fs.readFileSync(path.join(dir, '.oxe', 'quick', `${b.id}.md`), 'utf8'), /segundo card do trem/);
    // the same card again resumes it (and makes it active)
    const again = quick.start(dir, { key: 'OXE-801' });
    assert.equal(again.resumed, true);
    assert.equal(quick.current(dir).id, a.id);
  });

  it('quick open pelo CLI, list --stack marca o ativo, switch troca; outra branch mantém a recusa antiga', () => {
    const dir = repo();
    assert.equal(cli(dir, 'OXE-811', 'primeiro card pelo CLI', '--no-alm').status, 0);
    const o = cli(dir, 'open', 'OXE-812', 'segundo card pelo CLI', '--no-alm');
    assert.equal(o.status, 0, o.stderr);
    assert.match(o.stdout, /aberto: Q-[\s\S]*OXE-812[\s\S]*stack da branch: 2 quick\(s\)/);
    const l = cli(dir, 'list', '--stack');
    assert.match(l.stdout, /  OXE-811 Q-[\s\S]*\* OXE-812 Q-/);
    const s = cli(dir, 'switch', 'OXE-811');
    assert.equal(s.status, 0, s.stderr);
    assert.match(cli(dir, 'list', '--stack').stdout, /\* OXE-811 Q-/);
    assert.match(cli(dir, 'switch', 'OXE-999').stderr, /OXE-999 não está no stack desta worktree: OXE-811/);
    // the open quick is on another branch: the old refusal (named), nothing stacked
    git(dir, 'switch', '-q', '-c', 'other');
    const r = cli(dir, 'OXE-813', 'card em outra branch', '--no-alm');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /está aberto na branch feat: feche com oxe-cc quick done, ou abra outro com --replace/);
    assert.equal(quick.stackOf(dir).length, 2);
  });
});

describe('quick stack — commits roteados pelo card do assunto', () => {
  it('o card citado escolhe o quick; sem chave vai para o ativo; dois cards ou card fora do stack recusam', () => {
    const { dir, a, b } = twoCards();
    touch(dir, 'a.txt');
    const ca = quick.commit(dir, { message: 'fix: parte A (OXE-801)', all: true });
    assert.equal(ca.id, a.id);
    assert.match(ca.message, /OXE-Card: OXE-801/);
    touch(dir, 'b.txt');
    const cb = quick.commit(dir, { message: 'chore: sem chave', all: true });
    assert.equal(cb.id, b.id, 'sem chave: o ativo');
    touch(dir, 'c.txt');
    assert.throws(() => quick.commit(dir, { message: 'fix: OXE-801 e OXE-802 juntos', all: true }), /cita OXE-801 e OXE-802, abertos neste stack: um commit por card/);
    assert.throws(() => quick.commit(dir, { message: 'fix: outra (OXE-900)', all: true }), /OXE-900, que não está no stack desta branch: OXE-801 \(Q-[^)]+\), OXE-802 \(Q-[^)]+\)[\s\S]*quick open OXE-900/);
    assert.equal(quick.commit(dir, { message: 'fix: proposital (OXE-900)', all: true, otherCard: true }).id, b.id);
    assert.equal(quick.commitsOf(dir, a.id).length, 1);
    assert.equal(quick.commitsOf(dir, b.id).length, 2);
  });

  it('o hook commit-msg acrescenta os trailers do card do assunto', () => {
    const { dir, a } = twoCards();
    const file = path.join(dir, 'MSG.txt');
    fs.writeFileSync(file, 'fix: pelo hook (OXE-801)\n');
    const out = op.runtimeCommitMsg(dir, null, { file });
    assert.equal(out.ok, true);
    assert.match(fs.readFileSync(file, 'utf8'), new RegExp(`OXE-Quick: ${a.id}\\nOXE-Card: OXE-801`));
  });
});

describe('quick stack — done de um card', () => {
  it('quick done <KEY> fecha só aquele; o outro continua ativo; quick done simples fecha o ativo', async () => {
    const { dir, a, b } = twoCards();
    touch(dir, 'a.txt'); quick.commit(dir, { message: 'fix: A (OXE-801)', all: true });
    touch(dir, 'b.txt'); quick.commit(dir, { message: 'fix: B (OXE-802)', all: true });
    fs.writeFileSync(path.join(dir, '.oxe', 'STATE.md'), '## Fase atual\n\n`quick_active`\n');
    const d1 = await op.runtimeQuick(dir, null, { action: 'done', target: 'OXE-801', noAlm: true });
    assert.equal(d1.closed, true);
    assert.equal(d1.id, a.id);
    assert.deepEqual(d1.stack_left, [{ id: b.id, key: 'OXE-802' }]);
    assert.equal(d1.state_closed, false, 'outro quick aberto: a fase continua quick_active');
    assert.equal(quick.current(dir).id, b.id);
    assert.deepEqual(pointer(dir), { id: b.id });
    await assert.rejects(op.runtimeQuick(dir, null, { action: 'done', target: 'OXE-801', noAlm: true }), /OXE-801 não está aberto nesta worktree: OXE-802/);
    const d2 = await op.runtimeQuick(dir, null, { action: 'done', noAlm: true });
    assert.equal(d2.id, b.id);
    assert.equal(d2.quick_md_closed, true, 'o mini-spec do quick do stack');
    assert.equal(d2.state_closed, true);
    assert.equal(quick.current(dir), null);
    assert.ok(!fs.existsSync(path.join(dir, '.oxe', 'quick', 'current.json')));
  });
});

describe('quick stack — promote com vários cards', () => {
  it('uma linha Fecha por card, commits agrupados por card, título com as chaves; --partial <KEY> só naquele', () => {
    const { dir, a, b } = twoCards();
    touch(dir, 'a.txt'); quick.commit(dir, { message: 'fix: A (OXE-801)', all: true });
    touch(dir, 'b.txt'); quick.commit(dir, { message: 'fix: B (OXE-802)', all: true });
    touch(dir, 'a2.txt'); quick.commit(dir, { message: 'test: A2 (OXE-801)', all: true });
    quick.done(dir, { ref: 'OXE-801' });
    const out = quick.promote(dir, { dryRun: true, openPr: true, base: 'main', fetch: false, bodyExtra: '## Evidência\n\n- run 1' });
    assert.ok(out.body.startsWith('Fecha OXE-801\nFecha OXE-802\n\n## Objetivo'), out.body.slice(0, 60));
    assert.equal(out.title, 'OXE-801, OXE-802: primeiro card do trem');
    assert.deepEqual(out.cards.map((c) => [c.key, c.commits, c.partial]), [['OXE-801', 2, false], ['OXE-802', 1, false]]);
    assert.equal(out.commits, 3);
    const i = (s) => out.body.indexOf(s);
    assert.ok(i('### OXE-801') > i('## Commits') && i('### OXE-802') > i('### OXE-801'), out.body);
    assert.ok(i('fix: A (OXE-801)') < i('### OXE-802') && i('test: A2 (OXE-801)') < i('### OXE-802') && i('fix: B (OXE-802)') > i('### OXE-802'), out.body);
    assert.match(out.body, new RegExp(`OXE-Quick: ${a.id}\` · \`OXE-Card: OXE-801\``));
    assert.match(out.body, new RegExp(`OXE-Quick: ${b.id}\` · \`OXE-Card: OXE-802\``));
    assert.ok(out.body.endsWith('- run 1'));
    const part = quick.promote(dir, { dryRun: true, openPr: true, base: 'main', fetch: false, partial: 'OXE-802' });
    assert.ok(part.body.startsWith('Fecha OXE-801\nParte de OXE-802\n'), part.body.slice(0, 60));
    const all = quick.promote(dir, { dryRun: true, openPr: true, base: 'main', fetch: false, partial: true });
    assert.ok(all.body.startsWith('Parte de OXE-801\nParte de OXE-802\n'));
    const prs = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-alm-prs.cjs'));
    const m = prs.prMarkers([part.body], { provider: 'jira', p: { project: 'OXE' } });
    assert.ok(m.closes.includes('OXE-801') && m.partial.includes('OXE-802') && !m.closes.includes('OXE-802'), JSON.stringify(m));
  });

  it('CLI: --partial OXE-802 no promote', () => {
    const { dir } = twoCards();
    touch(dir, 'a.txt'); quick.commit(dir, { message: 'fix: A (OXE-801)', all: true });
    touch(dir, 'b.txt'); quick.commit(dir, { message: 'fix: B (OXE-802)', all: true });
    const r = cli(dir, 'promote', '--dry-run', '--base', 'main', '--partial', 'OXE-802', '--json');
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(out.body.startsWith('Fecha OXE-801\nParte de OXE-802'), out.body.slice(0, 60));
  });
});

describe('quick stack — o fluxo de um quick só não muda', () => {
  it('ponteiro no formato antigo, recusa antiga sem card, done apaga o ponteiro, promote com um Fecha', () => {
    const dir = repo();
    const a = quick.start(dir, { key: 'OXE-821', objective: 'um card sozinho na branch' });
    assert.deepEqual(pointer(dir), { id: a.id }, 'stack de um: o formato antigo');
    // a quick with no card does not stack (the subject cannot route it)
    const dir2 = repo();
    quick.start(dir2, { objective: 'quick sem card nenhum aqui' });
    assert.throws(() => quick.start(dir2, { key: 'X-1', objective: 'outra coisa qualquer' }), /está aberto: feche com oxe-cc quick done, ou abra outro com --replace/);
    assert.throws(() => quick.start(dir2, { objective: 'sem card no stack', stack: true }), /chave do card/);
    // --replace keeps its meaning
    const r = quick.start(dir, { key: 'OXE-822', objective: 'substitui o primeiro', replace: true });
    assert.equal(quick.read(dir, a.id).status, 'replaced');
    assert.deepEqual(pointer(dir), { id: r.id });
    touch(dir, 'z.txt');
    quick.commit(dir, { message: 'fix: z (OXE-822)', all: true });
    const p = quick.promote(dir, { dryRun: true, openPr: true, base: 'main', fetch: false });
    assert.ok(p.body.startsWith('Fecha OXE-822\n\n## Objetivo\n\nsubstitui o primeiro'), p.body.slice(0, 60));
    assert.equal(p.cards, undefined);
    assert.equal(p.title, 'fix: z (OXE-822)');
    assert.equal(quick.done(dir, {}).closed, true);
    assert.ok(!fs.existsSync(path.join(dir, '.oxe', 'quick', 'current.json')));
  });

  it('um current.json antigo (só id) continua lendo como stack de um', () => {
    const dir = repo();
    const a = quick.start(dir, { key: 'OXE-831', objective: 'registro feito por versão antiga' });
    fs.writeFileSync(path.join(dir, '.oxe', 'quick', 'current.json'), JSON.stringify({ id: a.id }));
    assert.deepEqual(quick.stackOf(dir).map((r) => r.id), [a.id]);
    const b = quick.start(dir, { key: 'OXE-832', objective: 'segundo card depois do antigo' });
    assert.deepEqual(pointer(dir), { id: b.id, stack: [a.id, b.id] });
  });
});
