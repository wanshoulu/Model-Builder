/**
 * 跨数据集去重测试：
 *  1) 模块：scan 精确/近似重复、跨数据集优先级（靠后数据集被标记）、同数据集内部不标记、
 *     applyMarks 保留/移除计数、阈值边界；
 *  2) 真实 server.js：/api/dataset-tools/cross-dedup report 与 apply，
 *     apply 后靠后数据集样本数减少、provenance.crossDedup 记录、版本快照触发。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const CD = require('../routes/cross-dataset-dedup');

const repoRoot = path.join(__dirname, '..');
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
  await check('跨数据集精确重复：靠后数据集样本被标记', async function () {
    const ds = [
      { id: 'a', name: 'A', samples: [{ instruction: '查询账户余额', output: '请登录手机银行查看余额' }, { instruction: '如何修改预留手机号', output: '请携带身份证前往网点办理' }] },
      { id: 'b', name: 'B', samples: [{ instruction: '查询账户余额', output: '请登录手机银行查看余额' }, { instruction: '怎么转账', output: '打开手机银行转账' }] },
    ];
    const r = CD.scan(ds);
    assert.strictEqual(r.duplicateSamples, 1);
    assert.strictEqual(r.pairs.length, 1);
    assert.strictEqual(r.pairs[0].type, 'exact');
    assert.strictEqual(r.pairs[0].similarity, 1);
    assert.strictEqual(r.pairs[0].dup.datasetId, 'b');
    assert.strictEqual(r.pairs[0].dup.index, 0);
    assert.strictEqual(r.pairs[0].kept.datasetId, 'a');
    assert.strictEqual(r.marks[1][0].matchedDatasetId, 'a');
    assert.strictEqual(r.marks[0][0], null);
    assert.strictEqual(r.byDataset[1].duplicateSamples, 1);
    assert.strictEqual(r.byDataset[0].duplicateSamples, 0);
  });
  await check('跨数据集近似重复：阈值内标记，阈值外不标记', async function () {
    const A = { id: 'a', name: 'A', samples: [{ instruction: '请帮我查询一下我的账户余额情况', output: '请登录手机银行查看账户余额' }] };
    const B = { id: 'b', name: 'B', samples: [{ instruction: '请帮我查询一下我的账户余额情况', output: '请登录手机银行查看账户余额。' }] };
    const hit = CD.scan([A, B], { threshold: 0.7 });
    assert.strictEqual(hit.duplicateSamples, 1);
    assert.strictEqual(hit.pairs[0].type, 'similar');
    assert.ok(hit.pairs[0].similarity >= 0.7 && hit.pairs[0].similarity < 1);
    const miss = CD.scan([A, B], { threshold: 0.999 });
    assert.strictEqual(miss.duplicateSamples, 0);
  });
  await check('同一数据集内部的重复不在跨数据集扫描中标记', async function () {
    const A = { id: 'a', name: 'A', samples: [
      { instruction: '重复问题', output: '重复答案' },
      { instruction: '重复问题', output: '重复答案' },
    ] };
    const B = { id: 'b', name: 'B', samples: [{ instruction: '另一个问题', output: '另一个答案' }] };
    const r = CD.scan([A, B]);
    assert.strictEqual(r.duplicateSamples, 0);
    assert.deepStrictEqual(r.marks[0].filter(Boolean), []);
  });
  await check('三数据集：C 的重复可命中 A 或 B，每样本只记一次', async function () {
    const base = { instruction: '查询账户余额', output: '请登录手机银行查看余额' };
    const ds = [
      { id: 'a', name: 'A', samples: [base] },
      { id: 'b', name: 'B', samples: [{ instruction: '大额存单如何提前支取', output: '按活期利率计息' }] },
      { id: 'c', name: 'C', samples: [base, { instruction: '查询账户余额', output: '请登录手机银行查看余额' }] },
    ];
    const r = CD.scan(ds);
    assert.strictEqual(r.duplicateSamples, 2);
    assert.strictEqual(r.marks[2][0].matchedDatasetId, 'a');
    assert.strictEqual(r.marks[2][1].matchedDatasetId, 'a');
  });
  await check('applyMarks：按标记保留并给出 before/after/removed', async function () {
    const ds = [
      { id: 'a', name: 'A', samples: [{ instruction: 'x', output: 'y' }] },
      { id: 'b', name: 'B', samples: [{ instruction: 'x', output: 'y' }, { instruction: 'p', output: 'q' }] },
    ];
    const r = CD.scan(ds);
    const kept = CD.applyMarks(ds, r.marks);
    assert.strictEqual(kept[0].removed, 0);
    assert.strictEqual(kept[0].after, 1);
    assert.strictEqual(kept[1].before, 2);
    assert.strictEqual(kept[1].after, 1);
    assert.strictEqual(kept[1].removed, 1);
    assert.deepStrictEqual(kept[1].samples, [{ instruction: 'p', output: 'q' }]);
  });
  await check('阈值钳制与参数缺省', async function () {
    const r1 = CD.scan([{ id: 'a', samples: [] }, { id: 'b', samples: [] }], { threshold: 2 });
    assert.strictEqual(r1.threshold, 1);
    const r2 = CD.scan([{ id: 'a', samples: [] }, { id: 'b', samples: [] }], { threshold: -1 });
    assert.strictEqual(r2.threshold, 0);
    const r3 = CD.scan([{ id: 'a', samples: [] }, { id: 'b', samples: [] }]);
    assert.strictEqual(r3.threshold, 0.85);
  });

  console.log('\n=== 真实服务测试 ===');
  const TOKEN = 'cross-dedup-token-' + Math.floor(Math.random() * 1e9);
  const port = 5400 + Math.floor(Math.random() * 400);
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'crossadmin', MT_PASSWORD: 'cross-pass-1234567890', MT_TRUST_PROXY: '0',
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
  const created = [];
  try {
    if (!up) throw new Error('server did not start: ' + childErr.slice(0, 300));
    const H = { Authorization: 'Bearer ' + TOKEN };
    const api = function (method, p, body) { return request(port, method, p, { headers: H, body }); };
    async function makeDataset(name, samples) {
      const r = await api('POST', '/api/dataset-tools/convert', { samples, name, targetKind: 'sft', targetLang: 'zh' });
      if (r.status !== 200) throw new Error('创建数据集失败: ' + r.body);
      const j = JSON.parse(r.body);
      created.push(j.dataset.id);
      return j.dataset.id;
    }
    const shared = { instruction: '查询账户余额', output: '请登录手机银行查看余额' };
    const idA = await makeDataset('cross-a-' + Date.now(), [
      shared, { instruction: '如何修改预留手机号', output: '请携带身份证前往网点办理' },
    ]);
    const idB = await makeDataset('cross-b-' + Date.now(), [
      shared, { instruction: '怎么转账', output: '打开手机银行选择转账' },
    ]);

    await check('POST /cross-dedup report：识别跨数据集重复且不改数据', async function () {
      const r = await api('POST', '/api/dataset-tools/cross-dedup', { datasetIds: [idA, idB], threshold: 0.85 });
      assert.strictEqual(r.status, 200, r.body);
      const j = JSON.parse(r.body);
      assert.ok(j.ok);
      assert.strictEqual(j.applied, null);
      assert.strictEqual(j.report.duplicateSamples, 1);
      assert.strictEqual(j.report.pairs[0].dup.datasetId, idB);
      assert.strictEqual(j.report.pairs[0].kept.datasetId, idA);
      const list = JSON.parse((await api('GET', '/api/model-training/datasets')).body);
      assert.strictEqual(list.datasets.find(d => d.id === idB).count, 2, 'report 不应修改数据');
    });

    await check('POST /cross-dedup apply：清理靠后数据集并记录血缘与版本', async function () {
      const r = await api('POST', '/api/dataset-tools/cross-dedup', { datasetIds: [idA, idB], threshold: 0.85, apply: true });
      assert.strictEqual(r.status, 200, r.body);
      const j = JSON.parse(r.body);
      assert.ok(j.ok);
      assert.strictEqual(j.applied.length, 2);
      assert.strictEqual(j.applied[1].removed, 1);
      const list = JSON.parse((await api('GET', '/api/model-training/datasets')).body);
      const dsB = list.datasets.find(d => d.id === idB);
      assert.strictEqual(dsB.count, 1);
      assert.strictEqual(dsB.provenance.crossDedup.removed, 1);
      assert.strictEqual(dsB.provenance.crossDedup.after, 1);
      const rv = await api('GET', '/api/model-training/datasets/versions?id=' + encodeURIComponent(idB));
      assert.strictEqual(rv.status, 200, rv.body);
      const jv = JSON.parse(rv.body);
      assert.ok(jv.versions.length >= 2, '内容变化后应自动快照新版本');
      assert.strictEqual(jv.versions[jv.versions.length - 1].count, 1, '最新版本应记录清理后的样本数');
    });

    await check('POST /cross-dedup 参数校验：少于两个数据集 400', async function () {
      const r = await api('POST', '/api/dataset-tools/cross-dedup', { datasetIds: [idA] });
      assert.strictEqual(r.status, 400);
      const j = JSON.parse(r.body);
      assert.ok(!j.ok && /至少选择两个/.test(j.error));
    });

    await check('POST /cross-dedup 参数校验：非法数据集 ID 400', async function () {
      const r = await api('POST', '/api/dataset-tools/cross-dedup', { datasetIds: [idA, '../etc'] });
      assert.strictEqual(r.status, 400);
    });

    await check('POST /cross-dedup 参数校验：不存在数据集 400', async function () {
      const r = await api('POST', '/api/dataset-tools/cross-dedup', { datasetIds: [idA, 'ds-not-exist-xyz'] });
      assert.strictEqual(r.status, 400);
      const j = JSON.parse(r.body);
      assert.ok(/不存在/.test(j.error));
    });
  } finally {
    for (const id of created) {
      try {
        await request(port, 'POST', '/api/model-training/datasets/delete', {
          headers: { Authorization: 'Bearer ' + TOKEN }, body: { id },
        });
      } catch (e) {}
    }
    try { child.kill(); } catch (e) {}
    await sleep(200);
  }
  console.log('\n=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
  process.exit(failed ? 1 : 0);
})();
