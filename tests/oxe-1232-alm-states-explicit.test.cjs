'use strict';

// oxespace-9a, 30/11: a next-gen board with 3 columns (To Do / In Progress / Done). alm.states mapped intake,
// in_progress and integrated; the default review → "In Review" was merged in and alm doctor failed on it.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const alm = require(path.join(__dirname, '..', 'bin', 'lib', 'oxe-alm.cjs'));

const base = { provider: 'jira', jira: { site: 'https://x.atlassian.net', project: 'OT' } };

describe('alm.states — só as etapas mapeadas', () => {
  it('com alm.states, uma etapa não mapeada fica de fora (é pulada), sem padrão inventado', () => {
    const cfg = alm.almConfig({ alm: { ...base, states: { intake: 'To Do', in_progress: 'In Progress', integrated: 'Done' } } });
    assert.deepEqual(cfg.states, { intake: 'To Do', in_progress: 'In Progress', integrated: 'Done' });
    assert.equal(cfg.states.review, undefined);
  });
  it('os nomes antigos continuam aceitos (in_review → review, merged → integrated)', () => {
    const cfg = alm.almConfig({ alm: { ...base, states: { in_review: 'Em revisão', merged: 'Na main' } } });
    assert.deepEqual(cfg.states, { review: 'Em revisão', integrated: 'Na main' });
  });
  it('sem alm.states, valem os padrões do provedor', () => {
    const cfg = alm.almConfig({ alm: { ...base } });
    assert.equal(cfg.states.review, 'In Review');
    assert.equal(cfg.states.intake, 'To Do');
  });
});
