/**
 * 推理服务：把已导出的模型 / 自定义模型路径托管为 OpenAI 兼容的推理端点。
 *
 * 背景（docs/feature-gap-analysis.md P0-1/P0-2）：平台此前只有一次性「测试对话」脚本，
 * 没有常驻推理服务。本模块提供：
 *   - 服务注册表（data/model-training/services.json，经 json-store 原子写）；
 *   - 三种引擎：vLLM（vllm serve）、llama.cpp（llama-server）、外部 OpenAI 兼容端点；
 *   - 启动/停止/状态对账（pid + 退出码 + /v1/models 健康探测）、日志、对话代理、删除；
 *   - 全部远端副作用通过 io 注入，便于无 SSH 单测（与 model-registry 同一契约）。
 *
 * io 契约：
 *   { workdir, wq(p), shq(s),
 *     exec(cmd, timeoutMs) -> Promise<{code,stdout,stderr}>,
 *     write(relPath, content) -> Promise<void>,
 *     startDetached(runId, cmdLine) -> Promise<void>,   // 在 workdir 启动独立进程，日志 logs/<runId>.log，退出码 logs/<runId>.exit
 *     stopDetached(runId) -> Promise<void> }
 */
'use strict';

const crypto = require('node:crypto');
const STORE = require('./json-store');
const NOTIFY = require('./notify');

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENGINES = ['vllm', 'llamacpp', 'external'];
const EXTRA_ARGS_RE = /^[A-Za-z0-9_.\-+=/:@, ]*$/;
const PATH_RE = /^[^\r\n\x00-\x1f;&|`$<>"']{1,512}$/;
const NAME_RE = /^[^\r\n\x00-\x1f;&|`$<>"']{1,80}$/;
const API_BASE_RE = /^https?:\/\/[A-Za-z0-9._\-:/\[\]@]{1,300}$/;
const HEALTH_TIMEOUT_MS = 5000;
const CHAT_TIMEOUT_MS = 180000;

function httpError(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

function isSafeServiceId(id) {
  return typeof id === 'string' && id !== '.' && id !== '..' && SAFE_ID.test(id);
}

function readServices(file) {
  const raw = STORE.readJson(file, []);
  return Array.isArray(raw) ? raw : [];
}

function listServices(file) {
  return readServices(file).slice().sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
}

function getService(file, id) {
  if (!isSafeServiceId(id)) return null;
  return readServices(file).find(function (s) { return s && s.id === id; }) || null;
}

function saveService(file, svc) {
  return STORE.updateJsonSync(file, [], function (cur) {
    const list = Array.isArray(cur) ? cur.slice() : [];
    const i = list.findIndex(function (s) { return s && s.id === svc.id; });
    if (i >= 0) list[i] = svc; else list.unshift(svc);
    return list;
  });
}

function removeServiceRecord(file, id) {
  return STORE.updateJsonSync(file, [], function (cur) {
    const list = Array.isArray(cur) ? cur : [];
    return list.filter(function (s) { return s && s.id !== id; });
  });
}

/** 返回给前端的脱敏视图：不暴露外部端点 API Key */
function sanitizeService(svc) {
  if (!svc) return null;
  const out = Object.assign({}, svc);
  const key = out.apiKey;
  delete out.apiKey;
  out.hasApiKey = !!key;
  return out;
}

function runIdOf(svc) { return svc.id; }

function defaultServedName(svc) {
  // vLLM / llama.cpp / OpenAI 兼容接口对 model 字段只要求同一次会话一致
  return svc.servedModelName || ('mb-' + String(svc.id || '').replace(/^svc-/, '').slice(0, 8));
}

function parseExtraArgs(extra) {
  if (extra == null || extra === '') return [];
  const s = String(extra).trim();
  if (!EXTRA_ARGS_RE.test(s)) return null;
  return s.split(/\s+/).filter(Boolean);
}

function validatePort(port) {
  const n = Number(port);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 0;
}

/**
 * 校验并归一化用户输入，返回 { error } 或 { value }。
 * 不涉及模型注册表查找（由 createService 补齐）。
 */
function validateServiceInput(input) {
  const p = input || {};
  const engine = String(p.engine || 'vllm');
  if (ENGINES.indexOf(engine) < 0) return { error: 'engine 仅支持 vllm / llamacpp / external' };
  const name = String(p.name || '').trim() || (engine === 'external' ? '外部推理端点' : '推理服务');
  if (!NAME_RE.test(name)) return { error: '服务名称含非法字符（上限 80 字符）' };
  if (engine === 'external') {
    const apiBase = String(p.apiBase || '').trim().replace(/\/+$/, '');
    if (!API_BASE_RE.test(apiBase)) return { error: 'apiBase 必须是 http(s):// 开头的合法地址' };
    if (p.extraArgs) return { error: 'external 引擎不支持 extraArgs' };
    return { value: { name: name, engine: engine, port: validatePort(p.port) || 0, apiBase: apiBase, apiKey: String(p.apiKey || ''), modelId: typeof p.modelId === 'string' ? p.modelId : '' } };
  }
  const port = validatePort(p.port == null ? 8000 : p.port);
  if (!port) return { error: 'port 必须是 1-65535 的整数' };
  if (!p.serverId) return { error: 'serverId 必填' };
  const modelPath = String(p.modelPath || '').trim();
  const modelId = typeof p.modelId === 'string' ? p.modelId.trim() : '';
  if (!modelId && !modelPath) return { error: '必须选择已登记模型或填写模型路径' };
  if (modelPath && !PATH_RE.test(modelPath)) return { error: '模型路径含非法字符或过长' };
  const extra = parseExtraArgs(p.extraArgs);
  if (extra === null) return { error: '额外参数含非法字符（仅允许字母数字与 _ . - + = / : @ , 空格）' };
  const gpuMemoryUtilization = p.gpuMemoryUtilization == null || p.gpuMemoryUtilization === '' ? 0.9 : Number(p.gpuMemoryUtilization);
  if (!(gpuMemoryUtilization > 0 && gpuMemoryUtilization <= 1)) return { error: 'gpuMemoryUtilization 必须在 (0, 1] 之间' };
  const tensorParallelSize = p.tensorParallelSize == null || p.tensorParallelSize === '' ? 1 : Number(p.tensorParallelSize);
  if (!Number.isInteger(tensorParallelSize) || tensorParallelSize < 1 || tensorParallelSize > 64) return { error: 'tensorParallelSize 必须是 1-64 的整数' };
  const maxModelLen = p.maxModelLen == null || p.maxModelLen === '' ? 0 : Number(p.maxModelLen);
  if (!Number.isInteger(maxModelLen) || maxModelLen < 0) return { error: 'maxModelLen 必须是非负整数' };
  const ctxSize = p.ctxSize == null || p.ctxSize === '' ? 0 : Number(p.ctxSize);
  if (!Number.isInteger(ctxSize) || ctxSize < 0) return { error: 'ctxSize 必须是非负整数' };
  const gpuLayers = p.gpuLayers == null || p.gpuLayers === '' ? null : Number(p.gpuLayers);
  if (gpuLayers !== null && (!Number.isInteger(gpuLayers) || gpuLayers < -1 || gpuLayers > 999)) return { error: 'gpuLayers 必须是 -1 或 0-999 的整数' };
  return {
    value: {
      name: name, engine: engine, port: port, serverId: String(p.serverId), modelId: modelId || null, modelPath: modelPath || null,
      servedModelName: p.servedModelName ? String(p.servedModelName).replace(/[^A-Za-z0-9_.\-]/g, '') : '',
      config: {
        gpuMemoryUtilization: gpuMemoryUtilization, tensorParallelSize: tensorParallelSize,
        maxModelLen: maxModelLen || 0, ctxSize: ctxSize || 0, gpuLayers: gpuLayers,
        trustRemoteCode: !!p.trustRemoteCode, extraArgs: extra,
      },
    },
  };
}

/** 根据服务配置生成远端启动命令行（shell 安全转义） */
function buildServeCommand(svc, io) {
  const cfg = svc.config || {};
  const modelPath = svc.modelPath || '';
  const port = svc.port;
  const served = defaultServedName(svc);
  const extra = Array.isArray(cfg.extraArgs) ? cfg.extraArgs.map(function (a) { return io.shq(a); }).join(' ') : '';
  const parts = [];
  if (svc.engine === 'vllm') {
    const bin = svc.vllmBin || 'vllm';
    parts.push(bin, 'serve', io.shq(modelPath));
    parts.push('--served-model-name', io.shq(served));
    parts.push('--host', '0.0.0.0', '--port', String(port));
    if (svc.apiKey) parts.push('--api-key', io.shq(svc.apiKey));
    if (cfg.gpuMemoryUtilization) parts.push('--gpu-memory-utilization', String(cfg.gpuMemoryUtilization));
    if (cfg.tensorParallelSize && cfg.tensorParallelSize > 1) parts.push('--tensor-parallel-size', String(cfg.tensorParallelSize));
    if (cfg.maxModelLen) parts.push('--max-model-len', String(cfg.maxModelLen));
    if (cfg.trustRemoteCode) parts.push('--trust-remote-code');
  } else if (svc.engine === 'llamacpp') {
    const bin = svc.llamaServerBin || 'llama-server';
    parts.push(bin, '-m', io.shq(modelPath));
    parts.push('--host', '0.0.0.0', '--port', String(port), '--alias', io.shq(served));
    if (svc.apiKey) parts.push('--api-key', io.shq(svc.apiKey));
    if (cfg.ctxSize) parts.push('--ctx-size', String(cfg.ctxSize));
    if (cfg.gpuLayers !== null && cfg.gpuLayers !== undefined) parts.push('-ngl', String(cfg.gpuLayers));
  } else {
    return '';
  }
  if (extra) parts.push(extra);
  return parts.join(' ');
}

function isExternal(svc) { return svc && svc.engine === 'external'; }

function apiBaseOf(svc) { return String(svc.apiBase || '').replace(/\/+$/, ''); }

function healthProbeCommand(svc, io) {
  let cmd = 'curl -s -m 5 -o /dev/null -w \'HEALTH=%{http_code}\\n\'';
  if (svc.apiKey) cmd += ' -H ' + io.shq('Authorization: Bearer ' + svc.apiKey);
  return cmd + ' ' + io.shq('http://127.0.0.1:' + svc.port + '/v1/models');
}

function statusProbeCommand(svc, io) {
  const runId = runIdOf(svc);
  return 'cd ' + io.wq(io.workdir) + ' && ' +
    'if [ -f run/' + runId + '.pid ] && kill -0 "$(cat run/' + runId + '.pid)" 2>/dev/null; then echo PID_ALIVE; else echo PID_DEAD; fi; ' +
    `[ -f logs/${runId}.exit ] && echo EXITCODE="$(cat logs/${runId}.exit)"; ` +
    healthProbeCommand(svc, io) + '; ' +
    'echo __TAIL_BEGIN__; tail -n 20 logs/' + runId + '.log 2>/dev/null; echo __TAIL_END__; ' +
    'echo __GPU_BEGIN__; nvidia-smi --query-gpu=index,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits 2>/dev/null; echo __GPU_END__';
}

function between(text, start, end) {
  const i = String(text || '').indexOf(start);
  if (i < 0) return '';
  const j = String(text || '').indexOf(end, i + start.length);
  if (j < 0) return '';
  return String(text).slice(i + start.length, j);
}

function parseProbe(out) {
  const text = String(out || '');
  const pidAlive = /PID_ALIVE/.test(text);
  const pidDead = /PID_DEAD/.test(text);
  const exitM = /EXITCODE="?(-?\d+)"?/.exec(text);
  const healthM = /HEALTH=(\d{3})/.exec(text);
  const tail = between(text, '__TAIL_BEGIN__', '__TAIL_END__').trim();
  const gpus = parseGpuLines(between(text, '__GPU_BEGIN__', '__GPU_END__'));
  return {
    pidAlive: pidAlive, pidDead: pidDead,
    exitCode: exitM ? parseInt(exitM[1], 10) : null,
    health: healthM ? parseInt(healthM[1], 10) : 0,
    tail: tail,
    gpus: gpus,
  };
}

/** 解析 nvidia-smi --format=csv,noheader,nounits 的 6 列输出（跳过 N/A 等无效字段） */
function parseGpuLines(text) {
  const out = [];
  String(text || '').split(/\r?\n/).forEach(function (line) {
    const parts = line.split(',').map(function (x) { return x.trim(); });
    if (parts.length < 6) return;
    const num = function (s) { const n = Number(s); return Number.isFinite(n) ? n : null; };
    const index = num(parts[0]);
    if (index === null) return;
    out.push({
      index: index,
      utilizationPct: num(parts[1]),
      memoryUsedMiB: num(parts[2]),
      memoryTotalMiB: num(parts[3]),
      temperatureC: num(parts[4]),
      powerW: num(parts[5]),
    });
  });
  return out;
}

function lastLine(text) {
  const lines = String(text || '').split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 200) : '';
}

async function probeExternal(svc, fetchImpl) {
  const f = fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!f) return { ok: false, error: '当前 Node 版本不支持 fetch' };
  try {
    const headers = {};
    if (svc.apiKey) headers.Authorization = 'Bearer ' + svc.apiKey;
    const res = await f(apiBaseOf(svc) + '/models', { method: 'GET', headers: headers, signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    return { ok: !!res && res.status === 200 };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/**
 * 对账一条进行中的服务：本地引擎看 pid + 退出码 + 健康探测；external 直接探测端点。
 * 只在 starting / running / (external 的 failed) 状态下有实际动作。
 */
async function refreshService(opts) {
  const svc = opts.service;
  const io = opts.io;
  const servicesFile = opts.servicesFile;
  const fetchImpl = opts.fetchImpl;
  if (!svc) throw httpError(404, '服务不存在');
  if (isExternal(svc)) {
    if (svc.status !== 'starting' && svc.status !== 'running' && svc.status !== 'failed') return svc;
    const probe = await probeExternal(svc, fetchImpl);
    const next = Object.assign({}, svc, { health: probe.ok ? 200 : 0, lastCheckAt: Date.now() });
    if (probe.ok) {
      next.status = 'running';
      next.error = null;
      if (!next.startedAt) next.startedAt = Date.now();
    } else if (svc.status === 'starting') {
      next.status = 'failed';
      next.error = '无法连接外部端点：' + (probe.error || '健康探测失败');
      next.finishedAt = Date.now();
    } else if (svc.status === 'running') {
      // 运行中的外部端点偶发探测失败不直接改状态，只记健康码，避免网络抖动造成状态抖动
      next.error = '健康探测失败：' + (probe.error || '无法连接');
    }
    saveService(servicesFile, next);
    if (next.status === 'failed' && svc.status !== 'failed') {
      notifyServiceFailed(next);
    }
    return next;
  }
  if (svc.status !== 'starting' && svc.status !== 'running') return svc;
  const runId = runIdOf(svc);
  let out;
  try {
    out = await io.exec(statusProbeCommand(svc, io), 30000);
  } catch (e) {
    return svc; // 远端不可达时保持原状态，等待下次对账
  }
  const probe = parseProbe(out && out.stdout);
  const next = Object.assign({}, svc, {
    health: probe.health, lastCheckAt: Date.now(), lastTail: probe.tail.slice(0, 2000),
    gpus: probe.gpus.length ? probe.gpus : (svc.gpus || []), gpuAt: probe.gpus.length ? Date.now() : (svc.gpuAt || null),
  });
  if (probe.health === 200) {
    next.status = 'running';
    next.error = null;
    if (!next.startedAt) next.startedAt = Date.now();
    saveService(servicesFile, next);
    return next;
  }
  if (probe.pidAlive) {
    // 进程还活着：模型加载可能仍需数分钟，保持 starting/running
    next.status = svc.status;
    saveService(servicesFile, next);
    return next;
  }
  // 进程不在了
  if (probe.exitCode !== null) {
    if (probe.exitCode === 0) {
      next.status = 'stopped';
      next.error = null;
      next.stoppedAt = Date.now();
    } else {
      next.status = 'failed';
      next.error = '服务进程退出（退出码 ' + probe.exitCode + '）' + (lastLine(probe.tail) ? '：' + lastLine(probe.tail) : '');
      next.finishedAt = Date.now();
    }
  } else if (probe.pidDead) {
    // 用 SIGKILL 等非正常方式结束，未写出退出码
    next.status = 'failed';
    next.error = '服务进程已退出（未写出退出码，可能被强制终止）' + (lastLine(probe.tail) ? '：' + lastLine(probe.tail) : '');
    next.finishedAt = Date.now();
  } else {
    // 完全没有 pid 记录：刚创建尚未落盘（<15s）保持 starting，否则判失败
    const age = Date.now() - (svc.createdAt || 0);
    if (age < 15000) {
      next.status = 'starting';
    } else {
      next.status = 'failed';
      next.error = '未找到服务进程记录（启动可能失败）' + (lastLine(probe.tail) ? '：' + lastLine(probe.tail) : '');
      next.finishedAt = Date.now();
    }
  }
  saveService(servicesFile, next);
  if (next.status === 'failed' && svc.status !== 'failed') {
    notifyServiceFailed(next);
  }
  return next;
}

function notifyServiceFailed(svc) {
  try {
    NOTIFY.emit('service.failed', {
      serviceId: svc.id, name: svc.name, engine: svc.engine, error: svc.error || '未知错误',
    }).catch(function () {});
  } catch (e) { /* 通知失败不影响状态对账 */ }
}

function newServiceRecord(input, extra) {
  extra = extra || {};
  const id = extra.id || ('svc-' + crypto.randomBytes(6).toString('hex'));
  // 本地引擎（vLLM / llama.cpp）默认自动生成端点访问令牌；external 沿用调用方输入的远端 Key
  const apiKey = input.apiKey || (input.engine && input.engine !== 'external' ? crypto.randomBytes(24).toString('hex') : '');
  return {
    id: id,
    name: input.name,
    engine: input.engine,
    serverId: input.serverId || null,
    serverLabel: extra.serverLabel || '',
    port: input.port || 0,
    modelId: input.modelId || null,
    modelPath: input.modelPath || null,
    servedModelName: defaultServedName({ id: id, servedModelName: input.servedModelName || '' }),
    apiBase: input.apiBase || null,
    apiKey: apiKey,
    config: input.config || {},
    status: 'starting',
    error: null,
    health: 0,
    createdAt: Date.now(),
    startedAt: null,
    stoppedAt: null,
    finishedAt: null,
    lastCheckAt: null,
  };
}

/**
 * 端口冲突与 vLLM 显存配额检查（同服务器、处于 starting/running 的服务参与计算）。
 * 返回 null 表示通过，否则返回错误消息。
 */
function checkServiceConflicts(servicesFile, candidate, excludeId) {
  if (!candidate || candidate.engine === 'external') return null;
  const list = listServices(servicesFile).filter(function (s) {
    return s && s.id !== excludeId && s.engine !== 'external' &&
      s.serverId === candidate.serverId &&
      (s.status === 'starting' || s.status === 'running');
  });
  const port = Number(candidate.port);
  for (const s of list) {
    if (Number(s.port) === port) {
      return '端口 ' + port + ' 已被服务「' + (s.name || s.id) + '」占用，请换一个端口或先停止该服务';
    }
  }
  if (candidate.engine === 'vllm') {
    const utilOf = function (s) {
      const c = s.config || {};
      return (s.engine === 'vllm' && typeof c.gpuMemoryUtilization === 'number') ? c.gpuMemoryUtilization : 0;
    };
    const used = list.reduce(function (acc, s) { return acc + utilOf(s); }, 0);
    const mine = utilOf(candidate);
    if (used + mine > 1 + 1e-9) {
      const fmt = function (n) { return String(Math.round(n * 100) / 100); };
      return '显存配额超限：该服务器上运行中/启动中的 vLLM 服务已配置显存占比 ' + fmt(used) +
        '，再加本服务 ' + fmt(mine) + ' 会超过 1.0（可调低 gpuMemoryUtilization 或先停止其它服务）';
    }
  }
  return null;
}

/**
 * 创建并启动服务：
 *   - 已登记模型（modelId）→ 校验为 completed，serverId/modelPath 取自模型记录；
 *   - 手动模型路径 → 走 serverId 对应训练服务器；
 *   - external → 直接探测端点。
 */
async function createService(opts) {
  const input = opts.input || {};
  const servicesFile = opts.servicesFile;
  const models = opts.models || null;
  const io = opts.io || null;
  const server = opts.server || null;
  const fetchImpl = opts.fetchImpl;
  const v = validateServiceInput(input);
  if (v.error) throw httpError(400, v.error);
  const val = v.value;
  let modelPath = val.modelPath;
  let modelId = val.modelId;
  let serverId = val.serverId;
  let serverLabel = opts.serverLabel || (server ? (server.name || server.id || '') : '');
  // 调用方（路由层）已按 modelId 解析出 serverId/modelPath/serverLabel 时可不传 models，直接信任传入值
  if (val.engine !== 'external' && modelId && models && typeof models.find === 'function') {
    const m = models.find(function (x) { return x && x.id === modelId; });
    if (!m) throw httpError(404, '模型不存在：' + modelId);
    if (m.status !== 'completed') throw httpError(400, '仅已导出完成的模型可以启动推理服务（当前状态：' + (m.status || '未知') + '）');
    if (m.serverId && serverId && m.serverId !== serverId) throw httpError(400, '服务必须运行在模型所在的训练服务器上');
    serverId = m.serverId || serverId;
    modelPath = m.exportDir || ('exports/' + m.jobId);
    if (!serverLabel) serverLabel = m.serverLabel || '';
  }
  if (val.engine !== 'external' && !server && opts.server) {
    // 调用方传入的是按 val.serverId 找到的 server
  }
  if (val.engine !== 'external' && !opts.io) throw httpError(400, '训练服务器配置不存在');
  const rec = newServiceRecord(Object.assign({}, val, {
    serverId: serverId || null, modelId: modelId || null, modelPath: modelPath || null,
  }), { serverLabel: serverLabel });
  const conflict = checkServiceConflicts(servicesFile, rec, rec.id);
  if (conflict) throw httpError(409, conflict);
  saveService(servicesFile, rec);
  try {
    if (val.engine === 'external') {
      const probe = await probeExternal(rec, fetchImpl);
      const next = Object.assign({}, rec, { status: probe.ok ? 'running' : 'failed', health: probe.ok ? 200 : 0, error: probe.ok ? null : ('无法连接外部端点：' + (probe.error || '健康探测失败')), startedAt: probe.ok ? Date.now() : null, lastCheckAt: Date.now() });
      saveService(servicesFile, next);
      return next;
    }
    const cmdLine = buildServeCommand(rec, io);
    await io.startDetached(runIdOf(rec), cmdLine);
    return rec;
  } catch (e) {
    const failed = Object.assign({}, rec, { status: 'failed', error: String((e && e.message) || e) });
    saveService(servicesFile, failed);
    throw httpError(500, '服务启动失败：' + failed.error);
  }
}

/** 重启一条已停止/失败的服务（复用记录，清空错误与退出状态） */
async function restartService(opts) {
  const svc = opts.service;
  const servicesFile = opts.servicesFile;
  const io = opts.io;
  if (!svc) throw httpError(404, '服务不存在');
  if (svc.status === 'starting' || svc.status === 'running') throw httpError(409, '服务正在运行或启动中，请先停止');
  if (isExternal(svc)) {
    const probe = await probeExternal(svc, opts.fetchImpl);
    const next = Object.assign({}, svc, { status: probe.ok ? 'running' : 'failed', health: probe.ok ? 200 : 0, error: probe.ok ? null : ('无法连接外部端点：' + (probe.error || '健康探测失败')), startedAt: probe.ok ? Date.now() : null, stoppedAt: null, finishedAt: null, lastCheckAt: Date.now() });
    saveService(servicesFile, next);
    return next;
  }
  if (!io) throw httpError(400, '训练服务器配置不存在');
  const next = Object.assign({}, svc, { status: 'starting', error: null, health: 0, startedAt: null, stoppedAt: null, finishedAt: null, lastCheckAt: null });
  const conflict = checkServiceConflicts(servicesFile, next, svc.id);
  if (conflict) throw httpError(409, conflict);
  saveService(servicesFile, next);
  try {
    await io.startDetached(runIdOf(next), buildServeCommand(next, io));
    return next;
  } catch (e) {
    const failed = Object.assign({}, next, { status: 'failed', error: String((e && e.message) || e) });
    saveService(servicesFile, failed);
    throw httpError(500, '服务启动失败：' + failed.error);
  }
}

/** 停止服务（external 只改状态；本地引擎杀进程树，尽力而为） */
async function stopService(opts) {
  const svc = opts.service;
  const servicesFile = opts.servicesFile;
  const io = opts.io;
  if (!svc) throw httpError(404, '服务不存在');
  if (!isExternal(svc) && io && (svc.status === 'starting' || svc.status === 'running')) {
    try { await io.stopDetached(runIdOf(svc)); } catch (e) { /* 尽力而为，状态仍落 stopped */ }
  }
  const next = Object.assign({}, svc, { status: 'stopped', health: 0, error: null, stoppedAt: Date.now() });
  saveService(servicesFile, next);
  return next;
}

function buildChatPayload(svc, prompt, opts) {
  opts = opts || {};
  const maxTokens = Number(opts.maxTokens);
  const temperature = Number(opts.temperature);
  return {
    model: opts.model || defaultServedName(svc),
    messages: [{ role: 'user', content: String(prompt) }],
    max_tokens: Number.isFinite(maxTokens) && maxTokens > 0 ? Math.min(Math.floor(maxTokens), 8192) : 512,
    temperature: Number.isFinite(temperature) && temperature >= 0 && temperature <= 2 ? temperature : 0.7,
    stream: false,
  };
}

function extractContent(text) {
  let data;
  try { data = JSON.parse(String(text || '')); } catch (e) {
    throw httpError(502, '推理服务返回非 JSON 内容：' + String(text || '').slice(0, 200));
  }
  if (data && data.error) {
    const msg = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
    throw httpError(502, '推理服务报错：' + msg);
  }
  const c = data && Array.isArray(data.choices) && data.choices[0];
  const content = c && c.message && typeof c.message.content === 'string' ? c.message.content : (c && typeof c.text === 'string' ? c.text : null);
  if (content === null) throw httpError(502, '推理服务响应缺少 choices[0].message.content');
  return content;
}

/** 代理一次对话：本地引擎经远端 curl 打 127.0.0.1:<port>；external 从平台直连 */
async function chatWithService(opts) {
  const svc = opts.service;
  const io = opts.io;
  const servicesFile = opts.servicesFile;
  const prompt = String(opts.prompt || '').trim();
  if (!svc) throw httpError(404, '服务不存在');
  if (svc.status !== 'running') throw httpError(400, '服务未运行（当前状态：' + (svc.status || '未知') + '），请先启动并等待就绪');
  if (!prompt) throw httpError(400, 'prompt 不能为空');
  const payload = buildChatPayload(svc, prompt.slice(0, 4000), opts);
  if (isExternal(svc)) {
    const f = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!f) throw httpError(500, '当前 Node 版本不支持 fetch');
    let res, text;
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (svc.apiKey) headers.Authorization = 'Bearer ' + svc.apiKey;
      res = await f(apiBaseOf(svc) + '/chat/completions', { method: 'POST', headers: headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(CHAT_TIMEOUT_MS) });
      text = await res.text();
    } catch (e) {
      // 可能是 mock 只实现了 text()
      if (e && e.name === 'TypeError' && res && typeof res.json === 'function') {
        const j = await res.json().catch(function () { return null; });
        return { ok: true, output: extractContent(JSON.stringify(j || {})) };
      }
      throw httpError(502, '调用外部端点失败：' + String((e && e.message) || e));
    }
    const content = extractContent(text);
    return { ok: true, output: content };
  }
  if (!io) throw httpError(400, '训练服务器配置不存在');
  const runId = runIdOf(svc);
  const chatFile = 'jobs/' + runId + '.chat.json';
  await io.write(chatFile, JSON.stringify(payload));
  let out;
  try {
    let cmd = 'cd ' + io.wq(io.workdir) + ' && curl -s -m 170 -X POST ' + io.shq('http://127.0.0.1:' + svc.port + '/v1/chat/completions') +
      ' -H \'Content-Type: application/json\'';
    if (svc.apiKey) cmd += ' -H ' + io.shq('Authorization: Bearer ' + svc.apiKey);
    cmd += ' --data-binary @' + chatFile + '; rc=$?; rm -f ' + chatFile + '; exit $rc';
    out = await io.exec(cmd, CHAT_TIMEOUT_MS);
  } catch (e) {
    throw httpError(502, '调用推理服务失败：' + String((e && e.message) || e));
  }
  const content = extractContent(out && out.stdout);
  return { ok: true, output: content };
}

async function readServiceLog(opts) {
  const svc = opts.service;
  const io = opts.io;
  const lines = Math.max(1, Math.min(parseInt(opts.lines, 10) || 300, 2000));
  if (!svc) throw httpError(404, '服务不存在');
  if (isExternal(svc)) return { log: '', totalLines: 0, note: '外部端点无本地日志' };
  if (!io) throw httpError(400, '训练服务器配置不存在');
  const runId = runIdOf(svc);
  const cmd = 'cd ' + io.wq(io.workdir) + ' && L=logs/' + runId + '.log; [ -f "$L" ] && wc -l < "$L"; tail -n ' + lines + ' "$L" 2>/dev/null';
  const out = await io.exec(cmd, 30000);
  const stdout = String((out && out.stdout) || '');
  const nl = stdout.indexOf('\n');
  if (nl < 0) return { log: stdout, totalLines: 0 };
  const totalLines = parseInt(stdout.slice(0, nl).trim(), 10) || 0;
  let log = stdout.slice(nl + 1);
  const maxLen = 200000;
  if (log.length > maxLen) log = log.slice(log.length - maxLen);
  return { log: log, totalLines: totalLines };
}

async function deleteService(opts) {
  const svc = opts.service;
  const io = opts.io;
  const servicesFile = opts.servicesFile;
  if (!svc) throw httpError(404, '服务不存在');
  let warning = null;
  if (!isExternal(svc) && io && (svc.status === 'starting' || svc.status === 'running')) {
    try { await io.stopDetached(runIdOf(svc)); }
    catch (e) { warning = '停止服务失败：' + String((e && e.message) || e); }
  }
  if (!isExternal(svc) && io) {
    try {
      const runId = runIdOf(svc);
      const cmd = 'cd ' + io.wq(io.workdir) + ' && rm -f logs/' + runId + '.log logs/' + runId + '.exit run/' + runId + '.pid jobs/' + runId + '.chat.json jobs/' + runId + '.serve.sh 2>/dev/null; echo cleaned';
      await io.exec(cmd, 30000);
    } catch (e) { warning = warning || ('清理远端日志失败：' + String((e && e.message) || e)); }
  }
  removeServiceRecord(servicesFile, svc.id);
  return { ok: true, warning: warning };
}

module.exports = {
  isSafeServiceId, listServices, getService, saveService, sanitizeService,
  validateServiceInput, buildServeCommand, statusProbeCommand, parseProbe,
  newServiceRecord, createService, refreshService, restartService, stopService,
  chatWithService, buildChatPayload, extractContent, readServiceLog, deleteService,
  probeExternal, isExternal, defaultServedName, getServiceToken, checkServiceConflicts, parseGpuLines, ENGINES,
};

/** 返回可复制的端点令牌信息（仅在有权限的会话内调用） */
function getServiceToken(svc) {
  if (!svc) return { hasApiKey: false, apiKey: '' };
  return { hasApiKey: !!svc.apiKey, apiKey: svc.apiKey || '' };
}
