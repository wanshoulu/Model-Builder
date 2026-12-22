/**
 * 任务队列 / 优先级 / 超时 / 失败自动重试 测试：
 *  1) 模块：队列参数校验与归一化；
 *  2) 真实 server.js（本地模式 + 假 CLI 脚本）：
 *     - 服务器忙时提交进入 queued（返回 queued:true），不并发；
 *     - 当前任务结束后按优先级（priority 降序、queuedAt 升序）自动启动队首；
 *     - 排队任务可停止（取消排队），停止后不会被调度；
 *     - 运行超时自动终止并标记 failed/timedOut；
 *     - 失败自动重试（retries/maxRetries），重试任务成功后结束。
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

const tmpRoot = path.join(os.tmpdir(), 'mb-queue-test-' + Date.now() + '-' + Math.floor(Math.random() * 1e6));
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

  console.log('=== 1. 模块：队列参数校验与归一化 ===');
  await check('validateQueueOpts 校验 priority / maxRuntimeMin / maxRetries 边界', async function () {
    assert.ok(MT.validateQueueOpts({ priority: 101 }));
    assert.ok(MT.validateQueueOpts({ priority: -101 }));
    assert.ok(MT.validateQueueOpts({ maxRuntimeMin: -1 }));
    assert.ok(MT.validateQueueOpts({ maxRuntimeMin: 10081 }));
    assert.ok(MT.validateQueueOpts({ maxRetries: 1.5 }));
    assert.ok(MT.validateQueueOpts({ maxRetries: 11 }));
    assert.strictEqual(MT.validateQueueOpts({ priority: 5, maxRuntimeMin: 0, maxRetries: 2 }), '');
    assert.strictEqual(MT.validateQueueOpts({}), '');
  });
  await check('parseQueueOpts 归一化默认值与数值类型', async function () {
    assert.deepStrictEqual(MT.parseQueueOpts({}), { priority: 0, maxRuntimeMin: 0, maxRetries: 0 });
    assert.deepStrictEqual(MT.parseQueueOpts({ priority: '5', maxRuntimeMin: '2.5', maxRetries: '3' }), { priority: 5, maxRuntimeMin: 2.5, maxRetries: 3 });
    assert.deepStrictEqual(MT.parseQueueOpts({ priority: 'abc' }), { priority: 0, maxRuntimeMin: 0, maxRetries: 0 });
  });
  await check('queueRetryIfNeeded：非失败 / 无 maxRetries / 已达上限 / 扫描任务 → null', async function () {
    assert.strictEqual(MT.queueRetryIfNeeded({ id: 'job-x', status: 'running', maxRetries: 2, retries: 0 }), null);
    assert.strictEqual(MT.queueRetryIfNeeded({ id: 'job-x', status: 'failed', maxRetries: 0, retries: 0 }), null);
    assert.strictEqual(MT.queueRetryIfNeeded({ id: 'job-x', status: 'failed', maxRetries: 2, retries: 2 }), null);
    assert.strictEqual(MT.queueRetryIfNeeded({ id: 'job-x', status: 'failed', maxRetries: 2, retries: 0, sweepId: 'sw_1' }), null);
  });

  console.log('=== 2. 真实服务：排队、优先级、取消、超时、重试 ===');
  const port = 4300 + Math.floor(Math.random() * 300);
  const TOKEN = 'queue-test-token-1234567890';
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'qadmin', MT_PASSWORD: 'q-pass-1234567890', MT_TRUST_PROXY: '0',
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
  function jobOf(res) { return JSON.parse(res.body).job; }
  async function waitJob(id, pred, timeoutMs) {
    const until = Date.now() + (timeoutMs || 20000);
    let last = null;
    while (Date.now() < until) {
      // 必须走列表接口：GET /jobs 会刷新运行中任务并推进队列
      const lr = await api('GET', '/api/model-training/jobs');
      const list = (lr.status === 200 && JSON.parse(lr.body).jobs) || [];
      if (list.some(j => j.id === id)) {
        const r = await api('GET', '/api/model-training/jobs/' + id);
        if (r.status === 200) { last = jobOf(r); if (pred(last)) return last; }
      }
      await sleep(300);
    }
    return last;
  }
  let datasetId = '';
  let serverId = '';
  try {
    await check('创建本地服务器（假 CLI：sleep 3 成功）与测试数据集', async function () {
      const cli = writeFakeCli('fake-sleep.sh', 'sleep 3\necho fake-done\nexit 0');
      const rs = await api('POST', '/api/model-training/servers', { local: true, name: 'queue-local-test', remoteWorkdir: tmpWorkdir, cliPath: cli, pythonBin: PY_BIN });
      assert.strictEqual(rs.status, 200, rs.body);
      serverId = JSON.parse(rs.body).server.id;
      const rd = await api('POST', '/api/model-training/datasets', {
        name: 'queue_test_ds', kind: 'sft', formatting: 'alpaca',
        samples: [{ instruction: 'hi', input: '', output: 'ok' }],
      });
      assert.strictEqual(rd.status, 200, rd.body);
      datasetId = JSON.parse(rd.body).dataset.id;
    });

    await check('POST /jobs 队列参数非法 → 400', async function () {
      const r = await api('POST', '/api/model-training/jobs', {
        serverId: serverId, datasetId: datasetId, modelName: 'm', template: 'qwen', stage: 'sft', finetuningType: 'lora',
        priority: 999,
      });
      assert.strictEqual(r.status, 400);
      assert.ok(r.body.indexOf('priority') >= 0, r.body);
    });

    await check('服务器忙时提交进入 queued，不并发；优先级高的先启动', async function () {
      const base = { serverId: serverId, datasetId: datasetId, modelName: 'm', template: 'qwen', stage: 'sft', finetuningType: 'lora', epochs: 1 };
      const ra = await api('POST', '/api/model-training/jobs', Object.assign({}, base, { name: 'queue-A' }));
      assert.strictEqual(ra.status, 200, ra.body);
      const A = jobOf(ra);
      assert.strictEqual(A.status, 'running');
      assert.strictEqual(JSON.parse(ra.body).queued, false);
      const rb = await api('POST', '/api/model-training/jobs', Object.assign({}, base, { name: 'queue-B', priority: 0 }));
      assert.strictEqual(rb.status, 200, rb.body);
      const B = jobOf(rb);
      assert.strictEqual(B.status, 'queued');
      assert.strictEqual(JSON.parse(rb.body).queued, true);
      const rc = await api('POST', '/api/model-training/jobs', Object.assign({}, base, { name: 'queue-C', priority: 10 }));
      assert.strictEqual(rc.status, 200, rc.body);
      const C = jobOf(rc);
      assert.strictEqual(C.status, 'queued');
      // A 运行中不应并发：B/C 保持 queued
      assert.strictEqual((await waitJob(B.id, j => j.status === 'running', 1000)).status, 'queued');
      // A 结束后应优先启动 C（priority 10），B 仍排队
      const cRun = await waitJob(C.id, j => j.status === 'running', 12000);
      assert.strictEqual(cRun.status, 'running');
      const bNow = await waitJob(B.id, j => j.status === 'running', 500);
      assert.strictEqual(bNow.status, 'queued');
      const bDone = await waitJob(B.id, j => j.status === 'completed', 15000);
      assert.strictEqual(bDone.status, 'completed');
      const cDone = await waitJob(C.id, j => j.status === 'completed', 15000);
      assert.strictEqual(cDone.status, 'completed');
      assert.ok(Number(C.startedAt || 0) <= Number(B.startedAt || 0), 'C 应先于 B 启动');
      // 清理
      for (const id of [A.id, B.id, C.id]) await api('POST', '/api/model-training/jobs/' + id + '/delete', {});
    });

    await check('排队任务可取消（stop），取消后不会被调度', async function () {
      const base = { serverId: serverId, datasetId: datasetId, modelName: 'm', template: 'qwen', stage: 'sft', finetuningType: 'lora', epochs: 1 };
      const A = jobOf(await api('POST', '/api/model-training/jobs', Object.assign({}, base, { name: 'queue-A2' })));
      const B = jobOf(await api('POST', '/api/model-training/jobs', Object.assign({}, base, { name: 'queue-B2' })));
      assert.strictEqual(A.status, 'running');
      assert.strictEqual(B.status, 'queued');
      const st = await api('POST', '/api/model-training/jobs/' + B.id + '/stop', {});
      assert.strictEqual(st.status, 200, st.body);
      assert.strictEqual(jobOf(st).status, 'stopped');
      const aDone = await waitJob(A.id, j => j.status === 'completed', 15000);
      assert.strictEqual(aDone.status, 'completed');
      await sleep(1200);
      const bAfter = await waitJob(B.id, j => j.status !== 'stopped', 100);
      assert.strictEqual(bAfter.status, 'stopped');
      for (const id of [A.id, B.id]) await api('POST', '/api/model-training/jobs/' + id + '/delete', {});
    });

    await check('运行超时自动终止：标记 failed + timedOut', async function () {
      const cli = writeFakeCli('fake-slow.sh', 'sleep 30\necho never\nexit 0');
      const rs = await api('POST', '/api/model-training/servers', { local: true, name: 'queue-timeout-test', remoteWorkdir: tmpWorkdir, cliPath: cli, pythonBin: PY_BIN });
      assert.strictEqual(rs.status, 200, rs.body);
      const sid = JSON.parse(rs.body).server.id;
      const r = await api('POST', '/api/model-training/jobs', {
        serverId: sid, datasetId: datasetId, modelName: 'm', template: 'qwen', stage: 'sft', finetuningType: 'lora', epochs: 1,
        name: 'queue-timeout', maxRuntimeMin: 0.02,
      });
      assert.strictEqual(r.status, 200, r.body);
      const job = jobOf(r);
      assert.strictEqual(job.status, 'running');
      assert.strictEqual(Number(job.maxRuntimeMin), 0.02);
      const done = await waitJob(job.id, j => j.status === 'failed', 15000);
      assert.strictEqual(done.status, 'failed');
      assert.strictEqual(done.timedOut, true);
      assert.ok(String(done.error || '').indexOf('运行超时') >= 0, String(done.error));
      await api('POST', '/api/model-training/jobs/' + job.id + '/delete', {});
    });

    await check('失败自动重试：首次失败自动入队重试，重试成功完成', async function () {
      const marker = tmpWorkdir + '/fail-once.marker';
      try { fs.unlinkSync(marker); } catch (e) {}
      const cli = writeFakeCli('fake-fail-once.sh',
        'if [ ! -f "' + marker + '" ]; then touch "' + marker + '"; echo simulated-failure; exit 1; fi\nsleep 1\necho retry-ok\nexit 0');
      const rs = await api('POST', '/api/model-training/servers', { local: true, name: 'queue-retry-test', remoteWorkdir: tmpWorkdir, cliPath: cli, pythonBin: PY_BIN });
      assert.strictEqual(rs.status, 200, rs.body);
      const sid = JSON.parse(rs.body).server.id;
      const r = await api('POST', '/api/model-training/jobs', {
        serverId: sid, datasetId: datasetId, modelName: 'm', template: 'qwen', stage: 'sft', finetuningType: 'lora', epochs: 1,
        name: 'queue-retry', maxRetries: 1,
      });
      assert.strictEqual(r.status, 200, r.body);
      const first = jobOf(r);
      assert.strictEqual(first.status, 'running');
      let retryJob = null;
      const until = Date.now() + 20000;
      while (Date.now() < until && !retryJob) {
        const list = JSON.parse((await api('GET', '/api/model-training/jobs')).body).jobs || [];
        const slim = list.find(j => j.retryOf === first.id);
        if (slim) retryJob = jobOf(await api('GET', '/api/model-training/jobs/' + slim.id));
        if (!retryJob) await sleep(300);
      }
      assert.ok(retryJob, '应生成重试任务');
      assert.strictEqual(retryJob.retries, 1);
      assert.ok(String(retryJob.name).indexOf('重试 1') >= 0, retryJob.name);
      const firstDone = await waitJob(first.id, j => j.status === 'failed', 5000);
      assert.strictEqual(firstDone.status, 'failed');
      const retryDone = await waitJob(retryJob.id, j => j.status === 'completed' || j.status === 'failed', 15000);
      assert.strictEqual(retryDone.status, 'completed', JSON.stringify({ status: retryDone.status, error: retryDone.error }));
      // 清理
      for (const id of [first.id, retryJob.id]) await api('POST', '/api/model-training/jobs/' + id + '/delete', {});
    });

    await check('queueRetryIfNeeded 模块级：达到重试上限不再生成', async function () {
      const res = MT.queueRetryIfNeeded({
        id: 'job-nonexist', status: 'failed', serverId: serverId, datasetId: datasetId,
        name: 'x', config: { modelName: 'm', template: 'qwen', stage: 'sft', finetuningType: 'lora' },
        maxRetries: 1, retries: 1,
      });
      assert.strictEqual(res, null);
    });
  } finally {
    try { child.kill(); } catch (e) {}
    await sleep(300);
    cleanup();
  }

  console.log(`\n总计: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); try { cleanup(); } catch (_) {} process.exit(1); });
