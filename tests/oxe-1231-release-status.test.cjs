'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rs = require('../bin/lib/oxe-release-status.cjs');

// 1.23.1 — OxeSpace 29/11 (backlog item 8): release status <version>. Jira (http) and gh are fakes; nothing is written.

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const project = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'oxe-1231-rs-')); dirs.push(d); return d; };

const ENV = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'e@x', JIRA_API_TOKEN: 't' };
const CONFIG = {
  alm: { provider: 'jira', jira: { project: 'OXS' }, states: { integrated: 'Na main' } },
  ship: { train_labels: ['na-fila'] },
};
const green = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const red = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }];

const issue = (key, status, summary) => ({ key, fields: { summary: summary || key, status: { name: status }, labels: ['release-blocker'], issuetype: { name: 'Story' } } });
const link = (dir, typeName, inward, outward, other) => ({ type: { name: typeName, inward, outward }, [dir === 'in' ? 'inwardIssue' : 'outwardIssue']: other });
const other = (key, status, cat) => ({ key, fields: { summary: key, status: { name: status, statusCategory: { key: cat } } } });

/** A fake Jira: the JQL search returns `cards`; GET issue/<key>?fields=issuelinks returns `links[key]`. */
function fakeJira(cards, links = {}) {
  const calls = [];
  const http = async (method, url) => {
    calls.push({ method, url });
    if (method !== 'GET') return { status: 500, json: null, text: 'write!' };
    if (url.includes('/rest/api/3/search/jql')) return { status: 200, json: { issues: cards, isLast: true }, text: '' };
    const m = /\/rest\/api\/3\/issue\/([^?]+)\?fields=issuelinks/.exec(url);
    if (m) return { status: 200, json: { key: m[1], fields: { issuelinks: links[decodeURIComponent(m[1])] || [] } }, text: '' };
    return { status: 404, json: null, text: 'nope' };
  };
  return { http, calls };
}

/** A fake gh: `merged` for --state merged; `open[key]` for --search <key> --state open. */
function fakeGh(merged, open = {}) {
  const calls = [];
  const spawn = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd !== 'gh' || args[0] !== 'pr' || args[1] !== 'list') return { status: 1, stdout: '', stderr: 'unexpected' };
    const state = args[args.indexOf('--state') + 1];
    if (state === 'merged') return { status: 0, stdout: JSON.stringify(merged), stderr: '' };
    const key = args[args.indexOf('--search') + 1];
    return { status: 0, stdout: JSON.stringify(open[key] || []), stderr: '' };
  };
  return { spawn, calls };
}

describe('1.23.1 release status', () => {
  it('a ready release: every blocker done, PRs merged, no open follow-up → "pronto para a tag"', async () => {
    const jira = fakeJira(
      [issue('OXS-1', 'Done'), issue('OXS-2', 'Na main')],
      {
        'OXS-1': [link('out', 'Relates', 'relates to', 'relates to', other('OXS-9', 'Concluído', 'done'))],
        // OXS-2 blocks another card: that is not a follow-up of OXS-2
        'OXS-2': [link('out', 'Blocks', 'is blocked by', 'blocks', other('OXS-5', 'To Do', 'new'))],
      },
    );
    const gh = fakeGh(
      [{ number: 10, title: 'feat: login', body: 'Fecha OXS-1', headRefName: 'feat/login', url: 'u10', mergedAt: '2026-11-29' },
        { number: 11, title: 'OXS-2 menu', body: '', headRefName: 'oxs-2', url: 'u11', mergedAt: '2026-11-29' }],
      // gh's fuzzy search also returns a PR of OXS-12 for OXS-1: it must not count
      { 'OXS-1': [{ number: 30, title: 'OXS-12 outra coisa', body: '', headRefName: 'x', headRefOid: 'h30', statusCheckRollup: red, labels: [] }] },
    );
    const out = await rs.releaseStatus(project(), '1.6.3', { config: CONFIG, env: ENV, http: jira.http, ghSpawn: gh.spawn, sleep: async () => {} });
    assert.equal(out.ready, true, out.verdict);
    assert.equal(out.verdict, 'pronto para a tag');
    assert.equal(out.cards.length, 2);
    assert.deepEqual(out.cards.map((c) => c.merged_prs.map((p) => p.pr)), [[10], [11]]);
    assert.deepEqual(out.cards.map((c) => c.open_prs.length), [0, 0]);
    assert.deepEqual(out.cards.map((c) => c.follow_ups), [[], []]);
    assert.equal(out.follow_ups_read, true);
    // the default JQL, scoped to the project; only GETs reached Jira
    assert.equal(out.jql, 'project = "OXS" AND (fixVersion = "1.6.3" AND labels = release-blocker) ORDER BY key ASC');
    const search = jira.calls.find((c) => c.url.includes('/search/jql'));
    assert.ok(decodeURIComponent(search.url).includes('fixVersion = "1.6.3" AND labels = release-blocker'));
    assert.ok(jira.calls.every((c) => c.method === 'GET'));
    assert.ok(gh.calls.every((c) => c[1] === 'pr' && c[2] === 'list'));
  });

  it('a red PR and an unmerged card → "faltam 2: …", with CI, gate and follow-ups per card', async () => {
    const jira = fakeJira(
      [issue('OXS-1', 'Done'), issue('OXS-3', 'In Progress'), issue('OXS-4', 'Na main')],
      { 'OXS-3': [link('in', 'Blocks', 'is blocked by', 'blocks', other('OXS-7', 'In Progress', 'indeterminate'))] },
    );
    const gh = fakeGh(
      [{ number: 10, title: 'Fecha OXS-1', body: '', headRefName: 'a', url: 'u10', mergedAt: 'x' },
        { number: 12, title: 'x', body: 'Fecha OXS-4', headRefName: 'b', url: 'u12', mergedAt: 'x' }],
      {
        // the follow-up PR of OXS-1 is red and in the train queue
        'OXS-1': [{ number: 20, title: 'fix: OXS-1 regressão', body: 'Parte de OXS-1', headRefName: 'fix/oxs-1', headRefOid: 'h20', statusCheckRollup: red, labels: [{ name: 'na-fila' }] }],
        // OXS-3's PR is green and marked ready but never merged
        'OXS-3': [{ number: 21, title: 'feat: OXS-3', body: '', headRefName: 'feat/oxs-3', headRefOid: 'h21', statusCheckRollup: green, labels: [{ name: 'pr:ready' }] }],
        'OXS-4': [{ number: 22, title: 'OXS-4 again', body: '', headRefName: 'c', headRefOid: 'h22', statusCheckRollup: [], labels: [{ name: 'merge-train:removed' }], isDraft: true }],
      },
    );
    const out = await rs.releaseStatus(project(), '1.6.3', { config: CONFIG, env: ENV, http: jira.http, ghSpawn: gh.spawn, sleep: async () => {} });
    assert.equal(out.ready, false);
    const by = Object.fromEntries(out.cards.map((c) => [c.key, c]));
    assert.deepEqual(by['OXS-1'].open_prs.map((p) => [p.pr, p.ci, p.gate, p.red]), [[20, 'red', 'queued', ['test']]]);
    assert.deepEqual(by['OXS-3'].open_prs.map((p) => [p.pr, p.ci, p.gate]), [[21, 'green', 'ready']]);
    assert.deepEqual(by['OXS-4'].open_prs.map((p) => [p.pr, p.ci, p.gate, p.draft]), [[22, 'none', 'ejected', true]]);
    assert.deepEqual(by['OXS-3'].follow_ups.map((f) => [f.key, f.relation, f.status]), [['OXS-7', 'is blocked by', 'In Progress']]);
    // 1.23.2: OXS-1 and OXS-4 are done with a merged Fecha PR and only reference PRs open: follow-ups, the card is
    // ready, the open PR is its own "faltam" item
    assert.equal(by['OXS-1'].ready, true);
    assert.equal(by['OXS-1'].pr_state, 'follow_up');
    assert.equal(by['OXS-3'].ready, false);
    assert.deepEqual(by['OXS-3'].missing, ['status "In Progress"', '#21 aberto (CI verde, pronto (fora da fila))', 'follow-up OXS-7 (In Progress)']);
    assert.match(out.verdict, /^faltam 3: /);
    assert.match(out.verdict, /follow-up #20 de OXS-1 \(CI vermelho, na fila do trem\)/);
    assert.match(out.verdict, /OXS-3 \(status "In Progress"/);
    assert.match(out.verdict, /follow-up #22 de OXS-4 \(sem CI, ejetado do trem\)/);
  });

  it('a card not done with no PR at all, release.blocker_jql with {version}, and a gh failure is not "ready"', async () => {
    const cfg = { ...CONFIG, release: { blocker_jql: 'project = OXS AND fixVersion = "v{version}" AND priority = Highest' } };
    const jira = fakeJira([issue('OXS-8', 'To Do')]);
    const out = await rs.releaseStatus(project(), '1.6.3', { config: cfg, env: ENV, http: jira.http, ghSpawn: fakeGh([]).spawn, sleep: async () => {} });
    assert.equal(out.jql, 'project = OXS AND fixVersion = "v1.6.3" AND priority = Highest');
    assert.deepEqual(out.cards[0].missing, ['status "To Do"', 'sem PR']);
    assert.equal(out.ready, false);

    const broken = (cmd, args) => (args.includes('merged') ? { status: 1, stdout: '', stderr: 'gh: not logged in' } : { status: 0, stdout: '[]', stderr: '' });
    const done = await rs.releaseStatus(project(), '1.6.3', { config: CONFIG, env: ENV, http: fakeJira([issue('OXS-1', 'Done')]).http, ghSpawn: broken, sleep: async () => {} });
    assert.equal(done.ready, false);
    assert.match(done.verdict, /não dá para afirmar: 1 leitura\(s\) falharam/);
  });

  it('issue links that cannot be read turn the follow-up column off with a note; no ALM → a clear error', async () => {
    const http = async (method, url) => (url.includes('/search/jql')
      ? { status: 200, json: { issues: [issue('OXS-1', 'Done')], isLast: true }, text: '' }
      : { status: 403, json: null, text: 'forbidden' });
    const gh = fakeGh([{ number: 10, title: 'Fecha OXS-1', body: '', headRefName: 'a', url: 'u', mergedAt: 'x' }]);
    const out = await rs.releaseStatus(project(), '1.6.3', { config: CONFIG, env: ENV, http, ghSpawn: gh.spawn, sleep: async () => {}, retries: 1 });
    assert.equal(out.follow_ups_read, false);
    assert.equal(out.cards[0].follow_ups, null);
    assert.ok(out.notes.some((n) => /follow-ups não lidos/.test(n)), out.notes.join('|'));
    assert.equal(out.ready, true);
    await assert.rejects(rs.releaseStatus(project(), '1.6.3', { config: {}, env: ENV }), /ALM não configurado/);
    await assert.rejects(rs.releaseStatus(project(), '1.6.3', { config: CONFIG, env: {} }), /JIRA_SITE/);
  });
});
