/**
 * HTTP 健壮性测试：畸形 Host / 非法 URL 不得让进程崩溃（应回 400 并继续服务）；
 * 非法百分号编码、空字节路径安全回 404；正常请求在异常请求后仍可访问。
 */
'use strict';
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');

const repoRoot = path.join(__dirname, '..');
let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function rawRequest(port, text) {
  return new Promise(function (resolve) {
    const s = net.connect(port, '127.0.0.1', function () { s.write(text); });
    let buf = '';
    s.on('data', function (d) { buf += d; });
    s.on('end', function () { resolve(buf); });
    s.on('error', function (e) { resolve('ERR ' + e.message); });
    setTimeout(function () { s.destroy(); resolve(buf || 'TIMEOUT'); }, 4000);
  });
}
function request(port, p, headers) {
  return new Promise(function (resolve, reject) {
    const r = http.request({ host: '127.0.0.1', port: port, method: 'GET', path: p, headers: headers || {} }, function (res) {
      let buf = ''; res.on('data', function (c) { buf += c; }); res.on('end', function () { resolve({ status: res.statusCode, body: buf }); });
    });
    r.on('error', reject);
    r.end();
  });
}

(async function main() {
  const port = 4600 + Math.floor(Math.random() * 300);
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: 'robust-test-token-1234567890', MT_USERNAME: 'robustadmin', MT_PASSWORD: 'robust-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  let exited = false;
  child.on('exit', function () { exited = true; });
  let up = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await request(port, '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(100);
  }
  if (!up) { child.kill(); throw new Error('server did not start'); }
  try {
    await check('畸形 Host（[）返回 400 且进程不退出', async function () {
      const resp = await rawRequest(port, 'GET / HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n');
      assert.ok(/^HTTP\/1\.1 400/.test(resp), '期望 400，实际：' + resp.split('\r\n')[0]);
      await sleep(300);
      assert.strictEqual(exited, false, '服务进程被畸形 Host 打崩');
    });
    await check('异常请求之后正常请求仍可用', async function () {
      const r = await request(port, '/tools/login.html');
      assert.strictEqual(r.status, 200);
    });
    await check('绝对形式非法 URL 返回 400 且不崩溃', async function () {
      const resp = await rawRequest(port, 'GET http://[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      assert.ok(/^HTTP\/1\.1 400/.test(resp), '期望 400，实际：' + resp.split('\r\n')[0]);
      await sleep(300);
      assert.strictEqual(exited, false);
      const r = await request(port, '/tools/login.html');
      assert.strictEqual(r.status, 200);
    });
    await check('非法百分号编码/空字节路径安全返回 404 或 302，不崩溃', async function () {
      const H = { 'X-Auth-Token': 'robust-test-token-1234567890' };
      for (const p of ['/tools/%zz', '/tools/model-training.html%00', '/tools/..%c0%afserver.js']) {
        const r = await request(port, p, H);
        assert.ok([302, 400, 404].includes(r.status), p + ' 实际 ' + r.status);
      }
      assert.strictEqual(exited, false);
      const ok = await request(port, '/tools/login.html');
      assert.strictEqual(ok.status, 200);
    });
  } finally {
    if (!exited) child.kill();
  }
  console.log('\n=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });
