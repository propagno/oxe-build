'use strict';

// 1.23.1 hygiene items from the OxeSpace backlog of 29/11/2026.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const LIB = path.join(__dirname, '..', 'bin', 'lib');
const alm = require(path.join(LIB, 'oxe-alm.cjs'));

const jiraCfg = () => alm.almConfig({ alm: { provider: 'jira', jira: { project: 'OXE' } } }, { defaultProgram: 'p' });
const basicUser = (headers) => Buffer.from(String(headers.Authorization).replace(/^Basic /, ''), 'base64').toString('utf8');

describe('item 10 — credenciais do Jira lidas na hora da chamada', () => {
  it('um env explícito é usado como veio, mesmo com leitor de usuário', () => {
    const env = { JIRA_API_TOKEN: 'velho' };
    const out = alm.credentialEnv(['JIRA_API_TOKEN'], { env, userEnv: () => 'novo' });
    assert.equal(out, env);
  });

  it('sem env explícito, o valor da variável de usuário vence o do processo', async () => {
    const saved = { s: process.env.JIRA_SITE, e: process.env.JIRA_EMAIL, t: process.env.JIRA_API_TOKEN };
    process.env.JIRA_SITE = 'https://example.atlassian.net';
    process.env.JIRA_EMAIL = 'a@b.c';
    process.env.JIRA_API_TOKEN = 'velho';
    try {
      const userEnv = (n) => (n === 'JIRA_API_TOKEN' ? 'novo' : null);
      let seen = null;
      const http = async (method, url, headers) => { seen = headers; return { status: 200, json: {}, text: '{}' }; };
      const rest = alm.jiraRest(jiraCfg(), { http, userEnv });
      await rest.request('GET', `${rest.site}/rest/api/3/myself`);
      assert.equal(basicUser(seen), 'a@b.c:novo');
      assert.equal(rest.site, 'https://example.atlassian.net');
      // the runtime layers pass process.env itself down: still resolved
      assert.equal(alm.credentialEnv(['JIRA_API_TOKEN'], { env: process.env, userEnv }).JIRA_API_TOKEN, 'novo');
      // the provider resolves the same way
      const prov = alm.provider(jiraCfg(), { http, userEnv });
      assert.equal(prov.name, 'jira');
      // a reader that fails falls back silently to process.env
      const env2 = alm.credentialEnv(['JIRA_API_TOKEN'], { userEnv: () => { throw new Error('reg'); } });
      assert.equal(env2.JIRA_API_TOKEN, 'velho');
      // off Windows without an injected reader, process.env as is
      assert.equal(alm.credentialEnv(['JIRA_API_TOKEN'], { platform: 'linux' }), process.env);
      // OXE_ALM_USER_ENV=0 turns the registry read off (a hermetic child process)
      process.env.OXE_ALM_USER_ENV = '0';
      try { assert.equal(alm.credentialEnv(['JIRA_API_TOKEN'], { platform: 'win32' }), process.env); } finally { delete process.env.OXE_ALM_USER_ENV; }
    } finally {
      for (const [k, v] of [['JIRA_SITE', saved.s], ['JIRA_EMAIL', saved.e], ['JIRA_API_TOKEN', saved.t]]) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  it('o 401 continua a dizer qual variável ficou velha (env explícito)', async () => {
    const env = { JIRA_SITE: 'https://example.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 'velho' };
    const http = async () => ({ status: 401, json: null, text: '' });
    const rest = alm.jiraRest(jiraCfg(), { http, env, userEnv: (n) => (n === 'JIRA_API_TOKEN' ? 'novo' : env[n]) });
    await assert.rejects(rest.request('GET', `${env.JIRA_SITE}/rest/api/3/myself`), /JIRA_API_TOKEN neste processo difere/);
  });
});
