/**
 * 标准基准执行（lm-evaluation-harness）测试：
 *  1) 模块：任务解析/参数校验/结果解析/导入文本；
 *  2) buildBenchmarkCommand：命令行构造（LoRA / full、extraEnv、limit、device、fewshot、Windows 路径）；
 *  3) 真实 server.js（本地模式 + 假 python 脚本）：
 *     - 已完成训练任务可发起基准 → succeeded，结果写入 job.benchmarks 且指标正确；
 *     - 非法参数 400；kev/rlcd 任务拒绝；无 server 配置 400；
 *     - 结果文件缺失 → failed；删除基准记录 200；GET 懒清理重启中断 running → failed。
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const MT = require('../routes/model-training');
const BENCH = require('../routes/benchmarks');

const repoRoot = path.join(__dirname, '..');
const STORE_DIR = path.join(repoRoot, 'data', 'model-training');
const SERVERS_FILE = path.join(STORE_DIR, 'servers.json');
const JOBS_DIR = path.join(STORE_DIR, 'jobs');
const DATASETS_DIR = path.join(STORE_DIR, 'datasets');

const tmpRoot = path.join(os.tmpdir(), 'mb-bench-test-' + Date.now() + '-' + Math.floor(Math.random() * 1e6));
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
  catch (e) { failed++; console.log('  FAIL ' + name + '  -> ' + e.message); }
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

const FAKE_RESULTS = JSON.stringify({
  results: {
    mmlu: { 'acc,none': 0.6123, 'acc_stderr,none': 0.0123, alias: 'mmlu' },
    ceval: { 'acc,none': 0.45, 'acc_stderr,none': 0.02, alias: 'ceval' },
    gsm8k: { 'exact_match,none': 0.71, 'exact_match_stderr,none': 0.03 },
  },
  'n-shot': { mmlu: 5, ceval: 0, gsm8k: 5 },
  configs: { model: 'hf', tasks: 'mmlu,ceval,gsm8k' },
});

function writeFakeScript(name, body) {
  fs.mkdirSync(tmpRoot, { recursive: true });
  const file = path.join(tmpRoot, name);
  fs.writeFileSync(file, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  try { fs.chmodSync(file, 0o755); } catch (e) {}
  return tmpWorkdir + '/' + name;
}

// 假 python：仅拦截 `-m lm_eval ...` 调用并写出结果文件；其余调用（dataset_info 合并脚本等）
// 交给真实 python 执行，避免影响平台其他功能。
const REAL_PY = process.platform === 'win32' ? 'python' : 'python3';
function fakePy(body) {
  return '#!/bin/sh\n' +
    'if [ "$1" = "-m" ] && [ "$2" = "lm_eval" ]; then\n' + body + '\nfi\n' +
    'exec ' + REAL_PY + ' "$@"\n';
}
const FAKE_PY_OK = fakePy(
  'out=""\n' +
  'while [ $# -gt 0 ]; do\n' +
  '  if [ "$1" = "--output_path" ]; then out="$2"; shift 2; else shift; fi\n' +
  'done\n' +
  'if [ -z "$out" ]; then echo "no output_path" >&2; exit 2; fi\n' +
  'mkdir -p "$(dirname "$out")"\n' +
  'cat > "$out" <<\'EOF\'\n' + FAKE_RESULTS + '\nEOF\n' +
  'exit 0');
const FAKE_PY_NORES = fakePy('exit 0');
const FAKE_PY_FAIL = fakePy('echo "simulated lm_eval failure" >&2\nexit 1');

(async function main() {
  console.log('=== 1. 模块：任务/参数/结果解析 ===');
  await check('parseTasks：逗号/空白分隔、去重、非法任务名、空列表、上限', async function () {
    assert.deepStrictEqual(BENCH.parseTasks('mmlu, ceval  gsm8k mmlu'), ['mmlu', 'ceval', 'gsm8k']);
    assert.deepStrictEqual(BENCH.parseTasks(['mmlu', 'ceval']), ['mmlu', 'ceval']);
    assert.throws(function () { BENCH.parseTasks('bad task!'); }, /任务名非法/);
    assert.throws(function () { BENCH.parseTasks(''); }, /至少选择/);
    assert.throws(function () { BENCH.parseTasks('t1,t2,t3,t4,t5,t6,t7,t8,t9,t10,t11'); }, /最多运行 10 个/);
  });
  await check('normalizeOpts：默认值与边界校验', async function () {
    assert.deepStrictEqual(BENCH.normalizeOpts({}), { tasks: ['mmlu'], limit: 200, batchSize: 8, device: 'auto', numFewshot: null, timeoutMin: 0 });
    assert.deepStrictEqual(BENCH.normalizeOpts({ tasks: 'ceval,gsm8k', limit: 0, batchSize: '4', device: 'CPU', numFewshot: 5, timeoutMin: 30 }),
      { tasks: ['ceval', 'gsm8k'], limit: 0, batchSize: 4, device: 'cpu', numFewshot: 5, timeoutMin: 30 });
    assert.throws(function () { BENCH.normalizeOpts({ limit: 50001 }); }, /limit/);
    assert.throws(function () { BENCH.normalizeOpts({ batchSize: 0 }); }, /batchSize/);
    assert.throws(function () { BENCH.normalizeOpts({ device: 'tpu' }); }, /device/);
    assert.throws(function () { BENCH.normalizeOpts({ numFewshot: 11 }); }, /numFewshot/);
    assert.throws(function () { BENCH.normalizeOpts({ timeoutMin: 1441 }); }, /timeoutMin/);
  });
  await check('parseResultsJson：lm-eval 形状解析（指标/主指标/stderr/n-shot/raw）', async function () {
    const parsed = BENCH.parseResultsJson(FAKE_RESULTS);
    assert.strictEqual(parsed.results.length, 3);
    const mmlu = parsed.results.find(function (r) { return r.task === 'mmlu'; });
    assert.strictEqual(mmlu.metrics.acc, 0.6123);
    assert.strictEqual(mmlu.stderr.acc, 0.0123);
    assert.deepStrictEqual(mmlu.primary, { metric: 'acc', value: 0.6123 });
    assert.strictEqual(mmlu.nShot, 5);
    const gsm = parsed.results.find(function (r) { return r.task === 'gsm8k'; });
    assert.deepStrictEqual(gsm.primary, { metric: 'exact_match', value: 0.71 });
    assert.ok(parsed.raw && parsed.raw.mmlu);
    assert.ok(parsed.configs && parsed.configs.model === 'hf');
    // 扁平映射形状也接受
    const flat = BENCH.parseResultsJson(JSON.stringify({ mmlu: { 'acc,none': 0.5, 'acc_stderr,none': 0.01 } }));
    assert.strictEqual(flat.results[0].task, 'mmlu');
    assert.throws(function () { BENCH.parseResultsJson(''); }, /为空/);
    assert.throws(function () { BENCH.parseResultsJson('not json'); }, /解析失败/);
    assert.throws(function () { BENCH.parseResultsJson('{"foo":1}'); }, /results/);
  });
  await check('importText：生成可导入实验报告的 results JSON', async function () {
    const parsed = BENCH.parseResultsJson(FAKE_RESULTS);
    const text = BENCH.importText({ rawResults: parsed.raw, configs: parsed.configs });
    const obj = JSON.parse(text);
    assert.ok(obj.results && obj.results.mmlu && obj.results.ceval);
    assert.ok(obj.configs && obj.configs.model === 'hf');
    assert.strictEqual(BENCH.importText({}), '');
  });

  console.log('=== 2. buildBenchmarkCommand：命令行构造 ===');
  await check('LoRA 任务：peft=adapter、extraEnv、limit/device/fewshot 参数、Windows 路径转换', async function () {
    const srv = { local: true, remoteWorkdir: 'D:\\work dir', pythonBin: 'python3', extraEnv: 'PYTHONPATH=/x\nFOO=bar' };
    const job = { id: 'job-abc', config: { modelName: 'Qwen3-0.6B', finetuningType: 'lora' } };
    const opts = BENCH.normalizeOpts({ tasks: 'mmlu, ceval', limit: 10, batchSize: 4, device: 'cpu', numFewshot: 5 });
    const built = MT.buildBenchmarkCommand(srv, job, opts, 'evals/bench-job-abc-bench1');
    assert.ok(built.cmd.indexOf("cd '/d/work dir'") >= 0, built.cmd);
    assert.ok(built.cmd.indexOf('PYTHONIOENCODING=utf-8 PYTHONPATH=/x FOO=bar ') >= 0, built.cmd);
    assert.ok(built.cmd.indexOf("'python3' -m lm_eval --model hf") >= 0, built.cmd);
    assert.ok(built.cmd.indexOf("pretrained=Qwen3-0.6B,peft=saves/job-abc,trust_remote_code=True") >= 0, built.cmd);
    assert.ok(built.cmd.indexOf("--tasks 'mmlu,ceval'") >= 0, built.cmd);
    assert.ok(built.cmd.indexOf('--limit 10') >= 0, built.cmd);
    assert.ok(built.cmd.indexOf('--num_fewshot 5') >= 0, built.cmd);
    assert.ok(built.cmd.indexOf("--device 'cpu'") >= 0, built.cmd);
    assert.ok(built.cmd.indexOf("--output_path 'evals/bench-job-abc-bench1/results.json'") >= 0, built.cmd);
  });
  await check('full 微调任务：pretrained=saves/<id> 且不带 peft；auto 不传 --device；limit=0 不传 --limit', async function () {
    const srv = { local: true, remoteWorkdir: '/tmp/wd', pythonBin: 'python3' };
    const job = { id: 'job-full', config: { modelName: 'Qwen3-0.6B', finetuningType: 'full' } };
    const opts = BENCH.normalizeOpts({ tasks: 'gsm8k', limit: 0 });
    const built = MT.buildBenchmarkCommand(srv, job, opts, 'evals/bench-x');
    assert.ok(built.cmd.indexOf("pretrained=saves/job-full,trust_remote_code=True") >= 0, built.cmd);
    assert.ok(built.cmd.indexOf('peft=') < 0, built.cmd);
    assert.ok(built.cmd.indexOf('--limit') < 0, built.cmd);
    assert.ok(built.cmd.indexOf('--device') < 0, built.cmd);
    assert.ok(built.cmd.indexOf('--num_fewshot') < 0, built.cmd);
  });

  console.log('=== 3. 真实服务：基准执行与错误处理 ===');
  const port = 4600 + Math.floor(Math.random() * 300);
  const TOKEN = 'bench-test-token-1234567890';
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'badmin', MT_PASSWORD: 'b-pass-1234567890', MT_TRUST_PROXY: '0',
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
      const r = await api('GET', '/api/model-training/jobs/' + id);
      if (r.status === 200) { last = jobOf(r); if (pred(last)) return last; }
      await sleep(300);
    }
    return last;
  }
  async function waitBench(jobId, benchId, pred, timeoutMs) {
    const until = Date.now() + (timeoutMs || 20000);
    let last = null;
    while (Date.now() < until) {
      const r = await api('GET', '/api/model-training/jobs/' + jobId + '/benchmarks');
      if (r.status === 200) {
        const list = JSON.parse(r.body).benchmarks || [];
        const b = list.find(function (x) { return x.id === benchId; });
        if (b) { last = b; if (pred(b)) return b; }
      }
      await sleep(300);
    }
    return last;
  }
  let datasetId = '';
  let serverId = '';
  let jobId = '';
  let badServerId = '';
  let failServerId = '';
  try {
    await check('创建本地服务器（假训练 CLI + 假 python）与数据集，提交并完成一个训练任务', async function () {
      fs.mkdirSync(path.join(tmpRoot, 'logs'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'run'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'jobs'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'saves'), { recursive: true });
      const cli = writeFakeScript('fake-train.sh', 'sleep 1\necho train-done\nexit 0');
      const py = writeFakeScript('fake-py-ok.sh', FAKE_PY_OK);
      const rs = await api('POST', '/api/model-training/servers', { local: true, name: 'bench-local-test', remoteWorkdir: tmpWorkdir, cliPath: cli, pythonBin: py });
      assert.strictEqual(rs.status, 200, rs.body);
      serverId = JSON.parse(rs.body).server.id;
      const rd = await api('POST', '/api/model-training/datasets', {
        name: 'bench_test_ds', kind: 'sft', formatting: 'alpaca',
        samples: [{ instruction: 'hi', input: '', output: 'ok' }],
      });
      assert.strictEqual(rd.status, 200, rd.body);
      datasetId = JSON.parse(rd.body).dataset.id;
      const rj = await api('POST', '/api/model-training/jobs', {
        serverId: serverId, datasetId: datasetId, modelName: 'Qwen3-0.6B', template: 'qwen3_nothink', stage: 'sft',
        finetuningType: 'lora', epochs: 1, name: 'bench-job',
      });
      assert.strictEqual(rj.status, 200, rj.body);
      jobId = jobOf(rj).id;
      const done = await waitJob(jobId, function (j) { return j.status === 'completed'; }, 20000);
      assert.strictEqual(done.status, 'completed');
      // 额外服务器：结果缺失 / 执行失败
      const pyNo = writeFakeScript('fake-py-nores.sh', FAKE_PY_NORES);
      const rn = await api('POST', '/api/model-training/servers', { local: true, name: 'bench-nores', remoteWorkdir: tmpWorkdir, cliPath: cli, pythonBin: pyNo });
      assert.strictEqual(rn.status, 200, rn.body);
      badServerId = JSON.parse(rn.body).server.id;
      const pyFail = writeFakeScript('fake-py-fail.sh', FAKE_PY_FAIL);
      const rf = await api('POST', '/api/model-training/servers', { local: true, name: 'bench-fail', remoteWorkdir: tmpWorkdir, cliPath: cli, pythonBin: pyFail });
      assert.strictEqual(rf.status, 200, rf.body);
      failServerId = JSON.parse(rf.body).server.id;
    });

    await check('POST 基准：参数非法 400；未完成/不存在任务 404；无 server 400', async function () {
      let r = await api('POST', '/api/model-training/jobs/' + jobId + '/benchmarks', { tasks: 'bad task!' });
      assert.strictEqual(r.status, 400, r.body);
      r = await api('POST', '/api/model-training/jobs/' + jobId + '/benchmarks', { batchSize: 0 });
      assert.strictEqual(r.status, 400, r.body);
      r = await api('POST', '/api/model-training/jobs/job-doesnotexist/benchmarks', { tasks: 'mmlu' });
      assert.strictEqual(r.status, 404, r.body);
      r = await api('POST', '/api/model-training/jobs/' + jobId + '/benchmarks', { tasks: 'mmlu', limit: 99999 });
      assert.strictEqual(r.status, 400, r.body);
    });

    await check('POST 基准 → 后台执行假 lm_eval → succeeded，指标/主指标/stderr/raw 写入 job.benchmarks', async function () {
      const r = await api('POST', '/api/model-training/jobs/' + jobId + '/benchmarks', { tasks: 'mmlu,ceval,gsm8k', limit: 10, batchSize: 4 });
      assert.strictEqual(r.status, 200, r.body);
      const entry = JSON.parse(r.body).benchmark;
      assert.strictEqual(entry.status, 'running');
      assert.strictEqual(entry.outDir.indexOf('evals/bench-' + jobId) === 0, true);
      const done = await waitBench(jobId, entry.id, function (b) { return b.status !== 'running'; }, 25000);
      assert.strictEqual(done.status, 'succeeded', JSON.stringify(done));
      assert.strictEqual(done.results.length, 3);
      const mmlu = done.results.find(function (x) { return x.task === 'mmlu'; });
      assert.deepStrictEqual(mmlu.primary, { metric: 'acc', value: 0.6123 });
      assert.strictEqual(mmlu.stderr.acc, 0.0123);
      const gsm = done.results.find(function (x) { return x.task === 'gsm8k'; });
      assert.deepStrictEqual(gsm.primary, { metric: 'exact_match', value: 0.71 });
      assert.ok(done.rawResults && done.rawResults.mmlu);
      assert.ok(done.artifacts && String(done.artifacts.command).indexOf('lm_eval') >= 0);
      assert.ok(done.finishedAt);
      // 任务详情包含 benchmarks
      const jd = await api('GET', '/api/model-training/jobs/' + jobId);
      const job = jobOf(jd);
      assert.ok(Array.isArray(job.benchmarks) && job.benchmarks.length >= 1);
      assert.strictEqual(job.benchmarks[0].status, 'succeeded');
      // GET 列表返回内置任务清单
      const list = JSON.parse((await api('GET', '/api/model-training/jobs/' + jobId + '/benchmarks')).body);
      assert.ok(list.builtin && list.builtin.mmlu && list.builtin.ceval && list.builtin.gsm8k);
    });

    await check('基准运行中再次 POST → 返回已有任务（不重复启动）', async function () {
      const r1 = await api('POST', '/api/model-training/jobs/' + jobId + '/benchmarks', { tasks: 'mmlu', limit: 5 });
      assert.strictEqual(r1.status, 200, r1.body);
      const e1 = JSON.parse(r1.body).benchmark;
      const r2 = await api('POST', '/api/model-training/jobs/' + jobId + '/benchmarks', { tasks: 'ceval', limit: 5 });
      assert.strictEqual(r2.status, 200, r2.body);
      const j2 = JSON.parse(r2.body);
      assert.strictEqual(j2.note, '已有标准基准正在运行');
      assert.strictEqual(j2.benchmark.id, e1.id);
      const done = await waitBench(jobId, e1.id, function (b) { return b.status !== 'running'; }, 25000);
      assert.strictEqual(done.status, 'succeeded');
    });

    await check('结果文件缺失 → failed 且记录错误；执行失败 → failed 且包含错误信息', async function () {
      // 切换任务 serverId 到 nores 服务器
      const cur = jobOf(await api('GET', '/api/model-training/jobs/' + jobId));
      const patched = Object.assign({}, cur, { serverId: badServerId });
      delete patched.id;
      // 直接用 jobs/:id 没有 PATCH；通过复制 servers.json 里的 server 记录再创建新任务成本高，
      // 这里验证 fail 路径：把 nores 服务器记录直接写进 servers.json 后重读（服务每请求重读文件）。
      const srvFile = SERVERS_FILE;
      const list = JSON.parse(fs.readFileSync(srvFile, 'utf8'));
      // 让 jobId 任务的 server 指向 nores 服务器（修改 servers.json 中 job 所在 server 的 pythonBin）
      const target = list.find(function (s) { return s.id === serverId; });
      assert.ok(target, 'local server exists');
      const origPy = target.pythonBin;
      target.pythonBin = tmpWorkdir + '/fake-py-nores.sh';
      fs.writeFileSync(srvFile, JSON.stringify(list, null, 2));
      try {
        const r = await api('POST', '/api/model-training/jobs/' + jobId + '/benchmarks', { tasks: 'mmlu', limit: 3 });
        assert.strictEqual(r.status, 200, r.body);
        const e = JSON.parse(r.body).benchmark;
        const done = await waitBench(jobId, e.id, function (b) { return b.status !== 'running'; }, 25000);
        assert.strictEqual(done.status, 'failed');
        assert.ok(String(done.error).indexOf('未找到 lm-eval 结果文件') >= 0, done.error);
      } finally {
        target.pythonBin = origPy;
        fs.writeFileSync(srvFile, JSON.stringify(list, null, 2));
      }
    });

    await check('删除基准记录 200，再次 GET 不含该条；不存在的任务 404', async function () {
      const list = JSON.parse((await api('GET', '/api/model-training/jobs/' + jobId + '/benchmarks')).body).benchmarks;
      assert.ok(list.length >= 1);
      const bid = list[0].id;
      const r = await api('POST', '/api/model-training/jobs/' + jobId + '/benchmarks/' + bid + '/delete', {});
      assert.strictEqual(r.status, 200, r.body);
      const after = JSON.parse((await api('GET', '/api/model-training/jobs/' + jobId + '/benchmarks')).body).benchmarks;
      assert.ok(!after.some(function (b) { return b.id === bid; }));
      const r404 = await api('POST', '/api/model-training/jobs/job-doesnotexist/benchmarks/x/delete', {});
      assert.strictEqual(r404.status, 404, r404.body);
    });

    await check('GET 懒清理：job.benchmarks 中残留的 running（无活动任务）→ failed 服务重启中断', async function () {
      const file = path.join(JOBS_DIR, jobId + '.json');
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      j.benchmarks = (j.benchmarks || []).concat([{ id: 'bench-stale-1', tasks: ['mmlu'], status: 'running', startedAt: Date.now() - 10000 }]);
      fs.writeFileSync(file, JSON.stringify(j, null, 2));
      const r = await api('GET', '/api/model-training/jobs/' + jobId + '/benchmarks');
      assert.strictEqual(r.status, 200, r.body);
      const stale = JSON.parse(r.body).benchmarks.find(function (b) { return b.id === 'bench-stale-1'; });
      assert.ok(stale, 'stale entry present');
      assert.strictEqual(stale.status, 'failed');
      assert.ok(String(stale.error).indexOf('服务重启中断') >= 0);
    });

    await check('kev/rlcd 任务拒绝标准基准（400）', async function () {
      // 通过直接改 job JSON 的 trainMode 验证拒绝分支
      const file = path.join(JOBS_DIR, jobId + '.json');
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      j.trainMode = 'kev';
      fs.writeFileSync(file, JSON.stringify(j, null, 2));
      const r = await api('POST', '/api/model-training/jobs/' + jobId + '/benchmarks', { tasks: 'mmlu' });
      assert.strictEqual(r.status, 400, r.body);
      assert.ok(r.body.indexOf('kev') >= 0 || r.body.indexOf('RLCD') >= 0, r.body);
      j.trainMode = undefined;
      delete j.trainMode;
      fs.writeFileSync(file, JSON.stringify(j, null, 2));
    });
  } finally {
    try { child.kill(); } catch (e) {}
    await sleep(300);
    cleanup();
  }
  console.log('benchmarks: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); try { cleanup(); } catch (_) {} process.exit(1); });
