// GitHub OAuth for the personal reader.
// One numeric GitHub id, PKCE S256, one-time D1 state, HMAC session cookie.
// Workers reject redirect: "error". Every GitHub fetch uses redirect: "manual"
// and a 3xx response is discarded instead of followed.
//
// Current production callback, for GITHUB_AUTH_ORIGIN
// https://newsdesk.gongjiang667.workers.dev :
// https://newsdesk.gongjiang667.workers.dev/auth/github/callback
// A different host must set its own GITHUB_AUTH_ORIGIN. There is no second default host.

const SESSION_COOKIE = '__Host-newsdesk_session';
const OAUTH_COOKIE = '__Host-newsdesk_oauth';
const START_PATH = '/auth/github/start';
const CALLBACK_PATH = '/auth/github/callback';
const LOGOUT_PATH = '/auth/logout';
const STATE_TTL = 600;
const SESSION_TTL = 30 * 24 * 60 * 60;
const GITHUB_TIMEOUT_MS = 10_000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const CODE = /^[A-Za-z0-9._~-]{1,1024}$/;
const DELETE_EXPIRED = 'DELETE FROM oauth_states WHERE expires_at <= ?';
const INSERT_STATE = 'INSERT INTO oauth_states (state_hash, code_verifier, expires_at) VALUES (?, ?, ?)';
const CONSUME_STATE = 'DELETE FROM oauth_states WHERE state_hash = ? AND expires_at > ? RETURNING code_verifier';
const encoder = new TextEncoder();

export function accessEnabled(env) {
  return Boolean(env && env.TEAM_DOMAIN && env.ACCESS_AUD);
}

export function resolveAuthMode(env) {
  const explicit = env && typeof env.AUTH_MODE === 'string' ? env.AUTH_MODE.trim() : '';
  if (explicit === 'github' || explicit === 'access') return explicit;
  if (explicit) return 'invalid';
  return accessEnabled(env) ? 'access' : 'github';
}

export function clearSessionCookie() {
  return cookie(SESSION_COOKIE, '', 0);
}

function clearOAuthCookie() {
  return cookie(OAUTH_COOKIE, '', 0);
}

function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function readCookie(request, name) {
  const prefix = name + '=';
  const found = (request.headers.get('cookie') || '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(prefix));
  return found.length === 1 ? found[0].slice(prefix.length) : '';
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function b64u(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function b64uDecode(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('bad encoding');
  let padded = value.replaceAll('-', '+').replaceAll('_', '/');
  while (padded.length % 4) padded += '=';
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function randomToken() {
  return b64u(crypto.getRandomValues(new Uint8Array(32)));
}

async function sha256(value) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

async function sha256Hex(value) {
  return [...await sha256(value)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function allowedId(env) {
  const allowed = typeof env.ALLOWED_GITHUB_IDS === 'string' ? env.ALLOWED_GITHUB_IDS.trim() : '';
  if (!/^[1-9]\d{0,15}$/.test(allowed) || !Number.isSafeInteger(Number(allowed))) return '';
  return allowed;
}

function canonicalOrigin(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.origin !== value) return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

export async function githubConfig(env, requestUrl) {
  const origin = canonicalOrigin(env && env.GITHUB_AUTH_ORIGIN);
  const clientId = typeof env.GITHUB_CLIENT_ID === 'string' ? env.GITHUB_CLIENT_ID.trim() : '';
  const clientSecret = env && env.GITHUB_CLIENT_SECRET;
  const secret = env && env.SESSION_SECRET;
  const id = allowedId(env);
  if (!origin || requestUrl.protocol !== 'https:' || origin !== requestUrl.origin) return null;
  if (!clientId || clientId.length > 200) return null;
  if (typeof clientSecret !== 'string' || !clientSecret.trim()) return null;
  if (typeof secret !== 'string' || encoder.encode(secret).byteLength < 32) return null;
  if (!id) return null;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
  return { origin, clientId, clientSecret, allowedId: id, key };
}

function signatureInput(cfg, purpose, value) {
  return encoder.encode('newsdesk:v1:' + purpose + ':' + cfg.origin + ':' + value);
}

async function sign(cfg, purpose, value, ttl) {
  const data = value + '.' + (nowSec() + ttl);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', cfg.key, signatureInput(cfg, purpose, data)));
  return data + '.' + b64u(mac);
}

async function verify(cfg, purpose, token) {
  const match = /^([A-Za-z0-9_-]{1,43})\.(\d{1,13})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match || Number(match[2]) <= nowSec()) return null;
  let mac;
  try {
    mac = b64uDecode(match[3]);
  } catch {
    return null;
  }
  if (mac.length !== 32 || b64u(mac) !== match[3]) return null;
  const data = match[1] + '.' + match[2];
  const valid = await crypto.subtle.verify('HMAC', cfg.key, mac, signatureInput(cfg, purpose, data));
  return valid ? match[1] : null;
}

export async function readGitHubSession(request, cfg) {
  const header = request.headers.get('cookie') || '';
  const present = header.split(';').some((part) => part.trim().startsWith(SESSION_COOKIE + '='));
  const token = readCookie(request, SESSION_COOKIE);
  if (!present) return { ok: false, clear: false };
  if (!token) return { ok: false, clear: true };
  try {
    const id = await verify(cfg, 'session', token);
    if (id !== cfg.allowedId) return { ok: false, clear: true };
    return { ok: true, id, clear: false };
  } catch {
    return { ok: false, clear: true };
  }
}

function pageHeaders(cookies = []) {
  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  });
  for (const value of cookies) headers.append('set-cookie', value);
  return headers;
}

function authPage(status, paragraph, { retry = false, cookies = [] } = {}) {
  const button = retry
    ? '<form action="/auth/github/start" method="get"><button type="submit">用 GitHub 登录</button></form>'
    : '';
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>登录 · 资讯台</title><style>
    :root{color-scheme:light dark;--paper:#f4f3ed;--ink:#20251f;--muted:#626b5b;--line:#d7d9cd;--accent:#ddeb63}
    @media(prefers-color-scheme:dark){:root{--paper:#1b201b;--ink:#eff0e6;--muted:#a0a796;--line:#3d4539;--accent:#ddeb63}}
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--paper);color:var(--ink);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
    main{box-sizing:border-box;width:min(100%,24rem);padding:32px 24px;text-align:center}
    h1{margin:0 0 8px;font-size:28px;font-weight:600;letter-spacing:.04em}
    p{margin:0;color:var(--muted)}
    button{margin-top:20px;border:1px solid var(--ink);background:var(--accent);color:#20251f;padding:10px 18px;font:inherit;cursor:pointer}
  </style></head><body><main><h1>资讯台</h1><p>${paragraph}</p>${button}</main></body></html>`;
  return new Response(html, { status, headers: pageHeaders(cookies) });
}

export function loginPage() {
  return authPage(200, '只对指定的 GitHub 账号开放。', { retry: true });
}

export function authFailurePage() {
  return authPage(503, '登录没有完成，请稍后再试。', { retry: true });
}

function notConfiguredPage() {
  return authPage(503, '登录还没有配置完成。请核对当前网址和 GITHUB_AUTH_ORIGIN 是同一个 https 来源。');
}

function redirect(location, cookies) {
  const headers = new Headers({
    location,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  for (const value of cookies) headers.append('set-cookie', value);
  return new Response(null, { status: 302, headers });
}

function methodNotAllowed(allow) {
  return new Response('method not allowed', {
    status: 405,
    headers: { allow, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function redirected(response) {
  return response.type === 'opaqueredirect' || response.status === 0 || (response.status >= 300 && response.status < 400);
}

function githubFetch(url, init) {
  return fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    redirect: 'manual',
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
}

async function githubUserId(cfg, code, verifier) {
  const tokenResponse = await githubFetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'Newsdesk',
    },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code,
      redirect_uri: cfg.origin + CALLBACK_PATH,
      code_verifier: verifier,
    }),
  });
  if (redirected(tokenResponse) || !tokenResponse.ok) {
    await tokenResponse.body?.cancel();
    return null;
  }
  const payload = await tokenResponse.json().catch(() => null);
  const accessToken = payload && payload.access_token;
  if (!payload || payload.error || typeof accessToken !== 'string' || !accessToken || accessToken.length > 2048) return null;
  const userResponse = await githubFetch('https://api.github.com/user', {
    method: 'GET',
    headers: {
      authorization: 'Bearer ' + accessToken,
      accept: 'application/vnd.github+json',
      'user-agent': 'Newsdesk',
    },
  });
  if (redirected(userResponse) || !userResponse.ok) {
    await userResponse.body?.cancel();
    return null;
  }
  const user = await userResponse.json().catch(() => null);
  const id = user && user.id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null;
  return String(id);
}

async function startGitHub(env, cfg) {
  const state = randomToken();
  const verifier = randomToken();
  const issued = nowSec();
  await env.DB.prepare(DELETE_EXPIRED).bind(issued).run();
  await env.DB.prepare(INSERT_STATE).bind(await sha256Hex(state), verifier, issued + STATE_TTL).run();
  const authorize = new URL('https://github.com/login/oauth/authorize');
  authorize.search = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.origin + CALLBACK_PATH,
    state,
    code_challenge: b64u(await sha256(verifier)),
    code_challenge_method: 'S256',
  }).toString();
  return redirect(authorize.href, [cookie(OAUTH_COOKIE, state, STATE_TTL)]);
}

async function finishGitHub(request, env, cfg, url) {
  const state = url.searchParams.get('state') || '';
  const cookieState = readCookie(request, OAUTH_COOKIE);
  const cookies = [clearOAuthCookie()];
  if (!TOKEN.test(state) || !TOKEN.test(cookieState) || !safeEqual(state, cookieState)) {
    return authPage(400, '登录没有完成，请重新试一次。', { retry: true, cookies });
  }
  const row = await env.DB.prepare(CONSUME_STATE).bind(await sha256Hex(state), nowSec()).first();
  if (!row || typeof row.code_verifier !== 'string' || !TOKEN.test(row.code_verifier)) {
    return authPage(400, '登录没有完成，请重新试一次。', { retry: true, cookies });
  }
  const code = url.searchParams.get('code') || '';
  if (url.searchParams.get('error') || !CODE.test(code)) {
    return authPage(400, '登录没有完成，请重新试一次。', { retry: true, cookies });
  }
  const id = await githubUserId(cfg, code, row.code_verifier);
  if (!id) return authPage(502, '无法完成 GitHub 登录，请稍后重试。', { retry: true, cookies });
  if (id !== cfg.allowedId) {
    return authPage(403, '这个 GitHub 账号不能登录资讯台。', { cookies: [...cookies, clearSessionCookie()] });
  }
  return redirect('/', [...cookies, cookie(SESSION_COOKIE, await sign(cfg, 'session', id, SESSION_TTL), SESSION_TTL)]);
}

export async function handleGitHubAuth(request, env, url) {
  if (url.pathname === LOGOUT_PATH) {
    if (request.method !== 'GET' && request.method !== 'POST') return methodNotAllowed('GET, POST');
    return redirect('/', [clearSessionCookie(), clearOAuthCookie()]);
  }
  if (request.method !== 'GET') return methodNotAllowed('GET');
  const cfg = await githubConfig(env, url);
  if (!cfg || !env.DB) return notConfiguredPage();
  if (url.pathname === START_PATH) return startGitHub(env, cfg);
  if (url.pathname === CALLBACK_PATH) return finishGitHub(request, env, cfg, url);
  return new Response('not found', { status: 404, headers: { 'cache-control': 'no-store' } });
}
