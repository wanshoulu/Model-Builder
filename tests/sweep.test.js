/**
 * 超参扫描（Sweep）v1 测试：
 *  1) 模块：参数空间解析/校验、grid/random 展开、记录落盘、取消、状态同步、汇总；
 *  2) 真实 server.js：未鉴权 401、参数校验 400、创建本地服务器+数据集后扫参按
 *     「同服务器串行」自动提交子任务（本机无 llamafactory-cli → 子任务失败），
 *     全部结束 sweep 置 completed，取消后不再启动 pending run，删除后 404。
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const SWEEP = require('../routes/sweep');

const repoRoot = path.join(__dirname, '..');
const STORE_DIR = path.join(repoRoot, 'data', 'model-training');
const SERVERS_FILE = path.join(STORE_DIR, 'servers.json');
const JOBS_DIR = path.join(STORE_DIR, 'jobs');
const SWEEPS_DIR = path.join(STORE_DIR, 'sweeps');
const DATASETS_DIR = path.join(STORE_DIR, 'datasets');

const tmpRoot = path.join(os.tmpdir(), 'mb-sweep-test-' + Date.now() + '-' + Math.floor(Math.random() * 1e6));
const tmpWorkdir = process.platform === 'win32' ? tmpRoot.replace(/\\/g, '/') : tmpRoot;

const serversBackup = fs.existsSync(SERVERS_FILE) ? fs.readFileSync(SERVERS_FILE, 'utf8') : null;
function listDir(d) { try { return new Set(fs.readdirSync(d)); } catch (e) { return new Set(); } }
const jobsBefore = listDir(JOBS_DIR);
const sweepsBefore = listDir(SWEEPS_DIR);
const dsBefore = listDir(DATASETS_DIR);

function cleanup() {
  try {
    if (serversBackup != null) fs.writeFileSync(SERVERS_FILE, serversBackup);
    else { try { fs.unlinkSync(SERVERS_FILE); } catch (e) {} }
  } catch (e) {}
  for (const [dir, before] of [[JOBS_DIR, jobsBefore], [SWEEPS_DIR, sweepsBefore], [DATASETS_DIR, dsBefore]]) {
    for (const f of listDir(dir)) {
      if (!before.has(f)) { try { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); } catch (e) {} }
    }
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
}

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

(async function main() {
  const moduleDir = path.join(tmpRoot, 'module-sweeps');
  console.log('=== 1. 模块：参数空间解析与校验 ===');
  await check('parseSpaceText 解析枚举与 min:max:steps', async function () {
    const r = SWEEP.parseSpaceText('learningRate=1e-4,3e-4\nloraRank=8:16:2\n# 注释行\nepochs=1,2;batchSize=4');
    assert.ok(!r.error, r.error);
    assert.deepStrictEqual(r.space.learningRate, [0.0001, 0.0003]);
    assert.deepStrictEqual(r.space.loraRank, [8, 16]);
    assert.deepStrictEqual(r.space.epochs, [1, 2]);
    assert.deepStrictEqual(r.space.batchSize, [4]);
  });
  await check('parseSpaceText 拒绝空、坏行、重复键、非数值', async function () {
    assert.ok(SWEEP.parseSpaceText('').error);
    assert.ok(SWEEP.parseSpaceText('not a line').error);
    assert.ok(SWEEP.parseSpaceText('learningRate=1e-4\nlearningRate=2e-4').error);
    assert.ok(SWEEP.parseSpaceText('learningRate=abc').error);
    assert.ok(SWEEP.parseSpaceText('epochs=1:5:0').error);
  });
  await check('normalizeSpace 校验取值范围/整数/上限并去重', async function () {
    const ok = SWEEP.normalizeSpace({ learningRate: '1e-4,1e-4,3e-4' });
    assert.ok(!ok.error, ok.error);
    assert.deepStrictEqual(ok.space.learningRate, [0.0001, 0.0003]);
    assert.ok(SWEEP.normalizeSpace({ learningRate: 0 }).error, 'lr=0 应被拒');
    assert.ok(SWEEP.normalizeSpace({ loraRank: 8.5 }).error, '非整数应被拒');
    assert.ok(SWEEP.normalizeSpace({ nope: 1 }).error, '未知参数应被拒');
    assert.ok(SWEEP.normalizeSpace({}).error);
    const many = {};
    for (let i = 0; i < 9; i++) many['k' + i] = 1;
    assert.ok(SWEEP.normalizeSpace(many).error, '超过 8 维应被拒');
    const lots = {};
    for (let i = 0; i < 17; i++) lots['loraRank'] = lots['loraRank'] || [];
    assert.ok(SWEEP.normalizeSpace({ loraRank: Array.from({ length: 17 }, (_, i) => i + 1) }).error, '单参数超过 16 值应被拒');
  });

  console.log('=== 2. 模块：展开、落盘、同步 ===');
  await check('expandRuns grid 笛卡尔积与 maxRuns 等距截断', async function () {
    const space = { a: [1, 2], b: [10, 20] };
    const all = SWEEP.expandRuns({ space: space, method: 'grid', maxRuns: 8 });
    assert.deepStrictEqual(all, [
      { a: 1, b: 10 }, { a: 1, b: 20 }, { a: 2, b: 10 }, { a: 2, b: 20 },
    ]);
    const two = SWEEP.expandRuns({ space: space, method: 'grid', maxRuns: 2 });
    assert.strictEqual(two.length, 2);
    assert.deepStrictEqual(two[0], { a: 1, b: 10 });
    assert.deepStrictEqual(two[1], { a: 2, b: 10 });
  });
  await check('expandRuns random 同种子确定且不重复', async function () {
    const space = { learningRate: [1e-4, 2e-4, 3e-4], loraRank: [8, 16, 32] };
    const a = SWEEP.expandRuns({ space: space, method: 'random', maxRuns: 5, seed: 7 });
    const b = SWEEP.expandRuns({ space: space, method: 'random', maxRuns: 5, seed: 7 });
    assert.deepStrictEqual(a, b);
    assert.strictEqual(a.length, 5);
    const uniq = new Set(a.map(x => JSON.stringify(x)));
    assert.strictEqual(uniq.size, 5);
    a.forEach(function (p) {
      assert.ok(space.learningRate.includes(p.learningRate));
      assert.ok(space.loraRank.includes(p.loraRank));
    });
  });
  await check('createSweep 校验必填项与白名单 base，落盘可读', async function () {
    assert.ok(SWEEP.createSweep({}, moduleDir).error);
    assert.ok(SWEEP.createSweep({ serverId: 's', datasetId: 'd' }, moduleDir).error, '缺 modelName/template 应报错');
    assert.ok(SWEEP.createSweep({ serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'nope=1' }, moduleDir).error);
    const r = SWEEP.createSweep({
      name: 'module-test', serverId: 'srv-1', datasetId: 'ds-1', modelName: 'Qwen2.5-7B-Instruct', template: 'qwen',
      stage: 'sft', finetuningType: 'lora', space: 'learningRate=1e-4,2e-4', maxRuns: 8, method: 'grid', seed: 42,
      evil: 'x', evalConfig: { n: 1 },
    }, moduleDir);
    assert.ok(r.sweep, r.error);
    const s = r.sweep;
    assert.ok(/^sw_[0-9a-f]{12}$/.test(s.id));
    assert.strictEqual(s.status, 'queued');
    assert.strictEqual(s.runs.length, 2);
    assert.ok(!('evil' in s.base), 'base 白名单应丢弃未知字段');
    assert.strictEqual(s.base.stage, 'sft');
    assert.strictEqual(SWEEP.getSweep(s.id, moduleDir).id, s.id);
    assert.strictEqual(SWEEP.listSweeps(moduleDir).length, 1);
  });
  await check('summarize 附带进度且不泄漏完整 base', async function () {
    const r = SWEEP.createSweep({ name: 'sum', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8,16' }, moduleDir);
    const sum = SWEEP.summarize(r.sweep);
    assert.strictEqual(sum.progress.total, 2);
    assert.strictEqual(sum.progress.pending, 2);
    assert.strictEqual(sum.progress.done, 0);
    assert.ok(sum.base.modelName === 'm' && sum.base.template === 'qwen');
    assert.strictEqual(sum.currentJobId, null);
    assert.strictEqual(sum.runs.length, 2);
  });
  await check('syncWithJobs 映射状态、删除子任务→stopped、全部终态→completed', async function () {
    const r = SWEEP.createSweep({ name: 'sync', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8,16,32' }, moduleDir);
    const s = r.sweep;
    s.runs[0].status = 'running'; s.runs[0].jobId = 'job-a';
    s.runs[1].status = 'running'; s.runs[1].jobId = 'job-b';
    s.runs[2].status = 'running'; s.runs[2].jobId = 'job-c';
    let changed = SWEEP.syncWithJobs(s, [
      { id: 'job-a', status: 'completed' },
      { id: 'job-b', status: 'failed', error: 'boom', finishedAt: 123 },
    ]);
    assert.ok(changed);
    assert.strictEqual(s.runs[0].status, 'completed');
    assert.strictEqual(s.runs[1].status, 'failed');
    assert.strictEqual(s.runs[1].error, 'boom');
    assert.strictEqual(s.runs[2].status, 'stopped', '子任务被删除应置 stopped 而不是永远 running');
    assert.strictEqual(s.status, 'completed');
    assert.strictEqual(SWEEP.pickNextRun(s), null);
  });
  await check('pickNextRun 阻塞条件与 cancelSweep', async function () {
    const r = SWEEP.createSweep({ name: 'pick', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8,16,32' }, moduleDir);
    const s = r.sweep;
    assert.strictEqual(SWEEP.pickNextRun(s).index, 0);
    s.runs[0].status = 'running';
    assert.strictEqual(SWEEP.pickNextRun(s), null, '有 running run 时不再给下一个');
    const c = SWEEP.cancelSweep(s.id, moduleDir);
    assert.strictEqual(c.status, 'cancelled');
    assert.ok(c.runs.filter(x => x.status === 'pending').length === 0, '取消后不能残留 pending');
    assert.strictEqual(SWEEP.pickNextRun(c), null);
  });
  await check('deleteSweep 删除后不可读且拒绝非法 id', async function () {
    const r = SWEEP.createSweep({ name: 'del', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8' }, moduleDir);
    assert.strictEqual(SWEEP.deleteSweep(r.sweep.id, moduleDir), true);
    assert.strictEqual(SWEEP.getSweep(r.sweep.id, moduleDir), null);
    assert.strictEqual(SWEEP.getSweep('../evil', moduleDir), null);
    assert.strictEqual(SWEEP.deleteSweep('../evil', moduleDir), false);
  });

  await check('pauseSweep / resumeSweep：暂停不启动下一 run，全部终态时保持 paused，恢复后继续', async function () {
    const r = SWEEP.createSweep({ name: 'pause', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8,16,32' }, moduleDir);
    const s = r.sweep;
    s.runs[0].status = 'running'; s.runs[0].jobId = 'job-p1';
    SWEEP.saveSweep(s, moduleDir);
    const p = SWEEP.pauseSweep(s.id, moduleDir);
    assert.strictEqual(p.status, 'paused');
    assert.ok(p.pausedAt > 0);
    assert.strictEqual(SWEEP.pickNextRun(p), null, '暂停时不应再挑下一个 run');
    // 暂停期间当前子任务结束：不自动 completed，保持 paused
    SWEEP.syncWithJobs(p, [{ id: 'job-p1', status: 'completed', finishedAt: 111 }]);
    assert.strictEqual(p.runs[0].status, 'completed');
    assert.strictEqual(p.status, 'paused', '暂停中全部子任务结束也应保持 paused');
    SWEEP.saveSweep(p, moduleDir);
    const resumed = SWEEP.resumeSweep(s.id, moduleDir);
    assert.strictEqual(resumed.status, 'queued');
    assert.strictEqual(resumed.pausedAt, undefined);
    assert.strictEqual(SWEEP.pickNextRun(resumed).index, 1);
    // 暂停后全部终态再恢复 → completed
    resumed.runs[1].status = 'completed'; resumed.runs[2].status = 'failed';
    SWEEP.saveSweep(resumed, moduleDir);
    const p2 = SWEEP.pauseSweep(s.id, moduleDir);
    assert.strictEqual(p2.status, 'paused');
    const resumed2 = SWEEP.resumeSweep(s.id, moduleDir);
    assert.strictEqual(resumed2.status, 'completed');
    // 已取消/已完成再暂停：状态不变
    assert.strictEqual(SWEEP.pauseSweep(s.id, moduleDir).status, 'completed');
  });
  await check('bestRun：按任务类型选主指标（classification→accuracy，generation→exactMatch）', async function () {
    const r = SWEEP.createSweep({ name: 'best', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8,16,32' }, moduleDir);
    const s = r.sweep;
    s.runs.forEach(function (run, i) { run.status = 'completed'; run.jobId = 'job-b' + i; });
    const jobs = [
      { id: 'job-b0', evaluation: { metrics: { taskType: 'classification', accuracy: 0.61 } } },
      { id: 'job-b1', evaluation: { metrics: { taskType: 'generation', exactMatch: 0.72, rougeL: 0.8 } } },
      { id: 'job-b2', evaluation: { metrics: { taskType: 'classification', accuracy: 0.83 } } },
    ];
    const best = SWEEP.bestRun(s, jobs);
    assert.ok(best);
    assert.strictEqual(best.index, 2);
    assert.strictEqual(best.jobId, 'job-b2');
    assert.strictEqual(best.metric, 'accuracy');
    assert.strictEqual(best.value, 0.83);
    assert.strictEqual(SWEEP.summarize(s, jobs).bestRun.index, 2);
    assert.strictEqual(SWEEP.summarize(s).bestRun, null, '无 jobs 时不报错');
    // 只有生成任务时按 exactMatch 比较
    const genJobs = [
      { id: 'job-b1', evaluation: { metrics: { taskType: 'generation', exactMatch: 0.72, rougeL: 0.9 } } },
    ];
    const s2 = SWEEP.createSweep({ name: 'best2', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8' }, moduleDir);
    s2.sweep.runs[0].status = 'completed'; s2.sweep.runs[0].jobId = 'job-b1';
    const gb = SWEEP.bestRun(s2.sweep, genJobs);
    assert.ok(gb && gb.metric === 'exactMatch' && gb.value === 0.72);
  });

  await check('normalizeEarlyStop：默认值、校验与方向覆盖', async function () {
    assert.strictEqual(SWEEP.normalizeEarlyStop(null).earlyStop, null);
    assert.strictEqual(SWEEP.normalizeEarlyStop(false).earlyStop, null);
    const def = SWEEP.normalizeEarlyStop(true).earlyStop;
    assert.deepStrictEqual(def, { metric: 'accuracy', direction: 'higher', patience: 2, minDelta: 0 });
    const lower = SWEEP.normalizeEarlyStop({ metric: 'accuracy', direction: 'lower', patience: 3, minDelta: 0.05 }).earlyStop;
    assert.strictEqual(lower.direction, 'lower');
    assert.strictEqual(lower.patience, 3);
    assert.strictEqual(lower.minDelta, 0.05);
    assert.ok(SWEEP.normalizeEarlyStop({ metric: 'nope' }).error);
    assert.ok(SWEEP.normalizeEarlyStop({ patience: 0 }).error);
    assert.ok(SWEEP.normalizeEarlyStop({ patience: 21 }).error);
    assert.ok(SWEEP.normalizeEarlyStop({ patience: 1.5 }).error);
    assert.ok(SWEEP.normalizeEarlyStop({ minDelta: -0.1 }).error);
    assert.ok(SWEEP.normalizeEarlyStop({ minDelta: 2 }).error);
    assert.ok(SWEEP.normalizeEarlyStop('yes').error);
  });
  await check('createSweep 保存 earlyStop 配置并拒绝非法 earlyStop', async function () {
    const bad = SWEEP.createSweep({ name: 'bad-es', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8', earlyStop: { metric: 'nope' } }, moduleDir);
    assert.ok(bad.error);
    const ok = SWEEP.createSweep({ name: 'es', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8,16,32,64', earlyStop: { metric: 'accuracy', patience: 2, minDelta: 0.01 } }, moduleDir);
    assert.ok(!ok.error, ok.error);
    assert.strictEqual(ok.sweep.earlyStop.metric, 'accuracy');
    assert.strictEqual(ok.sweep.earlyStop.patience, 2);
    assert.strictEqual(SWEEP.getSweep(ok.sweep.id, moduleDir).earlyStop.minDelta, 0.01, 'earlyStop 应随 sweep 落盘');
    const none = SWEEP.createSweep({ name: 'es2', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8' }, moduleDir);
    assert.strictEqual(none.sweep.earlyStop, null);
  });
  await check('applyEarlyStop：连续 patience 次无提升即取消剩余 pending 并标记 stoppedEarly', async function () {
    const r = SWEEP.createSweep({ name: 'es-run', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8,16,32,64', earlyStop: { metric: 'accuracy', patience: 2, minDelta: 0.01 } }, moduleDir);
    const s = r.sweep;
    s.runs.forEach(function (run, i) { run.jobId = 'job-es' + i; });
    function jobsFor(vals) {
      return vals.map(function (v, i) { return { id: 'job-es' + i, evaluation: { metrics: { accuracy: v } } }; });
    }
    // run0 完成：0.80 → 新最优，不触发
    s.runs[0].status = 'completed';
    assert.strictEqual(SWEEP.applyEarlyStop(s, jobsFor([0.80])), true);
    assert.strictEqual(s.status, 'queued');
    assert.strictEqual(s.earlyStopState.best, 0.80);
    assert.strictEqual(s.earlyStopState.bestIndex, 0);
    assert.strictEqual(s.earlyStopState.noImprove, 0);
    assert.strictEqual(s.earlyStopState.evaluated, 1);
    // 幂等：同样输入再次 apply 不重复计入
    assert.strictEqual(SWEEP.applyEarlyStop(s, jobsFor([0.80])), false);
    assert.strictEqual(s.earlyStopState.evaluated, 1);
    // run1 完成：0.805 未超过 0.80+0.01 → noImprove=1，未触发
    s.runs[1].status = 'completed';
    SWEEP.applyEarlyStop(s, jobsFor([0.80, 0.805]));
    assert.strictEqual(s.earlyStopState.noImprove, 1);
    assert.strictEqual(s.stoppedEarly, undefined);
    assert.ok(s.runs.filter(function (x) { return x.status === 'pending'; }).length >= 1, '仍有 pending，尚未早停');
    // run2 完成：0.79 → noImprove=2 达到 patience → 早停
    s.runs[2].status = 'completed';
    assert.strictEqual(SWEEP.applyEarlyStop(s, jobsFor([0.80, 0.805, 0.79])), true);
    assert.strictEqual(s.stoppedEarly, true);
    assert.strictEqual(s.status, 'completed');
    assert.strictEqual(s.earlyStopReason, 'no_improve');
    assert.strictEqual(s.earlyStopState.noImprove, 2);
    assert.strictEqual(s.earlyStopState.best, 0.80);
    assert.strictEqual(s.runs[3].status, 'cancelled', '剩余 pending 应被裁剪');
    assert.ok(s.runs[3].error.indexOf('早停') >= 0);
    assert.strictEqual(SWEEP.pickNextRun(s), null, '早停后不再启动新组合');
    // 已早停再 apply 不改变状态
    assert.strictEqual(SWEEP.applyEarlyStop(s, jobsFor([0.80, 0.805, 0.79, 0.9])), false);
  });
  await check('applyEarlyStop：指标提升会重置 noImprove，未达 patience 不早停', async function () {
    const r = SWEEP.createSweep({ name: 'es-improve', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8,16,32,64', earlyStop: { metric: 'accuracy', patience: 2, minDelta: 0.01 } }, moduleDir);
    const s = r.sweep;
    s.runs.forEach(function (run, i) { run.jobId = 'job-esi' + i; });
    function jobsFor(vals) {
      return vals.map(function (v, i) { return { id: 'job-esi' + i, evaluation: { metrics: { accuracy: v } } }; });
    }
    s.runs[0].status = 'completed'; SWEEP.applyEarlyStop(s, jobsFor([0.70]));
    s.runs[1].status = 'completed'; SWEEP.applyEarlyStop(s, jobsFor([0.70, 0.75]));
    assert.strictEqual(s.earlyStopState.best, 0.75);
    assert.strictEqual(s.earlyStopState.bestIndex, 1);
    assert.strictEqual(s.earlyStopState.noImprove, 0, '提升应重置 noImprove');
    s.runs[2].status = 'completed'; SWEEP.applyEarlyStop(s, jobsFor([0.70, 0.75, 0.751]));
    assert.strictEqual(s.earlyStopState.noImprove, 1, '0.751 未超过 0.75+0.01');
    assert.strictEqual(s.stoppedEarly, undefined, '未达 patience 不应早停');
    assert.ok(SWEEP.pickNextRun(s) && SWEEP.pickNextRun(s).index === 3);
  });
  await check('applyEarlyStop：lower 方向、缺失指标跳过、无 earlyStop 规则返回 false', async function () {
    const r = SWEEP.createSweep({ name: 'es-low', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8,16,32,64', earlyStop: { metric: 'accuracy', direction: 'lower', patience: 2, minDelta: 0.05 } }, moduleDir);
    const s = r.sweep;
    s.runs.forEach(function (run, i) { run.jobId = 'job-esl' + i; });
    function jobsFor(vals) { return vals.map(function (v, i) { return { id: 'job-esl' + i, evaluation: { metrics: { accuracy: v } } }; }); }
    // 指标缺失的 completed run 不计入
    s.runs[0].status = 'completed';
    SWEEP.applyEarlyStop(s, [{ id: 'job-esl0', status: 'completed', evaluation: { metrics: {} } }]);
    assert.strictEqual(s.earlyStopState.evaluated, 0, '缺失指标不应计入');
    // 0.50 → best；0.48 未低于 0.45 → noImprove=1；0.46 仍未低于 0.45 → noImprove=2 → 早停
    s.runs[0].status = 'completed'; SWEEP.applyEarlyStop(s, jobsFor([0.50]));
    assert.strictEqual(s.earlyStopState.best, 0.50);
    s.runs[1].status = 'completed'; SWEEP.applyEarlyStop(s, jobsFor([0.50, 0.48]));
    assert.strictEqual(s.earlyStopState.noImprove, 1);
    s.runs[2].status = 'completed'; SWEEP.applyEarlyStop(s, jobsFor([0.50, 0.48, 0.46]));
    assert.strictEqual(s.stoppedEarly, true);
    // 没有 earlyStop 规则
    const plain = SWEEP.createSweep({ name: 'es-none', serverId: 's', datasetId: 'd', modelName: 'm', template: 'qwen', space: 'loraRank=8' }, moduleDir);
    assert.strictEqual(SWEEP.applyEarlyStop(plain.sweep, []), false);
    assert.strictEqual(SWEEP.applyEarlyStop(null, []), false);
  });
  await check('前端扫参弹窗含早停字段，models.js 提交 earlyStop 并显示早停徽标', async function () {
    const html = fs.readFileSync(path.join(repoRoot, 'tools', 'model-training.html'), 'utf8');
    const js = fs.readFileSync(path.join(repoRoot, 'tools', 'js', 'models.js'), 'utf8');
    ['sweepEarly', 'sweepEarlyMetric', 'sweepEarlyDir', 'sweepEarlyPatience', 'sweepEarlyDelta'].forEach(function (id) {
      assert.ok(html.indexOf('id="' + id + '"') >= 0, 'HTML 应含 #' + id);
    });
    assert.ok(js.indexOf('p.earlyStop =') >= 0, 'submitSweep 应带 earlyStop');
    assert.ok(js.indexOf('s.stoppedEarly') >= 0, '列表应显示早停徽标');
  });

  console.log('=== 3. 真实服务：鉴权、校验与本地扫参调度 ===');
  const port = 4100 + Math.floor(Math.random() * 300);
  const TOKEN = 'sweep-test-token-1234567890';
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'swadmin', MT_PASSWORD: 'sw-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(100);
  }
  if (!up) { child.kill(); cleanup(); throw new Error('server did not start'); }
  const H = { 'X-Auth-Token': TOKEN };
  function api(method, p, body) {
    return request(port, method, p, { headers: H, body: body });
  }
  let serverId = '', datasetId = '';
  try {
    await check('未鉴权访问 /sweeps → 401', async function () {
      const r = await request(port, 'GET', '/api/model-training/sweeps');
      assert.strictEqual(r.status, 401);
    });
    await check('鉴权后 /sweeps 返回空列表与 404 未知记录', async function () {
      const r = await api('GET', '/api/model-training/sweeps');
      assert.strictEqual(r.status, 200);
      const j = JSON.parse(r.body);
      assert.ok(j.ok && Array.isArray(j.sweeps));
      const r2 = await api('GET', '/api/model-training/sweeps/sw_000000000000');
      assert.strictEqual(r2.status, 404);
      const r3 = await api('POST', '/api/model-training/sweeps/sw_000000000000/delete', {});
      assert.strictEqual(r3.status, 404);
    });
    await check('创建本地服务器与测试数据集', async function () {
      const rs = await api('POST', '/api/model-training/servers', { local: true, name: 'sweep-local-test', remoteWorkdir: tmpWorkdir });
      assert.strictEqual(rs.status, 200, rs.body);
      serverId = JSON.parse(rs.body).server.id;
      const rd = await api('POST', '/api/model-training/datasets', {
        name: 'sweep_test_ds', kind: 'sft', formatting: 'alpaca',
        samples: [{ instruction: 'hi', input: '', output: 'ok' }],
      });
      assert.strictEqual(rd.status, 200, rd.body);
      datasetId = JSON.parse(rd.body).dataset.id;
    });
    await check('POST /sweeps 校验：缺服务器/坏参数/缺 modelName → 400', async function () {
      let r = await api('POST', '/api/model-training/sweeps', {});
      assert.strictEqual(r.status, 400);
      assert.ok(r.body.indexOf('训练服务器') >= 0);
      r = await api('POST', '/api/model-training/sweeps', { serverId: serverId, datasetId: datasetId, modelName: 'm', template: 'qwen', space: 'nope=1' });
      assert.strictEqual(r.status, 400);
      assert.ok(r.body.indexOf('不支持扫描参数') >= 0);
      r = await api('POST', '/api/model-training/sweeps', { serverId: serverId, datasetId: datasetId, template: 'qwen', space: 'loraRank=8' });
      assert.strictEqual(r.status, 400);
      assert.ok(r.body.indexOf('modelName') >= 0);
    });

    let sweepId = '';
    await check('创建 grid 扫描后 tick 自动启动第 1 个子任务', async function () {
      const r = await api('POST', '/api/model-training/sweeps', {
        name: 'grid-test', serverId: serverId, datasetId: datasetId,
        modelName: 'Qwen2.5-7B-Instruct', template: 'qwen', stage: 'sft', finetuningType: 'lora',
        space: 'learningRate=1e-4,2e-4', maxRuns: 2, method: 'grid', seed: 42,
      });
      assert.strictEqual(r.status, 200, r.body);
      const j = JSON.parse(r.body);
      assert.ok(j.ok && j.sweep);
      sweepId = j.sweep.id;
      assert.strictEqual(j.sweep.runs.length, 2);
      assert.strictEqual(j.sweep.status, 'running');
      assert.ok(j.sweep.runs[0].jobId, '首个 run 应已提交出 jobId');
      assert.strictEqual(j.sweep.runs[0].status, 'running');
    });

    await check('轮询 /jobs + /sweeps 直至全部子任务失败并 completed', async function () {
      let sweep = null;
      for (let i = 0; i < 100; i++) {
        await api('GET', '/api/model-training/jobs');
        const s = await api('GET', '/api/model-training/sweeps/' + sweepId);
        if (s.status === 200) sweep = JSON.parse(s.body).sweep;
        if (sweep && sweep.status === 'completed') break;
        await sleep(300);
      }
      assert.ok(sweep && sweep.status === 'completed', 'sweep 未在超时内 completed：' + JSON.stringify(sweep && sweep.status));
      assert.strictEqual(sweep.runs.length, 2);
      const lrs = sweep.runs.map(r => r.params.learningRate).sort();
      assert.deepStrictEqual(lrs, [0.0001, 0.0002]);
      sweep.runs.forEach(function (r) {
        assert.strictEqual(r.status, 'failed', '本机无 llamafactory-cli，run 应 failed');
        assert.ok(/^job-/.test(r.jobId || ''), '每个 run 应有 jobId');
      });
      const j0 = JSON.parse((await api('GET', '/api/model-training/jobs/' + sweep.runs[0].jobId)).body).job;
      assert.strictEqual(j0.status, 'failed');
      assert.strictEqual(j0.config.learningRate, sweep.runs[0].params.learningRate);
      assert.strictEqual(j0.config.sweepId, sweepId);
      const j1 = JSON.parse((await api('GET', '/api/model-training/jobs/' + sweep.runs[1].jobId)).body).job;
      assert.strictEqual(j1.config.learningRate, sweep.runs[1].params.learningRate);
    });

    await check('launch 接口返回最新扫描摘要', async function () {
      const r = await api('POST', '/api/model-training/sweeps/' + sweepId + '/launch', {});
      assert.strictEqual(r.status, 200);
      const j = JSON.parse(r.body);
      assert.ok(j.ok && j.sweep && j.sweep.id === sweepId);
    });

    await check('暂停/继续扫描：暂停后当前子任务结束后不启动下一个，继续后恢复调度', async function () {
      const r = await api('POST', '/api/model-training/sweeps', {
        name: 'pause-api-test', serverId: serverId, datasetId: datasetId,
        modelName: 'Qwen2.5-7B-Instruct', template: 'qwen', stage: 'sft', finetuningType: 'lora',
        space: 'learningRate=1e-4,2e-4,3e-4', maxRuns: 3, method: 'grid',
      });
      assert.strictEqual(r.status, 200, r.body);
      const s0 = JSON.parse(r.body).sweep;
      assert.ok(s0.runs[0].jobId, '第 1 个 run 应已启动');
      const p = await api('POST', '/api/model-training/sweeps/' + s0.id + '/pause', {});
      assert.strictEqual(p.status, 200, p.body);
      assert.strictEqual(JSON.parse(p.body).sweep.status, 'paused');
      for (let i = 0; i < 60; i++) {
        await api('GET', '/api/model-training/jobs');
        const s = JSON.parse((await api('GET', '/api/model-training/sweeps/' + s0.id)).body).sweep;
        if (s.runs[0].status === 'failed') break;
        await sleep(200);
      }
      const mid = JSON.parse((await api('GET', '/api/model-training/sweeps/' + s0.id)).body).sweep;
      assert.strictEqual(mid.status, 'paused');
      assert.strictEqual(mid.runs[0].status, 'failed');
      assert.strictEqual(mid.runs[1].status, 'pending', '暂停期间不应启动下一个 run');
      assert.strictEqual(mid.runs[1].jobId, null);
      const res = await api('POST', '/api/model-training/sweeps/' + s0.id + '/resume', {});
      assert.strictEqual(res.status, 200, res.body);
      const after = JSON.parse(res.body).sweep;
      assert.ok(after.status === 'running' || after.status === 'queued', '恢复后应重新调度：' + after.status);
      assert.ok(after.runs[1].jobId, '恢复后应启动第 2 个 run');
      await api('POST', '/api/model-training/sweeps/' + s0.id + '/cancel', {});
      await api('POST', '/api/model-training/sweeps/' + s0.id + '/delete', {});
      const jobs = JSON.parse((await api('GET', '/api/model-training/jobs?limit=200')).body).jobs;
      for (const j of jobs.filter(x => x.config && x.config.sweepId === s0.id)) await api('POST', '/api/model-training/jobs/' + j.id + '/delete', {});
    });

    await check('取消扫描：pending 全部取消、不再启动新子任务、可删除', async function () {
      const r = await api('POST', '/api/model-training/sweeps', {
        name: 'cancel-test', serverId: serverId, datasetId: datasetId,
        modelName: 'Qwen2.5-7B-Instruct', template: 'qwen', stage: 'sft', finetuningType: 'lora',
        space: 'learningRate=1e-4,2e-4,3e-4', maxRuns: 3, method: 'grid',
      });
      assert.strictEqual(r.status, 200, r.body);
      const cs = JSON.parse(r.body).sweep;
      const c = await api('POST', '/api/model-training/sweeps/' + cs.id + '/cancel', {});
      assert.strictEqual(c.status, 200, c.body);
      const cancelled = JSON.parse(c.body).sweep;
      assert.strictEqual(cancelled.status, 'cancelled');
      assert.ok(cancelled.runs.every(x => x.status !== 'pending' && x.status !== 'running'),
        '取消后不应残留 pending/running run：' + cancelled.runs.map(x => x.status).join(','));
      await sleep(1500);
      await api('GET', '/api/model-training/jobs');
      const after = JSON.parse((await api('GET', '/api/model-training/sweeps/' + cs.id)).body).sweep;
      assert.strictEqual(after.status, 'cancelled');
      const jobs = JSON.parse((await api('GET', '/api/model-training/jobs?limit=200')).body).jobs;
      const childJobs = jobs.filter(j => j.config && j.config.sweepId === cs.id);
      assert.ok(childJobs.length <= 1, '取消后不应再启动新子任务，实际' + childJobs.length);
      const del = await api('POST', '/api/model-training/sweeps/' + cs.id + '/delete', {});
      assert.strictEqual(del.status, 200);
      const gone = await api('GET', '/api/model-training/sweeps/' + cs.id);
      assert.strictEqual(gone.status, 404);
    });

    await check('删除已完成扫描并清理子任务记录', async function () {
      const del = await api('POST', '/api/model-training/sweeps/' + sweepId + '/delete', {});
      assert.strictEqual(del.status, 200);
      const jobs = JSON.parse((await api('GET', '/api/model-training/jobs?limit=200')).body).jobs;
      for (const j of jobs.filter(x => x.config && x.config.sweepId === sweepId)) {
        const rd = await api('POST', '/api/model-training/jobs/' + j.id + '/delete', {});
        assert.strictEqual(rd.status, 200);
      }
    });
  } finally {
    try { child.kill(); } catch (e) {}
    await sleep(300);
    cleanup();
  }

  console.log('\n=== 汇总 ===');
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(function (e) {
  console.error('FATAL', e && e.stack || e);
  cleanup();
  process.exit(1);
});
