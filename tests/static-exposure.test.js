/**
 * 静态资源暴露面测试：静态服务只允许 tools/ 目录，data/（auth.json 主令牌、
 * servers.json 服务器凭据、数据集/任务）、后端源码与 .env 一律 404；
 * 目录穿越、编码穿越、无鉴权访问工作台页面、安全响应头。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');

const repoRoot = path.join(__dirname, '..');
const TOKENS_FILE = path.join(repoRoot, 'data', 'model-training', 'tokens.json');
let hadTokens = false, tokensBackup = null;
try { tokensBackup = fs.readFileSync(TOKENS_FILE, 'utf8'); hadTokens = true; } catch (e) {}
let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function request(port, method, p, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    const headers = Object.assign({}, opts.headers || {});
    if (opts.cookie) headers.Cookie = opts.cookie;
    const r = http.request({ host: '127.0.0.1', port: port, method: method, path: p, headers: headers }, function (res) {
      let buf = '';
      res.on('data', function (c) { buf += c; });
      res.on('end', function () { resolve({ status: res.statusCode, headers: res.headers, body: buf }); });
    });
    r.on('error', reject);
    r.end();
  });
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

(async function main() {
  const port = 4300 + Math.floor(Math.random() * 300);
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: 'static-test-token-1234567890', MT_USERNAME: 'staticadmin', MT_PASSWORD: 'static-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  let up = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(100);
  }
  if (!up) { child.kill(); throw new Error('server did not start'); }
  try {
    // 用令牌头，不依赖登录 cookie
    const H = { 'X-Auth-Token': 'static-test-token-1234567890' };

    await check('工作台页面未登录访问被重定向到登录页', async function () {
      const r = await request(port, 'GET', '/tools/model-training.html');
      assert.strictEqual(r.status, 302);
      assert.ok(String(r.headers.location || '').indexOf('/tools/login.html') === 0);
    });
    await check('登录页与 vendor 公共资源无需令牌', async function () {
      const r1 = await request(port, 'GET', '/tools/login.html');
      assert.strictEqual(r1.status, 200);
      const r2 = await request(port, 'GET', '/tools/vendor/plotly.min.js');
      assert.strictEqual(r2.status, 200);
    });
    await check('静态服务只放行 tools/：data 主令牌与服务器凭据不可读', async function () {
      for (const p of ['/data/model-training/auth.json', '/data/model-training/servers.json', '/data/model-training/tokens.json']) {
        const r = await request(port, 'GET', p, { headers: H });
        assert.strictEqual(r.status, 404, p + ' 应 404，实际 ' + r.status);
        assert.ok(r.body.indexOf('token') === -1 && r.body.indexOf('srv-') === -1, p + ' 泄露内容');
      }
    });
    await check('后端源码、配置与文档不可通过静态服务读取', async function () {
      for (const p of ['/server.js', '/routes/model-training.js', '/package.json', '/README.md', '/.env', '/.gitignore']) {
        const r = await request(port, 'GET', p, { headers: H });
        assert.strictEqual(r.status, 404, p + ' 应 404，实际 ' + r.status);
      }
    });
    await check('目录穿越与编码穿越均被拒绝', async function () {
      const paths = [
        '/tools/../data/model-training/auth.json',
        '/tools/%2e%2e/data/model-training/auth.json',
        '/tools/%2e%2e/%2e%2e/server.js',
        '/tools/vendor/../../server.js',
        '/tools/vendor/%2e%2e/%2e%2e/routes/model-training.js',
        '/tools/..%5c..%5cserver.js',
      ];
      for (const p of paths) {
        const r = await request(port, 'GET', p, { headers: H });
        assert.ok(r.status === 404 || r.status === 403, p + ' 应被拒绝，实际 ' + r.status);
        assert.ok(r.body.indexOf('authToken') === -1 && r.body.indexOf('token') === -1, p + ' 泄露内容');
      }
    });
    await check('tools 下隐藏文件不可读（如 .env）', async function () {
      const r = await request(port, 'GET', '/tools/.env', { headers: H });
      assert.strictEqual(r.status, 404);
    });
    await check('viewer 只读令牌同样无法读取 data 目录', async function () {
      const created = await new Promise(function (resolve, reject) {
        const data = JSON.stringify({ name: 'static-viewer', role: 'viewer' });
        const req = http.request({ host: '127.0.0.1', port: port, method: 'POST', path: '/api/model-training/tokens', headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, H) }, function (res) {
          let buf = ''; res.on('data', function (c) { buf += c; }); res.on('end', function () { resolve({ status: res.statusCode, body: buf }); });
        });
        req.on('error', reject); req.write(data); req.end();
      });
      const tk = JSON.parse(created.body).token;
      assert.ok(tk && tk.indexOf('mb_') === 0);
      const r = await request(port, 'GET', '/data/model-training/auth.json', { headers: { Authorization: 'Bearer ' + tk } });
      assert.strictEqual(r.status, 404);
      const r2 = await request(port, 'GET', '/data/model-training/auth.json', { headers: { 'X-Auth-Token': tk } });
      assert.strictEqual(r2.status, 404);
    });
    await check('安全响应头存在', async function () {
      const r = await request(port, 'GET', '/tools/login.html');
      assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
      assert.strictEqual(r.headers['x-frame-options'], 'DENY');
      assert.strictEqual(r.headers['referrer-policy'], 'no-referrer');
    });
    await check('登录成功下发的 cookie 保持 HttpOnly/SameSite', async function () {
      const login = await new Promise(function (resolve, reject) {
        const data = JSON.stringify({ username: 'staticadmin', password: 'static-pass-1234567890' });
        const req = http.request({ host: '127.0.0.1', port: port, method: 'POST', path: '/api/auth/login', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, function (res) {
          let buf = ''; res.on('data', function (c) { buf += c; }); res.on('end', function () { resolve({ status: res.statusCode, headers: res.headers, body: buf }); });
        });
        req.on('error', reject); req.write(data); req.end();
      });
      assert.strictEqual(login.status, 200);
      const sc = String(login.headers['set-cookie'] || '');
      assert.ok(/HttpOnly/i.test(sc) && /SameSite=Lax/i.test(sc));
    });
    await check('静态服务的上级目录/根路径不泄露文件列表', async function () {
      const r = await request(port, 'GET', '/tools/', { headers: H });
      assert.ok(r.status === 404 || r.status === 403);
    });
  } finally {
    child.kill();
    try {
      if (hadTokens) fs.writeFileSync(TOKENS_FILE, tokensBackup);
      else try { fs.unlinkSync(TOKENS_FILE); } catch (e) {}
    } catch (e) {}
  }
  console.log('\n=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });
