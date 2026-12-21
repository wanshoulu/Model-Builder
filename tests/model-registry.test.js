/**
 * 模型注册表回归测试：导出执行 YAML、状态对账、测试对话、文件清单、日志、删除。
 * 全部远端副作用通过 fake io 注入，不依赖 SSH。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const MR = require('../routes/model-registry');

const dir = path.join(__dirname, '..', 'data', 'model-training', '__test_model_registry');
fs.mkdirSync(dir, { recursive: true });
const modelsFile = path.join(dir, 'models.json');

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function cleanup() {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}

function fakeJob(over) {
  return Object.assign({
    id: 'job-abc123',
    name: 'Qwen 测试任务',
    serverId: 'srv-1',
    serverLabel: 'ubuntu@10.0.0.1',
    datasetId: 'ds-1',
    datasetName: 'demo',
    status: 'completed',
    config: { modelName: 'Qwen/Qwen2.5-7B-Instruct', template: 'qwen', finetuningType: 'lora', stage: 'sft', loraRank: 16, learningRate: 0.0001, epochs: 3, seed: 7 },
    evaluation: {
      status: 'succeeded', engine: 'builtin', evalDataset: 'eval-demo',
      finishedAt: 1700000000000,
      metrics: { accuracy: 0.9, f1: 0.88, n: 42 },
      details: [{ huge: true }],
    },
  }, over || {});
}

function makeIo(opts) {
  opts = opts || {};
  const calls = { exec: [], write: [], start: [], stop: [] };
  const io = {
    workdir: '/home/u/train',
    wq: function (p) { return "'" + String(p).replace(/'/g, "'\\''") + "'"; },
    shq: function (s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; },
    cliBin: opts.cliBin || 'llamafactory-cli',
    pyBin: 'python3',
    exec: async function (cmd, timeout) {
      calls.exec.push({ cmd: cmd, timeout: timeout });
      if (opts.execFn) return opts.execFn(cmd);
      return { code: 0, stdout: '', stderr: '' };
    },
    write: async function (p, c) {
      calls.write.push({ path: p, content: c });
      if (opts.writeFail) throw new Error('write failed');
    },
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

(async function () {
  console.log('=== 1. 模型 id 校验 ===');
  await check('合法 id 通过，穿越/空值/斜杠/过长拒绝', async function () {
    assert.strictEqual(MR.isSafeModelId('mdl-abc123'), true);
    assert.strictEqual(MR.isSafeModelId('job-1'), true);
    assert.strictEqual(MR.isSafeModelId('../etc'), false);
    assert.strictEqual(MR.isSafeModelId('..'), false);
    assert.strictEqual(MR.isSafeModelId(''), false);
    assert.strictEqual(MR.isSafeModelId('a/b'), false);
    assert.strictEqual(MR.isSafeModelId('a b'), false);
    assert.strictEqual(MR.isSafeModelId(null), false);
    assert.strictEqual(MR.isSafeModelId('a'.repeat(129)), false);
  });

  console.log('\n=== 2. 导出前置校验 ===');
  await check('kev/rlcd 拒绝、未完成拒绝、缺模型拒绝、完成 LF 通过', async function () {
    assert.strictEqual(MR.validateExportableJob(null).statusCode, 404);
    assert.strictEqual(MR.validateExportableJob(fakeJob({ trainMode: 'kev' })).statusCode, 400);
    assert.strictEqual(MR.validateExportableJob(fakeJob({ status: 'running' })).statusCode, 400);
    assert.strictEqual(MR.validateExportableJob(fakeJob({ config: {} })).statusCode, 400);
    assert.strictEqual(MR.validateExportableJob(fakeJob()), null);
  });

  console.log('\n=== 3. 导出 YAML 与血缘 ===');
  await check('YAML 包含 adapter/saves、export_dir/exports/<jobId>、template', async function () {
    const y = MR.buildExportYaml(fakeJob());
    assert.ok(y.indexOf('adapter_name_or_path: saves/job-abc123') >= 0);
    assert.ok(y.indexOf('export_dir: exports/job-abc123') >= 0);
    assert.ok(y.indexOf('template: qwen') >= 0);
    assert.ok(y.indexOf('finetuning_type: lora') >= 0);
    assert.ok(y.indexOf('model_name_or_path: "Qwen/Qwen2.5-7B-Instruct"') >= 0);
  });
  await check('量化导出：normalizeQuantization 校验与 buildExportYaml 追加 GPTQ 字段', async function () {
    assert.strictEqual(MR.normalizeQuantization({}), null);
    assert.strictEqual(MR.normalizeQuantization({ quantizationBit: 0 }), null);
    const q4 = MR.normalizeQuantization({ quantizationBit: 4 });
    assert.deepStrictEqual(q4, { bit: 4, dataset: 'data/c4_demo.jsonl', nsamples: 128, maxlen: 1024 });
    const q8 = MR.normalizeQuantization({ quantizationBit: 8, quantizationDataset: 'data/my.jsonl', quantizationNsamples: 99999, quantizationMaxlen: 99999 });
    assert.strictEqual(q8.bit, 8);
    assert.strictEqual(q8.dataset, 'data/my.jsonl');
    assert.strictEqual(q8.nsamples, 4096);
    assert.strictEqual(q8.maxlen, 8192);
    assert.throws(function () { MR.normalizeQuantization({ quantizationBit: 3 }); }, function (e) { return e.statusCode === 400 && /仅支持 4 或 8/.test(e.message); });
    const y = MR.buildExportYaml(fakeJob(), q4);
    assert.ok(y.indexOf('export_quantization_bit: 4') >= 0);
    assert.ok(y.indexOf('export_quantization_dataset: "data/c4_demo.jsonl"') >= 0);
    assert.ok(y.indexOf('export_quantization_nsamples: 128') >= 0);
    assert.ok(y.indexOf('export_quantization_maxlen: 1024') >= 0);
    assert.ok(MR.buildExportYaml(fakeJob(), null).indexOf('export_quantization_bit') < 0);
  });
  await check('模型记录携带配置血缘与评估摘要（不含 details 大字段）', async function () {
    const m = MR.newModelRecord(fakeJob(), { id: 'srv-1', username: 'ubuntu', host: '10.0.0.1' });
    assert.ok(MR.isSafeModelId(m.id));
    assert.strictEqual(m.exportDir, 'exports/job-abc123');
    assert.strictEqual(m.exportId, 'job-abc123-exp');
    assert.strictEqual(m.provenance.seed, 7);
    assert.strictEqual(m.provenance.loraRank, 16);
    assert.strictEqual(m.provenance.evaluation.engine, 'builtin');
    assert.strictEqual(m.provenance.evaluation.metrics.accuracy, 0.9);
    assert.strictEqual(m.provenance.evaluation.details, undefined);
    const m2 = MR.newModelRecord(fakeJob({ evaluation: null }), null);
    assert.strictEqual(m2.provenance.evaluation, null);
  });

  console.log('\n=== 4. 注册表读写 ===');
  await check('saveModel 新增/更新，listModels 按创建时间倒序', async function () {
    const a = { id: 'mdl-a', jobId: 'job-a', createdAt: 1 };
    const b = { id: 'mdl-b', jobId: 'job-b', createdAt: 2 };
    MR.saveModel(modelsFile, a);
    MR.saveModel(modelsFile, b);
    const list = MR.listModels(modelsFile);
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list[0].id, 'mdl-b');
    MR.saveModel(modelsFile, { id: 'mdl-a', jobId: 'job-a', createdAt: 1, status: 'completed' });
    assert.strictEqual(MR.listModels(modelsFile).length, 2);
    assert.strictEqual(MR.getModel(modelsFile, 'mdl-a').status, 'completed');
    assert.strictEqual(MR.getModel(modelsFile, '../x'), null);
  });

  console.log('\n=== 5. 一键导出 startExport ===');
  await check('首次导出：写 YAML、mkdir、分离式启动并登记 exporting 记录', async function () {
    fs.rmSync(modelsFile, { force: true });
    const fake = makeIo();
    const model = await MR.startExport({ job: fakeJob(), server: { id: 'srv-1' }, io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(model.status, 'exporting');
    assert.strictEqual(fake.calls.write.length, 1);
    assert.strictEqual(fake.calls.write[0].path, 'jobs/job-abc123.export.yaml');
    assert.ok(fake.calls.write[0].content.indexOf('export_dir: exports/job-abc123') >= 0);
    assert.ok(fake.calls.exec[0].cmd.indexOf('mkdir -p exports logs run') >= 0);
    assert.strictEqual(fake.calls.start.length, 1);
    assert.strictEqual(fake.calls.start[0].runId, 'job-abc123-exp');
    assert.ok(fake.calls.start[0].cmdLine.indexOf("export jobs/job-abc123.export.yaml") >= 0);
    assert.strictEqual(MR.getModel(modelsFile, model.id).status, 'exporting');
  });
  await check('量化导出 startExport：记录 exportFormat/quantization 且 YAML 带 GPTQ 参数', async function () {
    const cur = MR.listModels(modelsFile)[0];
    MR.saveModel(modelsFile, Object.assign({}, cur, { status: 'failed' }));
    const fake = makeIo();
    const model = await MR.startExport({
      job: fakeJob(), server: { id: 'srv-1' }, io: fake.io, modelsFile: modelsFile,
      quantizationBit: 8, quantizationDataset: 'data/calib.jsonl', quantizationNsamples: 64, quantizationMaxlen: 512,
    });
    assert.strictEqual(model.status, 'exporting');
    assert.strictEqual(model.exportFormat, 'quantized-8');
    assert.deepStrictEqual(model.quantization, { bit: 8, dataset: 'data/calib.jsonl', nsamples: 64, maxlen: 512 });
    const yaml = fake.calls.write[0].content;
    assert.ok(yaml.indexOf('export_quantization_bit: 8') >= 0);
    assert.ok(yaml.indexOf('export_quantization_dataset: "data/calib.jsonl"') >= 0);
    assert.ok(yaml.indexOf('export_quantization_nsamples: 64') >= 0);
    assert.ok(yaml.indexOf('export_quantization_maxlen: 512') >= 0);
  });
  await check('导出中重复点击返回 409，不重复启动', async function () {
    const fake = makeIo();
    await assert.rejects(
      MR.startExport({ job: fakeJob(), server: { id: 'srv-1' }, io: fake.io, modelsFile: modelsFile }),
      function (e) { return e.statusCode === 409 && /正在导出/.test(e.message); });
    assert.strictEqual(fake.calls.start.length, 0);
    assert.strictEqual(fake.calls.write.length, 0);
  });
  await check('已导出成功后重复导出返回 409', async function () {
    const m = MR.listModels(modelsFile)[0];
    m.status = 'completed';
    MR.saveModel(modelsFile, m);
    const fake = makeIo();
    await assert.rejects(
      MR.startExport({ job: fakeJob(), server: { id: 'srv-1' }, io: fake.io, modelsFile: modelsFile }),
      function (e) { return e.statusCode === 409 && /已导出过/.test(e.message); });
  });
  await check('失败记录可复用重试（同一 id，状态重置）', async function () {
    const m = MR.listModels(modelsFile)[0];
    m.status = 'failed';
    m.error = '旧错误';
    m.exitCode = 2;
    MR.saveModel(modelsFile, m);
    const fake = makeIo();
    const next = await MR.startExport({ job: fakeJob(), server: { id: 'srv-1' }, io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(next.id, m.id);
    assert.strictEqual(next.status, 'exporting');
    assert.strictEqual(next.error, '');
    assert.strictEqual(next.exitCode, null);
    assert.strictEqual(MR.listModels(modelsFile).length, 1);
  });
  await check('启动失败：记录标为 failed 并抛出 500', async function () {
    fs.rmSync(modelsFile, { force: true });
    const fake = makeIo({ startFail: true });
    await assert.rejects(
      MR.startExport({ job: fakeJob(), server: { id: 'srv-1' }, io: fake.io, modelsFile: modelsFile }),
      function (e) { return e.statusCode === 500 && /启动导出失败/.test(e.message); });
    const saved = MR.listModels(modelsFile)[0];
    assert.strictEqual(saved.status, 'failed');
    assert.ok(/启动导出失败/.test(saved.error));
    assert.ok(saved.finishedAt);
  });
  await check('kev 任务拒绝导出（400）且不写任何记录', async function () {
    fs.rmSync(modelsFile, { force: true });
    const fake = makeIo();
    await assert.rejects(
      MR.startExport({ job: fakeJob({ trainMode: 'kev' }), server: { id: 'srv-1' }, io: fake.io, modelsFile: modelsFile }),
      function (e) { return e.statusCode === 400; });
    assert.strictEqual(MR.listModels(modelsFile).length, 0);
    assert.strictEqual(fake.calls.write.length, 0);
  });

  console.log('\n=== 6. 导出状态对账 refreshModel ===');
  function savedModel(over) {
    fs.rmSync(modelsFile, { force: true });
    const m = MR.newModelRecord(fakeJob(), { id: 'srv-1' });
    MR.saveModel(modelsFile, Object.assign(m, over || {}));
    return MR.getModel(modelsFile, m.id);
  }
  const probeOut = function (lines) { return { code: 0, stdout: lines.join('\n'), stderr: '' }; };
  await check('RUNNING 保持 exporting', async function () {
    const m = savedModel();
    const fake = makeIo({ execFn: function () { return probeOut(['RUNNING 4242', 'EXITCODE=NONE', '__TAIL_BEGIN__', 'exporting...', '__TAIL_END__']); } });
    const next = await MR.refreshModel({ model: m, io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(next.status, 'exporting');
    assert.ok(fake.calls.exec[0].cmd.indexOf('kill -0 $PID') >= 0);
  });
  await check('退出码 0 + 目录存在 + 文件列表 → completed 并统计文件数与体积', async function () {
    const m = savedModel();
    const out = ['NORECORD', 'EXITCODE=0', 'EXPORT_DIR_EXISTS', '__FILES_BEGIN__',
      '128\tconfig.json', '4096\tmodel.safetensors', '__FILES_END__', '__TAIL_BEGIN__', 'done', '__TAIL_END__'].join('\n');
    const fake = makeIo({ execFn: function () { return { code: 0, stdout: out, stderr: '' }; } });
    const next = await MR.refreshModel({ model: m, io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(next.status, 'completed');
    assert.strictEqual(next.error, '');
    assert.strictEqual(next.exitCode, 0);
    assert.strictEqual(next.fileCount, 2);
    assert.strictEqual(next.sizeBytes, 4224);
    assert.ok(next.finishedAt);
    assert.strictEqual(MR.getModel(modelsFile, m.id).status, 'completed');
  });
  await check('退出码非 0 → failed，错误包含退出码与日志尾行', async function () {
    const m = savedModel();
    const out = ['DEAD 99', 'EXITCODE=2', '__TAIL_BEGIN__', 'Traceback (most recent call last):',
      'RuntimeError: CUDA out of memory', '__TAIL_END__'].join('\n');
    const fake = makeIo({ execFn: function () { return { code: 0, stdout: out, stderr: '' }; } });
    const next = await MR.refreshModel({ model: m, io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(next.status, 'failed');
    assert.strictEqual(next.exitCode, 2);
    assert.ok(next.error.indexOf('退出码 2') >= 0);
    assert.ok(next.error.indexOf('RuntimeError: CUDA out of memory') >= 0);
  });
  await check('退出码 0 但未生成目录 → failed', async function () {
    const m = savedModel();
    const fake = makeIo({ execFn: function () { return probeOut(['DEAD 1', 'EXITCODE=0', '__TAIL_BEGIN__', '__TAIL_END__']); } });
    const next = await MR.refreshModel({ model: m, io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(next.status, 'failed');
    assert.ok(/未生成导出目录/.test(next.error));
  });
  await check('DEAD 且无退出码 → failed（被强制终止）', async function () {
    const m = savedModel();
    const fake = makeIo({ execFn: function () { return probeOut(['DEAD 1', 'EXITCODE=NONE', '__TAIL_BEGIN__', '__TAIL_END__']); } });
    const next = await MR.refreshModel({ model: m, io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(next.status, 'failed');
    assert.ok(/未写出退出码/.test(next.error));
  });
  await check('NORECORD 且刚启动（<60s）→ 保持 exporting（Windows 无 pid 文件场景）', async function () {
    const m = savedModel({ startedAt: Date.now() });
    const fake = makeIo({ execFn: function () { return probeOut(['NORECORD', 'EXITCODE=NONE', '__TAIL_BEGIN__', '__TAIL_END__']); } });
    const next = await MR.refreshModel({ model: m, io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(next.status, 'exporting');
  });
  await check('NORECORD 且超过 60s 无日志/目录 → failed', async function () {
    const m = savedModel({ startedAt: Date.now() - 120000 });
    const fake = makeIo({ execFn: function () { return probeOut(['NORECORD', 'EXITCODE=NONE', '__TAIL_BEGIN__', '__TAIL_END__']); } });
    const next = await MR.refreshModel({ model: m, io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(next.status, 'failed');
  });
  await check('远端不可达（exec 抛错）→ 保持 exporting 不误判', async function () {
    const m = savedModel();
    const fake = makeIo({ execFn: function () { throw new Error('ssh timeout'); } });
    const next = await MR.refreshModel({ model: m, io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(next.status, 'exporting');
  });
  await check('已 completed 模型刷新不再访问远端', async function () {
    const m = savedModel({ status: 'completed' });
    const fake = makeIo();
    const next = await MR.refreshModel({ model: m, io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(next.status, 'completed');
    assert.strictEqual(fake.calls.exec.length, 0);
  });

  console.log('\n=== 7. 测试对话 ===');
  await check('对话脚本对引号/换行/反引号做 JSON 转义，finetuning_type=full', async function () {
    const m = MR.newModelRecord(fakeJob(), null);
    const prompt = '他说: "你好"\n`反引号` \\ 反斜杠';
    const py = MR.buildChatScript(m, '/home/u/train', prompt);
    assert.ok(py.indexOf(JSON.stringify(prompt)) >= 0);
    assert.ok(py.indexOf('"finetuning_type": "full"') >= 0);
    assert.ok(py.indexOf('/home/u/train/exports/job-abc123') >= 0);
    assert.ok(py.indexOf('ChatModel(args)') >= 0);
  });
  await check('未完成模型对话返回 400；空 prompt 返回 400', async function () {
    const fake = makeIo();
    const m = MR.newModelRecord(fakeJob(), null);
    await assert.rejects(MR.chatWithModel({ model: m, io: fake.io, prompt: 'hi' }), function (e) { return e.statusCode === 400; });
    m.status = 'completed';
    await assert.rejects(MR.chatWithModel({ model: m, io: fake.io, prompt: '' }), function (e) { return e.statusCode === 400; });
    assert.strictEqual(fake.calls.write.length, 0);
  });
  await check('对话成功：写脚本、执行 python 脚本并返回输出', async function () {
    const m = MR.newModelRecord(fakeJob(), null);
    m.status = 'completed';
    const fake = makeIo({ execFn: function (cmd) {
      if (/\.chat\.py/.test(cmd) && !/rm -f/.test(cmd)) return { code: 0, stdout: '模型回答：你好\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    } });
    const out = await MR.chatWithModel({ model: m, io: fake.io, prompt: '你好' });
    assert.strictEqual(out.output, '模型回答：你好');
    assert.strictEqual(fake.calls.write[0].path, 'jobs/model-' + m.id + '.chat.py');
    assert.ok(fake.calls.exec[0].cmd.indexOf('jobs/model-' + m.id + '.chat.py') >= 0);
    assert.ok(fake.calls.exec[0].cmd.indexOf('python3') >= 0);
    assert.ok(fake.calls.exec[0].cmd.indexOf("cd '/home/u/train'") >= 0);
    assert.ok(fake.calls.exec.some(function (c) { return /rm -f jobs\/model-/.test(c.cmd); }), '对话后应清理临时脚本');
  });

  console.log('\n=== 8. 文件清单 / 日志 / 删除 ===');
  await check('文件清单解析大小与名称并求和', async function () {
    const m = MR.newModelRecord(fakeJob(), null);
    const fake = makeIo({ execFn: function () { return probeOut(['__FILES_BEGIN__', '10\ta.json', '20\tb.bin', '__FILES_END__']); } });
    const out = await MR.listModelFiles({ model: m, io: fake.io });
    assert.strictEqual(out.files.length, 2);
    assert.strictEqual(out.files[1].name, 'b.bin');
    assert.strictEqual(out.totalSize, 30);
  });
  await check('导出目录不存在 → 404 错误', async function () {
    const m = MR.newModelRecord(fakeJob(), null);
    const fake = makeIo({ execFn: function () { return probeOut(['__NO_DIR__']); } });
    await assert.rejects(MR.listModelFiles({ model: m, io: fake.io }), function (e) { return e.statusCode === 404 && /导出目录不存在/.test(e.message); });
  });
  await check('导出日志解析总行数与内容', async function () {
    const m = MR.newModelRecord(fakeJob(), null);
    const fake = makeIo({ execFn: function () { return { code: 0, stdout: '42\nline1\nline2', stderr: '' }; } });
    const out = await MR.readModelLog({ model: m, io: fake.io, lines: 100 });
    assert.strictEqual(out.totalLines, 42);
    assert.strictEqual(out.log, 'line1\nline2');
    assert.ok(fake.calls.exec[0].cmd.indexOf('tail -n 100 $L') >= 0);
    assert.ok(fake.calls.exec[0].cmd.indexOf('L=logs/job-abc123-exp.log') >= 0);
  });
  await check('删除 exporting 模型：停进程、清理目录与日志、移除记录', async function () {
    fs.rmSync(modelsFile, { force: true });
    const m = MR.newModelRecord(fakeJob(), null);
    MR.saveModel(modelsFile, m);
    const fake = makeIo();
    const out = await MR.deleteModel({ model: MR.getModel(modelsFile, m.id), io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.warning, '');
    assert.deepStrictEqual(fake.calls.stop, ['job-abc123-exp']);
    assert.ok(fake.calls.exec[0].cmd.indexOf('rm -rf') >= 0);
    assert.strictEqual(MR.getModel(modelsFile, m.id), null);
  });
  await check('远端清理失败仍删除记录，并返回 warning', async function () {
    fs.rmSync(modelsFile, { force: true });
    const m = MR.newModelRecord(fakeJob(), null);
    MR.saveModel(modelsFile, m);
    const fake = makeIo({ execFn: function () { throw new Error('remote down'); } });
    const out = await MR.deleteModel({ model: MR.getModel(modelsFile, m.id), io: fake.io, modelsFile: modelsFile });
    assert.strictEqual(out.ok, true);
    assert.ok(/远端导出文件清理失败/.test(out.warning));
    assert.strictEqual(MR.getModel(modelsFile, m.id), null);
  });

  cleanup();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
})();
