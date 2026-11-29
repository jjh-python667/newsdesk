import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import worker from '../src/worker.js';

const realFetch = globalThis.fetch;
const HOST = 'https://newsdesk.gongjiang667.workers.dev';
const CALLBACK = HOST + '/auth/github/callback';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const PROFILE_URL = 'https://api.github.com/user';

function stateDb() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      const statement = {
        args: [],
        bind(...args) {
          statement.args = args;
          return statement;
        },
        async run() {
          if (sql.includes('DELETE FROM oauth_states WHERE expires_at')) {
            for (const [key, row] of rows) if (row.expires_at <= statement.args[0]) rows.delete(key);
            return { meta: { changes: 1 }, results: [] };
          }
          if (sql.startsWith('INSERT INTO oauth_states')) {
            rows.set(statement.args[0], { code_verifier: statement.args[1], expires_at: statement.args[2] });
            return { meta: { changes: 1 }, results: [] };
          }
          return { meta: { changes: 0 }, results: [] };
        },
        async first() {
          if (sql.includes('DELETE FROM oauth_states WHERE state_hash')) {
            const [hash, now] = statement.args;
            const row = rows.get(hash);
            if (!row || row.expires_at <= now) return null;
            rows.delete(hash);
            return { code_verifier: row.code_verifier };
          }
          return null;
        },
        async all() {
          return { results: [] };
        },
      };
      return statement;
    },
  };
}

function githubEnv(db = stateDb(), extra = {}) {
  return {
    GITHUB_AUTH_ORIGIN: HOST,
    GITHUB_CLIENT_ID: 'Iv1.client',
    GITHUB_CLIENT_SECRET: 'test-client-secret',
    SESSION_SECRET: 'mock-signing-secret-fixture-not-for-use',
    ALLOWED_GITHUB_IDS: '341245804',
    DB: db,
    ...extra,
  };
}

function setCookies(response) {
  return response.headers.getSetCookie();
}

function cookieHeader(setCookie) {
  return setCookie.split(';')[0];
}

function assertHostCookie(header) {
  assert.match(header, /^__Host-[^=]+=/);
  assert.match(header, /Path=\/;/);
  assert.match(header, /HttpOnly/);
  assert.match(header, /Secure/);
  assert.match(header, /SameSite=Lax/);
  assert.equal(/\bDomain=/i.test(header), false);
}

async function startLogin(env) {
  const response = await worker.fetch(new Request(HOST + '/auth/github/start'), env, {});
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location'));
  assert.equal(location.origin + location.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(location.searchParams.get('client_id'), 'Iv1.client');
  assert.equal(location.searchParams.get('redirect_uri'), CALLBACK);
  assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(location.searchParams.has('scope'), false);
  assert.equal(location.href.includes('test-client-secret'), false);
  const state = location.searchParams.get('state');
  const oauth = setCookies(response).find((value) => value.startsWith('__Host-newsdesk_oauth='));
  assert.ok(oauth);
  assertHostCookie(oauth);
  assert.equal(cookieHeader(oauth).slice('__Host-newsdesk_oauth='.length), state);
  assert.equal(env.DB.rows.has(state), false);
  const verifier = [...env.DB.rows.values()][0].code_verifier;
  const digest = createHash('sha256').update(verifier).digest('base64url');
  assert.equal(location.searchParams.get('code_challenge'), digest);
  return { state, oauth: cookieHeader(oauth), verifier };
}

test('GitHub login', async (t) => {
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  await t.test('shows a login page and returns 401 for the API when Access is unset', async () => {
    const page = await worker.fetch(new Request(HOST + '/'), githubEnv(), {});
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /用 GitHub 登录/);
    assert.match(html, /action="\/auth\/github\/start"/);
    assert.equal(html.includes('立即采集'), false);

    const api = await worker.fetch(new Request(HOST + '/api/me'), githubEnv(), {});
    assert.equal(api.status, 401);
    assert.deepEqual(await api.json(), { error: 'unauthenticated' });
  });

  await t.test('does not start OAuth until the origin, secret, and numeric id are set', async () => {
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      throw new Error('should not fetch');
    };
    const response = await worker.fetch(new Request(HOST + '/auth/github/start'), githubEnv(stateDb(), {
      SESSION_SECRET: 'short',
    }), {});
    assert.equal(response.status, 503);
    assert.match(await response.text(), /还没有配置完成/);
    assert.equal(called, false);

    const username = await worker.fetch(new Request(HOST + '/auth/github/start'), githubEnv(stateDb(), {
      ALLOWED_GITHUB_IDS: 'jjh-python667',
    }), {});
    assert.equal(username.status, 503);

    const otherHost = await worker.fetch(new Request('https://newsdesk.example/auth/github/start'), githubEnv(), {});
    assert.equal(otherHost.status, 503);
    assert.equal(called, false);

    const posted = await worker.fetch(new Request(HOST + '/auth/github/start', { method: 'POST' }), githubEnv(), {});
    assert.equal(posted.status, 405);
  });

  await t.test('signs in only the configured numeric id and stores one-time D1 state', async () => {
    const env = githubEnv();
    const begun = await startLogin(env);
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), redirect: init && init.redirect, method: init && init.method, body: init && init.body, authorization: init && init.headers && init.headers.authorization || '' });
      if (String(url) === TOKEN_URL) return Response.json({ access_token: 'token-test', token_type: 'bearer' });
      if (String(url) === PROFILE_URL) return Response.json({ id: 341245804, login: 'renamed-account' });
      throw new Error('unexpected fetch ' + url);
    };

    const mismatch = await worker.fetch(new Request(`${HOST}/auth/github/callback?code=abc&state=${'a'.repeat(43)}`, {
      headers: { cookie: begun.oauth },
    }), env, {});
    assert.equal(mismatch.status, 400);
    assert.equal(env.DB.rows.size, 1);
    assert.equal(seen.length, 0);

    const response = await worker.fetch(new Request(`${HOST}/auth/github/callback?code=auth-code&state=${begun.state}`, {
      headers: { cookie: begun.oauth },
    }), env, {});
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    const session = setCookies(response).find((value) => value.startsWith('__Host-newsdesk_session=') && !/Max-Age=0/.test(value));
    assert.ok(session);
    assertHostCookie(session);
    assert.match(session, /Max-Age=2592000/);
    assert.deepEqual(seen.map((call) => call.redirect), ['manual', 'manual']);
    assert.equal(seen[0].method, 'POST');
    assert.equal(String(seen[0].body).includes('code_verifier=' + begun.verifier), true);
    assert.equal(String(seen[0].body).includes('scope='), false);
    assert.equal(String(seen[0].body).includes('redirect_uri=' + encodeURIComponent(CALLBACK)), true);
    assert.equal(env.DB.rows.size, 0);

    const replay = await worker.fetch(new Request(`${HOST}/auth/github/callback?code=auth-code&state=${begun.state}`, {
      headers: { cookie: begun.oauth },
    }), env, {});
    assert.equal(replay.status, 400);
    assert.equal(seen.length, 2);

    const cookie = cookieHeader(session);
    const page = await worker.fetch(new Request(HOST + '/', { headers: { cookie } }), env, {});
    assert.equal(page.status, 200);
    const appHtml = await page.text();
    assert.match(appHtml, /立即采集/);
    assert.match(appHtml, /id="logout" href="\/auth\/logout" hidden/);
    assert.match(appHtml, /provider==='github'/);
    const me = await worker.fetch(new Request(HOST + '/api/me', { headers: { cookie } }), env, {});
    assert.deepEqual(await me.json(), { provider: 'github', id: '341245804' });

    const csrf = await worker.fetch(new Request(HOST + '/api/collect', { method: 'POST', headers: { cookie } }), env, {});
    assert.equal(csrf.status, 403);
    assert.deepEqual(await csrf.json(), { error: 'csrf check failed' });

    const removed = githubEnv(env.DB, { ALLOWED_GITHUB_IDS: '341245805' });
    const kicked = await worker.fetch(new Request(HOST + '/api/articles', { headers: { cookie } }), removed, {});
    assert.equal(kicked.status, 401);
    assert.match(setCookies(kicked)[0], /__Host-newsdesk_session=;/);
    assert.match(setCookies(kicked)[0], /Max-Age=0/);

    const logout = await worker.fetch(new Request(HOST + '/auth/logout', { headers: { cookie } }), env, {});
    assert.equal(logout.status, 302);
    assert.equal(logout.headers.get('location'), '/');
    const cleared = setCookies(logout).find((value) => value.startsWith('__Host-newsdesk_session='));
    assert.match(cleared, /Max-Age=0/);
    assertHostCookie(cleared);
    const loggedOut = await worker.fetch(new Request(HOST + '/'), env, {});
    assert.match(await loggedOut.text(), /用 GitHub 登录/);
  });

  await t.test('rejects a matching username when the numeric id is different', async () => {
    const env = githubEnv();
    const { state, oauth } = await startLogin(env);
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), redirect: init && init.redirect });
      if (String(url) === TOKEN_URL) return Response.json({ access_token: 'token-test' });
      if (String(url) === PROFILE_URL) return Response.json({ id: 999999, login: 'jjh-python667' });
      throw new Error('unexpected fetch ' + url);
    };
    const response = await worker.fetch(new Request(`${HOST}/auth/github/callback?code=abc&state=${state}`, {
      headers: { cookie: oauth },
    }), env, {});
    assert.equal(response.status, 403);
    assert.match(await response.text(), /不能登录/);
    assert.deepEqual(seen.map((call) => call.redirect), ['manual', 'manual']);
    assert.equal(setCookies(response).some((value) => /^__Host-newsdesk_session=[^;]/.test(value)), false);
    assert.equal(env.DB.rows.size, 0);
  });

  await t.test('does not follow a redirect from the token or profile endpoint', async () => {
    const env = githubEnv();
    const first = await startLogin(env);
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), redirect: init && init.redirect, authorization: init && init.headers && init.headers.authorization || '' });
      if (String(url) === TOKEN_URL) {
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } });
      }
      throw new Error('followed redirect to ' + url);
    };
    const refused = await worker.fetch(new Request(`${HOST}/auth/github/callback?code=abc&state=${first.state}`, {
      headers: { cookie: first.oauth },
    }), env, {});
    assert.equal(refused.status, 502);
    assert.equal(refused.headers.get('location'), null);
    assert.deepEqual(seen, [{ url: TOKEN_URL, redirect: 'manual', authorization: '' }]);
    assert.equal(setCookies(refused).some((value) => /^__Host-newsdesk_session=[^;]/.test(value)), false);

    const second = await startLogin(env);
    seen.length = 0;
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), redirect: init && init.redirect, authorization: init && init.headers && init.headers.authorization || '' });
      if (String(url) === TOKEN_URL) return Response.json({ access_token: 'token-test' });
      if (String(url) === PROFILE_URL) {
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/profile' } });
      }
      throw new Error('followed redirect to ' + url);
    };
    const profile = await worker.fetch(new Request(`${HOST}/auth/github/callback?code=abc&state=${second.state}`, {
      headers: { cookie: second.oauth },
    }), env, {});
    assert.equal(profile.status, 502);
    assert.equal(profile.headers.get('location'), null);
    assert.equal(seen.length, 2);
    assert.equal(seen[1].authorization, 'Bearer token-test');
    assert.equal(seen.every((call) => call.redirect === 'manual'), true);
    assert.equal(seen.some((call) => call.url.includes('evil.example')), false);
  });

  await t.test('keeps Access in front when both Access variables are set', async () => {
    const response = await worker.fetch(new Request(HOST + '/'), githubEnv(stateDb(), {
      TEAM_DOMAIN: 'team.example',
      ACCESS_AUD: 'aud',
    }), {});
    assert.equal(response.status, 403);
    const text = await response.text();
    assert.match(text, /Cloudflare Access/);
    assert.equal(text.includes('用 GitHub 登录'), false);

    const forced = await worker.fetch(new Request(HOST + '/'), githubEnv(stateDb(), {
      AUTH_MODE: 'github',
      TEAM_DOMAIN: 'team.example',
      ACCESS_AUD: 'aud',
      GITHUB_CLIENT_ID: '',
    }), {});
    assert.match(await forced.text(), /用 GitHub 登录/);
  });

  await t.test('keeps the internal collector on its own secret', async () => {
    const denied = await worker.fetch(new Request('https://newsdesk.internal/internal/collect?id=4', { method: 'POST' }), githubEnv(), {});
    assert.equal(denied.status, 403);
    const opened = await worker.fetch(new Request('https://newsdesk.internal/internal/collect?id=4', {
      method: 'POST',
      headers: { 'x-internal-key': 'secret' },
    }), githubEnv(stateDb(), { INTERNAL_KEY: 'secret' }), {});
    assert.equal(opened.status, 200);
    assert.deepEqual(await opened.json(), { id: 4, ok: false, error: 'source not found' });
  });
});
