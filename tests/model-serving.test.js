/**
 * 推理服务回归测试：参数校验、启动命令生成、状态对账、启停、对话代理、日志、删除。
 * 全部远端副作用通过 fake io / fetchImpl 注入，不依赖 SSH 与真实 GPU。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const MS = require('../routes/model-serving');

const dir = path.join(__dirname, '..', 'data', 'model-training', '__test_model_serving');
fs.mkdirSync(dir, { recursive: true });
const servicesFile = path.join(dir, 'services.json');

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function cleanup() {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}

function resetFile() {
  try { fs.unlinkSync(servicesFile); } catch (e) {}
}

function makeIo(opts) {
  opts = opts || {};
  const calls = { exec: [], write: [], start: [], stop: [] };
  const io = {
    workdir: '/home/u/train',
    wq: function (p) { return "'" + String(p).replace(/'/g, "'\\''") + "'"; },
    shq: function (s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; },
    exec: async function (cmd, timeout) {
      calls.exec.push({ cmd: cmd, timeout: timeout });
      if (opts.execFn) return opts.execFn(cmd);
      return { code: 0, stdout: '', stderr: '' };
    },
    write: async function (p, c) { calls.write.push({ path: p, content: c }); },
    startDetached: async function (runId, cmdLine) {
      calls.start.push({ runId: runId, cmdLine: cmdLine });
      if (opts.startFail) throw new Error('start failed');
    },
    stopDetached: async function (runId) {
      calls.stop.push(runId);
      if (opts.stopFail) throw new Error('stop failed');
    },
  };
  return { io: io, calls: calls };
}

function fakeModel(over) {
  return Object.assign({
    id: 'mdl-abc123', jobId: 'job-abc123', name: 'Qwen 7B', serverId: 'srv-1', serverLabel: 'ubuntu@10.0.0.1',
    status: 'completed', exportDir: 'exports/job-abc123',
  }, over || {});
}

function fakeService(over) {
  return Object.assign({
    id: 'svc-abc123', name: 'Qwen 推理', engine: 'vllm', serverId: 'srv-1', serverLabel: 'ubuntu@10.0.0.1',
    port: 8000, modelId: 'mdl-abc123', modelPath: 'exports/job-abc123', servedModelName: 'mb-abc123',
    config: {}, status: 'starting', createdAt: 1700000000000, startedAt: null,
  }, over || {});
}

(async function () {
  console.log('=== 1. 服务 id 与参数校验 ===');
  await check('safe id 校验：合法通过，穿越/空值/斜杠拒绝', async function () {
    assert.strictEqual(MS.isSafeServiceId('svc-abc123'), true);
    assert.strictEqual(MS.isSafeServiceId('..'), false);
    assert.strictEqual(MS.isSafeServiceId('../etc'), false);
    assert.strictEqual(MS.isSafeServiceId('a/b'), false);
    assert.strictEqual(MS.isSafeServiceId(''), false);
    assert.strictEqual(MS.isSafeServiceId(null), false);
    assert.strictEqual(MS.isSafeServiceId('a'.repeat(129)), false);
  });
  await check('engine 非法 / 端口越界 / 缺 serverId / 缺模型 均报错', async function () {
    assert.ok(MS.validateServiceInput({ engine: 'tgi' }).error);
    assert.ok(MS.validateServiceInput({ engine: 'vllm', serverId: 'srv-1', modelPath: 'x', port: 70000 }).error);
    assert.ok(MS.validateServiceInput({ engine: 'vllm', serverId: 'srv-1', modelPath: 'x', port: 0 }).error);
    assert.ok(MS.validateServiceInput({ engine: 'vllm', modelPath: 'x' }).error);
    assert.ok(MS.validateServiceInput({ engine: 'vllm', serverId: 'srv-1' }).error);
  });
  await check('extraArgs 含非法字符拒绝，合法参数按空格切分', async function () {
    assert.ok(MS.validateServiceInput({ engine: 'vllm', serverId: 'srv-1', modelPath: 'x', extraArgs: '--foo; rm -rf /' }).error);
    const v = MS.validateServiceInput({ engine: 'vllm', serverId: 'srv-1', modelPath: 'exports/job-1', extraArgs: '--max-num-seqs 32 --enforce-eager' });
    assert.strictEqual(v.error, undefined);
    assert.deepStrictEqual(v.value.config.extraArgs, ['--max-num-seqs', '32', '--enforce-eager']);
    assert.strictEqual(v.value.port, 8000);
  });
  await check('external 校验 apiBase，必须 http(s) 开头', async function () {
    assert.ok(MS.validateServiceInput({ engine: 'external', apiBase: 'ftp://x' }).error);
    assert.ok(MS.validateServiceInput({ engine: 'external', apiBase: 'http://api.example.com; rm -rf /' }).error);
    const v = MS.validateServiceInput({ engine: 'external', apiBase: 'https://api.example.com/v1/', name: '外部', apiKey: 'k' });
    assert.strictEqual(v.error, undefined);
    assert.strictEqual(v.value.apiBase, 'https://api.example.com/v1');
    assert.strictEqual(v.value.apiKey, 'k');
  });

  console.log('\n=== 2. 启动命令生成 ===');
  await check('vLLM 命令含 serve/路径/端口/参数且路径被转义', async function () {
    const { io } = makeIo();
    const cmd = MS.buildServeCommand(fakeService({
      modelPath: "exports/my model's dir", port: 8123,
      config: { gpuMemoryUtilization: 0.85, tensorParallelSize: 2, maxModelLen: 4096, trustRemoteCode: true, extraArgs: ['--enforce-eager'] },
    }), io);
    assert.ok(cmd.startsWith('vllm serve '));
    assert.ok(cmd.includes("exports/my model'\\''s dir"));
    assert.ok(cmd.includes("--served-model-name 'mb-abc123'"));
    assert.ok(cmd.includes('--host 0.0.0.0 --port 8123'));
    assert.ok(cmd.includes('--gpu-memory-utilization 0.85'));
    assert.ok(cmd.includes('--tensor-parallel-size 2'));
    assert.ok(cmd.includes('--max-model-len 4096'));
    assert.ok(cmd.includes('--trust-remote-code'));
    assert.ok(cmd.includes('--enforce-eager'));
  });
  await check('llama.cpp 命令含 -m/--alias/--ctx-size/-ngl', async function () {
    const { io } = makeIo();
    const cmd = MS.buildServeCommand(fakeService({
      engine: 'llamacpp', modelPath: 'models/qwen.gguf', port: 8080, servedModelName: 'qwen-gguf',
      config: { ctxSize: 8192, gpuLayers: 35, extraArgs: [] },
    }), io);
    assert.ok(cmd.startsWith('llama-server '));
    assert.ok(cmd.includes("-m 'models/qwen.gguf'"));
    assert.ok(cmd.includes("--alias 'qwen-gguf'"));
    assert.ok(cmd.includes('--ctx-size 8192'));
    assert.ok(cmd.includes('-ngl 35'));
  });
  await check('external 无启动命令；默认 servedName 含 mb- 前缀', async function () {
    const { io } = makeIo();
    assert.strictEqual(MS.buildServeCommand(fakeService({ engine: 'external' }), io), '');
    assert.strictEqual(MS.defaultServedName({ id: 'svc-abc123def' }), 'mb-abc123de');
    assert.strictEqual(MS.defaultServedName({ id: 'svc-abc123', servedModelName: 'custom' }), 'custom');
  });

  console.log('\n=== 3. 状态探测解析 ===');
  await check('parseProbe 解析 PID_ALIVE/健康码/退出码/tail', async function () {
    const out = 'PID_ALIVE\nEXITCODE="137"\nHEALTH=503\n__TAIL_BEGIN__\nline1\nline2\n__TAIL_END__\n';
    const p = MS.parseProbe(out);
    assert.strictEqual(p.pidAlive, true);
    assert.strictEqual(p.exitCode, 137);
    assert.strictEqual(p.health, 503);
    assert.strictEqual(p.tail, 'line1\nline2');
  });
  await check('statusProbeCommand 含 pid 检查、健康探测、日志尾标记', async function () {
    const { io } = makeIo();
    const cmd = MS.statusProbeCommand(fakeService({ id: 'svc-abc123', port: 8000 }), io);
    assert.ok(cmd.includes('run/svc-abc123.pid'));
    assert.ok(cmd.includes('logs/svc-abc123.exit'));
    assert.ok(cmd.includes('HEALTH=%{http_code}'));
    assert.ok(cmd.includes('http://127.0.0.1:8000/v1/models'));
    assert.ok(cmd.includes('__TAIL_BEGIN__'));
    assert.ok(cmd.includes('tail -n 20 logs/svc-abc123.log'));
  });

  console.log('\n=== 4. 创建服务 ===');
  resetFile();
  await check('vLLM 服务：模型 completed → 写注册表并 startDetached', async function () {
    const { io, calls } = makeIo();
    const svc = await MS.createService({
      input: { engine: 'vllm', name: 'Qwen 推理', serverId: 'srv-1', modelId: 'mdl-abc123', port: 8123 },
      servicesFile: servicesFile, models: [fakeModel()], io: io, serverLabel: 'ubuntu@10.0.0.1',
    });
    assert.strictEqual(svc.status, 'starting');
    assert.strictEqual(svc.modelPath, 'exports/job-abc123');
    assert.strictEqual(svc.serverId, 'srv-1');
    assert.strictEqual(svc.serverLabel, 'ubuntu@10.0.0.1');
    assert.ok(svc.id.startsWith('svc-'));
    assert.strictEqual(calls.start.length, 1);
    assert.strictEqual(calls.start[0].runId, svc.id);
    assert.ok(calls.start[0].cmdLine.startsWith('vllm serve'));
    const saved = MS.getService(servicesFile, svc.id);
    assert.strictEqual(saved.name, 'Qwen 推理');
    assert.strictEqual(MS.listServices(servicesFile).length, 1);
  });
  await check('模型未完成 / 不存在 / serverId 冲突 拒绝创建', async function () {
    const { io } = makeIo();
    await assert.rejects(
      MS.createService({ input: { engine: 'vllm', serverId: 'srv-1', modelId: 'mdl-x' }, servicesFile: servicesFile, models: [fakeModel({ id: 'mdl-x', status: 'exporting' })], io: io }),
      /仅已导出完成的模型/);
    await assert.rejects(
      MS.createService({ input: { engine: 'vllm', serverId: 'srv-1', modelId: 'mdl-missing' }, servicesFile: servicesFile, models: [fakeModel()], io: io }),
      /模型不存在/);
    await assert.rejects(
      MS.createService({ input: { engine: 'vllm', serverId: 'srv-2', modelId: 'mdl-abc123' }, servicesFile: servicesFile, models: [fakeModel()], io: io }),
      /必须运行在模型所在的训练服务器上/);
  });
  await check('startDetached 失败 → 记录 failed 并抛 500', async function () {
    const { io } = makeIo({ startFail: true });
    await assert.rejects(
      MS.createService({ input: { engine: 'llamacpp', serverId: 'srv-1', modelPath: 'models/a.gguf' }, servicesFile: servicesFile, io: io }),
      /服务启动失败/);
    const failedRec = MS.listServices(servicesFile).find(function (s) { return s.status === 'failed'; });
    assert.ok(failedRec);
    assert.ok(/start failed/.test(failedRec.error));
  });
  resetFile();
  await check('external：探测成功 → running；失败 → failed', async function () {
    const okFetch = async function () { return { status: 200 }; };
    const svc = await MS.createService({
      input: { engine: 'external', name: '外部A', apiBase: 'https://api.example.com/v1', apiKey: 'secret', port: 0 },
      servicesFile: servicesFile, fetchImpl: okFetch,
    });
    assert.strictEqual(svc.status, 'running');
    assert.strictEqual(svc.health, 200);
    assert.ok(svc.startedAt);
    const badFetch = async function () { throw new Error('connect ETIMEDOUT'); };
    const svc2 = await MS.createService({
      input: { engine: 'external', name: '外部B', apiBase: 'https://api2.example.com/v1' },
      servicesFile: servicesFile, fetchImpl: badFetch,
    });
    assert.strictEqual(svc2.status, 'failed');
    assert.ok(/无法连接外部端点/.test(svc2.error));
  });
  await check('sanitizeService 隐藏 apiKey 并给出 hasApiKey', async function () {
    const list = MS.listServices(servicesFile);
    const ext = list.find(function (s) { return s.engine === 'external' && s.status === 'running'; });
    const sanitized = MS.sanitizeService(ext);
    assert.strictEqual(sanitized.apiKey, undefined);
    assert.strictEqual(sanitized.hasApiKey, true);
  });

  console.log('\n=== 5. 状态对账 ===');
  resetFile();
  await check('健康探测 200 → running 并记录 startedAt', async function () {
    const svc = fakeService({ createdAt: Date.now() });
    MS.saveService(servicesFile, svc);
    const { io } = makeIo({ execFn: async function () { return { code: 0, stdout: 'PID_ALIVE\nHEALTH=200\n__TAIL_BEGIN__\nUvicorn running\n__TAIL_END__', stderr: '' }; } });
    const next = await MS.refreshService({ service: svc, io: io, servicesFile: servicesFile });
    assert.strictEqual(next.status, 'running');
    assert.strictEqual(next.health, 200);
    assert.strictEqual(next.lastTail, 'Uvicorn running');
    assert.ok(next.startedAt);
    assert.strictEqual(MS.getService(servicesFile, svc.id).status, 'running');
  });
  await check('pid 存活但健康探测未就绪 → 保持 starting', async function () {
    const svc = fakeService({ id: 'svc-hold1', createdAt: Date.now(), status: 'starting' });
    MS.saveService(servicesFile, svc);
    const { io } = makeIo({ execFn: async function () { return { code: 0, stdout: 'PID_ALIVE\nHEALTH=000\n__TAIL_BEGIN__\nloading weights\n__TAIL_END__', stderr: '' }; } });
    const next = await MS.refreshService({ service: svc, io: io, servicesFile: servicesFile });
    assert.strictEqual(next.status, 'starting');
    assert.strictEqual(next.health, 0);
  });
  await check('退出码非 0 → failed 且错误带退出码与日志末行', async function () {
    const svc = fakeService({ id: 'svc-fail1' });
    MS.saveService(servicesFile, svc);
    const { io } = makeIo({ execFn: async function () { return { code: 0, stdout: 'PID_DEAD\nEXITCODE="1"\nHEALTH=000\n__TAIL_BEGIN__\nValueError: CUDA out of memory\n__TAIL_END__', stderr: '' }; } });
    const next = await MS.refreshService({ service: svc, io: io, servicesFile: servicesFile });
    assert.strictEqual(next.status, 'failed');
    assert.ok(next.error.includes('退出码 1'));
    assert.ok(next.error.includes('CUDA out of memory'));
  });
  await check('退出码 0 → stopped', async function () {
    const svc = fakeService({ id: 'svc-stop1' });
    MS.saveService(servicesFile, svc);
    const { io } = makeIo({ execFn: async function () { return { code: 0, stdout: 'PID_DEAD\nEXITCODE="0"\nHEALTH=000\n__TAIL_BEGIN__\nshutdown\n__TAIL_END__', stderr: '' }; } });
    const next = await MS.refreshService({ service: svc, io: io, servicesFile: servicesFile });
    assert.strictEqual(next.status, 'stopped');
    assert.ok(next.stoppedAt);
  });
  await check('无 pid 记录且超过 15s → failed；未超过 → 保持 starting', async function () {
    const { io } = makeIo({ execFn: async function () { return { code: 0, stdout: 'PID_DEAD\nHEALTH=000\n__TAIL_BEGIN__\n__TAIL_END__', stderr: '' }; } });
    const old = fakeService({ id: 'svc-old1', createdAt: 1700000000000, status: 'starting' });
    MS.saveService(servicesFile, old);
    // pidDead 分支：无退出码 → failed
    const nextOld = await MS.refreshService({ service: old, io: io, servicesFile: servicesFile });
    assert.strictEqual(nextOld.status, 'failed');
    assert.ok(/未写出退出码/.test(nextOld.error));
    const fresh = fakeService({ id: 'svc-new1', createdAt: Date.now(), status: 'starting' });
    MS.saveService(servicesFile, fresh);
    const noPidProbe = makeIo({ execFn: async function () { return { code: 0, stdout: 'PID_DEAD\nHEALTH=000\n__TAIL_BEGIN__\n__TAIL_END__', stderr: '' }; } });
    // 直接构造无 pid 记录输出
    const noPidIo = makeIo({ execFn: async function () { return { code: 0, stdout: 'HEALTH=000\n__TAIL_BEGIN__\n__TAIL_END__', stderr: '' }; } });
    const nextFresh = await MS.refreshService({ service: fresh, io: noPidIo.io, servicesFile: servicesFile });
    assert.strictEqual(nextFresh.status, 'starting');
  });
  await check('外部端点：starting 探测失败 → failed；failed 探测成功 → running', async function () {
    const bad = async function () { throw new Error('ECONNREFUSED'); };
    const good = async function () { return { status: 200 }; };
    const svc = fakeService({ id: 'svc-ext1', engine: 'external', apiBase: 'https://api.example.com/v1', status: 'starting' });
    MS.saveService(servicesFile, svc);
    const failedNext = await MS.refreshService({ service: svc, io: null, servicesFile: servicesFile, fetchImpl: bad });
    assert.strictEqual(failedNext.status, 'failed');
    const runningNext = await MS.refreshService({ service: failedNext, io: null, servicesFile: servicesFile, fetchImpl: good });
    assert.strictEqual(runningNext.status, 'running');
    assert.strictEqual(runningNext.health, 200);
  });

  console.log('\n=== 6. 停止 / 重启 / 删除 ===');
  await check('stopService 调用 stopDetached 并落 stopped', async function () {
    const { io, calls } = makeIo();
    const svc = fakeService({ id: 'svc-run1', status: 'running' });
    MS.saveService(servicesFile, svc);
    const next = await MS.stopService({ service: svc, io: io, servicesFile: servicesFile });
    assert.strictEqual(next.status, 'stopped');
    assert.deepStrictEqual(calls.stop, ['svc-run1']);
    assert.strictEqual(MS.getService(servicesFile, 'svc-run1').status, 'stopped');
  });
  await check('restartService：运行中 → 409；已停止 → 重新 startDetached 并置 starting', async function () {
    resetFile();
    const { io, calls } = makeIo();
    const running = fakeService({ id: 'svc-r2', status: 'running' });
    await assert.rejects(MS.restartService({ service: running, io: io, servicesFile: servicesFile }), /请先停止/);
    const stopped = fakeService({ id: 'svc-s2', status: 'stopped', error: 'old err' });
    MS.saveService(servicesFile, stopped);
    const next = await MS.restartService({ service: stopped, io: io, servicesFile: servicesFile });
    assert.strictEqual(next.status, 'starting');
    assert.strictEqual(next.error, null);
    assert.strictEqual(calls.start.length, 1);
    assert.strictEqual(calls.start[0].runId, 'svc-s2');
  });
  await check('deleteService：运行中先停止、清理远端文件并移除记录', async function () {
    const { io, calls } = makeIo();
    const svc = fakeService({ id: 'svc-del1', status: 'running' });
    MS.saveService(servicesFile, svc);
    const out = await MS.deleteService({ service: svc, io: io, servicesFile: servicesFile });
    assert.strictEqual(out.ok, true);
    assert.deepStrictEqual(calls.stop, ['svc-del1']);
    assert.ok(calls.exec.length >= 1);
    assert.ok(calls.exec[0].cmd.includes('rm -f logs/svc-del1.log'));
    assert.strictEqual(MS.getService(servicesFile, 'svc-del1'), null);
  });

  console.log('\n=== 7. 对话代理 ===');
  await check('buildChatPayload 默认值与边界', async function () {
    const svc = fakeService({ servedModelName: 'mb-abc123' });
    const p = MS.buildChatPayload(svc, 'hello', {});
    assert.strictEqual(p.model, 'mb-abc123');
    assert.strictEqual(p.messages[0].content, 'hello');
    assert.strictEqual(p.max_tokens, 512);
    assert.strictEqual(p.temperature, 0.7);
    assert.strictEqual(p.stream, false);
    const p2 = MS.buildChatPayload(svc, 'x', { maxTokens: 999999, temperature: 5 });
    assert.strictEqual(p2.max_tokens, 8192);
    assert.strictEqual(p2.temperature, 0.7);
    const p3 = MS.buildChatPayload(svc, 'x', { maxTokens: 64, temperature: 0.2, model: 'custom' });
    assert.strictEqual(p3.max_tokens, 64);
    assert.strictEqual(p3.temperature, 0.2);
    assert.strictEqual(p3.model, 'custom');
  });
  await check('extractContent：正常/error/非 JSON/缺字段', async function () {
    assert.strictEqual(MS.extractContent(JSON.stringify({ choices: [{ message: { content: 'hi' } }] })), 'hi');
    assert.strictEqual(MS.extractContent(JSON.stringify({ choices: [{ text: 'legacy' }] })), 'legacy');
    assert.throws(function () { MS.extractContent(JSON.stringify({ error: { message: 'bad key' } })); }, /bad key/);
    assert.throws(function () { MS.extractContent('<html>502</html>'); }, /非 JSON/);
    assert.throws(function () { MS.extractContent(JSON.stringify({ choices: [] })); }, /缺少 choices/);
  });
  await check('chatWithService 本地：写 payload、curl 调用 127.0.0.1:端口、返回 content', async function () {
    const { io, calls } = makeIo({ execFn: async function () { return { code: 0, stdout: JSON.stringify({ choices: [{ message: { content: '你好，我是模型' } }] }), stderr: '' }; } });
    const svc = fakeService({ id: 'svc-chat1', status: 'running', port: 8123 });
    const out = await MS.chatWithService({ service: svc, io: io, servicesFile: servicesFile, prompt: '你好' });
    assert.strictEqual(out.output, '你好，我是模型');
    assert.strictEqual(calls.write.length, 1);
    assert.strictEqual(calls.write[0].path, 'jobs/svc-chat1.chat.json');
    const payload = JSON.parse(calls.write[0].content);
    assert.strictEqual(payload.messages[0].content, '你好');
    assert.ok(calls.exec[0].cmd.includes("http://127.0.0.1:8123/v1/chat/completions"));
    assert.ok(calls.exec[0].cmd.includes('--data-binary @jobs/svc-chat1.chat.json'));
    assert.ok(calls.exec[0].cmd.includes('rm -f jobs/svc-chat1.chat.json'));
  });
  await check('chatWithService 外部：fetch POST /chat/completions 带 Bearer，返回 content', async function () {
    let captured = null;
    const fakeFetch = async function (url, opts) {
      captured = { url: url, opts: opts };
      return { status: 200, text: async function () { return JSON.stringify({ choices: [{ message: { content: 'external ok' } }] }); } };
    };
    const svc = fakeService({ id: 'svc-extchat', engine: 'external', apiBase: 'https://api.example.com/v1/', apiKey: 'sk-test', status: 'running' });
    const out = await MS.chatWithService({ service: svc, io: null, servicesFile: servicesFile, prompt: 'ping', fetchImpl: fakeFetch });
    assert.strictEqual(out.output, 'external ok');
    assert.strictEqual(captured.url, 'https://api.example.com/v1/chat/completions');
    assert.strictEqual(captured.opts.headers.Authorization, 'Bearer sk-test');
    assert.strictEqual(JSON.parse(captured.opts.body).messages[0].content, 'ping');
  });
  await check('chatWithService：未运行服务 400；空 prompt 400', async function () {
    const { io } = makeIo();
    const stopped = fakeService({ id: 'svc-s', status: 'stopped' });
    await assert.rejects(MS.chatWithService({ service: stopped, io: io, servicesFile: servicesFile, prompt: 'hi' }), /服务未运行/);
    const running = fakeService({ id: 'svc-r', status: 'running' });
    await assert.rejects(MS.chatWithService({ service: running, io: io, servicesFile: servicesFile, prompt: '   ' }), /prompt 不能为空/);
  });

  console.log('\n=== 8. 日志 ===');
  await check('本地服务日志：解析 wc -l 与 tail 内容', async function () {
    const { io, calls } = makeIo({ execFn: async function () { return { code: 0, stdout: '12\nline-a\nline-b\n', stderr: '' }; } });
    const svc = fakeService({ id: 'svc-log1' });
    const out = await MS.readServiceLog({ service: svc, io: io, lines: 100 });
    assert.strictEqual(out.totalLines, 12);
    assert.strictEqual(out.log, 'line-a\nline-b\n');
    assert.ok(calls.exec[0].cmd.includes('wc -l < "$L"'));
    assert.ok(calls.exec[0].cmd.includes('tail -n 100 "$L"'));
  });
  await check('external 日志返回说明而不调用远端', async function () {
    const { io, calls } = makeIo();
    const svc = fakeService({ id: 'svc-extlog', engine: 'external' });
    const out = await MS.readServiceLog({ service: svc, io: io });
    assert.strictEqual(out.totalLines, 0);
    assert.ok(/外部端点无本地日志/.test(out.note));
    assert.strictEqual(calls.exec.length, 0);
  });

  console.log('\n=== 9. 端点令牌 / 端口与显存冲突 / GPU 指标 ===');
  await check('newServiceRecord：本地引擎自动生成 48 位令牌，external 保留输入 Key', async function () {
    const vllm = MS.newServiceRecord({ name: 'a', engine: 'vllm', serverId: 'srv-1', port: 8000 }, {});
    assert.strictEqual(/^[0-9a-f]{48}$/.test(vllm.apiKey), true);
    const ext = MS.newServiceRecord({ name: 'b', engine: 'external', apiBase: 'http://x', apiKey: 'sk-1' }, {});
    assert.strictEqual(ext.apiKey, 'sk-1');
    const extNoKey = MS.newServiceRecord({ name: 'c', engine: 'external', apiBase: 'http://x' }, {});
    assert.strictEqual(extNoKey.apiKey, '');
  });
  await check('buildServeCommand / healthProbeCommand 在带 apiKey 时加 --api-key 与 Bearer 头', async function () {
    const { io } = makeIo();
    const svc = fakeService({ apiKey: 'tok123', port: 8123 });
    const cmd = MS.buildServeCommand(svc, io);
    assert.ok(cmd.includes("--api-key 'tok123'"));
    const llama = MS.buildServeCommand(fakeService({ engine: 'llamacpp', apiKey: 'tok123' }), io);
    assert.ok(llama.includes("--api-key 'tok123'"));
    const probe = MS.statusProbeCommand(svc, io);
    assert.ok(probe.includes("Authorization: Bearer tok123"));
    assert.ok(probe.includes('http://127.0.0.1:8123/v1/models'));
    const noKey = MS.statusProbeCommand(fakeService({ port: 8123 }), io);
    assert.ok(!noKey.includes('Authorization'));
  });
  await check('chatWithService 本地带令牌时 curl 带 Authorization 头', async function () {
    const { io, calls } = makeIo({ execFn: async function () { return { code: 0, stdout: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), stderr: '' }; } });
    const svc = fakeService({ id: 'svc-chat2', status: 'running', port: 8123, apiKey: 'tok-abc' });
    await MS.chatWithService({ service: svc, io: io, servicesFile: servicesFile, prompt: 'hi' });
    assert.ok(calls.exec[0].cmd.includes('Authorization: Bearer tok-abc'));
  });
  await check('parseGpuLines / parseProbe 解析 nvidia-smi CSV（跳过 N/A）', async function () {
    const gpus = MS.parseGpuLines('0, 37, 3200, 6144, 52, 45.5\n1, [N/A], 100, 200, [N/A], [N/A]\nbad\n');
    assert.strictEqual(gpus.length, 2);
    assert.strictEqual(gpus[0].utilizationPct, 37);
    assert.strictEqual(gpus[0].memoryUsedMiB, 3200);
    assert.strictEqual(gpus[0].powerW, 45.5);
    assert.strictEqual(gpus[1].utilizationPct, null);
    const p = MS.parseProbe('PID_ALIVE\nHEALTH=200\n__TAIL_BEGIN__\nx\n__TAIL_END__\n__GPU_BEGIN__\n0, 10, 100, 6144, 40, 20\n__GPU_END__\n');
    assert.strictEqual(p.gpus.length, 1);
    assert.strictEqual(p.gpus[0].memoryTotalMiB, 6144);
    assert.strictEqual(MS.parseProbe('PID_DEAD').gpus.length, 0);
  });
  await check('refreshService 把 GPU 指标写入服务记录', async function () {
    resetFile();
    const { io } = makeIo({ execFn: async function () {
      return { code: 0, stdout: 'PID_ALIVE\nHEALTH=200\n__TAIL_BEGIN__\nok\n__TAIL_END__\n__GPU_BEGIN__\n0, 25, 2048, 6144, 45, 30\n__GPU_END__\n', stderr: '' };
    } });
    const rec = MS.newServiceRecord({ name: 'gpu', engine: 'vllm', serverId: 'srv-1', port: 8000 }, {});
    rec.status = 'starting';
    MS.saveService(servicesFile, rec);
    const next = await MS.refreshService({ service: rec, io: io, servicesFile: servicesFile });
    assert.strictEqual(next.status, 'running');
    assert.strictEqual(next.gpus.length, 1);
    assert.strictEqual(next.gpus[0].utilizationPct, 25);
    assert.ok(next.gpuAt > 0);
  });
  await check('checkServiceConflicts：同服务器同端口冲突、不同端口通过、已停止不计', async function () {
    resetFile();
    const a = MS.newServiceRecord({ name: 'A', engine: 'vllm', serverId: 'srv-1', port: 8000, config: { gpuMemoryUtilization: 0.6 } }, {});
    a.status = 'running';
    MS.saveService(servicesFile, a);
    const b = MS.newServiceRecord({ name: 'B', engine: 'llamacpp', serverId: 'srv-1', port: 8000 }, {});
    assert.ok(/端口 8000 已被服务/.test(MS.checkServiceConflicts(servicesFile, b, b.id)));
    const c = MS.newServiceRecord({ name: 'C', engine: 'llamacpp', serverId: 'srv-1', port: 8001 }, {});
    assert.strictEqual(MS.checkServiceConflicts(servicesFile, c, c.id), null);
    const d = MS.newServiceRecord({ name: 'D', engine: 'llamacpp', serverId: 'srv-2', port: 8000 }, {});
    assert.strictEqual(MS.checkServiceConflicts(servicesFile, d, d.id), null);
    assert.strictEqual(MS.checkServiceConflicts(servicesFile, b, a.id), null);
  });
  await check('checkServiceConflicts：vLLM 显存占比之和超 1 拒绝，停止态不计入', async function () {
    resetFile();
    const a = MS.newServiceRecord({ name: 'A', engine: 'vllm', serverId: 'srv-1', port: 8000, config: { gpuMemoryUtilization: 0.6 } }, {});
    a.status = 'running';
    MS.saveService(servicesFile, a);
    const b = MS.newServiceRecord({ name: 'B', engine: 'vllm', serverId: 'srv-1', port: 8001, config: { gpuMemoryUtilization: 0.5 } }, {});
    assert.ok(/显存配额超限/.test(MS.checkServiceConflicts(servicesFile, b, b.id)));
    const c = MS.newServiceRecord({ name: 'C', engine: 'vllm', serverId: 'srv-1', port: 8002, config: { gpuMemoryUtilization: 0.4 } }, {});
    assert.strictEqual(MS.checkServiceConflicts(servicesFile, c, c.id), null);
    a.status = 'stopped';
    MS.saveService(servicesFile, a);
    assert.strictEqual(MS.checkServiceConflicts(servicesFile, b, b.id), null);
  });
  await check('createService / restartService 在冲突时抛 409 且不启动进程', async function () {
    resetFile();
    const { io, calls } = makeIo();
    const a = MS.newServiceRecord({ name: 'A', engine: 'vllm', serverId: 'srv-1', port: 8123 }, {});
    a.status = 'running';
    MS.saveService(servicesFile, a);
    await assert.rejects(MS.createService({
      input: { engine: 'vllm', name: 'B', serverId: 'srv-1', modelId: 'mdl-abc123', port: 8123 },
      servicesFile: servicesFile, models: [fakeModel()], io: io, serverLabel: 'x',
    }), function (e) { return e.statusCode === 409 && /端口 8123/.test(e.message); });
    assert.strictEqual(calls.start.length, 0);
    a.status = 'stopped';
    MS.saveService(servicesFile, a);
    const b = MS.newServiceRecord({ name: 'B', engine: 'vllm', serverId: 'srv-1', port: 8123 }, {});
    b.status = 'running';
    MS.saveService(servicesFile, b);
    await assert.rejects(MS.restartService({ service: a, io: io, servicesFile: servicesFile }), function (e) { return e.statusCode === 409 && /端口 8123/.test(e.message); });
    assert.strictEqual(calls.start.length, 0);
  });
  await check('getServiceToken 返回 apiKey 与 hasApiKey；sanitizeService 仍隐藏 apiKey', async function () {
    const t = MS.getServiceToken({ apiKey: 'tok-x' });
    assert.deepStrictEqual(t, { hasApiKey: true, apiKey: 'tok-x' });
    assert.deepStrictEqual(MS.getServiceToken(null), { hasApiKey: false, apiKey: '' });
    const s = MS.sanitizeService({ id: 'svc-1', apiKey: 'tok-x' });
    assert.strictEqual(s.apiKey, undefined);
    assert.strictEqual(s.hasApiKey, true);
  });

  cleanup();
  console.log('\n总计: ' + (passed + failed) + ' passed, ' + failed + ' failed');
  process.exit(failed > 0 ? 1 : 0);
})();
