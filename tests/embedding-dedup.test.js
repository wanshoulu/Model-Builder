/**
 * Embedding 语义去重测试：
 *  1) 模块：cosineSimilarity / normalizeVec、embeddingDedupAsync 去重（保留先出现者）、
 *     阈值、maxSamples 截断尾部保留、失败 fail-open 且错误脱敏、embedderFromParams 开关；
 *  2) qualityFunnelAsync 集成：⑥b stage 在 ⑥ 与 ⑦ 之间、passed/passRate 重算；
 *  3) 真实 server.js：/api/dataset-tools/analyze 走 remote embedding 假服务，
 *     相似样本被去重、结果含 embeddingDedup、非法地址 fail-open、未鉴权 401。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const ED = require('../routes/embedding-dedup');
const DT = require('../routes/dataset-tools');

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

// 相似文本 → 向量 A；其他 → 向量 B；'TIMEOUT' → 挂起（用于 fail-open）
function fakeVec(t) {
  if (/余额|账户|多少钱/.test(t)) return [1, 0, 0];
  if (/天气/.test(t)) return [0, 1, 0];
  return [0, 0, 1];
}

(async function main() {
  console.log('\n=== 模块测试 ===');
  const samples = [
    { instruction: '请问卡里还剩多少钱', output: '请打开钱包 App 查看' },
    { instruction: '帮我看看账户余额', output: '在首页点余额即可查看' },   // 与上一条向量相同，应被去重
    { instruction: '今天天气怎么样', output: '晴，25 度' },
  ];

  await check('cosineSimilarity / normalizeVec 基础', async function () {
    assert.strictEqual(ED.cosineSimilarity([1, 0], [1, 0]), 1);
    assert.strictEqual(ED.cosineSimilarity([1, 0], [0, 1]), 0);
    const n = ED.normalizeVec([3, 4]);
    assert.ok(Math.abs(n[0] - 0.6) < 1e-9 && Math.abs(n[1] - 0.8) < 1e-9);
    assert.strictEqual(ED.normalizeVec([0, 0]), null);
    assert.strictEqual(ED.normalizeVec(['x']), null);
  });

  await check('embeddingDedupAsync 去重：保留先出现者，阈值生效', async function () {
    const embedder = async function (texts) { return texts.map(fakeVec); };
    const r = await ED.embeddingDedupAsync(samples, { embedder, threshold: 0.9 });
    assert.strictEqual(r.samples.length, 2);
    assert.strictEqual(r.samples[0].instruction, '请问卡里还剩多少钱');
    assert.strictEqual(r.samples[1].instruction, '今天天气怎么样');
    assert.strictEqual(r.report.removed, 1);
    assert.strictEqual(r.report.embedded, 3);
    assert.strictEqual(r.report.duplicates[0].index, 1);
    assert.strictEqual(r.report.duplicates[0].duplicateOf, 0);
    assert.ok(r.report.duplicates[0].similarity >= 0.9);
    // 阈值 1.01（关闭）→ 一条不去
    const r2 = await ED.embeddingDedupAsync(samples, { embedder, threshold: 1 });
    assert.strictEqual(r2.samples.length, 2); // 阈值 clamp 到 1，相同向量仍算重复
    // 显式关闭：不启用 embedder 时原样返回
    const r3 = await ED.embeddingDedupAsync(samples, {});
    assert.strictEqual(r3.samples.length, 3);
    assert.strictEqual(r3.report, null);
  });

  await check('maxSamples 只向量化前 N 条，尾部原样保留并记 skipped', async function () {
    const embedder = async function (texts) { return texts.map(fakeVec); };
    const r = await ED.embeddingDedupAsync(samples, { embedder, threshold: 0.9, maxSamples: 1 });
    assert.strictEqual(r.report.embedded, 1);
    assert.strictEqual(r.report.skipped, 2);
    assert.strictEqual(r.samples.length, 3);
  });

  await check('失败 fail-open：样本全保留、report.failed=true、错误脱敏', async function () {
    const embedder = async function () { throw new Error('auth failed key=sk-secret123456789 Bearer abcdef'); };
    const r = await ED.embeddingDedupAsync(samples, { embedder, threshold: 0.9 });
    assert.strictEqual(r.samples.length, 3);
    assert.strictEqual(r.report.failed, true);
    assert.strictEqual(r.report.removed, 0);
    assert.ok(!/sk-secret123456789/.test(r.report.error), r.report.error);
    assert.ok(!/abcdef/.test(r.report.error), r.report.error);
    assert.ok(/\*\*\*/.test(r.report.error), r.report.error);
  });

  await check('embedderFromParams：未开启返回 null；开启返回函数并带 config', async function () {
    assert.strictEqual(ED.embedderFromParams({}), null);
    assert.strictEqual(ED.embedderFromParams({ embeddingDedup: false }), null);
    const fn = ED.embedderFromParams({ embeddingDedup: true, embeddingBackend: 'remote', embeddingThreshold: 0.8, embeddingMaxSamples: 50 });
    assert.strictEqual(typeof fn, 'function');
    assert.strictEqual(fn.config.backend, 'remote');
    assert.strictEqual(fn.config.threshold, 0.8);
    assert.strictEqual(fn.config.maxSamples, 50);
  });

  await check('qualityFunnelAsync 集成：⑥b stage 出现且 passed/passRate 更新', async function () {
    const embedder = async function (texts) { return texts.map(fakeVec); };
    const f = await DT.qualityFunnelAsync(samples, { embedder, semanticThreshold: 1.01 });
    const st = f.stages.find(s => s.stage === 'embedding_dedup');
    assert.ok(st, '缺少 embedding_dedup stage：' + JSON.stringify(f.stages.map(s => s.stage)));
    assert.strictEqual(st.removed, 1);
    assert.strictEqual(f.passed, 2);
    assert.ok(Math.abs(f.passRate - 2 / 3) < 0.002);
    assert.strictEqual(f.embeddingDedup.removed, 1);
    // 失败 fail-open：样本保留且报告标记 failed
    const f2 = await DT.qualityFunnelAsync(samples, { embedder: async () => { throw new Error('down'); }, semanticThreshold: 1.01 });
    assert.strictEqual(f2.passed, 3);
    assert.strictEqual(f2.embeddingDedup.failed, true);
    const st2 = f2.stages.find(s => s.stage === 'embedding_dedup');
    assert.ok(st2 && st2.failed === true);
  });

  console.log('\n=== 真实服务测试 ===');
  const embedPort = 5300 + Math.floor(Math.random() * 200);
  const embedServer = http.createServer(function (req, res) {
    let buf = '';
    req.on('data', c => buf += c);
    req.on('end', function () {
      try {
        const j = JSON.parse(buf);
        const data = (j.input || []).map(function (t, i) { return { index: i, embedding: fakeVec(t) }; });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data }));
      } catch (e) { res.writeHead(400); res.end('bad'); }
    });
  });
  await new Promise(r => embedServer.listen(embedPort, '127.0.0.1', r));

  const TOKEN = 'emb-token-' + Math.floor(Math.random() * 1e9);
  const port = 5000 + Math.floor(Math.random() * 300);
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'embadmin', MT_PASSWORD: 'emb-pass-1234567890', MT_TRUST_PROXY: '0',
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
    const sampleBody = {
      samples, semanticThreshold: 1.01,
      embeddingDedup: true, embeddingBackend: 'remote',
      embeddingBaseUrl: 'http://127.0.0.1:' + embedPort + '/v1', embeddingThreshold: 0.9,
    };

    await check('未鉴权 analyze → 401', async function () {
      const r = await request(port, 'POST', '/api/dataset-tools/analyze', { body: sampleBody });
      assert.strictEqual(r.status, 401);
    });

    await check('analyze 开启 embedding 去重：相似样本被拦、返回 embeddingDedup', async function () {
      const r = await api('POST', '/api/dataset-tools/analyze', sampleBody);
      assert.strictEqual(r.status, 200, r.body);
      const j = JSON.parse(r.body);
      assert.strictEqual(j.funnel.passed, 2);
      assert.ok(j.funnel.embeddingDedup, '缺少 funnel.embeddingDedup');
      assert.strictEqual(j.funnel.embeddingDedup.embedded, 3);
      assert.strictEqual(j.funnel.embeddingDedup.removed, 1);
      assert.strictEqual(j.funnel.embeddingDedup.failed, false);
      const st = j.funnel.stages.find(s => s.stage === 'embedding_dedup');
      assert.ok(st && st.removed === 1);
      // 不开启时 embeddings 不被调用：结果仍 3 条通过
      const r2 = await api('POST', '/api/dataset-tools/analyze', Object.assign({}, sampleBody, { embeddingDedup: false }));
      assert.strictEqual(JSON.parse(r2.body).funnel.passed, 3);
      assert.strictEqual(JSON.parse(r2.body).funnel.embeddingDedup, null);
    });

    await check('非法 embedding 地址 → fail-open（样本保留，failed=true）', async function () {
      const r = await api('POST', '/api/dataset-tools/analyze', Object.assign({}, sampleBody, { embeddingBaseUrl: 'not-a-url' }));
      assert.strictEqual(r.status, 200, r.body);
      const j = JSON.parse(r.body);
      assert.strictEqual(j.funnel.passed, 3);
      assert.strictEqual(j.funnel.embeddingDedup.failed, true);
      assert.ok(j.funnel.embeddingDedup.error);
    });
  } finally {
    try { child.kill(); } catch (e) {}
    try { embedServer.close(); } catch (e) {}
    await sleep(200);
  }
  console.log('\n=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
  process.exit(failed ? 1 : 0);
})();
