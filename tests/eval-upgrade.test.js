/**
 * 评估升级回归测试：LLM-as-judge、自定义确定性评分器、A/B 两两对比、lm-eval 结果导入。
 * 运行： node tests/eval-upgrade.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const LJ = require('../routes/llm-judge');
const SC = require('../routes/custom-scorers');
const R = require('../routes/experiment-report');
const E = require('../routes/model-evaluation');

const MF = path.join(__dirname, '..', 'data', 'model-training', 'metrics.json');
const backup = fs.existsSync(MF) ? fs.readFileSync(MF, 'utf8') : null;
let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.log('  FAIL  ' + name + ' → ' + (e && e.message)); fail++; }
}
async function checkAsync(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.log('  FAIL  ' + name + ' → ' + (e && e.message)); fail++; }
}
function close(a, b, eps) { assert.ok(Math.abs(a - b) < (eps || 1e-6), a + ' ≠ ' + b); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

async function main() {
  console.log('\n=== 1. LLM-as-judge 纯逻辑 ===');
  check('normScore：0-1 与 0-10 分制归一化并夹紧', function () {
    assert.equal(LJ.normScore(0.7), 0.7);
    assert.equal(LJ.normScore(8), 0.8);
    assert.equal(LJ.normScore(10), 1);
    assert.equal(LJ.normScore(-3), 0);
    assert.equal(LJ.normScore('abc'), null);
  });
  check('extractJsonArray：剥掉 think 段并抽取数组，非法输入报错', function () {
    const arr = LJ.extractJsonArray('<think>不该被解析</think> 结果 [{"i":0,"score":8}] 完成');
    assert.equal(arr.length, 1);
    assert.throws(function () { LJ.extractJsonArray('没有数组'); }, /未找到 JSON 数组/);
    assert.throws(function () { LJ.extractJsonArray('[not json]'); }, /解析失败/);
  });
  check('parseJudgements：越界/重复/非法分数丢弃，阈值判定 pass', function () {
    const j = LJ.parseJudgements('[{"i":0,"score":8,"reason":"ok"},{"i":0,"score":2},{"i":5,"score":9},{"i":1,"score":"x"},{"i":2,"score":4,"reason":"wrong"}]', 3, 0.6);
    assert.deepEqual(Object.keys(j).sort(), ['0', '2']);
    assert.equal(j[0].score, 0.8);
    assert.equal(j[0].pass, true);
    assert.equal(j[2].pass, false);
    assert.equal(j[0].reason, 'ok');
  });
  check('aggregate：通过率 Wilson CI、均分、failed 计数', function () {
    const r = LJ.aggregate([{ score: 0.8, pass: true }, { score: 0.4, pass: false }, { score: 0.9, pass: true }], 4, { passThreshold: 0.6 });
    assert.equal(r.judged, 3);
    assert.equal(r.failed, 1);
    assert.equal(r.passCount, 2);
    close(r.passRate, 2 / 3);
    assert.ok(r.passRateCI95.low < r.passRate && r.passRateCI95.high > r.passRate);
    close(r.meanScore, 0.7);
    assert.ok(r.scoreCI95 && r.scoreCI95[0] < r.meanScore && r.scoreCI95[1] > r.meanScore);
  });
  check('buildMessages：包含 rubric、样本问题/标准答案/预测', function () {
    const msgs = LJ.buildMessages([{ question: 'Q?', gold: '42', prediction: '41' }], '自定义标准');
    assert.equal(msgs.length, 2);
    assert.ok(msgs[1].content.indexOf('自定义标准') >= 0);
    assert.ok(msgs[1].content.indexOf('Q?') >= 0 && msgs[1].content.indexOf('42') >= 0 && msgs[1].content.indexOf('41') >= 0);
  });
  let calls = 0;
  async function fakeGenerate(messages) {
    calls++;
    const txt = messages[1].content;
    const items = JSON.parse(txt.slice(txt.indexOf('[')));
    return JSON.stringify(items.map(function (it) { return { i: it.i, score: (it.prediction === '42' || it.prediction === 'z') ? 9 : 2, reason: 'r' }; }));
  }
  await checkAsync('runJudge：按 batch 调用 generate 并汇总逐样本留痕', async function () {
    calls = 0;
    const rows = [
      { id: 'a', question: 'q1', gold: '42', prediction: '42' },
      { id: 'b', question: 'q2', gold: 'x', prediction: 'y' },
      { id: 'c', question: 'q3', gold: 'z', prediction: 'z' }
    ];
    const res = await LJ.runJudge(rows, { generate: fakeGenerate, batchSize: 2, passThreshold: 0.6, maxSamples: 3 });
    assert.equal(calls, 2);
    assert.equal(res.n, 3);
    assert.equal(res.judged, 3);
    assert.equal(res.passCount, 2);
    close(res.passRate, 2 / 3);
    assert.equal(res.details.perSample.length, 3);
    assert.ok(res.scoreCI95 && res.method.indexOf('Wilson') >= 0);
  });
  await checkAsync('runJudge：单批失败只记 warning 与 failedIds，不抛整批', async function () {
    const rows = [{ id: 'a', gold: '1', prediction: '1' }, { id: 'b', gold: '2', prediction: '2' }];
    const res = await LJ.runJudge(rows, { generate: async function () { throw new Error('timeout'); }, batchSize: 1 });
    assert.equal(res.judged, 0);
    assert.equal(res.failed, 2);
    assert.ok(res.warnings.some(function (w) { return w.indexOf('评审失败') >= 0; }));
    assert.deepEqual(res.failedIds.slice().sort(), ['a', 'b']);
  });
  await checkAsync('runJudge：缺少 generate 回调抛错', async function () {
    await assert.rejects(function () { return LJ.runJudge([{ id: 'a', gold: '1', prediction: '1' }], {}); }, /缺少 generate 回调/);
  });

  console.log('\n=== 2. 自定义确定性评分器 ===');
  check('parseScorerText：名称:正则表达式 解析，格式错误报错', function () {
    const rules = SC.parseScorerText('含数字:\\d+\n英文:^[a-z]+$');
    assert.equal(rules.length, 2);
    assert.equal(rules[0].name, '含数字');
    assert.equal(rules[0].pattern, '\\d+');
    assert.throws(function () { SC.parseScorerText('没有冒号'); }, /格式应为/);
  });
  check('normalizeRule：缺 name/非法 type/空 pattern/非法正则/min>max 报错', function () {
    assert.throws(function () { SC.normalizeRule({ type: 'regex', pattern: 'x' }); }, /缺少 name/);
    assert.throws(function () { SC.normalizeRule({ name: 'a', type: 'eval', pattern: 'x' }); }, /类型无效/);
    assert.throws(function () { SC.normalizeRule({ name: 'a', type: 'contains' }); }, /缺少 pattern/);
    assert.throws(function () { SC.normalizeRule({ name: 'a', type: 'regex', pattern: '[' }); }, /正则无效/);
    assert.throws(function () { SC.normalizeRule({ name: 'a', type: 'length', min: 5, max: 2 }); }, /min > max/);
    assert.throws(function () { SC.normalizeRule({ name: 'a', type: 'length' }); }, /需要 min 或 max/);
  });
  check('matchRule：contains / not_contains / equals / regex / json / length', function () {
    assert.equal(SC.matchRule(SC.normalizeRule({ name: 'c', type: 'contains', pattern: 'abc' }), 'xxABCxx'), true);
    assert.equal(SC.matchRule(SC.normalizeRule({ name: 'n', type: 'not_contains', pattern: 'abc' }), 'xxABCxx'), false);
    assert.equal(SC.matchRule(SC.normalizeRule({ name: 'e', type: 'equals', pattern: ' yes ' }), 'YES'), true);
    assert.equal(SC.matchRule(SC.normalizeRule({ name: 'r', type: 'regex', pattern: '^q\\d+$' }), 'q123'), true);
    assert.equal(SC.matchRule(SC.normalizeRule({ name: 'j', type: 'json' }), '{"a":1}'), true);
    assert.equal(SC.matchRule(SC.normalizeRule({ name: 'j', type: 'json' }), 'not json'), false);
    assert.equal(SC.matchRule(SC.normalizeRule({ name: 'l', type: 'length', min: 2, max: 4 }), 'abc'), true);
    assert.equal(SC.matchRule(SC.normalizeRule({ name: 'l', type: 'length', min: 2, max: 4 }), 'a'), false);
  });
  check('scoreRows：只统计有标准答案的行，通过率 + Wilson CI + perSample', function () {
    const rules = SC.parseScorerText('含数字:\\d+');
    const rows = [
      { id: 'a', gold: '42', prediction: '答案是 42' },
      { id: 'b', gold: 'x', prediction: '没有数字' },
      { id: 'c', gold: '', prediction: '99' }
    ];
    const res = SC.scoreRows(rows, rules);
    assert.equal(res.length, 1);
    assert.equal(res[0].n, 2);
    assert.equal(res[0].passed, 1);
    close(res[0].passRate, 0.5);
    assert.ok(res[0].passRateCI95.low < 0.5 && res[0].passRateCI95.high > 0.5);
    assert.equal(res[0].perSample.length, 2);
  });
  check('scoreRows：超过规则上限报错', function () {
    const many = [];
    for (let i = 0; i < SC.MAX_RULES + 1; i++) many.push({ name: 'r' + i, type: 'contains', pattern: 'x' });
    assert.throws(function () { SC.scoreRows([{ id: 'a', gold: '1', prediction: 'x' }], many); }, /数量过多/);
  });

  try {
    console.log('\n=== 3. 报告：A/B 两两对比 / lm-eval 导入 / 导出 ===');
    const store = { entries: [], externalRuns: [] };
    const seeds = [1, 2, 3, 4, 5];
    const A = [0.812, 0.825, 0.807, 0.819, 0.817];
    const B = [0.876, 0.884, 0.871, 0.889, 0.880];
    ['accuracy', 'f1'].forEach(function (metric, mi) {
      seeds.forEach(function (s, i) {
        store.entries.push({ id: 'ta' + mi + i, runId: 'run-A', name: metric, value: A[i] - mi * 0.05, unit: '%', task: 'bank-qa', seed: s, n: 200, source: 'import', direction: 'higher', createdAt: Date.now() });
        store.entries.push({ id: 'tb' + mi + i, runId: 'run-B', name: metric, value: B[i] - mi * 0.05, unit: '%', task: 'bank-qa', seed: s, n: 200, source: 'import', direction: 'higher', createdAt: Date.now() });
      });
    });
    store.externalRuns.push({ id: 'run-A', name: 'LoRA r8', task: 'bank-qa', engine: 'lora', model: 'Qwen3-0.6B', createdAt: Date.now() });
    store.externalRuns.push({ id: 'run-B', name: 'LoRA r16', task: 'bank-qa', engine: 'lora', model: 'Qwen3-0.6B', createdAt: Date.now() });
    fs.writeFileSync(MF, JSON.stringify(store, null, 2), 'utf8');

    let full = null;
    check('analyze：2 条运行 × 2 个指标生成 2 条 A/B 对比，同 seed 用配对检验', function () {
      full = R.analyze({ runIds: ['run-A', 'run-B'], groupBy: 'task', metricNames: ['accuracy', 'f1'], xMode: 'index' });
      assert.ok(Array.isArray(full.ab));
      assert.equal(full.ab.length, 2);
      const acc = full.ab.find(function (a) { return a.metric === 'accuracy'; });
      assert.ok(acc);
      assert.equal(acc.mode, 'paired');
      assert.equal(acc.result.test, 'paired t-test');
      close(acc.meanA, 0.816);
      close(acc.meanB, 0.88);
      close(acc.diff, -0.064);
      assert.ok(acc.result.p < 0.001);
      assert.equal(acc.significant, true);
      // abTotal = 1 对运行 × 2 个指标 = 2 → α = 0.05 / 2
      close(acc.alphaCorrected, 0.025, 1e-9);
      assert.equal(full.methods.ab.indexOf('Bonferroni') >= 0 || full.methods.ab.indexOf('A/B') >= 0, true);
    });
    check('analyze：seed 无法对齐时降级为 Welch 非配对检验', function () {
      const s2 = JSON.parse(JSON.stringify(store));
      s2.entries.forEach(function (e) { if (e.runId === 'run-B') e.seed = e.seed + 100; });
      fs.writeFileSync(MF, JSON.stringify(s2, null, 2), 'utf8');
      const r = R.analyze({ runIds: ['run-A', 'run-B'], groupBy: 'task', metricNames: ['accuracy'], xMode: 'index' });
      assert.equal(r.ab.length, 1);
      assert.equal(r.ab[0].mode, 'unpaired');
      assert.equal(r.ab[0].result.test, 'Welch t-test (unpaired)');
      assert.ok(r.ab[0].note.indexOf('Welch') >= 0);
      fs.writeFileSync(MF, JSON.stringify(store, null, 2), 'utf8');
    });
    check('exportData：Markdown 与 CSV 均含 A/B 对比段', function () {
      const md = R.exportData(full, 'markdown');
      assert.ok(md.indexOf('## A/B 对比') >= 0);
      assert.ok(md.indexOf('| accuracy | LoRA r8 | LoRA r16 |') >= 0);
      const csv = R.exportData(full, 'csv');
      assert.ok(csv.indexOf('Metric,Run A,Run B') >= 0);
      assert.ok(csv.indexOf('accuracy,LoRA r8,LoRA r16') >= 0);
    });
    check('parseImport：lm-eval results JSON 识别，跳过 stderr/alias，按任务/指标命名', function () {
      const text = JSON.stringify({
        results: {
          arc_easy: { 'acc,none': 0.45, 'acc_stderr,none': 0.02, alias: 'arc_easy' },
          hellaswag: { 'acc,none': 0.6 }
        },
        configs: { arc_easy: { model: 'ignored-per-task' } },
        versions: { arc_easy: 1 }
      });
      const rec = R.parseImport(text, { run: 'evalRunA' });
      assert.equal(rec.length, 2);
      assert.ok(rec.every(function (r) { return r.run === 'evalRunA' && r.engine === 'lm-eval'; }));
      const arc = rec.find(function (r) { return r.metric === 'arc_easy/acc'; });
      assert.ok(arc && arc.value === 0.45);
      assert.ok(!rec.some(function (r) { return /stderr|alias/.test(r.metric); }));
    });
    check('parseImport：lm-eval 未给运行名时回退到 config.model 或 lm-eval', function () {
      const rec = R.parseImport(JSON.stringify({
        results: { t1: { 'acc,none': 0.5 } },
        configs: { model: 'qwen-0.6b' }
      }));
      assert.equal(rec[0].run, 'qwen-0.6b');
      const rec2 = R.parseImport(JSON.stringify({ results: { t1: { 'acc,none': 0.5 } } }));
      assert.equal(rec2[0].run, 'lm-eval');
    });
    check('普通 JSON 长表仍走原路径（不被 lm-eval 分支误判）', function () {
      const rec = R.parseImport(JSON.stringify([{ run: 'X', metric: 'accuracy', value: 0.9, seed: 1 }]));
      assert.equal(rec.length, 1);
      assert.equal(rec[0].engine, undefined);
    });
  } finally {
    if (backup == null) { try { fs.unlinkSync(MF); } catch (e) {} }
    else fs.writeFileSync(MF, backup, 'utf8');
  }

  console.log('\n=== 4. 评估编排：自定义评分器 + LLM judge + 仅重跑 judge ===');
  const datasets = {
    'ds-train': [{ instruction: 'q0', output: '42' }, { instruction: 'q1', output: 'apple' }],
    'ds-eval': [{ instruction: 'q0', output: '42' }, { instruction: 'q1', output: 'apple' }]
  };
  const storeJobs = {};
  const job = { id: 'job-eval-upgrade-test', datasetId: 'ds-train', datasetName: 'train', status: 'completed', config: {}, trainMode: 'llamafactory' };
  storeJobs[job.id] = Object.assign({}, job);
  let judgeMode = 'ok';
  const io = {
    readJob: function (id) { return storeJobs[id]; },
    saveJob: async function (j) { storeJobs[j.id] = j; return j; },
    datasetById: function (id) { return { id: id, name: id, kind: 'sft', fileName: id + '.json' }; },
    readDatasetSamples: async function (ds) { return datasets[ds.id] || []; },
    obtain: async function () {
      return { engine: 'import', taskType: 'generation', predictionsText: JSON.stringify([{ id: '0', prediction: 'the answer is 42' }, { id: '1', prediction: 'banana' }]), artifacts: { source: 'test' } };
    },
    judgeGenerate: async function (messages) {
      if (judgeMode === 'fail') throw new Error('裁判服务不可用（模拟）');
      const txt = messages[1].content;
      const items = JSON.parse(txt.slice(txt.indexOf('[')));
      return JSON.stringify(items.map(function (it) { return { i: it.i, score: it.i === 0 ? 9 : 2, reason: 'test' }; }));
    }
  };
  async function wait(taskId) {
    for (let i = 0; i < 200; i++) {
      const t = E.getTask(taskId);
      if (t && (t.state === 'succeeded' || t.state === 'failed')) return t;
      await sleep(15);
    }
    throw new Error('评估任务超时');
  }
  const rules = SC.parseScorerText('含数字:\\d+');
  const t1 = E.startEvaluation(job, {
    evalDatasetId: 'ds-eval', engine: 'import',
    judge: { enabled: true, rubric: '自定义 rubric', maxSamples: 10 },
    customScorers: rules
  }, io);
  const done1 = await wait(t1.id);
  await checkAsync('评估成功：主指标 + custom 评分器 + judge 结果同时落盘', async function () {
    assert.equal(done1.state, 'succeeded');
    const ev = storeJobs[job.id].evaluation;
    assert.equal(ev.status, 'succeeded');
    assert.ok(ev.metrics.exactMatch != null);
    assert.equal(Array.isArray(ev.custom), true);
    assert.equal(ev.custom.length, 1);
    assert.equal(ev.custom[0].name, '含数字');
    assert.equal(ev.custom[0].n, 2);
    assert.equal(ev.custom[0].passed, 1);
    close(ev.custom[0].passRate, 0.5);
    assert.ok(ev.judge);
    assert.equal(ev.judge.status, 'succeeded');
    assert.equal(ev.judge.judged, 2);
    assert.equal(ev.judge.passCount, 1);
    close(ev.judge.passRate, 0.5);
    assert.equal(ev.judge.rubric, '自定义 rubric');
    assert.equal(ev.judge.details.perSample.length, 2);
    assert.ok(storeJobs[job.id].status === 'completed', '训练状态不被评估改写');
  });

  const t2 = E.startEvaluation(storeJobs[job.id], {
    evalDatasetId: 'ds-eval', engine: 'import',
    judge: { enabled: true, rubric: 'r', maxSamples: 10 }
  }, Object.assign({}, io, { judgeGenerate: async function () { throw new Error('裁判服务不可用（模拟）'); } }));
  const done2 = await wait(t2.id);
  await checkAsync('LLM judge 失败只记 warning 与 judge.status=failed，主指标照常成功', async function () {
    assert.equal(done2.state, 'succeeded');
    const ev = storeJobs[job.id].evaluation;
    assert.equal(ev.status, 'succeeded');
    assert.ok(ev.metrics.exactMatch != null);
    assert.equal(ev.judge.status, 'failed');
    assert.ok(/裁判服务不可用/.test(ev.judge.error));
    assert.ok(ev.warnings.some(function (w) { return w.indexOf('LLM 评审失败') >= 0; }));
    assert.equal(storeJobs[job.id].status, 'completed');
  });

  // 仅重跑 judge：主结果保持成功，只替换 judge
  storeJobs[job.id].evaluation = Object.assign({}, storeJobs[job.id].evaluation, { judge: { status: 'failed', error: 'old' } });
  const t3 = E.startEvaluation(storeJobs[job.id], {
    judgeOnly: true, judge: { enabled: true, rubric: 'rubric-2', maxSamples: 10 }
  }, io);
  const done3 = await wait(t3.id);
  await checkAsync('judgeOnly：只重跑 LLM 评审并替换 judge，不改主指标', async function () {
    assert.equal(done3.state, 'succeeded');
    const ev = storeJobs[job.id].evaluation;
    assert.ok(ev.metrics.exactMatch != null);
    assert.equal(ev.judge.status, 'succeeded');
    assert.equal(ev.judge.passRate, 0.5);
    assert.equal(ev.judge.rubric, 'rubric-2');
  });

  const t4 = E.startEvaluation({ id: 'job-no-eval', datasetId: 'ds-train', status: 'completed' }, {
    judgeOnly: true, judge: { enabled: true, rubric: 'r' }
  }, {
    readJob: function () { return { id: 'job-no-eval', datasetId: 'ds-train', status: 'completed' }; },
    saveJob: async function (j) { return j; },
    datasetById: function () { return null; },
    readDatasetSamples: async function () { return []; },
    obtain: async function () { throw new Error('should not be called'); },
    judgeGenerate: io.judgeGenerate
  });
  const done4 = await wait(t4.id);
  await checkAsync('judgeOnly：没有成功评估结果时失败并说明原因', async function () {
    assert.equal(done4.state, 'failed');
    assert.ok(/没有可评审的成功评估结果/.test(done4.error));
  });

  console.log('\n=== 结果：' + pass + ' passed, ' + fail + ' failed ===');
  process.exit(fail ? 1 : 0);
}
main().catch(function (e) { console.error(e); process.exit(1); });
