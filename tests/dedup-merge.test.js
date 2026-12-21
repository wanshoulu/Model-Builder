/**
 * 数据集去重策略测试（merge / drop）：
 *  1) 模块：qualityFunnel 精确/语义去重合并组、mergedCount、stage 标记、无重复；
 *  2) 真实 server.js：/api/dataset-tools/analyze 与 /convert 传递 dedupStrategy，
 *     报告与血缘 rules 记录 merge，drop 为默认。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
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

(async function main() {
  console.log('\n=== 模块测试 ===');
  await check('merge：精确去重保留首条并记录合并组', async function () {
    const samples = [
      { instruction: '查询账户余额', output: '请登录手机银行查看余额' },
      { instruction: '查询账户余额', output: '请登录手机银行查看余额' },
      { instruction: '如何修改预留手机号', output: '请携带身份证前往网点办理' },
    ];
    const r = DT.qualityFunnel(samples, { dedupStrategy: 'merge' });
    assert.strictEqual(r.samples.length, 2);
    assert.strictEqual(r.mergedCount, 1);
    assert.strictEqual(r.merged[0].stage, 'exact_dedup');
    assert.deepStrictEqual(r.merged[0].sourceIndexes, [1]);
    assert.strictEqual(r.stages.find(s => s.stage === 'exact_dedup').merged, 1);
  });
  await check('merge：语义去重合并组', async function () {
    const samples = [
      { instruction: '请帮我查询一下我的账户余额情况', output: '请登录手机银行查看账户余额' },
      { instruction: '请帮我查询一下我的账户余额情况', output: '请登录手机银行查看账户余额。' },
      { instruction: '大额存单如何提前支取', output: '按活期利率计息并携带身份证办理' },
    ];
    const r = DT.qualityFunnel(samples, { dedupStrategy: 'merge', semanticThreshold: 0.85 });
    assert.strictEqual(r.samples.length, 2);
    const m = r.merged.find(x => x.stage === 'semantic_dedup');
    assert.ok(m, '应记录 semantic_dedup 合并组');
    assert.deepStrictEqual(m.sourceIndexes, [1]);
  });
  await check('drop：默认不记录合并组', async function () {
    const r = DT.qualityFunnel([
      { instruction: 'a', output: '相同输出内容' },
      { instruction: 'a', output: '相同输出内容' },
    ]);
    assert.strictEqual(r.dedupStrategy, 'drop');
    assert.strictEqual(r.mergedCount, 0);
    assert.strictEqual(r.merged.length, 0);
  });

  console.log('\n=== 真实服务测试 ===');
  const TOKEN = 'dedup-token-' + Math.floor(Math.random() * 1e9);
  const port = 5400 + Math.floor(Math.random() * 300);
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'dedupadmin', MT_PASSWORD: 'dedup-pass-1234567890', MT_TRUST_PROXY: '0',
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
  let createdId = null;
  try {
    if (!up) throw new Error('server did not start: ' + childErr.slice(0, 300));
    const H = { Authorization: 'Bearer ' + TOKEN };
    const api = function (method, p, body) { return request(port, method, p, { headers: H, body }); };
    const samples = [
      { instruction: '查询账户余额', output: '请登录手机银行查看余额' },
      { instruction: '查询账户余额', output: '请登录手机银行查看余额' },
      { instruction: '如何修改预留手机号', output: '请携带身份证前往网点办理' },
    ];

    await check('POST /analyze dedupStrategy=merge 返回合并报告', async function () {
      const r = await api('POST', '/api/dataset-tools/analyze', { samples, dedupStrategy: 'merge', targetKind: 'sft' });
      assert.strictEqual(r.status, 200, r.body);
      const j = JSON.parse(r.body);
      assert.ok(j.ok);
      assert.strictEqual(j.funnel.dedupStrategy, 'merge');
      assert.strictEqual(j.funnel.mergedCount, 1);
      assert.strictEqual(j.funnel.merged[0].stage, 'exact_dedup');
      assert.strictEqual(j.funnel.passed, 2);
    });

    await check('POST /analyze 默认 drop 不记录合并组', async function () {
      const r = await api('POST', '/api/dataset-tools/analyze', { samples, targetKind: 'sft' });
      assert.strictEqual(r.status, 200, r.body);
      const j = JSON.parse(r.body);
      assert.strictEqual(j.funnel.dedupStrategy, 'drop');
      assert.strictEqual(j.funnel.mergedCount, 0);
      assert.strictEqual(j.funnel.merged.length, 0);
      assert.strictEqual(j.funnel.passed, 2);
    });

    await check('POST /convert merge 写入血缘 rules 与 funnel.mergedCount', async function () {
      const name = 'dedup-merge-test-' + Math.floor(Math.random() * 1e6);
      const r = await api('POST', '/api/dataset-tools/convert', {
        samples, dedupStrategy: 'merge', name, targetKind: 'sft', targetLang: 'zh',
      });
      assert.strictEqual(r.status, 200, r.body);
      const j = JSON.parse(r.body);
      assert.ok(j.ok);
      assert.strictEqual(j.funnel.dedupStrategy, 'merge');
      assert.strictEqual(j.funnel.mergedCount, 1);
      createdId = j.dataset && j.dataset.id;
      assert.ok(createdId);
      const list = await api('GET', '/api/model-training/datasets');
      const lj = JSON.parse(list.body);
      const ds = lj.datasets.find(d => d.id === createdId);
      assert.ok(ds, '数据集应已注册');
      assert.strictEqual(ds.provenance.rules.dedupStrategy, 'merge');
      assert.strictEqual(ds.provenance.funnel.dedupStrategy, 'merge');
      assert.strictEqual(ds.provenance.funnel.mergedCount, 1);
    });
  } finally {
    if (createdId) {
      try {
        await request(port, 'POST', '/api/model-training/datasets/delete', {
          headers: { Authorization: 'Bearer ' + TOKEN }, body: { id: createdId },
        });
      } catch (e) {}
    }
    try { child.kill(); } catch (e) {}
    await sleep(200);
  }
  console.log('\n=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
  process.exit(failed ? 1 : 0);
})();
