/**
 * OpenAPI 规格与 API 文档页测试：规格结构完整性（版本、operationId、路径参数、响应、核心端点）、
 * 规格与真实服务一致（未鉴权 401 / 带令牌 200）、文档页可达且脚本语法正确。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const OPENAPI = require('../routes/openapi');
const AUDIT = require('../routes/audit');

const repoRoot = path.join(__dirname, '..');
let hadAudit = false, auditBackup = null;
try { auditBackup = fs.readFileSync(AUDIT.AUDIT_FILE, 'utf8'); hadAudit = true; } catch (e) {}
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

function ops(spec) {
  const out = [];
  Object.keys(spec.paths).forEach(function (p) {
    Object.keys(spec.paths[p]).forEach(function (m) { out.push({ method: m, path: p, op: spec.paths[p][m] }); });
  });
  return out;
}

(async function main() {
  console.log('=== 1. OpenAPI 规格结构 ===');
  const spec = OPENAPI.buildSpec();
  await check('规格为 OpenAPI 3.0.3 且包含 info/tags/securitySchemes', function () {
    assert.strictEqual(spec.openapi, '3.0.3');
    assert.ok(spec.info && spec.info.title && spec.info.version);
    assert.ok(Array.isArray(spec.tags) && spec.tags.length >= 8);
    const ss = spec.components.securitySchemes;
    assert.ok(ss.cookieAuth && ss.bearerAuth && ss.tokenHeader);
    assert.ok(spec.servers && spec.servers.length >= 1);
  });
  await check('端点数量充足且 operationId 唯一', function () {
    const all = ops(spec);
    assert.ok(all.length >= 80, '端点数量过少: ' + all.length);
    assert.strictEqual(all.length, OPENAPI.ROUTES_COUNT);
    const ids = all.map(function (o) { return o.op.operationId; });
    assert.strictEqual(new Set(ids).size, ids.length, '存在重复 operationId');
    const methods = new Set(['get', 'post', 'delete', 'put', 'patch']);
    all.forEach(function (o) { assert.ok(methods.has(o.method), '非法方法 ' + o.method); });
  });
  await check('每个操作都有摘要、标签、响应与文档说明', function () {
    ops(spec).forEach(function (o) {
      assert.ok(o.op.summary && o.op.summary.trim(), o.method + ' ' + o.path + ' 缺少 summary');
      assert.ok(Array.isArray(o.op.tags) && o.op.tags.length === 1, o.method + ' ' + o.path + ' 标签');
      assert.ok(spec.tags.some(function (t) { return t.name === o.op.tags[0]; }), '未知标签 ' + o.op.tags[0]);
      assert.ok(o.op.responses && o.op.responses['200'] && o.op.responses['401'], '缺少响应定义 ' + o.path);
      assert.ok(o.op.operationId && o.op.description, '缺少 operationId/description');
    });
  });
  await check('路径参数均已声明且 $ref 均可解析', function () {
    const all = ops(spec);
    all.forEach(function (o) {
      const need = (o.path.match(/\{[^}]+\}/g) || []).map(function (s) { return s.slice(1, -1); });
      const declared = (o.op.parameters || []).filter(function (p) { return p.in === 'path'; }).map(function (p) { return p.name; });
      need.forEach(function (n) { assert.ok(declared.indexOf(n) >= 0, o.path + ' 未声明路径参数 ' + n); });
    });
    const json = JSON.stringify(spec);
    const refs = json.match(/#\/components\/schemas\/[A-Za-z0-9_]+/g) || [];
    refs.forEach(function (ref) {
      const name = ref.split('/').pop();
      assert.ok(spec.components.schemas && spec.components.schemas[name], '无法解析 $ref ' + ref);
    });
  });
  await check('核心端点均已收录（认证/任务/数据集/模型/服务/审核/偏好/报告/工具）', function () {
    const key = [
      ['post', '/api/auth/login'], ['post', '/api/auth/login-2fa'], ['post', '/api/auth/logout'],
      ['get', '/api/model-training/jobs'], ['post', '/api/model-training/jobs'],
      ['get', '/api/model-training/datasets'], ['post', '/api/model-training/datasets'],
      ['get', '/api/model-training/models'], ['get', '/api/model-training/services'],
      ['post', '/api/model-training/jobs/{id}/evaluate'], ['get', '/api/model-training/jobs/{id}/benchmarks'],
      ['get', '/api/model-training/datasets/review'], ['post', '/api/model-training/datasets/review/decide'],
      ['get', '/api/model-training/datasets/preference/kappa'],
      ['post', '/api/experiment-report/analyze'], ['get', '/api/experiment-report/runs'],
      ['post', '/api/dataset-tools/analyze'], ['post', '/api/dataset-tools/synthesize'],
      ['get', '/api/model-training/audit'], ['get', '/api/model-training/users'],
      ['post', '/api/model-training/tokens'], ['get', '/api/model-training/settings/notifications'],
      ['get', '/api/openapi.json'],
    ];
    key.forEach(function (k) {
      const p = spec.paths[k[1]];
      assert.ok(p && p[k[0]], '缺少端点 ' + k[0].toUpperCase() + ' ' + k[1]);
    });
    // 登录接口与规格本身无需鉴权（security: []）
    assert.deepStrictEqual(spec.paths['/api/auth/login'].post.security, []);
    assert.deepStrictEqual(spec.paths['/api/auth/logout'].post.security, []);
    // 其余接口沿用全局鉴权
    assert.strictEqual(spec.paths['/api/model-training/jobs'].get.security, undefined);
  });
  await check('OpenAPI 规格 JSON 可序列化且大小合理', function () {
    const json = JSON.stringify(spec);
    assert.ok(json.length > 10000 && json.length < 600000, '规格大小异常: ' + json.length);
    const again = JSON.parse(json);
    assert.strictEqual(again.openapi, '3.0.3');
  });

  console.log('=== 2. 真实服务：规格端点与文档页 ===');
  const port = 4300 + Math.floor(Math.random() * 200);
  const token = 'openapi-test-token-1234567890';
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: token, MT_USERNAME: 'oaadmin', MT_PASSWORD: 'oa-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  let up = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(100);
  }
  if (!up) { child.kill(); throw new Error('server did not start'); }
  try {
    await check('未鉴权访问 /api/openapi.json 返回 401', async function () {
      const r = await request(port, 'GET', '/api/openapi.json');
      assert.strictEqual(r.status, 401);
      const j = JSON.parse(r.body);
      assert.strictEqual(j.ok, false);
    });
    await check('主令牌访问 /api/openapi.json 返回规格且与模块一致', async function () {
      const r = await request(port, 'GET', '/api/openapi.json', { headers: { 'X-Auth-Token': token } });
      assert.strictEqual(r.status, 200);
      const j = JSON.parse(r.body);
      assert.strictEqual(j.openapi, '3.0.3');
      assert.ok(j.paths['/api/model-training/jobs'] && j.paths['/api/model-training/jobs'].post);
      assert.strictEqual(Object.keys(j.paths).length, Object.keys(spec.paths).length);
    });
    await check('规格端点仅允许 GET（POST 返回 405）', async function () {
      const r = await request(port, 'POST', '/api/openapi.json', { headers: { 'X-Auth-Token': token }, body: {} });
      assert.strictEqual(r.status, 405);
    });
    await check('登录后文档页可用且未登录会被重定向到登录页', async function () {
      const anon = await request(port, 'GET', '/tools/api-docs.html');
      assert.strictEqual(anon.status, 302);
      assert.ok(String(anon.headers.location || '').indexOf('/tools/login.html') === 0);
      const login = await request(port, 'POST', '/api/auth/login', { body: { username: 'oaadmin', password: 'oa-pass-1234567890' } });
      const m = /mt_token=([^;]+)/.exec(String(login.headers['set-cookie'] || ''));
      assert.ok(m, 'login failed');
      const page = await request(port, 'GET', '/tools/api-docs.html', { headers: { Cookie: 'mt_token=' + m[1] } });
      assert.strictEqual(page.status, 200);
      assert.ok(page.body.indexOf('API 文档') >= 0);
      assert.ok(page.body.indexOf('/api/openapi.json') >= 0);
    });
    await check('工作台页面含 API 文档入口链接', async function () {
      const r = await request(port, 'GET', '/tools/model-training.html', { headers: { 'X-Auth-Token': token } });
      assert.strictEqual(r.status, 200);
      assert.ok(r.body.indexOf('/tools/api-docs.html') >= 0);
    });
    await check('文档页内联脚本语法可编译', function () {
      const html = fs.readFileSync(path.join(repoRoot, 'tools', 'api-docs.html'), 'utf8');
      const m = html.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(m, '未找到内联脚本');
      new Function(m[1]);
    });
  } finally {
    child.kill();
    try { fs.unlinkSync(AUDIT.AUDIT_FILE); } catch (e) {}
    if (hadAudit) fs.writeFileSync(AUDIT.AUDIT_FILE, auditBackup);
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });
