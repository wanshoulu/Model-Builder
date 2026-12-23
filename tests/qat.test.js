/**
 * QAT 量化感知训练（training/qat_train.py）测试：
 *  1) 模块：buildQatTrainCommand 参数拼装（bits 4/8、group、模型/数据/输出路径、max-steps/warmup）；
 *  2) 真实 server.js（本地模式 + 假 python）：
 *     - 校验：qatBits 非 4/8 / 非文本数据集（multimodal）/ 缺基座模型 → 400「QAT 配置校验失败」；
 *     - 提交 QAT 任务 → trainMode='qat'、yaml 含 QAT 标识、上传 qat/<jobId>.py 与数据文件、
 *       运行完成后 status=completed 且日志含 QAT_DONE 与 adapter_model.safetensors。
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

const tmpRoot = path.join(os.tmpdir(), 'mb-qat-test-' + Date.now() + '-' + Math.floor(Math.random() * 1e6));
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
    for (const f of listDir(dir)) if (!before.has(f)) { try { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); } catch (e) {} }
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
}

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
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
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

(async function main() {
  console.log('=== 1. 模块：buildQatTrainCommand 参数拼装 ===');
  await check('默认参数：int8/group 64、路径与训练超参齐全', () => {
    const c = MT.buildQatTrainCommand({ remoteWorkdir: '/w', pythonBin: 'python3' }, 'job-q1', {
      modelName: 'Qwen/Qwen3-0.6B', qatBits: 8, qatGroupSize: 64, epochs: 2, batchSize: 2, gradAccum: 4,
      cutoffLen: 512, learningRate: 5e-5, loraRank: 16, loraAlpha: 32, loraTarget: 'all', loggingSteps: 5, saveSteps: 50, seed: 7,
    }, { fileName: 'ds-1.json' }, 'qat/job-q1.py');
    assert.strictEqual(c.pyBin, 'python3');
    assert.strictEqual(c.workdir, '/w');
    assert.strictEqual(c.args[0], 'qat/job-q1.py');
    const args = c.args.join(' ');
    assert.ok(/--model Qwen\/Qwen3-0\.6B/.test(args), args);
    assert.ok(/--data data\/ds-1\.json/.test(args), args);
    assert.ok(/--output saves\/job-q1/.test(args), args);
    assert.ok(/--bits 8/.test(args), args);
    assert.ok(/--group-size 64/.test(args), args);
    assert.ok(/--epochs 2/.test(args), args);
    assert.ok(/--batch-size 2/.test(args), args);
    assert.ok(/--grad-accum 4/.test(args), args);
    assert.ok(/--max-len 512/.test(args), args);
    assert.ok(/--lora-rank 16/.test(args), args);
    assert.ok(/--lora-alpha 32/.test(args), args);
    assert.ok(/--seed 7/.test(args), args);
    assert.ok(!/--max-steps/.test(args), '未指定 max-steps 不应出现');
    assert.ok(!/--warmup-steps/.test(args), '未指定 warmup-steps 不应出现');
  });
  await check('int4 + max-steps / warmup-steps 透传，group 下限裁剪到 8', () => {
    const c = MT.buildQatTrainCommand({ remoteWorkdir: '/w', pythonBin: 'python3' }, 'job-q2', {
      modelName: 'm', qatBits: 4, qatGroupSize: 2, qatMaxSteps: 7, qatWarmupSteps: 2, loraTarget: 'q_proj,v_proj',
      loggingSteps: 2, saveSteps: 0, seed: 0,
    }, { fileName: 'ds-2.json' });
    const args = c.args.join(' ');
    assert.ok(/--bits 4/.test(args), args);
    assert.ok(/--group-size 8/.test(args), args);
    assert.ok(/--max-steps 7/.test(args), args);
    assert.ok(/--warmup-steps 2/.test(args), args);
    assert.ok(/--logging-steps 2/.test(args), args);
    assert.ok(/--save-steps 0/.test(args), args);
    assert.ok(/--seed 0/.test(args), args);
    assert.strictEqual(c.args[0], 'qat/job-q2.py');
  });

  console.log('=== 2. 真实服务：QAT 校验与任务生命周期 ===');
  const port = 4800 + Math.floor(Math.random() * 200);
  const TOKEN = 'qat-test-token-1234567890';
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'qadmin', MT_PASSWORD: 'q-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(100);
  }
  if (!up) { child.kill(); cleanup(); throw new Error('server did not start'); }
  const H = { 'X-Auth-Token': TOKEN };
  const api = (method, p, body) => request(port, method, p, { headers: H, body });
  const jobOf = r => JSON.parse(r.body).job;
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
      await sleep(300);
    }
    return last;
  }
  let serverId = '', sftDsId = '', mmDsId = '';
  try {
    fs.mkdirSync(path.join(tmpRoot, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'run'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'jobs'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'saves'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'data'), { recursive: true });
    await check('准备本地服务器（假 python）与 sft / multimodal 数据集', async () => {
      const fakePy = writeFakeCli('fake-qat-py.sh',
        'echo "QAT start | bits=$FAKE_BITS group=64 device=cuda dtype=torch.bfloat16"\n' +
        'echo "data samples=1 usable=1 skipped=0 max_len=64"\n' +
        'echo "fake-quant linear layers replaced: 10"\n' +
        'echo "{\'loss\': \'2.0000\', \'epoch\': \'0.50\'}"\n' +
        'echo "50%| 1/2 [0.1s] loss=2.0000"\n' +
        'echo "QAT_DONE {\\"method\\": \\"qat\\", \\"bits\\": 8}"\n' +
        'echo "adapter_model.safetensors"\n' +
        'exit 0');
      const rs = await api('POST', '/api/model-training/servers', { local: true, name: 'qat-local-test', remoteWorkdir: tmpWorkdir, cliPath: fakePy, pythonBin: fakePy });
      assert.strictEqual(rs.status, 200, rs.body);
      serverId = JSON.parse(rs.body).server.id;
      const rd = await api('POST', '/api/model-training/datasets', {
        name: 'qat_test_sft', kind: 'sft', formatting: 'alpaca',
        samples: [{ instruction: '如何查询账单？', input: '', output: '打开手机银行查看。' }],
      });
      assert.strictEqual(rd.status, 200, rd.body);
      sftDsId = JSON.parse(rd.body).dataset.id;
      const rm = await api('POST', '/api/model-training/datasets', {
        name: 'qat_test_mm', kind: 'multimodal',
        samples: [{ messages: [{ role: 'user', content: '图里是什么？' }, { role: 'assistant', content: '一只猫。' }], images: ['a.jpg'] }],
      });
      assert.strictEqual(rm.status, 200, rm.body);
      mmDsId = JSON.parse(rm.body).dataset.id;
    });

    await check('qatBits=3 → 400 QAT 配置校验失败', async () => {
      const r = await api('POST', '/api/model-training/jobs', {
        serverId, datasetId: sftDsId, modelName: 'm', template: 'qwen', stage: 'sft', trainMethod: 'qat', qatBits: 3,
      });
      assert.strictEqual(r.status, 400, r.body);
      assert.ok(/QAT 配置校验失败/.test(r.body), r.body);
      assert.ok(/qatBits/.test(r.body), r.body);
    });
    await check('multimodal 数据集 → 400（QAT 仅支持 sft/pretrain）', async () => {
      const r = await api('POST', '/api/model-training/jobs', {
        serverId, datasetId: mmDsId, modelName: 'm', template: 'qwen', stage: 'sft', trainMethod: 'qat', qatBits: 8,
      });
      assert.strictEqual(r.status, 400, r.body);
      assert.ok(/QAT 需要 sft 或 pretrain/.test(r.body), r.body);
    });
    await check('缺基座模型 → 400', async () => {
      const r = await api('POST', '/api/model-training/jobs', {
        serverId, datasetId: sftDsId, template: 'qwen', stage: 'sft', trainMethod: 'qat', qatBits: 8,
      });
      assert.strictEqual(r.status, 400, r.body);
      assert.ok(/基座模型未选择/.test(r.body), r.body);
    });

    let jobId = '';
    await check('提交 QAT 任务：trainMode=qat、yaml 含 QAT 标识、上传脚本与数据', async () => {
      const r = await api('POST', '/api/model-training/jobs', {
        serverId, datasetId: sftDsId, modelName: 'D:/models/Qwen3-0.6B', template: 'qwen3_nothink', stage: 'sft',
        trainMethod: 'qat', qatBits: 8, qatGroupSize: 64, epochs: 1, batchSize: 1, gradAccum: 2, cutoffLen: 256,
        learningRate: 5e-5, loraRank: 8, loraAlpha: 16, name: 'qat-e2e',
      });
      assert.strictEqual(r.status, 200, r.body);
      const job = jobOf(r);
      jobId = job.id;
      assert.strictEqual(job.trainMode, 'qat');
      assert.strictEqual(job.status, 'running');
      assert.ok(/QAT 量化感知训练/.test(job.yaml), job.yaml);
      assert.ok(/--bits' '8'/.test(job.yaml), job.yaml);
      assert.ok(/D:\/models\/Qwen3-0\.6B/.test(job.yaml), job.yaml);
      const scriptFile = path.join(tmpRoot, 'qat', jobId + '.py');
      assert.ok(fs.existsSync(scriptFile), '应上传 qat/<jobId>.py 到工作目录');
      assert.ok(/FakeQuantSTE/.test(fs.readFileSync(scriptFile, 'utf8')), '上传的应是 training/qat_train.py');
      assert.ok(fs.existsSync(path.join(tmpRoot, 'data', sftDsId + '.json')), '应上传数据集文件到 data/');
    });
    await check('QAT 任务运行完成：status=completed、日志含 QAT_DONE / adapter_model.safetensors', async () => {
      const done = await waitJob(jobId, j => j.status === 'completed' || j.status === 'failed', 20000);
      assert.ok(done, '应能取到任务状态');
      assert.strictEqual(done.status, 'completed', JSON.stringify(done).slice(0, 500));
      assert.ok(/QAT_DONE/.test(done.logTail || ''), done.logTail);
      assert.ok(/adapter_model\.safetensors/.test(done.logTail || ''), done.logTail);
      assert.strictEqual(done.trainMode, 'qat');
    });
    await check('清理任务', async () => {
      const r = await api('POST', '/api/model-training/jobs/' + jobId + '/delete', {});
      assert.strictEqual(r.status, 200, r.body);
    });
  } finally {
    child.kill();
    cleanup();
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); child && child.kill && child.kill(); cleanup(); process.exit(1); });
