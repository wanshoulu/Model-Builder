'use strict';

// 单点登录（通用 OIDC 授权码流程，无第三方依赖）：
// 环境变量：SSO_ENABLED=1｜SSO_AUTHORIZE_URL｜SSO_TOKEN_URL｜SSO_USERINFO_URL｜SSO_CLIENT_ID｜SSO_CLIENT_SECRET
// 可选：SSO_REDIRECT_URI（默认按请求 Host 推导）、SSO_SCOPES（默认 openid profile email）、
//       SSO_BUTTON_LABEL、SSO_DEFAULT_ROLE（member/admin/viewer，默认 member）、
//       SSO_ALLOWED_DOMAINS（逗号分隔邮箱域名白名单）、SSO_AUTO_CREATE=0（禁止自动建号）
// 登录：/api/auth/sso/login?next=/ → 跳转 IdP → /api/auth/sso/callback?code&state → 签发 mt_user cookie。
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const USERS = require('./users');

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_STATES = 500;
const MAX_BODY = 256 * 1024;
const sanitizeNext = v => {
  const s = String(v == null ? '' : v);
  if (/^\/[A-Za-z0-9._\-\/]*$/.test(s) && !/^\/\//.test(s)) return s;
  return '/tools/model-training.html';
};

function config(env) {
  env = env || process.env;
  const enabled = /^(1|true|on|yes)$/i.test(String(env.SSO_ENABLED || '').trim());
  const role = String(env.SSO_DEFAULT_ROLE || '').trim() || 'member';
  return {
    enabled: enabled,
    authorizeUrl: String(env.SSO_AUTHORIZE_URL || '').trim(),
    tokenUrl: String(env.SSO_TOKEN_URL || '').trim(),
    userinfoUrl: String(env.SSO_USERINFO_URL || '').trim(),
    clientId: String(env.SSO_CLIENT_ID || '').trim(),
    clientSecret: String(env.SSO_CLIENT_SECRET || '').trim(),
    redirectUri: String(env.SSO_REDIRECT_URI || '').trim(),
    scopes: String(env.SSO_SCOPES || '').trim() || 'openid profile email',
    label: String(env.SSO_BUTTON_LABEL || '').trim() || '使用 SSO 登录',
    defaultRole: ['admin', 'member', 'viewer'].includes(role) ? role : 'member',
    allowedDomains: String(env.SSO_ALLOWED_DOMAINS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    autoCreate: !/^(0|false|off|no)$/i.test(String(env.SSO_AUTO_CREATE == null ? '1' : env.SSO_AUTO_CREATE).trim()),
  };
}

function isReady(cfg) {
  return !!(cfg && cfg.enabled && cfg.authorizeUrl && cfg.tokenUrl && cfg.userinfoUrl && cfg.clientId && cfg.clientSecret);
}

function deriveRedirectUri(cfg, req) {
  if (cfg.redirectUri) return cfg.redirectUri;
  const proto = (req.socket && req.socket.encrypted) ? 'https'
    : (process.env.MT_TRUST_PROXY === '1' && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? 'https' : 'http');
  const host = String(req.headers.host || 'localhost');
  return proto + '://' + host + '/api/auth/sso/callback';
}

function httpJson(urlStr, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(String(urlStr)); } catch (e) { return reject(new Error('SSO 端点地址非法')); }
    if (!/^https?:$/.test(u.protocol)) return reject(new Error('SSO 端点协议不支持'));
    const lib = u.protocol === 'https:' ? https : http;
    const headers = Object.assign({ 'Accept': 'application/json' }, o.headers || {});
    const payload = o.body == null ? null : Buffer.from(String(o.body));
    if (payload) headers['Content-Length'] = payload.length;
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: o.method || 'GET', headers: headers, timeout: o.timeoutMs || 10000,
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', c => {
        size += c.length;
        if (size > MAX_BODY) { req.destroy(new Error('SSO 响应过大')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON */ }
        resolve({ status: res.statusCode || 0, headers: res.headers, text: text, json: json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('SSO 请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ── 一次性 state（内存保存，10 分钟过期，防止 CSRF 重放）──
const pendingStates = new Map();
function issueState(next) {
  const now = Date.now();
  for (const [k, v] of pendingStates) if (v.exp < now) pendingStates.delete(k);
  while (pendingStates.size >= MAX_STATES) {
    const first = pendingStates.keys().next().value;
    if (first == null) break;
    pendingStates.delete(first);
  }
  const state = crypto.randomBytes(24).toString('hex');
  pendingStates.set(state, { exp: now + STATE_TTL_MS, next: sanitizeNext(next) });
  return state;
}
function consumeState(state) {
  const s = String(state == null ? '' : state);
  if (!s || !pendingStates.has(s)) return null;
  const v = pendingStates.get(s);
  pendingStates.delete(s);
  if (!v || v.exp < Date.now()) return null;
  return v;
}

function buildAuthorizeUrl(cfg, state, redirectUri) {
  const u = new URL(cfg.authorizeUrl);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', cfg.clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('scope', cfg.scopes);
  u.searchParams.set('state', state);
  return u.toString();
}

// 从 userinfo 里取登录名：preferred_username → 邮箱本地部分 → name → sso_<sub>
function identityName(claims) {
  const c = claims || {};
  const cands = [];
  if (c.preferred_username) cands.push(String(c.preferred_username));
  if (c.email) cands.push(String(c.email).split('@')[0]);
  if (c.name) cands.push(String(c.name));
  if (c.sub) cands.push('sso_' + String(c.sub));
  for (const raw of cands) {
    let s = String(raw || '').trim();
    if (s.indexOf('@') > 0) s = s.split('@')[0];
    s = s.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 32);
    if (!/[A-Za-z0-9]/.test(s)) continue;
    if (s.length === 1) s = 'u_' + s;
    if (s.length >= 2 && /^[A-Za-z0-9_.-]{2,32}$/.test(s)) return s;
  }
  return '';
}

function jsonReply(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json;charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// 处理 /api/auth/sso/*（无需令牌）。ctx: { authToken, cookieSecureSuffix, ip, audit, envAdminName }
async function handleSso(req, res, url, ctx) {
  ctx = ctx || {};
  const cfg = config(process.env);
  const p = url.pathname;
  if (p === '/api/auth/sso/status') {
    const ready = isReady(cfg);
    jsonReply(res, 200, { ok: true, enabled: ready, label: cfg.label, loginUrl: ready ? '/api/auth/sso/login' : '' });
    return;
  }
  if (p === '/api/auth/sso/login') {
    if (!isReady(cfg)) { jsonReply(res, 404, { ok: false, error: 'SSO 未启用，请配置 SSO_ENABLED 及 SSO_* 环境变量' }); return; }
    const state = issueState(url.searchParams.get('next') || '');
    const redirectUri = deriveRedirectUri(cfg, req);
    let target;
    try { target = buildAuthorizeUrl(cfg, state, redirectUri); } catch (e) {
      jsonReply(res, 500, { ok: false, error: 'SSO 授权地址配置错误' }); return;
    }
    res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (p === '/api/auth/sso/callback') {
    const audit = ctx.audit || { record: function () {} };
    const fail = (status, error, detail) => {
      try { audit.record({ event: 'auth.login_failed', actor: '(sso)', ip: ctx.ip || '?', method: 'GET', path: p, status: status, detail: detail || error }); } catch (e) {}
      jsonReply(res, status, { ok: false, error: error });
    };
    if (!isReady(cfg)) return fail(404, 'SSO 未启用');
    const err = url.searchParams.get('error');
    if (err) return fail(401, '身份提供方拒绝登录：' + String(err).slice(0, 100), 'IdP error');
    const code = url.searchParams.get('code');
    const st = consumeState(url.searchParams.get('state'));
    if (!st) return fail(400, 'SSO 状态校验失败或已过期，请重新发起登录');
    if (!code) return fail(400, '缺少授权码');
    const redirectUri = deriveRedirectUri(cfg, req);
    let tokenRes;
    try {
      const form = new URLSearchParams({
        grant_type: 'authorization_code', code: String(code),
        redirect_uri: redirectUri, client_id: cfg.clientId, client_secret: cfg.clientSecret,
      }).toString();
      tokenRes = await httpJson(cfg.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
        body: form,
      });
    } catch (e) { return fail(502, '换取 SSO 令牌失败：' + (e && e.message || e)); }
    if (tokenRes.status < 200 || tokenRes.status >= 300 || !tokenRes.json || !tokenRes.json.access_token) {
      return fail(401, 'SSO 令牌交换失败（HTTP ' + tokenRes.status + '）', 'token exchange failed');
    }
    let infoRes;
    try {
      infoRes = await httpJson(cfg.userinfoUrl, { headers: { 'Authorization': 'Bearer ' + tokenRes.json.access_token } });
    } catch (e) { return fail(502, '获取 SSO 用户信息失败：' + (e && e.message || e)); }
    if (infoRes.status < 200 || infoRes.status >= 300 || !infoRes.json) {
      return fail(401, 'SSO 用户信息获取失败（HTTP ' + infoRes.status + '）', 'userinfo failed');
    }
    const claims = infoRes.json;
    const email = String(claims.email || '').trim().toLowerCase();
    if (cfg.allowedDomains.length) {
      const domain = email.indexOf('@') > 0 ? email.split('@').pop() : '';
      if (!domain || !cfg.allowedDomains.includes(domain)) {
        return fail(403, '该邮箱域名不在 SSO 允许范围内');
      }
    }
    const name = identityName(claims);
    if (!name) return fail(401, '无法从 SSO 用户信息中确定用户名');
    const envAdminName = String(ctx.envAdminName || process.env.MT_USERNAME || 'admin');
    let cookie;
    let role;
    if (name.toLowerCase() === envAdminName.toLowerCase()) {
      cookie = 'mt_token=' + encodeURIComponent(ctx.authToken || '');
      role = 'admin';
    } else {
      let u = USERS.getUser(name);
      if (!u) {
        if (!cfg.autoCreate) return fail(403, '该 SSO 账号尚未开通，请联系管理员');
        const rnd = crypto.randomBytes(24).toString('base64url');
        const r = USERS.createUser(name, rnd, cfg.defaultRole, '', null);
        if (r.error) return fail(400, '创建 SSO 用户失败：' + r.error);
        u = r.user;
      }
      role = u.role;
      cookie = 'mt_user=' + encodeURIComponent(USERS.signSession(ctx.authToken || '', name));
    }
    try {
      audit.record({ event: 'auth.login_ok', actor: name, ip: ctx.ip || '?', method: 'GET', path: p, status: 200, detail: 'SSO 登录成功' });
    } catch (e) { /* 审计失败不影响登录 */ }
    const secure = typeof ctx.cookieSecureSuffix === 'function' ? ctx.cookieSecureSuffix(req) : '';
    res.writeHead(302, {
      'Location': sanitizeNext(st.next),
      'Set-Cookie': cookie + '; Path=/; Max-Age=15552000; HttpOnly; SameSite=Lax' + secure,
      'Cache-Control': 'no-store',
    });
    res.end();
    return;
  }
  jsonReply(res, 404, { ok: false, error: 'Not Found' });
}

module.exports = {
  config: config, isReady: isReady, handleSso: handleSso, buildAuthorizeUrl: buildAuthorizeUrl,
  identityName: identityName, sanitizeNext: sanitizeNext, deriveRedirectUri: deriveRedirectUri,
  issueState: issueState, consumeState: consumeState,
};
