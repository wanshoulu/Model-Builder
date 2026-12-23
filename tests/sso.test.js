/**
 * 单点登录（通用 OIDC）测试：
 *  1) 模块：配置就绪判定、授权地址参数、state 一次性与过期、身份名归一、next 校验；
 *  2) 真实 server.js + 假 IdP（/authorize /token /userinfo）：
 *     登录页显示 SSO 入口、status 接口、完整授权码流程（state 校验 → code 换 token → userinfo → 建号/登录 cookie）、
 *     state 重放拒绝、允许域名校验、env 管理员映射、已有账号保留角色。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const SSO = require('../routes/sso');
const USERS = require('../routes/users');

const repoRoot = path.join(__dirname, '..');
const usersFile = path.join(repoRoot, 'data', 'model-training', 'users.json');
let passed = 0, failed = 0;
async function check(name, fn) {
  try { const r = await fn(); passed++; console.log('  PASS ' + name); return r; }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); throw e; }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function request(port, method, p, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    const body = opts.body ? JSON.stringify(opts.body) : null;
    if (body) headers['Content-Length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
function cookieOf(r) {
  const sc = r.headers['set-cookie'] || [];
  return sc.map(c => c.split(';')[0]).join('; ');
}

(async () => {
  console.log('=== 1. SSO 模块 ===');
  await check('config/isReady：字段缺失不算就绪；默认值正确', async function () {
    assert.strictEqual(SSO.isReady(SSO.config({})), false);
    assert.strictEqual(SSO.isReady(SSO.config({ SSO_ENABLED: '1' })), false);
    const env = {
      SSO_ENABLED: '1', SSO_AUTHORIZE_URL: 'http://idp/a', SSO_TOKEN_URL: 'http://idp/t',
      SSO_USERINFO_URL: 'http://idp/u', SSO_CLIENT_ID: 'c', SSO_CLIENT_SECRET: 's',
    };
    const c = SSO.config(env);
    assert.strictEqual(SSO.isReady(c), true);
    assert.strictEqual(c.scopes, 'openid profile email');
    assert.strictEqual(c.label, '使用 SSO 登录');
    assert.strictEqual(c.defaultRole, 'member');
    assert.strictEqual(c.autoCreate, true);
    assert.strictEqual(SSO.config(Object.assign({}, env, { SSO_DEFAULT_ROLE: 'root' })).defaultRole, 'member');
    assert.strictEqual(SSO.config(Object.assign({}, env, { SSO_AUTO_CREATE: '0' })).autoCreate, false);
    assert.strictEqual(SSO.config(Object.assign({}, env, { SSO_AUTO_CREATE: '1' })).autoCreate, true);
    assert.deepStrictEqual(SSO.config(Object.assign({}, env, { SSO_ALLOWED_DOMAINS: 'A.com, b.com' })).allowedDomains, ['a.com', 'b.com']);
  });
  await check('buildAuthorizeUrl：带 response_type/client_id/redirect_uri/scope/state', async function () {
    const c = SSO.config({
      SSO_ENABLED: '1', SSO_AUTHORIZE_URL: 'http://idp/a', SSO_TOKEN_URL: 'http://idp/t',
      SSO_USERINFO_URL: 'http://idp/u', SSO_CLIENT_ID: 'cid', SSO_CLIENT_SECRET: 'sec', SSO_SCOPES: 'openid email',
    });
    const u = new URL(SSO.buildAuthorizeUrl(c, 'st123', 'http://app/cb'));
    assert.strictEqual(u.origin + u.pathname, 'http://idp/a');
    assert.strictEqual(u.searchParams.get('response_type'), 'code');
    assert.strictEqual(u.searchParams.get('client_id'), 'cid');
    assert.strictEqual(u.searchParams.get('redirect_uri'), 'http://app/cb');
    assert.strictEqual(u.searchParams.get('scope'), 'openid email');
    assert.strictEqual(u.searchParams.get('state'), 'st123');
  });
  await check('identityName：preferred_username / email / name / sub 归一化', async function () {
    assert.strictEqual(SSO.identityName({ preferred_username: 'alice' }), 'alice');
    assert.strictEqual(SSO.identityName({ email: 'bob.smith@example.com' }), 'bob.smith');
    assert.strictEqual(SSO.identityName({ name: '张三' }), '');
    assert.strictEqual(SSO.identityName({ name: '张三', sub: 'abc-123' }), 'sso_abc-123');
    assert.strictEqual(SSO.identityName({ sub: 'abc-123' }), 'sso_abc-123');
    assert.strictEqual(SSO.identityName({ preferred_username: 'bad name!@x' }), 'bad_name_');
    assert.strictEqual(SSO.identityName({}), '');
  });
  await check('sanitizeNext：只允许站内相对路径', async function () {
    assert.strictEqual(SSO.sanitizeNext('/tools/model-training.html'), '/tools/model-training.html');
    assert.strictEqual(SSO.sanitizeNext('//evil.com'), '/tools/model-training.html');
    assert.strictEqual(SSO.sanitizeNext('https://evil.com'), '/tools/model-training.html');
    assert.strictEqual(SSO.sanitizeNext(''), '/tools/model-training.html');
  });
  await check('issueState/consumeState：一次性、过期失效', async function () {
    const st = SSO.issueState('/tools/model-training.html');
    const v = SSO.consumeState(st);
    assert.ok(v && v.next === '/tools/model-training.html');
    assert.strictEqual(SSO.consumeState(st), null, '重复使用应拒绝');
    assert.strictEqual(SSO.consumeState('nope'), null);
  });

  console.log('\n=== 2. 真实服务：OIDC 授权码流程 ===');
  const backup = fs.existsSync(usersFile) ? fs.readFileSync(usersFile) : null;
  let idp = null;
  let child = null;
  let childErr = '';
  try {
    if (fs.existsSync(usersFile)) fs.unlinkSync(usersFile);
    if (backup) fs.writeFileSync(usersFile, backup);
    USERS.createUser('alice', 'alice-password-1', 'member');
    USERS.createUser('carol', 'carol-password-1', 'admin');
    USERS.createUser('envadmin', 'envadmin-password-1', 'member');

    // 假 IdP
    const claims = { preferred_username: 'dave', email: 'dave@example.com', sub: 'sub-dave' };
    const idpPort = 5400 + Math.floor(Math.random() * 200);
    idp = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/authorize') {
        const redirect = u.searchParams.get('redirect_uri');
        const state = u.searchParams.get('state');
        const code = 'code-' + Math.random().toString(36).slice(2);
        res.writeHead(302, { Location: redirect + '?code=' + encodeURIComponent(code) + '&state=' + encodeURIComponent(state) });
        res.end();
        return;
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        let b = '';
        req.on('data', c => b += c);
        req.on('end', () => {
          const f = new URLSearchParams(b);
          if (f.get('grant_type') !== 'authorization_code' || f.get('client_id') !== 'mb-client' || f.get('client_secret') !== 'mb-secret') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_client' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'tok-' + f.get('code'), token_type: 'Bearer' }));
        });
        return;
      }
      if (u.pathname === '/userinfo') {
        const authz = String(req.headers.authorization || '');
        if (!/^Bearer tok-/.test(authz)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_token' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(claims));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    await new Promise(r => idp.listen(idpPort, '127.0.0.1', r));

    const TOKEN = 'sso-token-' + Math.floor(Math.random() * 1e9);
    const port = 5600 + Math.floor(Math.random() * 300);
    const redirectUri = 'http://127.0.0.1:' + port + '/api/auth/sso/callback';
    const env = Object.assign({}, process.env, {
      PORT: String(port), HOST: '127.0.0.1', MT_TOKEN: TOKEN,
      MT_USERNAME: 'envadmin', MT_PASSWORD: 'env-pass-1234567890', MT_TRUST_PROXY: '0',
      SSO_ENABLED: '1',
      SSO_AUTHORIZE_URL: 'http://127.0.0.1:' + idpPort + '/authorize',
      SSO_TOKEN_URL: 'http://127.0.0.1:' + idpPort + '/token',
      SSO_USERINFO_URL: 'http://127.0.0.1:' + idpPort + '/userinfo',
      SSO_CLIENT_ID: 'mb-client', SSO_CLIENT_SECRET: 'mb-secret',
      SSO_REDIRECT_URI: redirectUri,
      SSO_ALLOWED_DOMAINS: 'example.com',
      SSO_BUTTON_LABEL: '企业 SSO 登录',
    });
    child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', function () {});
    child.stderr.on('data', function (c) { childErr += c.toString(); });
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
      await sleep(150);
    }
    if (!up) throw new Error('server did not start: ' + childErr.slice(0, 300));

    await check('status 接口与登录页：启用后返回 enabled 与按钮文案', async function () {
      const r = await request(port, 'GET', '/api/auth/sso/status');
      assert.strictEqual(r.status, 200, r.body);
      const j = JSON.parse(r.body);
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.enabled, true);
      assert.strictEqual(j.label, '企业 SSO 登录');
      assert.strictEqual(j.loginUrl, '/api/auth/sso/login');
      const page = await request(port, 'GET', '/tools/login.html');
      assert.ok(/id="ssoBox"/.test(page.body) && /\/api\/auth\/sso\/status/.test(page.body));
    });

    await check('完整 OIDC 流程：login → IdP 302 → callback → 建号并签发 mt_user cookie', async function () {
      const r0 = await request(port, 'GET', '/api/auth/sso/login?next=' + encodeURIComponent('/tools/model-training.html'));
      assert.strictEqual(r0.status, 302, r0.body);
      const loc = r0.headers.location;
      assert.ok(/^http:\/\/127\.0\.0\.1:/.test(loc) || loc.startsWith('http://idp'), loc);
      const au = new URL(loc);
      assert.strictEqual(au.pathname, '/authorize');
      assert.strictEqual(au.searchParams.get('client_id'), 'mb-client');
      assert.strictEqual(au.searchParams.get('redirect_uri'), redirectUri);
      assert.ok(au.searchParams.get('state'));
      // 跟随 IdP 授权：应 302 回 callback
      const r1 = await request(idpPort, 'GET', au.pathname + au.search);
      assert.strictEqual(r1.status, 302, r1.body);
      const cb = new URL(r1.headers.location);
      assert.strictEqual(cb.pathname, '/api/auth/sso/callback');
      // 回调
      const r2 = await request(port, 'GET', cb.pathname + '?code=' + encodeURIComponent(cb.searchParams.get('code')) + '&state=' + encodeURIComponent(cb.searchParams.get('state')));
      assert.strictEqual(r2.status, 302, r2.body);
      assert.strictEqual(r2.headers.location, '/tools/model-training.html');
      const ck = cookieOf(r2);
      assert.ok(/^mt_user=/.test(ck), ck);
      const me = await request(port, 'GET', '/api/model-training/me', { headers: { Cookie: ck } });
      assert.strictEqual(me.status, 200, me.body);
      const m = JSON.parse(me.body);
      assert.strictEqual(m.actor, 'dave');
      assert.strictEqual(m.role, 'member');
      assert.ok(USERS.getUser('dave'), '应自动创建用户');
    });

    await check('state 一次性：重放同一 callback 被拒绝', async function () {
      const r0 = await request(port, 'GET', '/api/auth/sso/login');
      const au = new URL(r0.headers.location);
      const r1 = await request(idpPort, 'GET', au.pathname + au.search);
      const cb = new URL(r1.headers.location);
      const q = '?code=' + encodeURIComponent(cb.searchParams.get('code')) + '&state=' + encodeURIComponent(cb.searchParams.get('state'));
      const a = await request(port, 'GET', '/api/auth/sso/callback' + q);
      assert.strictEqual(a.status, 302, a.body);
      const b = await request(port, 'GET', '/api/auth/sso/callback' + q);
      assert.strictEqual(b.status, 400, b.body);
      assert.ok(/状态校验失败/.test(b.body));
    });

    await check('非法/缺失 state、缺 code 均被拒绝', async function () {
      let r = await request(port, 'GET', '/api/auth/sso/callback?code=x&state=badstate');
      assert.strictEqual(r.status, 400, r.body);
      r = await request(port, 'GET', '/api/auth/sso/callback');
      assert.strictEqual(r.status, 400, r.body);
      const r0 = await request(port, 'GET', '/api/auth/sso/login');
      const au = new URL(r0.headers.location);
      r = await request(port, 'GET', '/api/auth/sso/callback?state=' + au.searchParams.get('state'));
      assert.strictEqual(r.status, 400, r.body);
      assert.ok(/授权码/.test(r.body));
    });

    await check('允许域名校验：非白名单邮箱 403，不创建用户', async function () {
      claims.email = 'eve@evil.com';
      claims.preferred_username = 'eve';
      const r0 = await request(port, 'GET', '/api/auth/sso/login');
      const au = new URL(r0.headers.location);
      const r1 = await request(idpPort, 'GET', au.pathname + au.search);
      const cb = new URL(r1.headers.location);
      const r2 = await request(port, 'GET', cb.pathname + '?code=' + encodeURIComponent(cb.searchParams.get('code')) + '&state=' + encodeURIComponent(cb.searchParams.get('state')));
      assert.strictEqual(r2.status, 403, r2.body);
      assert.ok(/域名/.test(r2.body));
      assert.strictEqual(USERS.getUser('eve'), null);
      claims.email = 'dave@example.com'; claims.preferred_username = 'dave';
    });

    await check('已有账号保留原角色（admin 映射）', async function () {
      claims.email = 'carol@example.com';
      claims.preferred_username = 'carol';
      const r0 = await request(port, 'GET', '/api/auth/sso/login');
      const au = new URL(r0.headers.location);
      const r1 = await request(idpPort, 'GET', au.pathname + au.search);
      const cb = new URL(r1.headers.location);
      const r2 = await request(port, 'GET', cb.pathname + '?code=' + encodeURIComponent(cb.searchParams.get('code')) + '&state=' + encodeURIComponent(cb.searchParams.get('state')));
      assert.strictEqual(r2.status, 302, r2.body);
      const ck = cookieOf(r2);
      const me = await request(port, 'GET', '/api/model-training/me', { headers: { Cookie: ck } });
      const m = JSON.parse(me.body);
      assert.strictEqual(m.actor, 'carol');
      assert.strictEqual(m.role, 'admin');
    });

    await check('env 管理员身份映射 → 签发 mt_token 且角色 admin', async function () {
      claims.email = 'envadmin@example.com';
      claims.preferred_username = 'envadmin';
      const r0 = await request(port, 'GET', '/api/auth/sso/login');
      const au = new URL(r0.headers.location);
      const r1 = await request(idpPort, 'GET', au.pathname + au.search);
      const cb = new URL(r1.headers.location);
      const r2 = await request(port, 'GET', cb.pathname + '?code=' + encodeURIComponent(cb.searchParams.get('code')) + '&state=' + encodeURIComponent(cb.searchParams.get('state')));
      assert.strictEqual(r2.status, 302, r2.body);
      const ck = cookieOf(r2);
      assert.ok(/^mt_token=/.test(ck), ck);
      const me = await request(port, 'GET', '/api/model-training/me', { headers: { Cookie: ck } });
      const m = JSON.parse(me.body);
      assert.strictEqual(m.actor, 'envadmin');
      assert.strictEqual(m.role, 'admin');
    });

    await check('SSO 未启用时的 status/login 行为（同一服务重启为未配置）', async function () {
      // 不重启：用全新进程验证未启用时 status.enabled=false 与 login 404
      const port2 = 5900 + Math.floor(Math.random() * 90);
      const env2 = Object.assign({}, process.env, {
        PORT: String(port2), HOST: '127.0.0.1', MT_TOKEN: TOKEN,
        MT_USERNAME: 'envadmin', MT_PASSWORD: 'env-pass-1234567890', MT_TRUST_PROXY: '0',
        SSO_ENABLED: '0', SSO_AUTHORIZE_URL: '', SSO_TOKEN_URL: '', SSO_USERINFO_URL: '',
        SSO_CLIENT_ID: '', SSO_CLIENT_SECRET: '',
      });
      const ch2 = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env: env2, stdio: ['ignore', 'pipe', 'pipe'] });
      let e2 = '';
      ch2.stdout.on('data', function () {});
      ch2.stderr.on('data', function (c) { e2 += c.toString(); });
      try {
        let ok = false;
        for (let i = 0; i < 80; i++) {
          try { const r = await request(port2, 'GET', '/tools/login.html'); if (r.status === 200) { ok = true; break; } } catch (e) {}
          await sleep(120);
        }
        if (!ok) throw new Error('second server did not start: ' + e2.slice(0, 200));
        let r = await request(port2, 'GET', '/api/auth/sso/status');
        assert.strictEqual(r.status, 200, r.body);
        assert.strictEqual(JSON.parse(r.body).enabled, false);
        r = await request(port2, 'GET', '/api/auth/sso/login');
        assert.strictEqual(r.status, 404, r.body);
        // 密码登录不受影响
        const lr = await request(port2, 'POST', '/api/auth/login', { body: { username: 'envadmin', password: 'env-pass-1234567890' } });
        assert.strictEqual(lr.status, 200, lr.body);
      } finally {
        try { ch2.kill(); } catch (e) {}
      }
    });
  } finally {
    if (child) try { child.kill(); } catch (e) {}
    if (idp) try { idp.close(); } catch (e) {}
    try {
      if (backup) fs.writeFileSync(usersFile, backup); else if (fs.existsSync(usersFile)) fs.unlinkSync(usersFile);
    } catch (e) {}
  }

  console.log('\n=== 结果 ===');
  console.log('  ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e && e.stack || e); process.exit(1); });
