'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const guard = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-guard.cjs'));
const GUARD = path.join(__dirname, '..', 'bin', 'lib', 'oxe-guard.cjs');
const CLI = path.join(__dirname, '..', 'bin', 'oxe-cc.js');

// Bench 29/11/2026: the agent signed the SPEC's human criteria itself (sign-offs N1–N24 with --by po), because the
// CLI accepts any --by. The pre-tool hook sees only the agent's tool calls, so it can leave approvals to the person.
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-ag-')); dirs.push(d); return d; };
const hook = (dir, command, tool = 'Bash') => spawnSync(process.execPath, [GUARD, '--human-only', '--project', dir], { input: JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: dir }), encoding: 'utf8' });

describe('1.23.1 — aprovações só pela pessoa (hook PreToolUse)', () => {
  it('bloqueia o agente em spec approve, signoff, decision confirm, gates resolve e --accept-*, em qualquer forma de chamar o CLI', () => {
    for (const cmd of [
      'oxe-cc spec approve --by po',
      'npx -y oxe-cc@1.23.1 runtime signoff --phase F2 --criteria N13 --by po',
      'cd app && oxe-cc decision confirm D-3',
      'node C:/tools/oxe-cc/bin/oxe-cc.js phase close --accept-drift',
      'OXE_PLAIN=1 oxe-cc runtime program close --accept-unpromoted --by po',
      'oxe-cc runtime gates resolve G1 --by po',
    ]) assert.equal(guard.humanOnly(cmd).block, true, cmd);
  });

  it('deixa passar o resto, inclusive texto que só cita os comandos', () => {
    for (const cmd of ['oxe-cc phase close', 'oxe-cc spec check', 'oxe-cc status --json', 'echo "spec approve"', 'git commit -m "spec approve"', 'npm test']) {
      assert.equal(guard.humanOnly(cmd).block, false, cmd);
    }
    assert.equal(guard.humanOnly('oxe-cc spec approve --by po', { human_only: false }).block, false, 'guards.human_only: false desliga');
  });

  it('o hook sai com 2 e diz como o usuário roda o comando; outras ferramentas passam', () => {
    const dir = tmp();
    const r = hook(dir, 'oxe-cc runtime signoff --phase F1 --criteria N1 --by po');
    assert.equal(r.status, 2);
    assert.match(r.stderr, /decisão da pessoa/);
    assert.match(r.stderr, /! oxe-cc runtime signoff --phase F1/);
    assert.equal(hook(dir, 'oxe-cc status').status, 0);
    assert.equal(hook(dir, 'oxe-cc spec approve --by po', 'Write').status, 0);
  });

  it('install --claude --ide-local põe o hook enxuto; guards install --claude-guards troca pelo completo; uninstall tira', () => {
    const dir = tmp();
    spawnSync('git', ['init', '-q'], { cwd: dir });
    const env = { ...process.env, OXE_NO_PROMPT: '1' };
    const ins = spawnSync(process.execPath, [CLI, 'install', '--claude', '--ide-local', '--local', '--dir', dir], { encoding: 'utf8', env });
    assert.equal(ins.status, 0, ins.stderr + ins.stdout);
    const settings = () => JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    const commands = () => ((settings().hooks || {}).PreToolUse || []).flatMap((h) => h.hooks.map((x) => x.command));
    assert.equal(commands().filter((c) => c.includes('--human-only')).length, 1);
    spawnSync(process.execPath, [CLI, 'install', '--claude', '--ide-local', '--local', '--dir', dir], { encoding: 'utf8', env });
    assert.equal(commands().filter((c) => c.includes('--human-only')).length, 1, 'idempotente');
    spawnSync(process.execPath, [CLI, 'guards', 'install', '--claude-guards', '--no-git-hooks', '--dir', dir], { encoding: 'utf8', env });
    assert.equal(commands().filter((c) => c.includes('--human-only')).length, 0);
    assert.equal(commands().filter((c) => c.includes('oxe-guard.cjs')).length, 1);
    spawnSync(process.execPath, [CLI, 'guards', 'uninstall', '--dir', dir], { encoding: 'utf8', env });
    assert.equal(commands().length, 0);
  });

  it('install --claude --ide-local põe também a guarda de origem (Stop), sem duplicar; --no-origin-guard deixa de fora', () => {
    // bench 29/11: o CR entregue pelo /oxe foi implementado sem tarefa, CR nem commit; a guarda de origem segura isso
    const env = { ...process.env, OXE_NO_PROMPT: '1' };
    const stops = (d) => (((JSON.parse(fs.readFileSync(path.join(d, '.claude', 'settings.json'), 'utf8')).hooks || {}).Stop) || []).flatMap((h) => h.hooks.map((x) => x.command));
    const dir = tmp();
    spawnSync('git', ['init', '-q'], { cwd: dir });
    for (let i = 0; i < 2; i += 1) spawnSync(process.execPath, [CLI, 'install', '--claude', '--ide-local', '--local', '--dir', dir], { encoding: 'utf8', env });
    assert.equal(stops(dir).filter((c) => c.includes('oxe-origin-guard.cjs')).length, 1);
    spawnSync(process.execPath, [CLI, 'guards', 'install', '--claude-guards', '--no-git-hooks', '--dir', dir], { encoding: 'utf8', env });
    assert.equal(stops(dir).filter((c) => c.includes('oxe-origin-guard.cjs')).length, 1, 'o --claude-guards não duplica');
    const other = tmp();
    spawnSync('git', ['init', '-q'], { cwd: other });
    spawnSync(process.execPath, [CLI, 'install', '--claude', '--ide-local', '--local', '--no-origin-guard', '--dir', other], { encoding: 'utf8', env });
    assert.equal(stops(other).length, 0);
  });
});
