/**
 * 模型注册表：把训练任务产出的 LoRA 权重变成可管理、可追溯、可试用的模型资产。
 *
 * 背景（docs/feature-gap-analysis.md P0-1）：平台此前只能生成导出命令让用户手工在
 * 远端执行，导出后的模型没有登记、没有文件清单、无法在平台内试用、删除/日志也无从
 * 查看。本模块把「导出执行 → 注册表与血缘 → 文件清单 → 测试对话 → 删除/日志」闭环
 * 做成纯逻辑层：
 *   - 状态落盘 data/model-training/models.json（经 json-store 原子写）；
 *   - 全部远端副作用（exec/write/startDetached/stopDetached）通过 io 注入，便于
 *     无 SSH 单测，也便于路由层复用既有 sshExec/sshWriteFile/windowsDetachedStart；
 *   - 任何从记录拼出的远端路径都只由 jobId 派生并经 isSafeModelId 校验，不信任存储里的
 *     任意路径。
 *
 * io 契约（由 routes/model-training.js 组装）：
 *   { workdir, wq(p), shq(s), cliBin, pyBin,
 *     exec(cmd, timeoutMs) -> Promise<{code,stdout,stderr}>,
 *     write(relPath, content) -> Promise<void>,
 *     startDetached(runId, cmdLine) -> Promise<void>,   // 在 workdir 启动独立进程，日志 logs/<runId>.log，退出码 logs/<runId>.exit
 *     stopDetached(runId) -> Promise<void> }            // 杀导出进程（尽力而为）
 */
'use strict';

const crypto = require('node:crypto');
const STORE = require('./json-store');

const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const EXPORT_SIZE = 2;

function httpError(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

function isSafeModelId(id) {
  return typeof id === 'string' && id !== '.' && id !== '..' && SAFE_MODEL_ID.test(id);
}

function readModels(modelsFile) {
  const raw = STORE.readJson(modelsFile, []);
  return Array.isArray(raw) ? raw : [];
}

function listModels(modelsFile) {
  return readModels(modelsFile).slice().sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
}

function getModel(modelsFile, id) {
  if (!isSafeModelId(id)) return null;
  return readModels(modelsFile).find(function (m) { return m && m.id === id; }) || null;
}

function saveModel(modelsFile, model) {
  return STORE.updateJsonSync(modelsFile, [], function (cur) {
    const list = Array.isArray(cur) ? cur.slice() : [];
    const i = list.findIndex(function (m) { return m && m.id === model.id; });
    if (i >= 0) list[i] = model; else list.unshift(model);
    return list;
  });
}

function yamlScalar(v) {
  const s = String(v);
  if (/^[A-Za-z0-9_.-]+$/.test(s)) return s;
  return JSON.stringify(s);
}

function exportIdOf(jobId) { return jobId + '-exp'; }
function exportDirOf(jobId) { return 'exports/' + jobId; }

/** 导出前置校验：返回 {statusCode,message} 或 null */
function validateExportableJob(job) {
  if (!job) return { statusCode: 404, message: '任务不存在' };
  if (job.trainMode === 'kev' || job.trainMode === 'rlcd') {
    return { statusCode: 400, message: '当前仅支持 LLaMA-Factory 对话类任务导出合并模型（kev/rlcd 产物不支持合并导出）' };
  }
  if (job.status !== 'completed') {
    return { statusCode: 400, message: '仅已完成的任务可以导出模型（当前状态：' + (job.status || '未知') + '）' };
  }
  if (!job.config || !job.config.modelName) {
    return { statusCode: 400, message: '任务缺少基础模型信息，无法导出' };
  }
  return null;
}

/** 合并导出 YAML：与既有 /export 生成逻辑一致，但导出目录固定为 exports/<jobId> */
function buildExportYaml(job, quantization) {
  const cfg = (job && job.config) || {};
  const lines = [
    '### model',
    'model_name_or_path: ' + JSON.stringify(cfg.modelName || ''),
    'adapter_name_or_path: saves/' + job.id,
    'template: ' + yamlScalar(cfg.template || 'qwen'),
    'finetuning_type: ' + yamlScalar(cfg.finetuningType || 'lora'),
    '',
    '### export',
    'export_dir: ' + exportDirOf(job.id),
    'export_size: ' + EXPORT_SIZE,
    'export_device: cpu',
    'export_legacy_format: false',
  ];
  if (quantization) {
    lines.push('export_quantization_bit: ' + quantization.bit);
    lines.push('export_quantization_dataset: ' + yamlScalar(quantization.dataset));
    lines.push('export_quantization_nsamples: ' + quantization.nsamples);
    lines.push('export_quantization_maxlen: ' + quantization.maxlen);
  }
  return lines.join('\n') + '\n';
}

/** 量化导出参数归一化：0/缺省=不量化；4/8=GPTQ 量化导出（需校准数据集） */
function normalizeQuantization(opts) {
  const o = opts || {};
  const bit = parseInt(o.quantizationBit, 10) || 0;
  if (bit !== 0 && bit !== 4 && bit !== 8) {
    throw httpError(400, '量化位数仅支持 4 或 8（0 表示不量化）');
  }
  if (!bit) return null;
  const dataset = String(o.quantizationDataset == null ? '' : o.quantizationDataset).trim().slice(0, 300) || 'data/c4_demo.jsonl';
  const nsamples = Math.max(1, Math.min(parseInt(o.quantizationNsamples, 10) || 128, 4096));
  const maxlen = Math.max(64, Math.min(parseInt(o.quantizationMaxlen, 10) || 1024, 8192));
  return { bit: bit, dataset: dataset, nsamples: nsamples, maxlen: maxlen };
}

// ── GGUF 转换：llama.cpp 的 convert_hf_to_gguf.py（直接转换）+ llama-quantize（K 量化）──
// f32/f16/bf16/q8_0 由转换脚本直接写出；其余类型先转 f16 临时文件，再用 llama-quantize 量化。
const GGUF_TYPES = {
  f32: { outtype: 'f32', quant: null, label: 'F32' },
  f16: { outtype: 'f16', quant: null, label: 'F16' },
  bf16: { outtype: 'bf16', quant: null, label: 'BF16' },
  q8_0: { outtype: 'q8_0', quant: null, label: 'Q8_0' },
  q4_0: { outtype: 'f16', quant: 'Q4_0', label: 'Q4_0' },
  q4_k_m: { outtype: 'f16', quant: 'Q4_K_M', label: 'Q4_K_M' },
  q5_k_m: { outtype: 'f16', quant: 'Q5_K_M', label: 'Q5_K_M' },
  q6_k: { outtype: 'f16', quant: 'Q6_K', label: 'Q6_K' },
};

function normalizeGgufOptions(opts) {
  const o = opts || {};
  const raw = String(o.ggufType || o.type || 'f16').trim().toLowerCase();
  const def = GGUF_TYPES[raw];
  if (!def) throw httpError(400, 'GGUF 类型仅支持：' + Object.keys(GGUF_TYPES).join(' / '));
  const llamaDir = String(o.llamaDir == null ? '' : o.llamaDir).trim().slice(0, 400);
  if (llamaDir) {
    if (llamaDir.indexOf('..') >= 0 || /[\r\n\0]/.test(llamaDir)) throw httpError(400, 'llama.cpp 目录非法');
    if (!/^([A-Za-z]:[\\/]|\/|~\/)/.test(llamaDir)) throw httpError(400, 'llama.cpp 目录必须是绝对路径（或 ~/ 开头）');
  }
  return { type: raw, outtype: def.outtype, quant: def.quant, label: def.label, llamaDir: llamaDir };
}

function ggufRunIdOf(model) { return model.id + '-gguf'; }
function ggufDirOf(jobId) { return exportDirOf(jobId) + '/gguf'; }
function ggufFileRel(jobId, type) { return 'gguf/' + jobId + '-' + type + '.gguf'; }

/** 探测 llama.cpp 目录与 llama-quantize 可执行文件（显式目录 > $LLAMA_CPP_DIR > 常见目录） */
function ggufProbeCommand(io, llamaDir) {
  const ld = llamaDir ? String(llamaDir).replace(/\\/g, '/') : '';
  const cands = ld
    ? [io.wq(ld)]
    : ['"$LLAMA_CPP_DIR"', '"$HOME/llama.cpp"', '"/opt/llama.cpp"', '"/usr/local/llama.cpp"'];
  return 'DIR=""; for c in ' + cands.join(' ') + '; do ' +
    'if [ -n "$c" ] && [ -f "$c/convert_hf_to_gguf.py" ]; then DIR="$c"; break; fi; done; ' +
    'if [ -z "$DIR" ]; then echo __NO_LLAMA__; else echo "__LLAMA_DIR__=$DIR"; ' +
    'Q=""; for b in "$DIR/llama-quantize" "$DIR/build/bin/llama-quantize" "$DIR/llama-quantize.exe" "$DIR/build/bin/llama-quantize.exe"; do ' +
    'if [ -f "$b" ]; then Q="$b"; break; fi; done; echo "__QUANTIZE__=$Q"; fi';
}

function parseGgufProbe(out) {
  const s = String(out || '');
  if (!s || s.indexOf('__NO_LLAMA__') >= 0) return null;
  const d = s.match(/__LLAMA_DIR__=([^\r\n]*)/);
  if (!d || !d[1].trim()) return null;
  const q = s.match(/__QUANTIZE__=([^\r\n]*)/);
  return { dir: d[1].trim(), quantize: q && q[1] ? q[1].trim() : '' };
}

function markGgufFailed(modelsFile, id, message, exitCode) {
  const cur = getModel(modelsFile, id);
  if (!cur) return null;
  const patch = { status: 'failed', error: String(message || 'GGUF 转换失败').slice(0, 600), finishedAt: Date.now() };
  if (exitCode !== undefined) patch.exitCode = exitCode;
  const next = Object.assign({}, cur, { gguf: Object.assign({}, cur.gguf || {}, patch) });
  saveModel(modelsFile, next);
  return next;
}

/** 启动 GGUF 转换：探测 llama.cpp → 登记 gguf 状态 → 分离式启动转换进程 */
async function startGgufExport(opts) {
  const model = opts.model, io = opts.io, modelsFile = opts.modelsFile;
  if (!model) throw httpError(404, '模型不存在');
  if (!isSafeModelId(model.id) || !isSafeModelId(model.jobId)) throw httpError(400, '模型记录损坏');
  if (model.status !== 'completed') throw httpError(400, '仅已完成的导出模型可以转换 GGUF（当前状态：' + (model.status || '未知') + '）');
  if (!io) throw httpError(500, '导出执行环境未配置');
  if (model.gguf && model.gguf.status === 'exporting') throw httpError(409, 'GGUF 转换正在进行中，请稍候');
  const g = normalizeGgufOptions(opts);
  let probe;
  try {
    probe = await io.exec('cd ' + io.wq(io.workdir) + ' && ' + ggufProbeCommand(io, g.llamaDir), 30000);
  } catch (e) {
    throw httpError(500, '探测 llama.cpp 目录失败：' + (e && e.message ? e.message : String(e)));
  }
  const found = parseGgufProbe((probe && probe.stdout) || '');
  if (!found) {
    throw httpError(400, '目标服务器未找到 llama.cpp（需要 convert_hf_to_gguf.py）。请在请求中填写 llama.cpp 目录，或在服务器设置环境变量 LLAMA_CPP_DIR');
  }
  if (g.quant && !found.quantize) {
    throw httpError(400, '未找到 llama-quantize 可执行文件，无法生成 ' + g.label + '；可选 f32 / f16 / bf16 / q8_0 直接转换');
  }
  const runId = ggufRunIdOf(model);
  const dirRel = ggufDirOf(model.jobId);
  const outRel = ggufFileRel(model.jobId, g.type);
  const tmpRel = 'gguf/' + model.jobId + '-' + g.type + '.tmp-f16.gguf';
  const now = Date.now();
  const next = Object.assign({}, model, {
    gguf: {
      type: g.type, label: g.label, quantized: !!g.quant,
      status: 'exporting', error: '', exitCode: null,
      runId: runId, file: outRel, dir: dirRel,
      startedAt: now, finishedAt: null, sizeBytes: 0,
    },
  });
  saveModel(modelsFile, next);
  const dirAbs = io.wq(io.workdir + '/' + dirRel);
  const outAbs = io.wq(io.workdir + '/' + exportDirOf(model.jobId) + '/' + outRel);
  const tmpAbs = io.wq(io.workdir + '/' + exportDirOf(model.jobId) + '/' + tmpRel);
  const src = io.wq(io.workdir + '/' + exportDirOf(model.jobId));
  const convert = io.shq(found.dir + '/convert_hf_to_gguf.py');
  let chain;
  if (g.quant) {
    chain = io.shq(io.pyBin) + ' ' + convert + ' ' + src + ' --outfile ' + tmpAbs + ' --outtype f16 && ' +
      io.shq(found.quantize) + ' ' + tmpAbs + ' ' + outAbs + ' ' + g.quant + ' && rm -f ' + tmpAbs;
  } else {
    chain = io.shq(io.pyBin) + ' ' + convert + ' ' + src + ' --outfile ' + outAbs + ' --outtype ' + g.outtype;
  }
  const cmdLine = 'mkdir -p ' + dirAbs + ' && ' + (io.envPrefix || '') + chain;
  try {
    await io.exec('cd ' + io.wq(io.workdir) + ' && mkdir -p ' + dirAbs + ' logs run', 15000);
    await io.startDetached(runId, cmdLine);
    return next;
  } catch (e) {
    await markGgufFailed(modelsFile, model.id, '启动 GGUF 转换失败：' + (e && e.message ? e.message : String(e)));
    throw httpError(500, '启动 GGUF 转换失败：' + (e && e.message ? e.message : String(e)));
  }
}

/** 对账 GGUF 转换状态：pid / 退出码 / 产物文件与体积 / 日志尾行 */
async function refreshGguf(opts) {
  const model = opts.model, io = opts.io, modelsFile = opts.modelsFile;
  if (!model) throw httpError(404, '模型不存在');
  if (!model.gguf || model.gguf.status !== 'exporting') return model;
  if (!isSafeModelId(model.id) || !isSafeModelId(model.jobId)) throw httpError(400, '模型记录损坏');
  if (!io) return model;
  const g = model.gguf;
  const runId = g.runId || ggufRunIdOf(model);
  const fileRel = g.file || ggufFileRel(model.jobId, g.type);
  const fileAbsRel = exportDirOf(model.jobId) + '/' + fileRel;
  const absPath = io.wq(io.workdir + '/' + fileAbsRel);
  const probe =
    'cd ' + io.wq(io.workdir) + ' && ' +
    'if [ -f run/' + runId + '.pid ]; then PID=$(cat run/' + runId + '.pid); ' +
    'if kill -0 $PID 2>/dev/null; then echo RUNNING $PID; else echo DEAD $PID; fi; else echo NORECORD; fi; ' +
    'echo "EXITCODE=$(cat logs/' + runId + '.exit 2>/dev/null || echo NONE)"; ' +
    'if [ -f ' + absPath + ' ]; then echo GGUF_EXISTS; ls -l ' + absPath + ' | awk \'{print "__SIZE__=" $5}\'; else echo GGUF_MISSING; fi; ' +
    'echo __TAIL_BEGIN__; tail -c 2000 logs/' + runId + '.log 2>/dev/null; echo __TAIL_END__';
  let out = '';
  try {
    const r = await io.exec(probe, 30000);
    out = (r && r.stdout) || '';
  } catch (e) {
    return model;
  }
  const lines = out.split('\n');
  const first = (lines[0] || '').trim();
  const exitLine = lines.find(function (l) { return l.trim().indexOf('EXITCODE=') === 0; }) || '';
  const exitRaw = exitLine.trim().replace('EXITCODE=', '').trim();
  const exists = out.indexOf('GGUF_EXISTS') >= 0;
  const szm = out.match(/__SIZE__=(\d+)/);
  const tail = between(out, '__TAIL_BEGIN__', '__TAIL_END__').trim();
  let status = g.status;
  let error = g.error || '';
  let exitCode = g.exitCode;
  let sizeBytes = g.sizeBytes || 0;
  if (first.indexOf('RUNNING') === 0) {
    status = 'exporting';
  } else if (exitRaw && exitRaw !== 'NONE') {
    exitCode = parseInt(exitRaw, 10);
    if (exitRaw === '0') {
      if (exists) { status = 'completed'; error = ''; }
      else { status = 'failed'; error = 'GGUF 转换进程已结束（退出码 0），但未生成文件 ' + fileAbsRel; }
    } else {
      status = 'failed';
      const hint = lastMeaningfulLine(tail);
      error = 'GGUF 转换失败（退出码 ' + exitRaw + '）' + (hint ? '：' + hint : '');
    }
  } else if (first.indexOf('DEAD') === 0) {
    status = 'failed';
    error = 'GGUF 转换进程已退出但未写出退出码（可能被强制终止）';
  } else if (first === 'NORECORD') {
    const recent = Date.now() - (g.startedAt || 0) < 60000;
    if (!exists && !tail && !recent) {
      status = 'failed';
      error = 'GGUF 转换进程未启动或已丢失（无日志与退出码）';
    }
  }
  if (szm) sizeBytes = parseInt(szm[1], 10) || sizeBytes;
  const nextG = Object.assign({}, g, { status: status, error: error, exitCode: exitCode, sizeBytes: sizeBytes });
  if (status === 'completed' && !g.finishedAt) nextG.finishedAt = Date.now();
  if (status === 'failed' && !g.finishedAt) nextG.finishedAt = Date.now();
  if (nextG.status === g.status && nextG.error === (g.error || '') && nextG.exitCode === g.exitCode &&
      nextG.sizeBytes === (g.sizeBytes || 0) && nextG.finishedAt === g.finishedAt) {
    return model;
  }
  const next = Object.assign({}, model, { gguf: nextG });
  saveModel(modelsFile, next);
  return next;
}

async function readGgufLog(opts) {
  const model = opts.model, io = opts.io;
  if (!model) throw httpError(404, '模型不存在');
  if (!model.gguf) throw httpError(404, '该模型尚未执行 GGUF 转换');
  if (!io) throw httpError(500, '导出执行环境未配置');
  const runId = model.gguf.runId || ggufRunIdOf(model);
  const lines = Math.max(1, Math.min(parseInt(opts.lines, 10) || 300, 2000));
  const cmd = 'cd ' + io.wq(io.workdir) + ' && L=logs/' + runId + '.log; ' +
    'if [ -f $L ]; then wc -l < $L; tail -n ' + lines + ' $L; else echo 0; echo "(GGUF 日志不存在)"; fi';
  const r = await io.exec(cmd, 30000);
  const out = (r && r.stdout) || '';
  const nl = out.indexOf('\n');
  const totalLines = parseInt((nl >= 0 ? out.slice(0, nl) : out).trim(), 10) || 0;
  return { log: nl >= 0 ? out.slice(nl + 1) : '', totalLines: totalLines };
}

function provenanceOf(job) {
  const cfg = (job && job.config) || {};
  const ev = job && job.evaluation && job.evaluation.status === 'succeeded'
    ? {
        engine: job.evaluation.engine || null,
        metrics: job.evaluation.metrics || {},
        evalDataset: job.evaluation.evalDataset || null,
        finishedAt: job.evaluation.finishedAt || null,
      }
    : null;
  return {
    seed: cfg.seed == null ? 42 : cfg.seed,
    loraRank: cfg.loraRank || 8,
    learningRate: cfg.learningRate || null,
    epochs: cfg.epochs || null,
    evaluation: ev,
  };
}

function newModelRecord(job, server) {
  const now = Date.now();
  return {
    id: 'mdl-' + crypto.randomBytes(6).toString('hex'),
    jobId: job.id,
    jobName: job.name || job.id,
    name: (job.name || job.id) + ' · 合并模型',
    serverId: job.serverId || (server && server.id) || '',
    serverLabel: job.serverLabel || ((server && server.username) ? server.username + '@' + server.host : ''),
    baseModel: (job.config && job.config.modelName) || '',
    template: (job.config && job.config.template) || 'qwen',
    finetuningType: (job.config && job.config.finetuningType) || 'lora',
    stage: (job.config && job.config.stage) || 'sft',
    datasetId: job.datasetId || '',
    datasetName: job.datasetName || '',
    exportFormat: 'merged',
    exportDir: exportDirOf(job.id),
    exportId: exportIdOf(job.id),
    status: 'exporting',
    error: '',
    exitCode: null,
    createdAt: now,
    startedAt: now,
    finishedAt: null,
    fileCount: 0,
    sizeBytes: 0,
    provenance: provenanceOf(job),
  };
}

function parseFileRows(text) {
  const out = [];
  String(text || '').split('\n').forEach(function (line) {
    const m = line.match(/^(\d+)\t(.+)$/);
    if (m) out.push({ name: m[2].trim(), size: parseInt(m[1], 10) || 0 });
  });
  return out;
}

function between(text, beginMarker, endMarker) {
  const a = text.indexOf(beginMarker);
  if (a < 0) return '';
  const start = a + beginMarker.length;
  const b = text.indexOf(endMarker, start);
  return text.slice(start, b < 0 ? undefined : b);
}

function lastMeaningfulLine(text) {
  const lines = String(text || '').split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/^[\s\-=_]+$/.test(lines[i])) return lines[i].slice(0, 300);
  }
  return '';
}

/** 启动合并导出：登记记录 → 写 YAML → 分离式启动远端导出进程 */
async function startExport(opts) {
  const job = opts.job, server = opts.server, io = opts.io, modelsFile = opts.modelsFile;
  const bad = validateExportableJob(job);
  if (bad) throw httpError(bad.statusCode, bad.message);
  const quantization = normalizeQuantization(opts);
  if (!io) throw httpError(500, '导出执行环境未配置');
  const existing = readModels(modelsFile).filter(function (m) { return m && m.jobId === job.id; });
  if (existing.some(function (m) { return m.status === 'exporting'; })) {
    throw httpError(409, '该任务正在导出中，请稍候再试');
  }
  if (existing.some(function (m) { return m.status === 'completed'; })) {
    throw httpError(409, '该任务已导出过模型，可在「模型」视图中查看或删除后重试');
  }
  const model = existing[0] || newModelRecord(job, server);
  const now = Date.now();
  model.status = 'exporting';
  model.error = '';
  model.exitCode = null;
  model.startedAt = now;
  model.finishedAt = null;
  model.fileCount = 0;
  model.sizeBytes = 0;
  model.provenance = provenanceOf(job);
  model.exportDir = exportDirOf(job.id);
  model.exportId = exportIdOf(job.id);
  model.exportFormat = quantization ? ('quantized-' + quantization.bit) : 'merged';
  model.quantization = quantization;
  saveModel(modelsFile, model);

  const runId = model.exportId;
  const wq = io.wq;
  try {
    await io.write('jobs/' + job.id + '.export.yaml', buildExportYaml(job, quantization));
    await io.exec('cd ' + wq(io.workdir) + ' && mkdir -p exports logs run', 15000);
    const cmdLine = (io.envPrefix || '') + io.shq(io.cliBin) + ' export jobs/' + job.id + '.export.yaml';
    await io.startDetached(runId, cmdLine);
    return model;
  } catch (e) {
    await markFailed(modelsFile, model.id, '启动导出失败：' + (e && e.message ? e.message : String(e)));
    throw httpError(500, '启动导出失败：' + (e && e.message ? e.message : String(e)));
  }
}

function markFailed(modelsFile, id, message, exitCode) {
  const cur = getModel(modelsFile, id);
  if (!cur) return null;
  const patch = {
    status: 'failed',
    error: String(message || '导出失败').slice(0, 600),
    finishedAt: Date.now(),
  };
  if (exitCode !== undefined) patch.exitCode = exitCode;
  const next = Object.assign({}, cur, patch);
  saveModel(modelsFile, next);
  return next;
}

/**
 * 对账导出状态：读远端 pid / 退出码 / 目录文件清单 / 日志尾部。
 * 只在状态变化或文件数变化时写盘。
 */
async function refreshModel(opts) {
  const model = opts.model, io = opts.io, modelsFile = opts.modelsFile;
  if (!model) throw httpError(404, '模型不存在');
  if (!isSafeModelId(model.id) || !isSafeModelId(model.jobId)) throw httpError(400, '模型记录损坏');
  if (model.status !== 'exporting') return model;
  if (!io) return model;
  const wq = io.wq;
  const dir = exportDirOf(model.jobId);
  const runId = exportIdOf(model.jobId);
  const probe =
    'cd ' + wq(io.workdir) + ' && ' +
    'if [ -f run/' + runId + '.pid ]; then PID=$(cat run/' + runId + '.pid); ' +
    'if kill -0 $PID 2>/dev/null; then echo RUNNING $PID; else echo DEAD $PID; fi; else echo NORECORD; fi; ' +
    'echo "EXITCODE=$(cat logs/' + runId + '.exit 2>/dev/null || echo NONE)"; ' +
    'if [ -d ' + wq(dir) + ' ]; then echo EXPORT_DIR_EXISTS; echo __FILES_BEGIN__; ' +
    '(cd ' + wq(dir) + ' && ls -l 2>/dev/null | awk \'NR>1 && $9!="" {print $5 "\\t" $9}\'); ' +
    'echo __FILES_END__; fi; ' +
    'echo __TAIL_BEGIN__; tail -c 2000 logs/' + runId + '.log 2>/dev/null; echo __TAIL_END__';
  let out = '';
  try {
    const r = await io.exec(probe, 30000);
    out = (r && r.stdout) || '';
  } catch (e) {
    return model; // 远端暂不可达：保持 exporting，下次再对账
  }
  const lines = out.split('\n');
  const first = (lines[0] || '').trim();
  const exitLine = lines.find(function (l) { return l.indexOf('EXITCODE=') === 0; }) || '';
  const exitRaw = exitLine.replace('EXITCODE=', '').trim();
  const hasDir = out.indexOf('EXPORT_DIR_EXISTS') >= 0;
  const files = parseFileRows(between(out, '__FILES_BEGIN__', '__FILES_END__'));
  const tail = between(out, '__TAIL_BEGIN__', '__TAIL_END__').trim();

  let status = model.status;
  let error = model.error || '';
  let exitCode = model.exitCode;
  if (first.indexOf('RUNNING') === 0) {
    status = 'exporting';
  } else if (exitRaw && exitRaw !== 'NONE') {
    exitCode = parseInt(exitRaw, 10);
    if (exitRaw === '0') {
      if (hasDir) { status = 'completed'; error = ''; }
      else { status = 'failed'; error = '导出进程已结束（退出码 0），但未生成导出目录 ' + dir; }
    } else {
      status = 'failed';
      const hint = lastMeaningfulLine(tail);
      error = '导出失败（退出码 ' + exitRaw + '）' + (hint ? '：' + hint : '');
    }
  } else if (first.indexOf('DEAD') === 0) {
    status = 'failed';
    error = '导出进程已退出但未写出退出码（可能被强制终止）';
  } else if (first === 'NORECORD') {
    const recent = Date.now() - (model.startedAt || 0) < 60000;
    if (!hasDir && !tail && !recent) {
      status = 'failed';
      error = '导出进程未启动或已丢失（无日志与退出码）';
    }
  }

  const patch = {};
  if (status !== model.status) patch.status = status;
  if (error !== (model.error || '')) patch.error = error;
  if (exitCode !== model.exitCode) patch.exitCode = exitCode;
  if (status === 'completed') {
    const total = files.reduce(function (s, f) { return s + f.size; }, 0);
    if (files.length !== model.fileCount || !model.finishedAt) patch.finishedAt = Date.now();
    patch.fileCount = files.length;
    patch.sizeBytes = total;
  }
  if (status === 'failed' && !model.finishedAt) patch.finishedAt = Date.now();
  if (!Object.keys(patch).length) return model;
  const next = Object.assign({}, model, patch);
  saveModel(modelsFile, next);
  return next;
}

/** 测试对话脚本：已合并模型用 finetuning_type=full 加载导出目录（LLaMA-Factory 仅接受 lora/oft/freeze/full） */
function buildChatScript(model, workdir, prompt) {
  const modelPath = String(workdir).replace(/\\/g, '/') + '/' + exportDirOf(model.jobId);
  return [
    'from llamafactory.chat import ChatModel',
    'args = {"model_name_or_path": ' + JSON.stringify(modelPath) + ', ' +
      '"template": ' + JSON.stringify(model.template || 'qwen') + ', ' +
      '"finetuning_type": "full", ' +
      '"trust_remote_code": True}',
    'chat = ChatModel(args)',
    'for resp in chat.chat([{"role": "user", "content": ' + JSON.stringify(String(prompt || '')) + '}], max_new_tokens=512):',
    '    print(resp.response_text)',
  ].join('\n') + '\n';
}

async function chatWithModel(opts) {
  const model = opts.model, io = opts.io;
  if (!model) throw httpError(404, '模型不存在');
  if (model.status !== 'completed') throw httpError(400, '模型导出尚未完成，无法测试对话');
  if (!io) throw httpError(500, '导出执行环境未配置');
  const prompt = String(opts.prompt || '').slice(0, 2000);
  if (!prompt) throw httpError(400, 'prompt required');
  if (!isSafeModelId(model.id) || !isSafeModelId(model.jobId)) throw httpError(400, '模型记录损坏');
  const scriptRel = 'jobs/model-' + model.id + '.chat.py';
  const wq = io.wq;
  await io.write(scriptRel, buildChatScript(model, io.workdir, prompt));
  const cmd = 'cd ' + wq(io.workdir) + ' && ' + (io.envPrefix || '') + io.shq(io.pyBin) + ' ' + scriptRel + ' 2>&1 | tail -40';
  const r = await io.exec(cmd, 320000);
  const text = ((r && r.stdout) || '') + (r && r.stderr ? '\n' + r.stderr : '');
  const trimmed = text.trim();
  const fallback = '模型未返回对话内容';
  try { await io.exec('cd ' + wq(io.workdir) + ' && rm -f ' + scriptRel, 10000); } catch (e) {}
  return { ok: true, output: trimmed || fallback };
}

async function listModelFiles(opts) {
  const model = opts.model, io = opts.io;
  if (!model) throw httpError(404, '模型不存在');
  if (!isSafeModelId(model.id) || !isSafeModelId(model.jobId)) throw httpError(400, '模型记录损坏');
  if (!io) throw httpError(500, '导出执行环境未配置');
  const dir = exportDirOf(model.jobId);
  const wq = io.wq;
  const cmd = 'cd ' + wq(io.workdir) + ' && if [ -d ' + wq(dir) + ' ]; then echo __FILES_BEGIN__; ' +
    '(cd ' + wq(dir) + ' && ls -l 2>/dev/null | awk \'NR>1 && $9!="" {print $5 "\\t" $9}\'); ' +
    'echo __FILES_END__; else echo __NO_DIR__; fi';
  const r = await io.exec(cmd, 20000);
  const out = (r && r.stdout) || '';
  if (out.indexOf('__NO_DIR__') >= 0) throw httpError(404, '导出目录不存在：' + dir);
  const files = parseFileRows(between(out, '__FILES_BEGIN__', '__FILES_END__'));
  return { files: files, totalSize: files.reduce(function (s, f) { return s + f.size; }, 0) };
}

async function readModelLog(opts) {
  const model = opts.model, io = opts.io;
  if (!model) throw httpError(404, '模型不存在');
  if (!isSafeModelId(model.id) || !isSafeModelId(model.jobId)) throw httpError(400, '模型记录损坏');
  if (!io) throw httpError(500, '导出执行环境未配置');
  const runId = exportIdOf(model.jobId);
  const wq = io.wq;
  const lines = Math.max(1, Math.min(parseInt(opts.lines, 10) || 300, 2000));
  const cmd = 'cd ' + wq(io.workdir) + ' && L=logs/' + runId + '.log; ' +
    'if [ -f $L ]; then wc -l < $L; tail -n ' + lines + ' $L; else echo 0; echo "(导出日志不存在)"; fi';
  const r = await io.exec(cmd, 30000);
  const out = (r && r.stdout) || '';
  const nl = out.indexOf('\n');
  const totalLines = parseInt((nl >= 0 ? out.slice(0, nl) : out).trim(), 10) || 0;
  const log = nl >= 0 ? out.slice(nl + 1) : '';
  return { log: log, totalLines: totalLines };
}

async function deleteModel(opts) {
  const model = opts.model, io = opts.io, modelsFile = opts.modelsFile;
  if (!model) throw httpError(404, '模型不存在');
  if (!isSafeModelId(model.id) || !isSafeModelId(model.jobId)) throw httpError(400, '模型记录损坏');
  let warning = '';
  if (io) {
    try {
      if (model.status === 'exporting' && typeof io.stopDetached === 'function') await io.stopDetached(exportIdOf(model.jobId));
      if (model.gguf && model.gguf.status === 'exporting' && typeof io.stopDetached === 'function') {
        await io.stopDetached(model.gguf.runId || ggufRunIdOf(model));
      }
    } catch (e) { warning = '停止导出进程失败：' + (e && e.message ? e.message : String(e)); }
    try {
      const wq = io.wq;
      const ggufRun = model.gguf ? (model.gguf.runId || ggufRunIdOf(model)) : '';
      let cleanup = 'cd ' + wq(io.workdir) + ' && rm -rf ' + wq(exportDirOf(model.jobId)) +
        ' logs/' + exportIdOf(model.jobId) + '.log logs/' + exportIdOf(model.jobId) + '.exit';
      if (ggufRun) cleanup += ' logs/' + ggufRun + '.log logs/' + ggufRun + '.exit run/' + ggufRun + '.pid';
      await io.exec(cleanup, 30000);
    } catch (e) { warning = (warning ? warning + '；' : '') + '远端导出文件清理失败：' + (e && e.message ? e.message : String(e)); }
  }
  STORE.updateJsonSync(modelsFile, [], function (cur) {
    const list = Array.isArray(cur) ? cur : [];
    return list.filter(function (m) { return !(m && m.id === model.id); });
  });
  return { ok: true, warning: warning };
}

module.exports = {
  isSafeModelId,
  listModels, getModel, saveModel,
  exportIdOf, exportDirOf,
  GGUF_TYPES, normalizeGgufOptions, ggufRunIdOf, ggufDirOf, ggufFileRel,
  ggufProbeCommand, parseGgufProbe,
  startGgufExport, refreshGguf, readGgufLog,
  validateExportableJob, buildExportYaml, normalizeQuantization, provenanceOf, newModelRecord,
  startExport, refreshModel, buildChatScript, chatWithModel,
  listModelFiles, readModelLog, deleteModel,
};
