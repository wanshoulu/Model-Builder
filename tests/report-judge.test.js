/**
 * 实验报告：LLM 评审跨 run 汇总 + A/B 分面图数据（judgeSummary / descA / descB）
 * 运行： node tests/report-judge.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const R = require('../routes/experiment-report');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.log('  FAIL  ' + name + ' → ' + e.message); fail++; }
}

function run(id, name, judge) {
  return { id: id, name: name, evaluation: judge ? { judge: judge } : null };
}

console.log('\n=== LLM 评审跨 run 汇总 ===');
check('按裁判模型 + 评分标准分组并合并 Wilson 区间', function () {
  const runs = [
    run('j1', 'Run A', { status: 'succeeded', model: 'qwen-max', backend: 'qwen', rubric: 'R1', judged: 10, passRate: 0.8, meanScore: 0.9 }),
    run('j2', 'Run B', { status: 'succeeded', model: 'qwen-max', backend: 'qwen', rubric: 'R1', judged: 10, passRate: 0.7, meanScore: 0.8 }),
    run('j3', 'Run C', { status: 'succeeded', model: 'deepseek', backend: 'ds', rubric: 'R2', judged: 5, passRate: 0.6, meanScore: 0.7 }),
    run('j4', 'Run D', { status: 'failed', model: 'qwen-max', judged: 0, passRate: 0 }),
    run('j5', 'Run E', null),
  ];
  const js = R.buildJudgeSummary(runs);
  assert.equal(js.runs.length, 3, '只统计 succeeded 且 judged>0 的运行');
  assert.equal(js.pooled.runs, 3);
  assert.equal(js.pooled.judged, 25);
  assert.equal(js.pooled.passed, 8 + 7 + 3);
  assert.ok(Math.abs(js.pooled.passRate - 0.72) < 1e-9, 'pooled passRate');
  assert.equal(js.pooled.ci95.low < 0.72 && js.pooled.ci95.high > 0.72, true, 'Wilson 区间应包含点估计');
  assert.equal(js.groups.length, 2);
  const q = js.groups.find(function (g) { return g.model === 'qwen-max'; });
  assert.equal(q.runs, 2);
  assert.equal(q.judged, 20);
  assert.equal(q.passed, 15);
  assert.ok(Math.abs(q.passRate - 0.75) < 1e-9);
  assert.ok(Math.abs(q.meanScore - 0.85) < 1e-9, '加权均分 0.9*10+0.8*10 / 20');
  assert.deepEqual(q.runNames, ['Run A', 'Run B']);
});

check('无评审数据时返回空汇总', function () {
  const js = R.buildJudgeSummary([run('x', 'X', null)]);
  assert.equal(js.pooled, null);
  assert.equal(js.groups.length, 0);
  assert.equal(js.runs.length, 0);
  assert.equal(R.buildJudgeSummary(null).pooled, null);
  assert.equal(R.buildJudgeSummary(undefined).pooled, null);
});

check('judge 通过数回算夹取到 [0, judged]', function () {
  const js = R.buildJudgeSummary([run('a', 'A', { status: 'succeeded', model: 'm', judged: 10, passRate: 1.5, meanScore: null })]);
  assert.equal(js.runs[0].passed, 10);
  const js2 = R.buildJudgeSummary([run('b', 'B', { status: 'succeeded', model: 'm', judged: 10, passRate: -1, meanScore: null })]);
  assert.equal(js2.runs[0].passed, 0);
});

console.log('\n=== A/B 分面图数据与前端渲染接线 ===');
check('A/B 对比项带 descA/descB（含均值 95% CI），供分面图误差棒使用', function () {
  // 直接读 analyze 的 A/B 组装代码所依赖的字段：通过构造 metrics.json 走一遍完整 analyze
  const MF = path.join(__dirname, '..', 'data', 'model-training', 'metrics.json');
  const backup = fs.existsSync(MF) ? fs.readFileSync(MF, 'utf8') : null;
  try {
    const store = { entries: [], externalRuns: [] };
    [1, 2, 3].forEach(function (s) {
      store.entries.push({ id: 'ja' + s, runId: 'run-A', name: 'accuracy', value: 0.80 + s * 0.01, unit: '%', task: 't', seed: s, n: 10, source: 'import', direction: 'higher', createdAt: Date.now() });
      store.entries.push({ id: 'jb' + s, runId: 'run-B', name: 'accuracy', value: 0.88 + s * 0.01, unit: '%', task: 't', seed: s, n: 10, source: 'import', direction: 'higher', createdAt: Date.now() });
    });
    store.externalRuns.push({ id: 'run-A', name: 'A', task: 't', engine: 'lora', model: 'm', createdAt: Date.now() });
    store.externalRuns.push({ id: 'run-B', name: 'B', task: 't', engine: 'lora', model: 'm', createdAt: Date.now() });
    fs.mkdirSync(path.dirname(MF), { recursive: true });
    fs.writeFileSync(MF, JSON.stringify(store, null, 2), 'utf8');
    const r = R.analyze({ runIds: ['run-A', 'run-B'], groupBy: 'engine', metricNames: ['accuracy'], xMode: 'index' });
    assert.equal(r.ok, true);
    assert.ok(Array.isArray(r.ab) && r.ab.length >= 1, '应有 A/B 对比项');
    const a = r.ab[0];
    assert.ok(a.descA && a.descA.mean != null, 'descA 应含均值');
    assert.ok(a.descA.ci95 && a.descA.ci95.length === 2, 'descA 应含均值 95% CI');
    assert.ok(a.descB && a.descB.ci95 && a.descB.ci95.length === 2, 'descB 应含均值 95% CI');
    assert.ok(a.descA.ci95[0] <= a.descA.mean && a.descA.mean <= a.descA.ci95[1]);
    assert.ok(r.judgeSummary && typeof r.judgeSummary === 'object', 'analyze 应返回 judgeSummary 字段');
  } finally {
    if (backup == null) { try { fs.unlinkSync(MF); } catch (e) { /* ignore */ } }
    else fs.writeFileSync(MF, backup, 'utf8');
  }
});

check('前端报告页含 judge 汇总容器与 A/B 分面图容器，report.js 导出两个渲染函数', function () {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'tools', 'model-training.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'tools', 'js', 'report.js'), 'utf8');
  assert.ok(html.indexOf('id="repJudge"') >= 0, '应含 #repJudge');
  assert.ok(html.indexOf('id="repAbChart"') >= 0, '应含 #repAbChart');
  assert.ok(html.indexOf('id="repAbCap"') >= 0, '应含 #repAbCap');
  assert.ok(js.indexOf('function renderRepJudge(') >= 0, '应含 renderRepJudge');
  assert.ok(js.indexOf('function renderRepAbChart(') >= 0, '应含 renderRepAbChart');
  assert.ok(js.indexOf('renderRepJudge(rep.result)') >= 0, 'renderRepAll 应调用 renderRepJudge');
  assert.ok(js.indexOf('renderRepAbChart(rep.result)') >= 0, 'renderRepAll 应调用 renderRepAbChart');
});

console.log('\n=== 结果：' + pass + ' passed, ' + fail + ' failed ===');
process.exit(fail ? 1 : 0);
