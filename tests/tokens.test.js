/**
 * 个人 API 令牌与角色测试：令牌模块创建/校验/吊销；真实服务器上
 * admin/member/viewer 三种令牌的权限边界、审计记录操作者、令牌管理仅管理员。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const TOKENS = require('../routes/tokens');
const AUDIT = require('../routes/audit');

const repoRoot = path.join(__dirname, '..');
const DS_DIR = path.join(repoRoot, 'data', 'model-training', 'datasets');
const preExisting = new Set(fs.existsSync(DS_DIR) ? fs.readdirSync(DS_DIR) : []);
let hadTokens = false, tokensBackup = null;
try { tokensBackup = fs.readFileSync(TOKENS.TOKENS_FILE, 'utf8'); hadTokens = true; } catch (e) {}
try { fs.unlinkSync(TOKENS.TOKENS_FILE); } catch (e) {}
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

(async function main() {
  console.log('=== 1. 令牌模块 ===');
  await check('创建令牌返回明文一次，列表不含明文与哈希', async function () {
    const r = TOKENS.createToken('ci', 'member');
    assert.ok(r.token && r.token.indexOf('mb_') === 0 && r.token.length > 40);
    assert.strictEqual(r.record.role, 'member');
    const list = TOKENS.listTokens();
    assert.ok(list.some(t => t.id === r.record.id));
    const json = JSON.stringify(list);
    assert.ok(json.indexOf(r.token) === -1);
    assert.ok(json.indexOf('hash') === -1);
  });
  await check('verifyToken 校验角色并拒绝非法令牌', async function () {
    const r = TOKENS.createToken('viewer1', 'viewer');
    const v = TOKENS.verifyToken(r.token);
    assert.ok(v && v.role === 'viewer' && v.name === 'viewer1');
    assert.strictEqual(TOKENS.verifyToken('mb_not-real'), null);
    assert.strictEqual(TOKENS.verifyToken(''), null);
  });
  await check('deleteToken 吊销后失效', async function () {
    const r = TOKENS.createToken('temp', 'admin');
    assert.strictEqual(TOKENS.deleteToken(r.record.id), true);
    assert.strictEqual(TOKENS.verifyToken(r.token), null);
    assert.strictEqual(TOKENS.deleteToken(r.record.id), false);
  });
  await check('非法角色回退为 member，空名称报错', async function () {
    const r = TOKENS.createToken('weird', 'superadmin');
    assert.strictEqual(r.record.role, 'member');
    assert.ok(TOKENS.createToken('', 'member').error);
  });
  await check('令牌有效期：expiresInDays 写入 expiresAt，过期后拒绝', async function () {
    const r = TOKENS.createToken('exp', 'member', 30);
    assert.ok(r.record.expiresAt > Date.now());
    assert.strictEqual(r.record.expired, false);
    assert.ok(TOKENS.verifyToken(r.token));
    const list = JSON.parse(fs.readFileSync(TOKENS.TOKENS_FILE, 'utf8'));
    const rec = list.find(t => t.id === r.record.id);
    rec.expiresAt = Date.now() - 1000;
    fs.writeFileSync(TOKENS.TOKENS_FILE, JSON.stringify(list));
    assert.strictEqual(TOKENS.verifyToken(r.token), null);
    const pub = TOKENS.listTokens().find(t => t.id === r.record.id);
    assert.strictEqual(pub.expired, true);
    assert.ok(TOKENS.createToken('bad', 'member', -1).error);
    assert.ok(TOKENS.createToken('bad2', 'member', 9999).error);
    const never = TOKENS.createToken('never', 'member', 0);
    assert.strictEqual(never.record.expiresAt, 0);
    assert.ok(TOKENS.verifyToken(never.token));
  });

  console.log('=== 2. 真实服务：令牌角色边界 ===');
  const port = 4000 + Math.floor(Math.random() * 300);
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: 'tokens-test-token-1234567890', MT_USERNAME: 'tkadmin', MT_PASSWORD: 'tk-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  let up = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(100);
  }
  if (!up) { child.kill(); throw new Error('server did not start'); }
  let cookie = '';
  let createdDsId = '';
  let tokenIds = [];
  try {
    const login = await request(port, 'POST', '/api/auth/login', { body: { username: 'tkadmin', password: 'tk-pass-1234567890' } });
    const m = /mt_token=([^;]+)/.exec(String(login.headers['set-cookie'] || ''));
    if (!m) throw new Error('login failed: ' + login.status);
    cookie = 'mt_token=' + m[1];
    const H = { Cookie: cookie };

    let memberToken = '', viewerToken = '', adminToken = '';
    await check('管理员会话可创建三种角色令牌', async function () {
      for (const [name, role] of [['ci', 'member'], ['ro', 'viewer'], ['boss', 'admin']]) {
        const r = await request(port, 'POST', '/api/model-training/tokens', { headers: H, body: { name: name, role: role } });
        assert.strictEqual(r.status, 200);
        const j = JSON.parse(r.body);
        assert.ok(j.ok && j.token);
        tokenIds.push(j.record.id);
        if (role === 'member') memberToken = j.token;
        if (role === 'viewer') viewerToken = j.token;
        if (role === 'admin') adminToken = j.token;
      }
    });

    await check('viewer 令牌可读不可写', async function () {
      const r1 = await request(port, 'GET', '/api/model-training/datasets', { headers: { Authorization: 'Bearer ' + viewerToken } });
      assert.strictEqual(r1.status, 200);
      const r2 = await request(port, 'POST', '/api/model-training/datasets', { headers: { Authorization: 'Bearer ' + viewerToken }, body: { name: 'x', kind: 'sft', formatting: 'alpaca', samples: [{ instruction: 'a', input: '', output: 'b' }] } });
      assert.strictEqual(r2.status, 403);
      assert.ok(r2.body.indexOf('只读令牌') >= 0);
    });

    await check('member 令牌可写数据集但不可改服务器/设置/令牌', async function () {
      const r1 = await request(port, 'POST', '/api/model-training/datasets', { headers: { Authorization: 'Bearer ' + memberToken }, body: { name: 'tk-test', kind: 'sft', formatting: 'alpaca', samples: [{ instruction: 'hi', input: '', output: 'ok' }] } });
      assert.strictEqual(r1.status, 200);
      const j = JSON.parse(r1.body);
      assert.ok(j.ok);
      createdDsId = j.dataset.id;
      const r2 = await request(port, 'POST', '/api/model-training/servers', { headers: { Authorization: 'Bearer ' + memberToken }, body: {} });
      assert.strictEqual(r2.status, 403);
      assert.ok(r2.body.indexOf('成员令牌') >= 0);
      const r3 = await request(port, 'GET', '/api/model-training/servers', { headers: { Authorization: 'Bearer ' + memberToken } });
      assert.strictEqual(r3.status, 200);
      const r4 = await request(port, 'POST', '/api/model-training/tokens', { headers: { Authorization: 'Bearer ' + memberToken }, body: { name: 'x', role: 'member' } });
      assert.strictEqual(r4.status, 403);
    });

    await check('admin 令牌可管理令牌且写审计记录操作者', async function () {
      const r = await request(port, 'GET', '/api/model-training/tokens', { headers: { Authorization: 'Bearer ' + adminToken } });
      assert.strictEqual(r.status, 200);
      const j = JSON.parse(r.body);
      assert.ok(j.ok && j.tokens.length >= 3);
      await sleep(150);
      const audit = JSON.parse((await request(port, 'GET', '/api/model-training/audit?limit=100', { headers: H })).body);
      const hit = (audit.entries || []).find(function (e) { return e.event === 'api.write' && e.actor === 'token:ci'; });
      assert.ok(hit, 'audit 未记录 token:ci 的操作者');
    });

    await check('主令牌(Cookie/固定令牌)不受角色限制', async function () {
      const r1 = await request(port, 'POST', '/api/model-training/servers', { headers: { Cookie: cookie }, body: {} });
      assert.strictEqual(r1.status, 400);
      const r2 = await request(port, 'GET', '/api/model-training/servers', { headers: { 'X-Auth-Token': 'tokens-test-token-1234567890' } });
      assert.strictEqual(r2.status, 200);
    });

    await check('吊销令牌后立即 401', async function () {
      const r = await request(port, 'POST', '/api/model-training/tokens/delete', { headers: H, body: { id: tokenIds[1] } });
      assert.strictEqual(r.status, 200);
      const r2 = await request(port, 'GET', '/api/model-training/datasets', { headers: { Authorization: 'Bearer ' + viewerToken } });
      assert.strictEqual(r2.status, 401);
    });
  } finally {
    try {
      if (createdDsId) await request(port, 'POST', '/api/model-training/datasets/delete', { headers: { Cookie: cookie }, body: { id: createdDsId } });
    } catch (e) {}
    child.kill();
    try { fs.unlinkSync(TOKENS.TOKENS_FILE); } catch (e) {}
    if (hadTokens) fs.writeFileSync(TOKENS.TOKENS_FILE, tokensBackup);
    try { fs.unlinkSync(AUDIT.AUDIT_FILE); } catch (e) {}
    if (hadAudit) fs.writeFileSync(AUDIT.AUDIT_FILE, auditBackup);
    try {
      for (const f of fs.readdirSync(DS_DIR)) {
        if (!preExisting.has(f)) { try { fs.unlinkSync(path.join(DS_DIR, f)); } catch (e) {} }
      }
    } catch (e) {}
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });
