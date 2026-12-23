/**
 * 多 GPU 分配 测试：
 *  1) 模块：gpuIds 校验/归一化/冲突判定/pickNextQueued 按 GPU 兼容性选任务；
 *  2) 真实 server.js（本地模式 + 假 CLI 脚本）：
 *     - 不同 gpuIds 的训练任务可并发运行（不再全服务器串行）；
 *     - 相同或未指定 gpuIds 的任务进入 queued；
 *     - 并发任务结束后按顺序调度排队任务；
 *     - 启动命令带 CUDA_VISIBLE_DEVICES=<gpuIds> 环境变量；
 *     - 非法 gpuIds 提交返回 400。
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const MT = require('../routes/model-training');

const repoRoot = path.join(__dirname, '..');
const STORE_DIR = path.join(repoRoot, 'data', 'model-training');
const SERVERS_FILE = path.join(STORE_DIR, 'servers.json');
const JOBS_DIR = path.join(STORE_DIR, 'jobs');
const DATASETS_DIR = path.join(STORE_DIR, 'datasets');

const tmpRoot = path.join(os.tmpdir(), 'mb-gpu-test-' + Date.now() + '-' + Math.floor(Math.random() * 1e6));
const tmpWorkdir = process.platform === 'win32' ? tmpRoot.replace(/\\/g, '/') : tmpRoot;

const serversBackup = fs.existsSync(SERVERS_FILE) ? fs.readFileSync(SERVERS_FILE, 'utf8') : null;
function listDir(d) { try { return new Set(fs.readdirSync(d)); } catch (e) { return new Set(); } }
const jobsBefore = listDir(JOBS_DIR);
const dsBefore = listDir(DATASETS_DIR);

function cleanup() {
  try {
    if (serversBackup != null) fs.writeFileSync(SERVERS_FILE, serversBackup);
    else { try { fs.unlinkSync(SERVERS_FILE); } catch (e) {} }
  } catch (e) {}
  for (const [dir, before] of [[JOBS_DIR, jobsBefore], [DATASETS_DIR, dsBefore]]) {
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

function writeFakeCli(name, body) {
  fs.mkdirSync(tmpRoot, { recursive: true });
  const file = path.join(tmpRoot, name);
  fs.writeFileSync(file, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  try { fs.chmodSync(file, 0o755); } catch (e) {}
  return tmpWorkdir + '/' + name;
}

const PY_BIN = process.platform === 'win32' ? 'python' : 'python3';

(async function main() {
  fs.mkdirSync(path.join(tmpRoot, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'run'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'jobs'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'saves'), { recursive: true });

  console.log('=== 1. 模块：gpuIds 校验 / 归一化 / 冲突判定 / 调度 ===');
  await check('validateGpuIds 校验非法输入，接受合法输入', async function () {
    assert.ok(MT.validateGpuIds({ gpuIds: 'x' }));
    assert.ok(MT.validateGpuIds({ gpuIds: '0,x' }));
    assert.ok(MT.validateGpuIds({ gpuIds: '-1' }));
    assert.ok(MT.validateGpuIds({ gpuIds: '1.5' }));
    assert.ok(MT.validateGpuIds({ gpuIds: '0;1' }));
    assert.ok(MT.validateGpuIds({ gpuIds: '2,' }));
    assert.ok(MT.validateGpuIds({ gpuIds: '16' }));
    assert.strictEqual(MT.validateGpuIds({ gpuIds: '0' }), '');
    assert.strictEqual(MT.validateGpuIds({ gpuIds: '0,1,2' }), '');
    assert.strictEqual(MT.validateGpuIds({ gpuIds: '0, 1' }), 'gpuIds 必须是逗号分隔的非负整数（如 0 或 0,1）');
    assert.strictEqual(MT.validateGpuIds({ gpuIds: ' 0,1 ' }), '');
    assert.strictEqual(MT.validateGpuIds({ gapIds: 'x' }), '');
    assert.strictEqual(MT.validateGpuIds({}), '');
    assert.strictEqual(MT.validateGpuIds({ gpuIds: '' }), '');
    assert.strictEqual(MT.validateGpuIds({ gpuIds: [0, 1] }), '');
    assert.strictEqual(MT.validateGpuIds({ gpuIds: Array.from({ length: 16 }, (_, i) => i).join(',') }), '');
    assert.ok(MT.validateGpuIds({ gpuIds: '0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0' }));
  });
  await check('normalizeGpuIds 去重排序，忽略非法片段', async function () {
    assert.deepStrictEqual(MT.normalizeGpuIds('1,0,1'), [0, 1]);
    assert.deepStrictEqual(MT.normalizeGpuIds([2, '0', 2]), [0, 2]);
    assert.deepStrictEqual(MT.normalizeGpuIds(''), []);
    assert.deepStrictEqual(MT.normalizeGpuIds(null), []);
    assert.deepStrictEqual(MT.normalizeGpuIds('a,1,b'), [1]);
    assert.deepStrictEqual(MT.normalizeGpuIds('3, 1'), [1, 3]);
  });
  await check('gpuSetsConflict：不相交→可并发；任一为空(不限制)→冲突', async function () {
    assert.strictEqual(MT.gpuSetsConflict('0', '1'), false);
    assert.strictEqual(MT.gpuSetsConflict('0,1', '2,3'), false);
    assert.strictEqual(MT.gpuSetsConflict('0,1', '1'), true);
    assert.strictEqual(MT.gpuSetsConflict('0', '0'), true);
    assert.strictEqual(MT.gpuSetsConflict('', '0'), true);
    assert.strictEqual(MT.gpuSetsConflict('0', ''), true);
    assert.strictEqual(MT.gpuSetsConflict('', ''), true);
  });
  await check('pickNextQueued：优先选与运行中任务 GPU 不冲突且优先级最高的排队任务', async function () {
    const mk = (id, status, gpuIds, priority, queuedAt) => ({ id, serverId: 's1', status, priority, queuedAt, config: { gpuIds } });
    const jobs = [
      mk('runA', 'running', '0', 0, 1),
      mk('qHighConflict', 'queued', '0', 10, 100),
      mk('qLowFree', 'queued', '1', 1, 200),
      mk('qMidFree', 'queued', '2,3', 5, 300),
      mk('qAll', 'queued', '', 9, 400),
    ];
    assert.strictEqual(MT.pickNextQueued(jobs, 's1').id, 'qMidFree');
    // 只有一个 running 占 0,1 → 只剩 qMidFree(2,3) 可用
    jobs[0].config.gpuIds = '0,1';
    jobs.splice(2, 1);
    assert.strictEqual(MT.pickNextQueued(jobs, 's1').id, 'qMidFree');
    // running 占全部 → 无可用
    jobs[0].config.gpuIds = '';
    assert.strictEqual(MT.pickNextQueued(jobs, 's1'), null);
    // 空队列 / 其他服务器
    assert.strictEqual(MT.pickNextQueued([], 's1'), null);
    assert.strictEqual(MT.pickNextQueued([mk('q', 'queued', '0', 0, 1)], 's1').id, 'q');
    assert.strictEqual(MT.pickNextQueued([mk('q', 'queued', '0', 0, 1)], 's2'), null);
  });

  console.log('=== 2. 真实服务：多 GPU 并发与排队 ===');
  const port = 4300 + Math.floor(Math.random() * 300);
  const TOKEN = 'gpu-test-token-1234567890';
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'gadmin', MT_PASSWORD: 'g-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', function (d) { if (process.env.MB_GPU_DEBUG) process.stdout.write('[srv] ' + d); });
  child.stderr.on('data', function (d) { if (process.env.MB_GPU_DEBUG) process.stdout.write('[err] ' + d); });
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
  function jobOf(res) { return JSON.parse(res.body).job; }
  async function waitJob(id, pred, timeoutMs) {
    const until = Date.now() + (timeoutMs || 20000);
    let last = null;
    while (Date.now() < until) {
      const lr = await api('GET', '/api/model-training/jobs');
      const list = (lr.status === 200 && JSON.parse(lr.body).jobs) || [];
      if (list.some(j => j.id === id)) {
        const r = await api('GET', '/api/model-training/jobs/' + id);
        if (r.status === 200) { last = jobOf(r); if (pred(last)) return last; }
      }
      await sleep(250);
    }
    return last;
  }
  let datasetId = '';
  let serverId = '';
  const marker = tmpWorkdir + '/gpu-env.log';
  try {
    await check('创建本地服务器（记录 CUDA_VISIBLE_DEVICES 并 sleep 2 的假 CLI）与测试数据集', async function () {
      const cli = writeFakeCli('fake-gpu.sh', 'echo "GPU=${CUDA_VISIBLE_DEVICES} ARGS=$*" >> "' + marker + '"\nsleep 3\necho fake-gpu-done\nexit 0');
      const rs = await api('POST', '/api/model-training/servers', { local: true, name: 'gpu-local-test', remoteWorkdir: tmpWorkdir, cliPath: cli, pythonBin: PY_BIN });
      assert.strictEqual(rs.status, 200, rs.body);
      serverId = JSON.parse(rs.body).server.id;
      const rd = await api('POST', '/api/model-training/datasets', {
        name: 'gpu_test_ds', kind: 'sft', formatting: 'alpaca',
        samples: [{ instruction: 'hi', input: '', output: 'ok' }],
      });
      assert.strictEqual(rd.status, 200, rd.body);
      datasetId = JSON.parse(rd.body).dataset.id;
    });

    await check('非法 gpuIds → 400', async function () {
      const base = { serverId: serverId, datasetId: datasetId, modelName: 'm', template: 'qwen', stage: 'sft', finetuningType: 'lora', epochs: 1 };
      const r = await api('POST', '/api/model-training/jobs', Object.assign({}, base, { name: 'gpu-bad', gpuIds: 'x' }));
      assert.strictEqual(r.status, 400, r.body);
      assert.ok(r.body.indexOf('gpuIds') >= 0, r.body);
    });

    await check('不同 GPU 的任务并发运行；相同/未指定 GPU 的任务排队，随后依次启动', async function () {
      const base = { serverId: serverId, datasetId: datasetId, modelName: 'm', template: 'qwen', stage: 'sft', finetuningType: 'lora', epochs: 1 };
      // A: GPU0，B: GPU1 → 可并发
      const ra = await api('POST', '/api/model-training/jobs', Object.assign({}, base, { name: 'gpu-A', gpuIds: '0' }));
      assert.strictEqual(ra.status, 200, ra.body);
      const A = jobOf(ra);
      assert.strictEqual(A.status, 'running');
      assert.strictEqual(A.config.gpuIds, '0');
      const rb = await api('POST', '/api/model-training/jobs', Object.assign({}, base, { name: 'gpu-B', gpuIds: '1' }));
      assert.strictEqual(rb.status, 200, rb.body);
      const B = jobOf(rb);
      assert.strictEqual(B.status, 'running', 'GPU1 空闲时应并发运行而不是排队: ' + rb.body);
      assert.strictEqual(JSON.parse(rb.body).queued, false);
      assert.strictEqual(B.config.gpuIds, '1');
      // C: GPU0（冲突）→ 排队；D: 未指定（视为全部 GPU，冲突）→ 排队
      const rc = await api('POST', '/api/model-training/jobs', Object.assign({}, base, { name: 'gpu-C', gpuIds: '0' }));
      assert.strictEqual(rc.status, 200, rc.body);
      const C = jobOf(rc);
      assert.strictEqual(C.status, 'queued', 'C 应排队: ' + rc.body);
      assert.strictEqual(JSON.parse(rc.body).queued, true);
      const rd = await api('POST', '/api/model-training/jobs', Object.assign({}, base, { name: 'gpu-D' }));
      assert.strictEqual(rd.status, 200, rd.body);
      const D = jobOf(rd);
      assert.strictEqual(D.status, 'queued', 'D 应排队: ' + rd.body);
      // A/B 完成后 C、D 依次运行完成
      const cDone = await waitJob(C.id, j => j.status === 'completed', 20000);
      assert.strictEqual(cDone.status, 'completed', JSON.stringify({ s: cDone.status, e: cDone.error }));
      const dDone = await waitJob(D.id, j => j.status === 'completed', 20000);
      assert.strictEqual(dDone.status, 'completed', JSON.stringify({ s: dDone.status, e: dDone.error }));
      // 检查 CUDA_VISIBLE_DEVICES 传入：A/C=0、B=1、D=空
      const lines = fs.readFileSync(marker, 'utf8').split(/\r?\n/).filter(Boolean);
      assert.strictEqual(lines.length, 4, '应启动 4 个任务: ' + JSON.stringify(lines));
      assert.ok(lines.some(l => /^GPU=0 /.test(l)), JSON.stringify(lines));
      assert.ok(lines.some(l => /^GPU=1 /.test(l)), JSON.stringify(lines));
      assert.ok(lines.some(l => /^GPU= /.test(l)), JSON.stringify(lines));
      assert.ok(lines.filter(l => /^GPU=0 /.test(l)).length === 2, 'A 与 C 都应绑定 GPU0: ' + JSON.stringify(lines));
      for (const id of [A.id, B.id, C.id, D.id]) await api('POST', '/api/model-training/jobs/' + id + '/delete', {});
    });
  } finally {
    try { child.kill(); } catch (e) {}
    await sleep(300);
    cleanup();
  }

  console.log(`\n总计: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); try { cleanup(); } catch (_) {} process.exit(1); });
