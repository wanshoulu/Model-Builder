/**
 * 训练引擎适配器 SPI 测试：
 *  1) 模块：引擎注册表、校验、Unsloth 脚本 / Axolotl YAML / 命令 / 探测命令；
 *  2) 真实 server.js（本机 + 假 python 脚本）：
 *     - GET /engines 列出 3 个引擎；
 *     - /engines/detect 可用性探测（unsloth 可用、axolotl 不可用）；
 *     - 提交 Unsloth / Axolotl 欠务 → 生成脚本/YAML 并运行完成（saves/<id>/adapter_model.safetensors）；
 *     - 非法引擎 / 引擎不支持的阶段 → 400。
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const EA = require('../routes/engine-adapters');

const repoRoot = path.join(__dirname, '..');
const STORE_DIR = path.join(repoRoot, 'data', 'model-training');
const SERVERS_FILE = path.join(STORE_DIR, 'servers.json');
const JOBS_DIR = path.join(STORE_DIR, 'jobs');
const DATASETS_DIR = path.join(STORE_DIR, 'datasets');

const tmpRoot = path.join(os.tmpdir(), 'mb-engine-test-' + Date.now() + '-' + Math.floor(Math.random() * 1e6));
const tmpWorkdir = process.platform === 'win32' ? tmpRoot.replace(/\\/g, '/') : tmpRoot;
const markers = [];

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

const PY_BIN = process.platform === 'win32' ? 'python' : 'python3';
const AEGIS_STR = '__ENGINE_OK__';

(async function main() {
  console.log('=== 1. 模块：引擎注册表 / 校验 / 脚本与配置生成 ===');
  await check('listEngines 返回 3 个引擎，默认 llamafactory', async function () {
    const ids = EA.listEngines().map(function (e) { return e.id; });
    assert.deepStrictEqual(ids, ['llamafactory', 'unsloth', 'axolotl']);
    assert.strictEqual(EA.DEFAULT_ENGINE, 'llamafactory');
    assert.strictEqual(EA.normalizeEngineId(''), 'llamafactory');
    assert.strictEqual(EA.normalizeEngineId(null), 'llamafactory');
    assert.strictEqual(EA.normalizeEngineId('Unsloth'), 'unsloth');
    assert.strictEqual(EA.normalizeEngineId('bogus'), null);
    const u = EA.listEngines().find(function (e) { return e.id === 'unsloth'; });
    assert.deepStrictEqual(u.capabilities.stages, ['sft']);
    assert.strictEqual(u.capabilities.multimodal, false);
  });
  await check('validateEngineConfig：Unsloth 仅 sft+sft 文本；Axolotl 支持 sft/dpo/kto/orpo', async function () {
    const sftDs = { kind: 'sft', fileName: 'a.jsonl', formatting: 'alpaca' };
    const prefDs = { kind: 'preference', fileName: 'p.jsonl' };
    assert.strictEqual(EA.validateEngineConfig('llamafactory', {}, sftDs).length, 0);
    assert.ok(EA.validateEngineConfig('unsloth', { modelName: 'm', stage: 'dpo' }, prefDs).some(function (e) { return /sft/.test(e); }));
    assert.ok(EA.validateEngineConfig('unsloth', { modelName: 'm' }, prefDs).some(function (e) { return /sft 文本数据集/.test(e); }));
    assert.ok(EA.validateEngineConfig('unsloth', { modelName: 'm', finetuningType: 'full' }, sftDs).some(function (e) { return /lora/.test(e); }));
    assert.strictEqual(EA.validateEngineConfig('unsloth', { modelName: 'm', loraRank: 8, epochs: 2 }, sftDs).length, 0);
    assert.ok(EA.validateEngineConfig('unsloth', { modelName: 'm', loraRank: 999 }, sftDs).length > 0);
    assert.ok(EA.validateEngineConfig('axolotl', { modelName: 'm', stage: 'rm' }, sftDs).some(function (e) { return /sft\/dpo/.test(e); }));
    assert.ok(EA.validateEngineConfig('axolotl', { modelName: 'm', stage: 'sft' }, prefDs).some(function (e) { return /sft\/pretrain/.test(e); }));
    assert.ok(EA.validateEngineConfig('axolotl', { modelName: 'm', stage: 'dpo' }, sftDs).some(function (e) { return /preference/.test(e); }));
    assert.strictEqual(EA.validateEngineConfig('axolotl', { modelName: 'm', stage: 'sft' }, sftDs).length, 0);
    assert.strictEqual(EA.validateEngineConfig('axolotl', { modelName: 'm', stage: 'dpo' }, prefDs).length, 0);
    assert.ok(EA.validateEngineConfig('bogus', {}, sftDs).some(function (e) { return /未知训练引擎/.test(e); }));
  });
  await check('Unsloth 脚本可编译，命令参数正确（含 qlora 4bit）', async function () {
    const src = EA.buildUnslothScript();
    assert.ok(src.includes('FastLanguageModel'));
    assert.ok(src.includes('SFTTrainer'));
    assert.ok(src.includes('save_pretrained'));
    assert.ok(src.includes('UNSLOTH_DONE'));
    fs.mkdirSync(tmpRoot, { recursive: true });
    const pyFile = path.join(tmpRoot, 'uns.py');
    fs.writeFileSync(pyFile, src, 'utf8');
    const r = spawnSync(PY_BIN, ['-m', 'py_compile', pyFile], { encoding: 'utf8' });
    if (!r.error) assert.strictEqual(r.status, 0, 'python 语法检查失败: ' + (r.stderr || r.stdout));
    const cmd = EA.buildUnslothCommand({ jobId: 'job-x', cfg: { modelName: 'M', cutoffLen: 1024, epochs: 2, batchSize: 1, gradAccum: 4, learningRate: 1e-4, loraRank: 8, loraAlpha: 16, finetuningType: 'qlora', quantizationBit: 4 }, ds: { fileName: 'd.jsonl' } });
    assert.strictEqual(cmd.executable, 'python');
    assert.strictEqual(cmd.args[0], 'jobs/job-x.unsloth.py');
    assert.ok(cmd.args.includes('data/d.jsonl'));
    assert.ok(cmd.args.includes('saves/job-x'));
    assert.ok(cmd.args.includes('--load-4bit'));
    const files = EA.buildEngineFiles('unsloth', { jobId: 'job-x', cfg: {}, ds: {} });
    assert.strictEqual(files[0].rel, 'jobs/job-x.unsloth.py');
  });
  await check('Axolotl YAML：alpaca / sharegpt / preference(dpo) / qlora 分支', async function () {
    const y1 = EA.buildAxolotlYaml({ modelName: 'Qwen/Qwen3-0.6B', stage: 'sft', finetuningType: 'lora', loraRank: 8, loraAlpha: 16, cutoffLen: 1024, batchSize: 1, gradAccum: 4, epochs: 2, learningRate: 5e-5, seed: 1 }, { fileName: 'a.jsonl', formatting: 'alpaca' }, 'job-1');
    assert.ok(y1.includes('base_model: Qwen/Qwen3-0.6B'));
    assert.ok(y1.includes('type: alpaca'));
    assert.ok(y1.includes('output_dir: saves/job-1'));
    assert.ok(y1.includes('adapter: lora'));
    assert.ok(!y1.includes('rl:'));
    const y2 = EA.buildAxolotlYaml({ modelName: 'm', stage: 'dpo', finetuningType: 'qlora', quantizationBit: 4, loraRank: 8, loraAlpha: 16, cutoffLen: 512, batchSize: 1, gradAccum: 2, epochs: 1, learningRate: 5e-5 }, { fileName: 'p.jsonl' }, 'job-2');
    assert.ok(y2.includes('adapter: qlora'));
    assert.ok(y2.includes('load_in_4bit: true'));
    assert.ok(y2.includes('rl: dpo'));
    assert.ok(y2.includes('type: chat_template'));
    const y3 = EA.buildAxolotlYaml({ modelName: 'm', stage: 'sft', finetuningType: 'lora', loraRank: 8, loraAlpha: 16, cutoffLen: 512, batchSize: 1, gradAccum: 2, epochs: 1, learningRate: 5e-5 }, { fileName: 's.jsonl', formatting: 'sharegpt' }, 'job-3');
    assert.ok(y3.includes('type: sharegpt'));
    const cmd = EA.buildAxolotlCommand({ jobId: 'job-1' });
    assert.deepStrictEqual(cmd.args, ['-m', 'axolotl.cli.train', 'jobs/job-1.axolotl.yml']);
    const files = EA.buildEngineFiles('axolotl', { jobId: 'job-1', cfg: { modelName: 'm' }, ds: { fileName: 'a.jsonl' } });
    assert.strictEqual(files[0].rel, 'jobs/job-1.axolotl.yml');
  });
  await check('buildDetectCommand 输出 __ENGINE_OK__ / __NO_ENGINE__ 探测标记', async function () {
    const c1 = EA.buildDetectCommand('unsloth', '/usr/bin/python3', function (s) { return "'" + s + "'"; });
    assert.ok(c1.includes('import unsloth'));
    assert.ok(c1.includes('__ENGINE_OK__'));
    assert.ok(c1.includes('__NO_ENGINE__'));
    const c2 = EA.buildDetectCommand('axolotl', 'python');
    assert.ok(c2.includes('import axolotl'));
    assert.ok(EA.buildDetectCommand('llamafactory', 'python').includes('__ENGINE_OK__'));
  });

  console.log('=== 2. 真实服务：引擎列表 / 探测 / 外部引擎训练任务 ===');
  const port = 4700 + Math.floor(Math.random() * 300);
  const TOKEN = 'engine-test-token-1234567890';
  fs.mkdirSync(tmpRoot, { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'run'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'jobs'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'saves'), { recursive: true });
  const marker = tmpRoot + '/engine-run.log';
  markers.push(marker);
  const fakePy = path.join(tmpRoot, 'fake-python');
  // 假 python：-c 探测时按模块名响应；训练时按脚本/YAML 前缀提取 jobId 并写出 adapter 产物
  fs.writeFileSync(fakePy, [
    '#!/bin/sh',
    'if [ "$1" = "-c" ]; then',
    '  case "$2" in',
    '    *axolotl*) echo "ModuleNotFoundError: No module named \'axolotl\'" >&2; exit 7;;',
    '    *) echo "__ENGINE_OK__"; exit 0;;',
    '  esac',
    'fi',
    'job=""',
    'for a in "$@"; do',
    '  case "$a" in',
    '    jobs/*.unsloth.py) job=$(basename "$a" .unsloth.py);;',
    '    jobs/*.axolotl.yml) job=$(basename "$a" .axolotl.yml);;',
    '  esac',
    'done',
    'echo "PY=$* JOB=$job" >> "' + tmpWorkdir + '/engine-run.log"',
    'if [ -z "$job" ]; then echo "missing job" >&2; exit 2; fi',
    'mkdir -p saves/$job',
    'echo fake-adapter > saves/$job/adapter_model.safetensors',
    'echo "UNSLOTH_DONE output=saves/$job"',
    'exit 0',
    '',
  ].join('\n'), 'utf8');
  // Linux/macOS 需要可执行位（Windows 无此概念，忽略）
  try { fs.chmodSync(fakePy, 0o755); } catch (e) {}
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'eadmin', MT_PASSWORD: 'e-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', function (d) { if (process.env.MB_ENGINE_DEBUG) process.stdout.write('[srv] ' + d); });
  child.stderr.on('data', function (d) { if (process.env.MB_ENGINE_DEBUG) process.stdout.write('[err] ' + d); });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(100);
  }
  if (!up) { child.kill(); cleanup(); throw new Error('server did not start'); }
  const H = { 'X-Auth-Token': TOKEN };
  function api(method, p, body) { return request(port, method, p, { headers: H, body: body }); }
  async function waitJob(id, pred, timeoutMs) {
    const until = Date.now() + (timeoutMs || 20000);
    let last = null;
    while (Date.now() < until) {
      const lr = await api('GET', '/api/model-training/jobs');
      const list = (lr.status === 200 && JSON.parse(lr.body).jobs) || [];
      if (list.some(function (j) { return j.id === id; })) {
        const r = await api('GET', '/api/model-training/jobs/' + id);
        if (r.status === 200) { last = JSON.parse(r.body).job; if (pred(last)) return last; }
      }
      await sleep(250);
    }
    return last;
  }
  let serverId = '';
  let datasetId = '';
  try {
    await check('GET /engines 返回引擎列表', async function () {
      const r = await api('GET', '/api/model-training/engines');
      assert.strictEqual(r.status, 200, r.body);
      const j = JSON.parse(r.body);
      assert.strictEqual(j.defaultEngine, 'llamafactory');
      assert.deepStrictEqual(j.engines.map(function (e) { return e.id; }), ['llamafactory', 'unsloth', 'axolotl']);
    });
    await check('创建本机服务器（pythonBin 指向假 python）与 sft 数据集', async function () {
      const rs = await api('POST', '/api/model-training/servers', { local: true, name: 'engine-local-test', remoteWorkdir: tmpWorkdir, pythonBin: tmpWorkdir + '/fake-python', cliPath: tmpWorkdir + '/fake-python' });
      assert.strictEqual(rs.status, 200, rs.body);
      serverId = JSON.parse(rs.body).server.id;
      const rd = await api('POST', '/api/model-training/datasets', { name: 'engine_test_ds', kind: 'sft', formatting: 'alpaca', samples: [{ instruction: 'hi', input: '', output: 'ok' }] });
      assert.strictEqual(rd.status, 200, rd.body);
      datasetId = JSON.parse(rd.body).dataset.id;
    });
    await check('GET /engines/detect：unsloth 可用、axolotl 不可用、缺参数 400', async function () {
      const r1 = await api('GET', '/api/model-training/engines/detect?engine=unsloth&serverId=' + serverId);
      assert.strictEqual(r1.status, 200, r1.body);
      assert.strictEqual(JSON.parse(r1.body).available, true);
      const r2 = await api('GET', '/api/model-training/engines/detect?engine=axolotl&serverId=' + serverId);
      assert.strictEqual(r2.status, 200, r2.body);
      assert.strictEqual(JSON.parse(r2.body).available, false);
      const r3 = await api('GET', '/api/model-training/engines/detect?engine=unsloth');
      assert.strictEqual(r3.status, 400, r3.body);
      const r4 = await api('GET', '/api/model-training/engines/detect?engine=bogus&serverId=' + serverId);
      assert.strictEqual(r4.status, 400, r4.body);
    });
    await check('提交 Unsloth 任务 → 生成脚本并运行完成', async function () {
      const r = await api('POST', '/api/model-training/jobs', {
        engine: 'unsloth', name: 'unsloth-test', modelName: 'Qwen/Qwen3-0.6B', stage: 'sft',
        datasetId: datasetId, serverId: serverId, finetuningType: 'lora', loraRank: 8, loraAlpha: 16,
        epochs: 1, batchSize: 1, gradAccum: 1, cutoffLen: 256, learningRate: 5e-5,
      });
      assert.strictEqual(r.status, 200, r.body);
      const job = JSON.parse(r.body).job;
      assert.strictEqual(job.engine, 'unsloth');
      assert.strictEqual(job.trainMode, 'engine');
      assert.ok(job.yaml.includes('FastLanguageModel'));
      assert.ok(job.yaml.includes(jobs_script(job.id)));
      const done = await waitJob(job.id, function (j) { return j.status === 'completed'; });
      assert.ok(done && done.status === 'completed', 'job did not complete: ' + JSON.stringify(done));
      const log = fs.readFileSync(marker, 'utf8');
      assert.ok(log.includes('JOB=' + job.id));
      assert.ok(log.includes('jobs/' + job.id + '.unsloth.py'));
      assert.ok(fs.existsSync(path.join(tmpRoot, 'jobs', job.id + '.unsloth.py')));
      await api('POST', '/api/model-training/jobs/' + job.id + '/delete');
    });
    await check('提交 Axolotl 任务 → 生成 YAML 并运行完成', async function () {
      const r = await api('POST', '/api/model-training/jobs', {
        engine: 'axolotl', name: 'axolotl-test', modelName: 'Qwen/Qwen3-0.6B', stage: 'sft',
        datasetId: datasetId, serverId: serverId, finetuningType: 'lora', loraRank: 8, loraAlpha: 16,
        epochs: 1, batchSize: 1, gradAccum: 1, cutoffLen: 256, learningRate: 5e-5,
      });
      assert.strictEqual(r.status, 200, r.body);
      const job = JSON.parse(r.body).job;
      assert.strictEqual(job.engine, 'axolotl');
      assert.ok(job.yaml.includes('axolotl.cli.train'));
      const done = await waitJob(job.id, function (j) { return j.status === 'completed'; });
      assert.ok(done && done.status === 'completed', 'job did not complete: ' + JSON.stringify(done));
      assert.ok(fs.existsSync(path.join(tmpRoot, 'jobs', job.id + '.axolotl.yml')));
      const log = fs.readFileSync(marker, 'utf8');
      assert.ok(log.includes('-m axolotl.cli.train jobs/' + job.id + '.axolotl.yml'));
      await api('POST', '/api/model-training/jobs/' + job.id + '/delete');
    });
    await check('非法引擎 / 不支持的阶段 → 400', async function () {
      const r1 = await api('POST', '/api/model-training/jobs', { engine: 'bogus', modelName: 'm', stage: 'sft', datasetId: datasetId, serverId: serverId });
      assert.strictEqual(r1.status, 400, r1.body);
      assert.ok(r1.body.includes('未知训练引擎'));
      const r2 = await api('POST', '/api/model-training/jobs', { engine: 'unsloth', modelName: 'm', stage: 'dpo', datasetId: datasetId, serverId: serverId });
      assert.strictEqual(r2.status, 400, r2.body);
      assert.ok(r2.body.includes('Unsloth'));
      const r3 = await api('POST', '/api/model-training/jobs', { engine: 'axolotl', modelName: 'm', stage: 'rm', datasetId: datasetId, serverId: serverId });
      assert.strictEqual(r3.status, 400, r3.body);
    });
    await check('未匹配的 API 路径返回 404（不挂起请求）', async function () {
      const r = await api('GET', '/api/model-training/definitely-not-a-route');
      assert.strictEqual(r.status, 404, r.body);
      assert.ok(r.body.includes('not found'));
    });
    await check('前端静态接线：引擎选择 + collectConfig 提交 engine + 提示', async function () {
      const html = fs.readFileSync(path.join(repoRoot, 'tools', 'model-training.html'), 'utf8');
      assert.ok(html.includes('id="cfgEngine"'));
      assert.ok(html.includes('onEngineChange'));
      assert.ok(html.includes('id="cfgEngineHint"'));
      const js = fs.readFileSync(path.join(repoRoot, 'tools', 'js', 'training.js'), 'utf8');
      assert.ok(js.includes("engine: ($('cfgEngine')"));
      assert.ok(js.includes('function onEngineChange'));
      assert.ok(js.includes('Unsloth 引擎仅支持 sft 阶段'));
    });
  } finally {
    child.kill();
    await sleep(300);
    cleanup();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();

function jobs_script(jobId) { return 'jobs/' + jobId + '.unsloth.py'; }
