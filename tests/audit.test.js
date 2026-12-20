/**
 * 审计日志 + CSRF 同源防护测试：审计模块读写/筛选；启动真实 server.js 验证
 * 登录审计、cookie 写请求跨站 Origin 被拒、同源放行、Bearer 令牌不受 Origin 影响、
 * 审计查询接口返回记录。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const AUDIT = require('../routes/audit');

const repoRoot = path.join(__dirname, '..');
let backup = null;
let hadBackup = false;
try { backup = fs.readFileSync(AUDIT.AUDIT_FILE, 'utf8'); hadBackup = true; } catch (e) { hadBackup = false; }
try { fs.unlinkSync(AUDIT.AUDIT_FILE); } catch (e) {}

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}

function request(port, method, p, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    const data = opts.body ? JSON.stringify(opts.body) : null;
    const headers = Object.assign({}, opts.headers || {});
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port: port, method: method, path: p, headers: headers }, function (res) {
      let buf = '';
      res.on('data', function (c) { buf += c; });
      res.on('end', function () { resolve({ status: res.statusCode, headers: res.headers, body: buf }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

(async function main() {
  console.log('=== 1. 审计模块 ===');
  await check('记录并按倒序返回', async function () {
    AUDIT.record({ event: 'api.write', actor: 'admin', ip: '1.1.1.1', method: 'POST', path: '/api/x', status: 200, detail: '测试' });
    AUDIT.record({ event: 'auth.login_failed', actor: 'bad', ip: '2.2.2.2', method: 'POST', path: '/api/auth/login', status: 401, detail: '密码错误' });
    const list = AUDIT.list({});
    assert.ok(list.length >= 2);
    assert.strictEqual(list[0].event, 'auth.login_failed');
  });
  await check('按事件过滤与关键词搜索', async function () {
    assert.ok(AUDIT.list({ event: 'auth.login_failed' }).every(function (e) { return e.event === 'auth.login_failed'; }));
    const q = AUDIT.list({ q: '密码错误' });
    assert.ok(q.length >= 1 && q[0].actor === 'bad');
    assert.strictEqual(AUDIT.list({ event: 'api.write', q: '/api/x' })[0].detail, '测试');
  });
  await check('limit 生效且受上限约束', async function () {
    assert.strictEqual(AUDIT.list({ limit: 1 }).length, 1);
    assert.ok(AUDIT.list({ limit: 9999 }).length <= 500);
  });

  console.log('=== 2. 真实服务：登录审计与 CSRF ===');
  const port = 3300 + Math.floor(Math.random() * 400);
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: 'audit-test-token-1234567890', MT_USERNAME: 'auditor', MT_PASSWORD: 'audit-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  let up = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(100);
  }
  if (!up) { child.kill(); throw new Error('server did not start'); }
  try {
    await check('错误密码登录写入 auth.login_failed', async function () {
      const r = await request(port, 'POST', '/api/auth/login', { body: { username: 'auditor', password: 'wrong' } });
      assert.strictEqual(r.status, 401);
      const entries = AUDIT.list({ event: 'auth.login_failed' });
      assert.ok(entries.some(function (e) { return e.actor === 'auditor' && e.status === 401; }));
    });
    let cookie = '';
    await check('正确登录写入 auth.login_ok 并下发 cookie', async function () {
      const r = await request(port, 'POST', '/api/auth/login', { body: { username: 'auditor', password: 'audit-pass-1234567890' } });
      assert.strictEqual(r.status, 200);
      const sc = r.headers['set-cookie'] || [];
      cookie = sc.map(function (c) { return c.split(';')[0]; }).join('; ');
      assert.ok(cookie.indexOf('mt_token=') >= 0);
      const entries = AUDIT.list({ event: 'auth.login_ok' });
      assert.ok(entries.some(function (e) { return e.actor === 'auditor' && e.status === 200; }));
    });
    await check('cookie 写请求带跨站 Origin 被 CSRF 拒绝 (403)', async function () {
      const r = await request(port, 'POST', '/api/model-training/servers', {
        headers: { Cookie: cookie, Origin: 'http://evil.example' }, body: { name: 'x' },
      });
      assert.strictEqual(r.status, 403);
      assert.ok(r.body.indexOf('CSRF') >= 0);
    });
    await check('cookie 写请求带同源 Origin 放行', async function () {
      const r = await request(port, 'POST', '/api/model-training/servers', {
        headers: { Cookie: cookie, Origin: 'http://127.0.0.1:' + port }, body: {},
      });
      assert.notStrictEqual(r.status, 403);
    });
    await check('Bearer 令牌请求不受跨站 Origin 影响', async function () {
      const r = await request(port, 'POST', '/api/model-training/servers', {
        headers: { Authorization: 'Bearer audit-test-token-1234567890', Origin: 'http://evil.example' }, body: {},
      });
      assert.notStrictEqual(r.status, 403);
    });
    await check('写 API 记录 api.write 审计条目并可经接口查询', async function () {
      await sleep(100);
      const r = await request(port, 'GET', '/api/model-training/audit?event=api.write', { headers: { Cookie: cookie } });
      assert.strictEqual(r.status, 200);
      const data = JSON.parse(r.body);
      assert.ok(data.ok === true);
      assert.ok(Array.isArray(data.entries) && data.entries.length >= 1);
      assert.ok(data.entries.some(function (e) { return e.path === '/api/model-training/servers' && e.actor === 'auditor'; }));
      assert.ok(Array.isArray(data.events) && data.events.length >= 4);
    });
    await check('审计接口需鉴权', async function () {
      const r = await request(port, 'GET', '/api/model-training/audit');
      assert.strictEqual(r.status, 401);
    });
  } finally {
    child.kill();
    await sleep(150);
  }

  try {
    if (hadBackup) fs.writeFileSync(AUDIT.AUDIT_FILE, backup); else fs.unlinkSync(AUDIT.AUDIT_FILE);
  } catch (e) {}

  console.log('=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); try { child && child.kill(); } catch (_) {} process.exit(1); });
