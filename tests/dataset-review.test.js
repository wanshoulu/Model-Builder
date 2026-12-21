/**
 * 数据集人工审核 / 偏好标注队列 测试：
 *  1) 模块：sampleKey 稳定、loadReview 空记录、decide 通过/拒绝/撤回与计数、
 *     decideMany 批量、listReview 过滤/搜索/分页、approvedSamples/rejectedSamples 保持顺序、
 *     错误处理（非法 id / 索引越界 / 非法状态）、removeReviews；
 *  2) 真实 server.js：未鉴权 401、GET review 待审计数、decide 后过滤与计数、
 *     decide-many 批量、export 生成新数据集（count、meta、审核记录沿血缘）、无通过样本时 400、
 *     删除数据集联动删除审核记录。
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const DR = require('../routes/dataset-review');

const repoRoot = path.join(__dirname, '..');
const DATA_DIR = path.join(repoRoot, 'data', 'model-training');
const REVIEWS_DIR = DR.REVIEWS_DIR;
const DATASETS_DIR = path.join(DATA_DIR, 'datasets');
const stamp = Date.now() + '-' + Math.floor(Math.random() * 1e6);
const dsId = 'testrev-' + stamp;
const serversFile = path.join(DATA_DIR, 'servers.json');
const serversBackup = fs.existsSync(serversFile) ? fs.readFileSync(serversFile, 'utf8') : null;

function listDir(d) { try { return new Set(fs.readdirSync(d)); } catch (e) { return new Set(); } }
const dataBefore = listDir(DATA_DIR);
const reviewsBefore = listDir(REVIEWS_DIR);
const datasetsBefore = listDir(DATASETS_DIR);
function cleanup() {
  try { fs.rmSync(path.join(REVIEWS_DIR, dsId + '.json'), { force: true }); } catch (e) {}
  for (const [dir, before] of [[REVIEWS_DIR, reviewsBefore], [DATASETS_DIR, datasetsBefore], [DATA_DIR, dataBefore]]) {
    for (const f of listDir(dir)) {
      if (!before.has(f)) { try { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); } catch (e) {} }
    }
  }
  try {
    if (serversBackup != null) fs.writeFileSync(serversFile, serversBackup);
    else { try { fs.unlinkSync(serversFile); } catch (e) {} }
  } catch (e) {}
}

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function request(port, method, p, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const data = opts.body ? JSON.stringify(opts.body) : null;
    const headers = Object.assign({}, opts.headers || {});
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      let buf = ''; res.on('data', c => buf += c); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async function main() {
  console.log('\n=== 模块测试 ===');
  const samples = [
    { instruction: 'q1', output: 'a1' },
    { instruction: 'q2', output: 'a2' },
    { instruction: 'q3', output: 'a3' },
  ];

  await check('sampleKey 稳定且不同内容不同键', async function () {
    const k1 = DR.sampleKey(samples[0]);
    assert.strictEqual(k1, DR.sampleKey({ instruction: 'q1', output: 'a1' }));
    assert.notStrictEqual(k1, DR.sampleKey(samples[1]));
    assert.strictEqual(k1.length, 16);
  });

  await check('loadReview 空记录；decide 通过/拒绝/撤回并持久化', async function () {
    const empty = DR.loadReview(dsId);
    assert.deepStrictEqual(empty.items, {});
    const r1 = DR.decide(dsId, samples, 0, 'approved', 'ok');
    assert.strictEqual(r1.status, 'approved');
    assert.strictEqual(r1.counts.approved, 1);
    assert.strictEqual(r1.counts.pending, 2);
    DR.decide(dsId, samples, 1, 'rejected', '重复样本');
    const rec = DR.loadReview(dsId);
    assert.strictEqual(Object.keys(rec.items).length, 2);
    assert.strictEqual(rec.items[DR.sampleKey(samples[1])].note, '重复样本');
    DR.decide(dsId, samples, 0, 'pending', '');
    assert.strictEqual(DR.counts(samples, DR.loadReview(dsId)).approved, 0);
  });

  await check('decideMany 批量拒绝；非法索引忽略', async function () {
    DR.decide(dsId, samples, 0, 'pending', '');
    DR.decide(dsId, samples, 1, 'pending', '');
    const r = DR.decideMany(dsId, samples, [0, 1, 99], 'rejected', '批量');
    assert.strictEqual(r.changed, 2);
    assert.strictEqual(r.counts.rejected, 2);
    assert.strictEqual(r.counts.pending, 1);
  });

  await check('listReview 过滤 / 搜索 / 分页 / 总数', async function () {
    let r = DR.listReview(dsId, samples, { filter: 'rejected' });
    assert.strictEqual(r.items.length, 2);
    assert.strictEqual(r.matched, 2);
    r = DR.listReview(dsId, samples, { filter: 'pending' });
    assert.strictEqual(r.items.length, 1);
    assert.strictEqual(r.items[0].index, 2);
    r = DR.listReview(dsId, samples, { q: 'q2' });
    assert.strictEqual(r.items.length, 1);
    assert.strictEqual(r.items[0].index, 1);
    r = DR.listReview(dsId, samples, { offset: 1, limit: 1 });
    assert.strictEqual(r.items.length, 1);
    assert.strictEqual(r.items[0].index, 1);
    assert.strictEqual(r.counts.total, 3);
    assert.strictEqual(r.counts.reviewed, 2);
  });

  await check('approvedSamples / rejectedSamples 保持顺序', async function () {
    DR.decide(dsId, samples, 0, 'approved', '');
    DR.decide(dsId, samples, 2, 'approved', '');
    const ap = DR.approvedSamples(dsId, samples);
    assert.strictEqual(ap.length, 2);
    assert.deepStrictEqual(ap[0], samples[0]);
    assert.deepStrictEqual(ap[1], samples[2]);
    const rj = DR.rejectedSamples(dsId, samples);
    assert.strictEqual(rj.length, 1);
    assert.deepStrictEqual(rj[0], samples[1]);
  });

  await check('错误处理：非法 id / 索引越界 / 非法状态', async function () {
    assert.throws(function () { DR.loadReview('../x'); }, function (e) { return e.status === 400; });
    assert.throws(function () { DR.decide(dsId, samples, 99, 'approved', ''); }, function (e) { return e.status === 400; });
    assert.throws(function () { DR.decide(dsId, samples, 0, 'bogus', ''); }, function (e) { return e.status === 400; });
  });

  await check('removeReviews 删除记录文件', async function () {
    DR.removeReviews(dsId);
    assert.strictEqual(fs.existsSync(path.join(REVIEWS_DIR, dsId + '.json')), false);
    assert.deepStrictEqual(DR.loadReview(dsId).items, {});
  });

  console.log('\n=== 真实服务测试 ===');
  const TOKEN = 'rev-token-' + Math.floor(Math.random() * 1e9);
  const port = 4900 + Math.floor(Math.random() * 300);
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'revadmin', MT_PASSWORD: 'rev-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let childErr = '';
  child.stdout.on('data', function () {});
  child.stderr.on('data', function (c) { childErr += c.toString(); });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(150);
  }
  try {
    if (!up) throw new Error('server did not start: ' + childErr.slice(0, 300));
    const H = { Authorization: 'Bearer ' + TOKEN };
    const api = function (method, p, body) { return request(port, method, p, { headers: H, body }); };

    await check('未鉴权 GET review → 401', async function () {
      const r = await request(port, 'GET', '/api/model-training/datasets/review?id=' + dsId);
      assert.strictEqual(r.status, 401);
    });

    let createdId = '';
    await check('创建数据集 → GET review 3 条待审；decide 后计数与过滤正确', async function () {
      const r = await api('POST', '/api/model-training/datasets', {
        name: '审核测试集_' + stamp, kind: 'sft', samples: samples,
      });
      assert.strictEqual(r.status, 200, r.body);
      createdId = JSON.parse(r.body).dataset.id;
      let v = await api('GET', '/api/model-training/datasets/review?id=' + createdId);
      assert.strictEqual(v.status, 200, v.body);
      let j = JSON.parse(v.body).review;
      assert.strictEqual(j.items.length, 3);
      assert.strictEqual(j.counts.pending, 3);
      assert.strictEqual(j.counts.approved, 0);
      // 非法 id → 400
      assert.strictEqual((await api('GET', '/api/model-training/datasets/review?id=../x')).status, 400);
      // 通过索引 0
      let d = await api('POST', '/api/model-training/datasets/review/decide', { id: createdId, index: 0, status: 'approved', note: '质量好' });
      assert.strictEqual(d.status, 200, d.body);
      assert.strictEqual(JSON.parse(d.body).review.counts.approved, 1);
      // 拒绝索引 1
      d = await api('POST', '/api/model-training/datasets/review/decide', { id: createdId, index: 1, status: 'rejected', note: '重复' });
      assert.strictEqual(JSON.parse(d.body).review.counts.rejected, 1);
      // 过滤 approved
      v = await api('GET', '/api/model-training/datasets/review?id=' + createdId + '&filter=approved');
      j = JSON.parse(v.body).review;
      assert.strictEqual(j.items.length, 1);
      assert.strictEqual(j.items[0].index, 0);
      // 非法索引 → 400
      const bad = await api('POST', '/api/model-training/datasets/review/decide', { id: createdId, index: 99, status: 'approved' });
      assert.strictEqual(bad.status, 400);
    });

    let exportedId = '';
    await check('decide-many 批量通过；export 生成新数据集（含来源血缘）', async function () {
      let d = await api('POST', '/api/model-training/datasets/review/decide-many', { id: createdId, indices: [2], status: 'approved', note: '' });
      assert.strictEqual(d.status, 200, d.body);
      assert.strictEqual(JSON.parse(d.body).review.counts.approved, 2);
      const ex = await api('POST', '/api/model-training/datasets/review/export', { id: createdId });
      assert.strictEqual(ex.status, 200, ex.body);
      const dj = JSON.parse(ex.body).dataset;
      exportedId = dj.id;
      assert.strictEqual(dj.count, 2);
      assert.ok(/_approved$/.test(dj.name), dj.name);
      assert.ok(dj.sha256);
      // 新数据集文件 2 条，审核记录不串号
      const f = path.join(DATASETS_DIR, exportedId + '.json');
      assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).length, 2);
      const meta = JSON.parse(fs.readFileSync(path.join(DATASETS_DIR, exportedId + '.meta.json'), 'utf8'));
      assert.strictEqual(meta.provenance.reviewedFrom, createdId);
      assert.strictEqual(meta.provenance.reviewedStatus, 'approved');
      // 新数据集版本自动 v1
      const dv = await api('GET', '/api/model-training/datasets/versions?id=' + exportedId);
      assert.strictEqual(dv.status, 200, dv.body);
      assert.strictEqual(JSON.parse(dv.body).versions.length, 1);
    });

    await check('无通过样本时 export → 400；删除数据集联动清理审核记录', async function () {
      // 新建一个全部待审的数据集 → export 应 400
      const r = await api('POST', '/api/model-training/datasets', {
        name: '待审空集_' + stamp, kind: 'sft', samples: [{ instruction: 'x', output: 'y' }],
      });
      const emptyId = JSON.parse(r.body).dataset.id;
      const ex = await api('POST', '/api/model-training/datasets/review/export', { id: emptyId });
      assert.strictEqual(ex.status, 400);
      // 给原数据集删掉审核记录
      await api('POST', '/api/model-training/datasets/review/decide', { id: createdId, index: 0, status: 'approved' });
      assert.ok(fs.existsSync(path.join(REVIEWS_DIR, createdId + '.json')));
      const del = await api('POST', '/api/model-training/datasets/delete', { id: createdId });
      assert.strictEqual(del.status, 200, del.body);
      assert.strictEqual(fs.existsSync(path.join(REVIEWS_DIR, createdId + '.json')), false);
    });
  } finally {
    try { child.kill(); } catch (e) {}
    await sleep(200);
    cleanup();
  }
  console.log('\n=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); cleanup(); process.exit(2); });
