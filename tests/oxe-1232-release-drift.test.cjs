'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rs = require('../bin/lib/oxe-release-status.cjs');

// 1.23.2 — oxespace 30/11: release status cross-checks each card's PR state against its Jira status category, so a
// stale Jira (sync stopped) shows up as drift instead of 64 cards "Em desenvolvimento". Jira and gh are fakes.

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const project = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1232-drift-')); dirs.push(d); return d; };

const ENV = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'e@x', JIRA_API_TOKEN: 't' };
const CONFIG = { alm: { provider: 'jira', jira: { project: 'OXS' } }, ship: { train_labels: ['na-fila'] } };
const green = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }];

const issue = (key, status) => ({ key, fields: { summary: key, status: { name: status }, labels: ['release-blocker'], issuetype: { name: 'Story' } } });

/** Fake Jira: search returns `cards`; GET issue/<key> returns the status category in `cats[key]` and no links. */
function fakeJira(cards, cats = {}) {
  const calls = [];
  const http = async (method, url) => {
    calls.push({ method, url });
    if (method !== 'GET') return { status: 500, json: null, text: 'write!' };
    if (url.includes('/rest/api/3/search/jql')) return { status: 200, json: { issues: cards, isLast: true }, text: '' };
    const m = /\/rest\/api\/3\/issue\/([^?]+)\?fields=/.exec(url);
    if (m) {
      const key = decodeURIComponent(m[1]);
      const card = cards.find((c) => c.key === key);
      const status = cats[key] ? { name: card ? card.fields.status.name : '?', statusCategory: { key: cats[key] } } : undefined;
      return { status: 200, json: { key, fields: { issuelinks: [], ...(status ? { status } : {}) } }, text: '' };
    }
    return { status: 404, json: null, text: 'nope' };
  };
  return { http, calls };
}

function fakeGh(merged, open = {}) {
  return (cmd, args) => {
    if (cmd !== 'gh' || args[0] !== 'pr' || args[1] !== 'list') return { status: 1, stdout: '', stderr: 'unexpected' };
    const state = args[args.indexOf('--state') + 1];
    if (state === 'merged') return { status: 0, stdout: JSON.stringify(merged), stderr: '' };
    return { status: 0, stdout: JSON.stringify(open[args[args.indexOf('--search') + 1]] || []), stderr: '' };
  };
}

const run = (jira, gh, extra = {}) => rs.releaseStatus(project(), '1.6.3', { config: CONFIG, env: ENV, http: jira.http, ghSpawn: gh, sleep: async () => {}, ...extra });

describe('1.23.2 release status — drift between PR and Jira', () => {
  it('a merged closing PR with the card still "Em desenvolvimento" is drift that warns, not a blocker', async () => {
    const jira = fakeJira([issue('OXS-1', 'Em desenvolvimento'), issue('OXS-2', 'Em desenvolvimento')], { 'OXS-1': 'indeterminate', 'OXS-2': 'indeterminate' });
    const gh = fakeGh([
      { number: 1306, title: 'feat: x', body: 'Fecha OXS-1', headRefName: 'feat/x', url: 'u', mergedAt: 'x' },
      { number: 1307, title: 'OXS-2 y', body: '', headRefName: 'oxs-2', url: 'u', mergedAt: 'x' },
    ]);
    const out = await run(jira, gh);
    assert.equal(out.ready, true, out.verdict);
    assert.equal(out.verdict, 'pronto para a tag');
    const c = out.cards[0];
    assert.equal(c.pr_state, 'merged');
    assert.equal(c.status_category, 'indeterminate');
    assert.deepEqual(c.missing, []);
    assert.equal(c.drift.kind, 'merged_not_done');
    assert.equal(c.drift.blocking, false);
    assert.equal(c.drift.text, 'PR #1306 mergeado, card ainda "Em desenvolvimento"');
    assert.deepEqual(out.drift.map((d) => [d.key, d.kind, d.prs]), [['OXS-1', 'merged_not_done', [1306]], ['OXS-2', 'merged_not_done', [1307]]]);
    assert.equal(out.drift_summary, '2 cards com drift entre PR e Jira — pode ser o sync do Jira atrasado: confira com oxe-cc alm doctor (verifica as execuções do jira-sync)');
    assert.ok(jira.calls.every((x) => x.method === 'GET'));
  });

  it('a card Done (by statusCategory, whatever its name) with its PR still open or in the train is blocking drift', async () => {
    const jira = fakeJira([issue('OXS-3', 'Entregue'), issue('OXS-4', 'Entregue'), issue('OXS-5', 'Em revisão')], { 'OXS-3': 'done', 'OXS-4': 'done', 'OXS-5': 'indeterminate' });
    const gh = fakeGh([], {
      'OXS-3': [{ number: 40, title: 'OXS-3 feat', body: '', headRefName: 'a', headRefOid: 'h', statusCheckRollup: green, labels: [] }],
      'OXS-4': [{ number: 41, title: 'OXS-4 feat', body: '', headRefName: 'b', headRefOid: 'h', statusCheckRollup: green, labels: [{ name: 'na-fila' }] }],
      // not done and in the train: consistent, no drift
      'OXS-5': [{ number: 42, title: 'OXS-5 feat', body: '', headRefName: 'c', headRefOid: 'h', statusCheckRollup: green, labels: [{ name: 'na-fila' }] }],
    });
    const out = await run(jira, gh);
    const by = Object.fromEntries(out.cards.map((c) => [c.key, c]));
    assert.equal(by['OXS-3'].done, true);
    assert.equal(by['OXS-3'].pr_state, 'open');
    assert.equal(by['OXS-3'].drift.kind, 'done_pr_open');
    assert.equal(by['OXS-3'].drift.text, 'card "Entregue" (concluído no Jira), PR #40 ainda aberto');
    assert.equal(by['OXS-4'].pr_state, 'queued');
    assert.equal(by['OXS-4'].drift.kind, 'done_pr_queued');
    assert.equal(by['OXS-5'].pr_state, 'queued');
    assert.equal(by['OXS-5'].drift, null);
    // the open PRs still block the tag, as in 1.23.1
    assert.equal(out.ready, false);
    assert.match(out.verdict, /^faltam 3: /);
    assert.equal(out.drift.length, 2);
    // Jira ahead of the code is not a stalled sync: no sync hint
    assert.equal(out.drift_summary, '2 cards com drift entre PR e Jira');
  });

  it('no drift: done + merged, not done + no PR, and a "Parte de" merge alone still blocks without drift', async () => {
    const jira = fakeJira([issue('OXS-6', 'Done'), issue('OXS-7', 'To Do'), issue('OXS-8', 'Em desenvolvimento')], { 'OXS-6': 'done', 'OXS-7': 'new', 'OXS-8': 'indeterminate' });
    const gh = fakeGh([
      { number: 50, title: 'x', body: 'Fecha OXS-6', headRefName: 'a', url: 'u', mergedAt: 'x' },
      { number: 51, title: 'x', body: 'Parte de OXS-8', headRefName: 'b', url: 'u', mergedAt: 'x' },
    ]);
    const out = await run(jira, gh);
    const by = Object.fromEntries(out.cards.map((c) => [c.key, c]));
    assert.deepEqual(out.cards.map((c) => [c.key, c.pr_state, c.drift]), [['OXS-6', 'merged', null], ['OXS-7', 'none', null], ['OXS-8', 'merged', null]]);
    assert.deepEqual(by['OXS-7'].missing, ['status "To Do"', 'sem PR']);
    assert.deepEqual(by['OXS-8'].missing, ['status "Em desenvolvimento"']);
    assert.deepEqual(out.drift, []);
    assert.equal(out.drift_summary, null);
  });

  it('without the category (--no-follow-ups) the done state names decide; one drifted card gives the singular line', async () => {
    const jira = fakeJira([issue('OXS-9', 'Em desenvolvimento')]);
    const gh = fakeGh([{ number: 60, title: 'Fecha OXS-9', body: '', headRefName: 'a', url: 'u', mergedAt: 'x' }]);
    const out = await run(jira, gh, { followUps: false });
    assert.equal(out.cards[0].status_category, null);
    assert.equal(out.cards[0].drift.kind, 'merged_not_done');
    assert.equal(out.drift_summary, '1 card com drift entre PR e Jira — pode ser o sync do Jira atrasado: confira com oxe-cc alm doctor (verifica as execuções do jira-sync)');
    assert.ok(!jira.calls.some((x) => /\/issue\//.test(x.url)), 'no per-card read with --no-follow-ups');
  });

  it('a done card closed by a merged "Fecha" PR, with only "Refs"/"Parte de"/bare open PRs, is a follow-up, not drift', async () => {
    const jira = fakeJira([issue('OXS-10', 'Na main'), issue('OXS-11', 'Na main'), issue('OXS-12', 'Na main'), issue('OXS-13', 'Na main')],
      { 'OXS-10': 'done', 'OXS-11': 'done', 'OXS-12': 'done', 'OXS-13': 'done' });
    const gh = fakeGh([
      { number: 70, title: 'feat: a', body: 'Fecha OXS-10', headRefName: 'a', url: 'u', mergedAt: 'x' },
      { number: 71, title: 'feat: b', body: 'Fecha OXS-11', headRefName: 'b', url: 'u', mergedAt: 'x' },
      { number: 72, title: 'feat: c', body: 'Fecha OXS-12', headRefName: 'c', url: 'u', mergedAt: 'x' },
      { number: 73, title: 'feat: d', body: 'Fecha OXS-13', headRefName: 'd', url: 'u', mergedAt: 'x' },
    ], {
      'OXS-10': [{ number: 80, title: 'fix: follow-up', body: 'Refs OXS-10', headRefName: 'f1', headRefOid: 'h', statusCheckRollup: green, labels: [{ name: 'na-fila' }] }],
      'OXS-11': [{ number: 81, title: 'fix: follow-up', body: 'Parte de OXS-11', headRefName: 'f2', headRefOid: 'h', statusCheckRollup: green, labels: [] }],
      // only the key in the title, no Fecha line: a reference too
      'OXS-12': [{ number: 82, title: 'OXS-12 ajuste', body: 'Relates OXS-12', headRefName: 'f3', headRefOid: 'h', statusCheckRollup: green, labels: [] }],
      // a new PR that CLOSES the card again while it is done: still drift (Jira ran ahead of this PR)
      'OXS-13': [{ number: 83, title: 'feat: d2', body: 'Fecha OXS-13', headRefName: 'f4', headRefOid: 'h', statusCheckRollup: green, labels: [] }],
    });
    const out = await run(jira, gh);
    const by = Object.fromEntries(out.cards.map((c) => [c.key, c]));
    for (const [k, n] of [['OXS-10', 80], ['OXS-11', 81], ['OXS-12', 82]]) {
      assert.equal(by[k].pr_state, 'follow_up', k);
      assert.equal(by[k].drift, null, k);
      assert.equal(by[k].open_prs[0].link, 'reference', k);
      assert.deepEqual(by[k].follow_up_prs, [n]);
      assert.equal(by[k].follow_up_text, `follow-up PR aberto: #${n}`);
      assert.equal(by[k].ready, true, `${k}: ${by[k].missing.join('; ')}`);
    }
    assert.equal(by['OXS-13'].open_prs[0].link, 'closes');
    assert.equal(by['OXS-13'].drift.kind, 'done_pr_open');
    assert.deepEqual(out.drift.map((d) => d.key), ['OXS-13']);
    // the one real drift is Jira ahead of a PR: no "sync" wording
    assert.equal(out.drift_summary, '1 card com drift entre PR e Jira');
    // the cards do not block on their own; each open follow-up PR is its own item
    assert.equal(out.verdict, 'faltam 4: OXS-13 (#83 aberto (CI verde, fora do trem)), follow-up #80 de OXS-10 (CI verde, na fila do trem), follow-up #81 de OXS-11 (CI verde, fora do trem), follow-up #82 de OXS-12 (CI verde, fora do trem)');
    assert.deepEqual(out.follow_up_prs, [80, 81, 82]);
  });

  it('only follow-ups: no drift, no drift summary; one PR referencing two done cards is one item', async () => {
    const jira = fakeJira([issue('OXS-14', 'Na main'), issue('OXS-16', 'Na main')], { 'OXS-14': 'done', 'OXS-16': 'done' });
    const fu = { number: 91, title: 'y', body: 'Ref OXS-14, OXS-16', headRefName: 'b', headRefOid: 'h', statusCheckRollup: green, labels: [] };
    const gh = fakeGh([{ number: 90, title: 'x', body: 'Fecha OXS-14 e OXS-16', headRefName: 'a', url: 'u', mergedAt: 'x' }],
      { 'OXS-14': [fu], 'OXS-16': [fu] });
    const out = await run(jira, gh);
    assert.deepEqual(out.drift, []);
    assert.equal(out.drift_summary, null);
    assert.ok(out.cards.every((c) => c.ready && c.pr_state === 'follow_up'));
    assert.equal(out.ready, false);
    assert.equal(out.verdict, 'faltam 1: follow-up #91 de OXS-14, OXS-16 (CI verde, fora do trem)');
  });

  it('a done card whose only merged PR is "Parte de" with a "Refs" PR open is not a follow-up: the open PR still counts', async () => {
    const jira = fakeJira([issue('OXS-15', 'Na main')], { 'OXS-15': 'done' });
    const gh = fakeGh([{ number: 92, title: 'x', body: 'Parte de OXS-15', headRefName: 'a', url: 'u', mergedAt: 'x' }],
      { 'OXS-15': [{ number: 93, title: 'y', body: 'Refs OXS-15', headRefName: 'b', headRefOid: 'h', statusCheckRollup: green, labels: [] }] });
    const out = await run(jira, gh);
    assert.equal(out.cards[0].pr_state, 'open');
    assert.equal(out.cards[0].drift.kind, 'done_pr_open');
    assert.equal(out.ready, false);
  });
});

// oxespace-00, 30/11 (live check of 81a9886): 5 cards showed "drift: PR #1310 mergeado, card ainda Na fila" minutes
// after the merge; jira-sync runs every 15 min, so that was the sync catching up.
describe('release status — sync recente não é drift', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const row = (mergedAgoMin) => ({ key: 'OXE-1', status: 'Na fila', done: false, pr_state: 'merged', open_prs: [], merged_prs: [{ pr: 1310, kind: 'fixes', merged_at: new Date(now - mergedAgoMin * 60_000).toISOString() }] });
  it('merge há 5 min → aguardando o sync, não drift', () => {
    const d = rs.driftOf(row(5), { now });
    assert.equal(d.kind, 'sync_pending');
    assert.match(d.text, /aguardando o sync do Jira: PR #1310 mergeado há 5 min, card ainda "Na fila"/);
  });
  it('merge há 40 min → drift', () => {
    assert.equal(rs.driftOf(row(40), { now }).kind, 'merged_not_done');
  });
  it('release.sync_grace_minutes 0 desliga a janela', () => {
    assert.equal(rs.driftOf(row(5), { now, graceMinutes: 0 }).kind, 'merged_not_done');
  });
});
