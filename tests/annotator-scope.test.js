/**
 * 按标注员权限隔离测试：
 *  1) 模块：dataset-review 的 scopeAnnotator——列表只返回分派样本、scoped 计数、
 *     annotators 仅含自己；未分派判定/批量判定/偏好判定 403；忽略请求中的 annotator 字段；
 *  2) 模块：tokens 绑定 annotator 的创建与校验；
 *  3) 真实 server.js：标注员令牌只能访问审核/偏好接口、其他 API 403；
 *     review/preference 列表隔离、判定隔离；未绑定令牌与管理员不受影响。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const DR = require('../routes/dataset-review');
const TOKENS = require('../routes/tokens');
const AUDIT = require('../routes/audit');

const repoRoot = path.join(__dirname, '..');
const DATA_DIR = path.join(repoRoot, 'data', 'model-training');
const REVIEWS_DIR = DR.REVIEWS_DIR;
const DATASETS_DIR = path.join(DATA_DIR, 'datasets');
const stamp = Date.now() + '-' + Math.floor(Math.random() * 1e6);
const rid = 'scoperev-' + stamp;

function listDir(d) { try { return new Set(fs.readdirSync(d)); } catch (e) { return new Set(); } }
const dataBefore = listDir(DATA_DIR);
const reviewsBefore = listDir(REVIEWS_DIR);
const datasetsBefore = listDir(DATASETS_DIR);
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
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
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

let child = null;
let createdDsId = '';
let tokenIds = [];

function cleanup() {
  try { fs.rmSync(path.join(REVIEWS_DIR, rid + '.json'), { force: true }); } catch (e) {}
  if (createdDsId) { try { fs.rmSync(path.join(REVIEWS_DIR, createdDsId + '.json'), { force: true }); } catch (e) {} }
  for (const [dir, before] of [[REVIEWS_DIR, reviewsBefore], [DATASETS_DIR, datasetsBefore], [DATA_DIR, dataBefore]]) {
    for (const f of listDir(dir)) {
      if (!before.has(f)) { try { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); } catch (e) {} }
    }
  }
  try { fs.unlinkSync(TOKENS.TOKENS_FILE); } catch (e) {}
  if (hadTokens) fs.writeFileSync(TOKENS.TOKENS_FILE, tokensBackup);
  try { fs.unlinkSync(AUDIT.AUDIT_FILE); } catch (e) {}
  if (hadAudit) fs.writeFileSync(AUDIT.AUDIT_FILE, auditBackup);
  if (child) { try { child.kill(); } catch (e) {} }
}

(async function main() {
  console.log('=== 1. 模块：标注员隔离 ===');
  const samples = [
    { instruction: 'q1', output: 'a1' },
    { instruction: 'q2', output: 'a2' },
    { instruction: 'q3', output: 'a3' },
    { instruction: 'q4', output: 'a4' },
  ];
  DR.assignReview(rid, samples, { annotators: 'alice,bob', mode: 'round-robin' });

  await check('scope 列表：只返回分派样本，计数与 annotators 隔离', async function () {
    DR.decide(rid, samples, 0, 'approved', 'ok', 'alice');
    const lr = DR.listReview(rid, samples, { scopeAnnotator: 'alice' });
    assert.strictEqual(lr.total, 2);
    assert.strictEqual(lr.counts.total, 2);
    assert.strictEqual(lr.counts.approved, 1);
    assert.strictEqual(lr.counts.pending, 1);
    assert.deepStrictEqual(lr.annotators, ['alice']);
    assert.deepStrictEqual(lr.items.map(function (i) { return i.index; }).sort(), [0, 2]);
    const lr2 = DR.listReview(rid, samples, { scopeAnnotator: 'alice', annotator: 'bob' });
    assert.deepStrictEqual(lr2.annotators, ['alice']);
    assert.ok(lr2.items.every(function (i) { return i.index === 0 || i.index === 2; }));
  });

  await check('scope 判定：未分派样本 403，已分派成功且忽略 body 标注员', async function () {
    assert.throws(function () { DR.decide(rid, samples, 1, 'approved', '', 'alice', { scopeAnnotator: 'alice' }); }, function (e) { return e.status === 403; });
    const r = DR.decide(rid, samples, 2, 'approved', 'mine', 'bob', { scopeAnnotator: 'alice' });
    assert.strictEqual(r.by, 'alice');
    assert.strictEqual(r.counts.approved, 2);
    assert.strictEqual(r.counts.total, 2);
    assert.strictEqual(DR.listReview(rid, samples, { scopeAnnotator: 'bob' }).counts.approved, 0);
  });

  await check('scope 批量：包含未分派样本整体 403，全部已分派成功', async function () {
    assert.throws(function () { DR.decideMany(rid, samples, [0, 1], 'rejected', '', 'alice', { scopeAnnotator: 'alice' }); }, function (e) { return e.status === 403; });
    assert.strictEqual(DR.listReview(rid, samples, { scopeAnnotator: 'alice' }).counts.rejected, 0);
    const r = DR.decideMany(rid, samples, [0, 2], 'rejected', '', '', { scopeAnnotator: 'alice' });
    assert.strictEqual(r.changed, 2);
    assert.strictEqual(r.counts.rejected, 2);
    assert.strictEqual(r.counts.total, 2);
  });

  await check('scope 偏好：列表与判定同样隔离', async function () {
    DR.decidePreference(rid, samples, 0, 'A', '', 'alice', { scopeAnnotator: 'alice' });
    const lp = DR.listPreference(rid, samples, { scopeAnnotator: 'alice' });
    assert.strictEqual(lp.total, 2);
    assert.strictEqual(lp.counts.total, 2);
    assert.strictEqual(lp.counts.A, 1);
    assert.strictEqual(lp.counts.pending, 1);
    assert.deepStrictEqual(lp.annotators, ['alice']);
    assert.deepStrictEqual(lp.items.map(function (i) { return i.index; }).sort(), [0, 2]);
    assert.throws(function () { DR.decidePreference(rid, samples, 1, 'B', '', 'bob', { scopeAnnotator: 'alice' }); }, function (e) { return e.status === 403; });
    const r = DR.decidePreference(rid, samples, 2, 'B', '', 'alice', { scopeAnnotator: 'alice' });
    assert.strictEqual(r.counts.A, 1);
    assert.strictEqual(r.counts.B, 1);
    assert.strictEqual(r.counts.total, 2);
  });

  await check('scope 未分派标注员：列表为空、无泄漏', async function () {
    const lz = DR.listReview(rid, samples, { scopeAnnotator: 'zed' });
    assert.strictEqual(lz.total, 0);
    assert.strictEqual(lz.items.length, 0);
    assert.deepStrictEqual(lz.annotators, ['zed']);
    const pz = DR.listPreference(rid, samples, { scopeAnnotator: 'zed' });
    assert.strictEqual(pz.total, 0);
    assert.strictEqual(pz.items.length, 0);
  });

  await check('令牌模块：创建绑定标注员、verifyToken 返回标注员、viewer 被拒绝', async function () {
    const r = TOKENS.createToken('ann-alice', 'member', 0, '  alice  ');
    assert.ok(r.token && r.record.annotator === 'alice');
    const v = TOKENS.verifyToken(r.token);
    assert.strictEqual(v.annotator, 'alice');
    assert.strictEqual(TOKENS.createToken('ann-viewer', 'viewer', 0, 'alice').error != null, true);
    const plain = TOKENS.createToken('plain', 'member', 0);
    assert.strictEqual(plain.record.annotator, '');
    assert.strictEqual(TOKENS.verifyToken(plain.token).annotator, '');
    TOKENS.deleteToken(r.record.id);
    TOKENS.deleteToken(plain.record.id);
  });

  console.log('=== 2. 真实服务：标注员令牌权限边界 ===');
  const port = 4300 + Math.floor(Math.random() * 300);
  const ADMIN_TOKEN = 'scope-test-token-1234567890';
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: ADMIN_TOKEN, MT_USERNAME: 'scopeadmin', MT_PASSWORD: 'scope-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  let up = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(100);
  }
  if (!up) throw new Error('server did not start');
  const AH = { 'X-Auth-Token': ADMIN_TOKEN };

  let annToken = '', plainToken = '';
  const dsSamples = [
    { instruction: 's1', output: 'o1' },
    { instruction: 's2', output: 'o2' },
    { instruction: 's3', output: 'o3' },
    { instruction: 's4', output: 'o4' },
  ];
  try {
    await check('管理员创建数据集并分派 alice/bob 轮流标注', async function () {
      const cr = await request(port, 'POST', '/api/model-training/datasets', { headers: AH, body: { name: 'scope-test-' + stamp, kind: 'sft', formatting: 'alpaca', samples: dsSamples } });
      assert.strictEqual(cr.status, 200);
      const cj = JSON.parse(cr.body);
      assert.ok(cj.ok && cj.dataset && cj.dataset.id);
      createdDsId = cj.dataset.id;
      const ar = await request(port, 'POST', '/api/model-training/datasets/review/assign', { headers: AH, body: { id: createdDsId, annotators: 'alice,bob', mode: 'round-robin' } });
      assert.strictEqual(ar.status, 200);
      assert.strictEqual(JSON.parse(ar.body).assign.added, 4);
    });

    await check('创建令牌：绑定标注员；viewer 角色被拒绝', async function () {
      const r = await request(port, 'POST', '/api/model-training/tokens', { headers: AH, body: { name: 'ann-alice', role: 'member', annotator: 'alice' } });
      assert.strictEqual(r.status, 200);
      const j = JSON.parse(r.body);
      assert.strictEqual(j.record.annotator, 'alice');
      annToken = j.token;
      tokenIds.push(j.record.id);
      const rv = await request(port, 'POST', '/api/model-training/tokens', { headers: AH, body: { name: 'ann-v', role: 'viewer', annotator: 'alice' } });
      assert.strictEqual(rv.status, 400);
      const rp = await request(port, 'POST', '/api/model-training/tokens', { headers: AH, body: { name: 'plain', role: 'member' } });
      assert.strictEqual(rp.status, 200);
      const pj = JSON.parse(rp.body);
      plainToken = pj.token;
      tokenIds.push(pj.record.id);
    });

    await check('标注员令牌：/me 返回绑定标注员；仅审核/偏好接口可访问，其他 API 403', async function () {
      const B = { Authorization: 'Bearer ' + annToken };
      const me = JSON.parse((await request(port, 'GET', '/api/model-training/me', { headers: B })).body);
      assert.strictEqual(me.annotator, 'alice');
      assert.strictEqual((await request(port, 'GET', '/api/model-training/datasets', { headers: B })).status, 200);
      const rj = await request(port, 'GET', '/api/model-training/jobs', { headers: B });
      assert.strictEqual(rj.status, 403);
      assert.ok(rj.body.indexOf('标注员令牌') >= 0);
      assert.strictEqual((await request(port, 'POST', '/api/model-training/datasets', { headers: B, body: { name: 'x', kind: 'sft', formatting: 'alpaca', samples: [{ instruction: 'a', output: 'b' }] } })).status, 403);
      assert.strictEqual((await request(port, 'GET', '/api/model-training/tokens', { headers: B })).status, 403);
      assert.strictEqual((await request(port, 'GET', '/api/model-training/servers', { headers: B })).status, 403);
      assert.strictEqual((await request(port, 'GET', '/api/model-training/datasets/review/kappa?id=' + createdDsId, { headers: B })).status, 403);
      assert.strictEqual((await request(port, 'POST', '/api/model-training/datasets/review/assign', { headers: B, body: { id: createdDsId, annotators: 'alice' } })).status, 403);
    });

    await check('标注员令牌 GET review：只看到分派样本（覆盖 query annotator）', async function () {
      const B = { Authorization: 'Bearer ' + annToken };
      const r = await request(port, 'GET', '/api/model-training/datasets/review?id=' + createdDsId + '&annotator=bob', { headers: B });
      assert.strictEqual(r.status, 200);
      const j = JSON.parse(r.body);
      assert.strictEqual(j.review.total, 2);
      assert.strictEqual(j.review.counts.total, 2);
      assert.deepStrictEqual(j.review.annotators, ['alice']);
      assert.deepStrictEqual(j.review.items.map(function (i) { return i.index; }).sort(), [0, 2]);
      const a = await request(port, 'GET', '/api/model-training/datasets/review?id=' + createdDsId, { headers: AH });
      assert.strictEqual(JSON.parse(a.body).review.total, 4);
    });

    await check('标注员令牌 decide：未分派 403，已分派成功且 by=alice', async function () {
      const B = { Authorization: 'Bearer ' + annToken };
      const bad = await request(port, 'POST', '/api/model-training/datasets/review/decide', { headers: B, body: { id: createdDsId, index: 1, status: 'approved', annotator: 'bob' } });
      assert.strictEqual(bad.status, 403, 'bad=' + bad.body);
      assert.ok(bad.body.indexOf('未分派') >= 0);
      const ok = await request(port, 'POST', '/api/model-training/datasets/review/decide', { headers: B, body: { id: createdDsId, index: 0, status: 'approved', note: 'ok', annotator: 'bob' } });
      assert.strictEqual(ok.status, 200);
      const j = JSON.parse(ok.body);
      assert.strictEqual(j.review.by, 'alice');
      assert.strictEqual(j.review.counts.approved, 1);
      assert.strictEqual(j.review.counts.total, 2);
      const many = await request(port, 'POST', '/api/model-training/datasets/review/decide-many', { headers: B, body: { id: createdDsId, indices: [0, 1], status: 'rejected' } });
      assert.strictEqual(many.status, 403);
      const manyOk = await request(port, 'POST', '/api/model-training/datasets/review/decide-many', { headers: B, body: { id: createdDsId, indices: [0, 2], status: 'rejected' } });
      assert.strictEqual(manyOk.status, 200);
      assert.strictEqual(JSON.parse(manyOk.body).review.changed, 2);
    });

    await check('标注员令牌偏好标注：列表与判定隔离', async function () {
      const B = { Authorization: 'Bearer ' + annToken };
      const lp = await request(port, 'GET', '/api/model-training/datasets/preference?id=' + createdDsId, { headers: B });
      assert.strictEqual(lp.status, 200);
      const pj = JSON.parse(lp.body);
      assert.strictEqual(pj.preference.total, 2);
      assert.strictEqual(pj.preference.counts.total, 2);
      assert.deepStrictEqual(pj.preference.annotators, ['alice']);
      assert.deepStrictEqual(pj.preference.items.map(function (i) { return i.index; }).sort(), [0, 2]);
      const bad = await request(port, 'POST', '/api/model-training/datasets/preference/decide', { headers: B, body: { id: createdDsId, index: 1, choice: 'A' } });
      assert.strictEqual(bad.status, 403);
      const ok = await request(port, 'POST', '/api/model-training/datasets/preference/decide', { headers: B, body: { id: createdDsId, index: 0, choice: 'A' } });
      assert.strictEqual(ok.status, 200);
      const j = JSON.parse(ok.body);
      assert.strictEqual(j.preference.by, 'alice');
      assert.strictEqual(j.preference.counts.A, 1);
      assert.strictEqual(j.preference.counts.total, 2);
    });

    await check('标注员令牌评级：已分派可评级、未分派 403，标签集与 κ 接口 403', async function () {
      const B = { Authorization: 'Bearer ' + annToken };
      const bad = await request(port, 'POST', '/api/model-training/datasets/review/rating', { headers: B, body: { id: createdDsId, index: 1, value: '1', annotator: 'bob' } });
      assert.strictEqual(bad.status, 403, 'bad=' + bad.body);
      const ok = await request(port, 'POST', '/api/model-training/datasets/review/rating', { headers: B, body: { id: createdDsId, index: 0, value: '4', note: '好', annotator: 'bob' } });
      assert.strictEqual(ok.status, 200, ok.body);
      assert.strictEqual(JSON.parse(ok.body).rating.by, 'alice');
      const list = await request(port, 'GET', '/api/model-training/datasets/review?id=' + createdDsId, { headers: B });
      assert.strictEqual(JSON.parse(list.body).review.items.find(function (i) { return i.index === 0; }).rating, '4');
      assert.strictEqual((await request(port, 'POST', '/api/model-training/datasets/review/labels', { headers: B, body: { id: createdDsId, labels: ['a', 'b'] } })).status, 403);
      assert.strictEqual((await request(port, 'GET', '/api/model-training/datasets/review/kappa-multi?id=' + createdDsId, { headers: B })).status, 403);
    });

    await check('未绑定标注员的令牌不受隔离影响：可看全部、可正常访问其他 API', async function () {
      const B = { Authorization: 'Bearer ' + plainToken };
      const me = JSON.parse((await request(port, 'GET', '/api/model-training/me', { headers: B })).body);
      assert.strictEqual(me.annotator, '');
      const r = await request(port, 'GET', '/api/model-training/datasets/review?id=' + createdDsId, { headers: B });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(JSON.parse(r.body).review.total, 4);
      assert.strictEqual((await request(port, 'GET', '/api/model-training/jobs', { headers: B })).status, 200);
    });
  } finally {
    try {
      if (createdDsId) await request(port, 'POST', '/api/model-training/datasets/delete', { headers: AH, body: { id: createdDsId } });
    } catch (e) {}
    cleanup();
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); cleanup(); process.exit(1); });
