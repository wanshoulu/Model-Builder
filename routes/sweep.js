/**
 * 超参扫描（Sweep）v1
 * 把「参数空间」展开成若干组参数（grid 网格 / random 随机且由 seed 确定），
 * 再由 model-training 路由的调度器按「同服务器同时只跑一个任务」的并发策略依次提交子任务。
 *
 * 无新依赖；数据落盘 data/model-training/sweeps/<id>.json，复用 json-store 原子写。
 *
 * 导出：
 *   PARAMS / DEFAULT_DIR / MAX_RUNS
 *   parseSpaceText(text)  文本空间 -> 对象
 *   normalizeSpace(space) 校验并规范化 -> { space } | { error }
 *   expandRuns({ space, method, maxRuns, seed })
 *   createSweep(input, dir) -> { sweep } | { error }
 *   getSweep(id, dir) / listSweeps(dir) / saveSweep(sweep, dir) / deleteSweep(id, dir)
 *   cancelSweep(id, dir)
 *   syncWithJobs(sweep, jobs)  用任务状态同步 runs，返回是否有变化
 *   pickNextRun(sweep)  下一个 pending run
 *   summarize(sweep)  附带进度计数
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const STORE = require('./json-store');

const DEFAULT_DIR = path.join(__dirname, '..', 'data', 'model-training', 'sweeps');
const MAX_KEYS = 8;
const MAX_VALUES = 16;
const MAX_RUNS = 24;
const MAX_RUNS_HARD = 64;

// 允许被扫描的参数：范围与主任务后端校验保持一致（learningRate/rlcdLr 为 (0, max]）
const PARAMS = {
  learningRate: { min: 0, max: 1, gt: true },
  epochs: { min: 0.1, max: 100 },
  loraRank: { min: 1, max: 512, int: true },
  batchSize: { min: 1, max: 64, int: true },
  gradAccum: { min: 1, max: 128, int: true },
  cutoffLen: { min: 64, max: 65536, int: true },
  weightDecay: { min: 0, max: 1 },
  warmupRatio: { min: 0, max: 1 },
  loraDropout: { min: 0, max: 1 },
  loraAlpha: { min: 1, max: 512, int: true },
  rlcdSteps: { min: 1, max: 100000, int: true },
  rlcdLr: { min: 0, max: 0.01, gt: true },
  rlcdGroupSize: { min: 2, max: 64, int: true },
};

// 随扫参一起固化的基础配置字段（白名单，避免把任意请求字段写进子任务）
const BASE_FIELDS = [
  'modelName', 'template', 'stage', 'finetuningType', 'quantizationBit',
  'epochs', 'learningRate', 'loraRank', 'batchSize', 'gradAccum', 'cutoffLen',
  'loraAlpha', 'loraDropout', 'warmupRatio', 'weightDecay', 'seed',
  'trainMethod', 'rlcdSteps', 'rlcdLr', 'rlcdGroupSize', 'rlcdReward', 'rlcdCalibFrac',
  'evalConfig', 'modelPath', 'datasetDir',
];

function isSafeId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id);
}

function roundNum(v) {
  return Number(Number(v).toPrecision(12));
}

/**
 * 文本空间：
 *   learningRate=1e-4,3e-4,5e-4
 *   loraRank=8,16,32
 *   epochs=1:5:3          （min:max:steps，等距投影）
 * 多条之间用换行或分号分隔。
 */
function parseSpaceText(text) {
  const out = {};
  const src = String(text == null ? '' : text);
  const lines = src.split(/[\r\n;]+/).map(function (l) { return l.trim(); })
    .filter(function (l) { return l && l.charAt(0) !== '#'; });
  for (const line of lines) {
    const m = /^([A-Za-z][A-Za-z0-9_]*)\s*[=:]\s*(.*)$/.exec(line);
    if (!m) return { error: '无法解析空间第 "' + line + '" 行，应为 key=v1,v2 或 key=min:max:steps' };
    const key = m[1];
    const raw = m[2].trim();
    if (!raw) return { error: '参数 ' + key + ' 没有取值' };
    let values;
    const rm = /^(-?[\d.]+(?:e[-+]?\d+)?):(-?[\d.]+(?:e[-+]?\d+)?):(\d+)$/i.exec(raw);
    if (rm && !raw.includes(',')) {
      const a = Number(rm[1]);
      const b = Number(rm[2]);
      const n = Number(rm[3]);
      if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isInteger(n) || n < 1 || n > MAX_VALUES) {
        return { error: '参数 ' + key + ' 的等距范围 min:max:steps 不合法（steps 1..' + MAX_VALUES + '）' };
      }
      if (n === 1) values = [a];
      else {
        values = [];
        for (let i = 0; i < n; i++) values.push(roundNum(a + (b - a) * i / (n - 1)));
      }
    } else {
      values = raw.split(',').map(function (s) { return s.trim(); }).filter(function (s) { return s !== ''; }).map(Number);
    }
    if (values.some(function (v) { return !Number.isFinite(v); })) return { error: '参数 ' + key + ' 含非数值取值' };
    if (out[key]) return { error: '参数 ' + key + ' 重复' };
    out[key] = values;
  }
  if (!Object.keys(out).length) return { error: '参数空间不能为空，例如 learningRate=1e-4,3e-4' };
  return { space: out };
}

function normalizeSpace(space) {
  let obj = space;
  if (typeof obj === 'string') {
    const r = parseSpaceText(obj);
    if (r.error) return r;
    obj = r.space;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { error: '参数空间必须是对象或文本（learningRate=1e-4,3e-4）' };
  }
  const keys = Object.keys(obj);
  if (!keys.length) return { error: '参数空间不能为空' };
  if (keys.length > MAX_KEYS) return { error: '参数维度最多 ' + MAX_KEYS + ' 个' };
  const out = {};
  for (const key of keys) {
    const def = PARAMS[key];
    if (!def) return { error: '不支持扫描参数 ' + key + '（可扫描：' + Object.keys(PARAMS).join(', ') + '）' };
    let vals = obj[key];
    if (typeof vals === 'string' && vals.indexOf(',') >= 0) vals = vals.split(',');
    if (!Array.isArray(vals)) vals = [vals];
    vals = vals.map(function (s) { return Number(String(s).trim()); });
    if (!vals.length) return { error: '参数 ' + key + ' 没有取值' };
    if (vals.length > MAX_VALUES) return { error: '参数 ' + key + ' 的取值最多 ' + MAX_VALUES + ' 个' };
    const seen = {};
    const uniq = [];
    for (const v of vals) {
      if (!Number.isFinite(v)) return { error: '参数 ' + key + ' 含非数值取值' };
      if (def.gt ? v <= def.min : v < def.min || v > def.max) {
        return { error: '参数 ' + key + ' 取值 ' + v + ' 超出范围' + (def.gt ? ' (' : ' [') + def.min + ', ' + def.max + ']' };
      }
      if (def.int && !Number.isInteger(v)) return { error: '参数 ' + key + ' 必须是整数' };
      const k = String(v);
      if (!seen[k]) { seen[k] = 1; uniq.push(v); }
    }
    out[key] = uniq;
  }
  return { space: out };
}

function mulberry32(seed) {
  let a = (Number(seed) || 42) >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function expandRuns(opts) {
  const o = opts || {};
  const space = o.space || {};
  const keys = Object.keys(space);
  const method = o.method === 'random' ? 'random' : 'grid';
  const limit = Math.min(Math.max(Number(o.maxRuns) || 8, 1), MAX_RUNS_HARD);
  const lens = keys.map(function (k) { return space[k].length; });
  const total = lens.reduce(function (a, b) { return a * b; }, 1);
  const combos = [];
  function comboAt(i) {
    const params = {};
    let rem = i;
    for (let d = keys.length - 1; d >= 0; d--) {
      const n = lens[d];
      const idx = rem % n;
      rem = Math.floor(rem / n);
      params[keys[d]] = space[keys[d]][idx];
    }
    return params;
  }
  if (method === 'grid') {
    if (total <= 4096) {
      for (let i = 0; i < total; i++) combos.push(comboAt(i));
      if (combos.length > limit) {
        // 组合多于上限时等距抽样，保证覆盖空间两端与中间
        const picked = [];
        for (let j = 0; j < limit; j++) {
          const idx = Math.min(combos.length - 1, Math.floor(j * combos.length / limit));
          picked.push(combos[idx]);
        }
        return picked;
      }
      return combos;
    }
    // 超大网格：直接等距取索引
    for (let j = 0; j < limit; j++) combos.push(comboAt(Math.floor(j * total / limit)));
    return combos;
  }
  // random：确定性种子 + 不重复抽样
  const rand = mulberry32(o.seed);
  const picked = new Set();
  const out = [];
  const want = Math.min(limit, total);
  let guard = 0;
  while (out.length < want && guard < want * 20 + 100) {
    guard++;
    const idx = Math.floor(rand() * total);
    if (picked.has(idx)) continue;
    picked.add(idx);
    out.push(comboAt(idx));
  }
  // 极端情况下随机去重未凑齐，顺序补足
  let i2 = 0;
  while (out.length < want && i2 < total) {
    if (!picked.has(i2)) { picked.add(i2); out.push(comboAt(i2)); }
    i2++;
  }
  return out;
}

function sweepFile(id, dir) {
  return path.join(dir || DEFAULT_DIR, id + '.json');
}

function ensureDir(dir) {
  fs.mkdirSync(dir || DEFAULT_DIR, { recursive: true });
}

function saveSweep(sweep, dir) {
  sweep.updatedAt = Date.now();
  STORE.writeJsonSync(sweepFile(sweep.id, dir), sweep);
  return sweep;
}

function getSweep(id, dir) {
  if (!isSafeId(id)) return null;
  try { return STORE.readJson(sweepFile(id, dir), null) || null; } catch (e) { return null; }
}

function listSweeps(dir) {
  const d = dir || DEFAULT_DIR;
  let names = [];
  try { names = fs.readdirSync(d).filter(function (f) { return /^sw_[A-Za-z0-9]+\.json$/.test(f); }); } catch (e) { return []; }
  const out = [];
  for (const f of names) {
    try {
      const s = STORE.readJson(path.join(d, f), null);
      if (s && s.id) out.push(s);
    } catch (e) { /* 跳过损坏记录 */ }
  }
  out.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
  return out;
}

function createSweep(input, dir) {
  const p = input || {};
  const serverId = String(p.serverId || '').trim();
  const datasetId = String(p.datasetId || '').trim();
  if (!serverId) return { error: '请选择训练服务器' };
  if (!datasetId) return { error: '请选择数据集' };
  const src = p.base && typeof p.base === 'object' ? p.base : p;
  const base = {};
  for (const k of BASE_FIELDS) {
    if (src[k] !== undefined && src[k] !== null && src[k] !== '') base[k] = src[k];
  }
  if (!String(base.modelName || '').trim()) return { error: '请填写基座模型 modelName' };
  if (!String(base.template || '').trim()) return { error: '请填写对话模板 template' };
  base.stage = base.stage || 'sft';
  base.finetuningType = base.finetuningType || 'lora';

  const norm = normalizeSpace(p.space);
  if (norm.error) return { error: norm.error };
  const method = p.method === 'random' ? 'random' : 'grid';
  const maxRuns = Math.min(Math.max(Number(p.maxRuns) || 8, 1), MAX_RUNS);
  const seed = Number.isFinite(Number(p.seed)) ? Number(p.seed) : 42;
  const es = normalizeEarlyStop(p.earlyStop);
  if (es.error) return { error: es.error };
  const paramsList = expandRuns({ space: norm.space, method: method, maxRuns: maxRuns, seed: seed });
  if (!paramsList.length) return { error: '参数空间未展开出任何组合' };

  const id = 'sw_' + crypto.randomBytes(6).toString('hex');
  const sweep = {
    id: id,
    name: String(p.name || '').trim() || ('扫描 ' + new Date().toLocaleString()),
    serverId: serverId,
    datasetId: datasetId,
    method: method,
    seed: seed,
    maxRuns: maxRuns,
    space: norm.space,
    base: base,
    createdBy: String(p.createdBy || ''),
    earlyStop: es.earlyStop || null,
    status: 'queued',
    runs: paramsList.map(function (params, i) {
      return { index: i, params: params, status: 'pending', jobId: null };
    }),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  ensureDir(dir);
  saveSweep(sweep, dir);
  return { sweep: sweep };
}

function deleteSweep(id, dir) {
  if (!isSafeId(id)) return false;
  try { fs.unlinkSync(sweepFile(id, dir)); return true; } catch (e) { return false; }
}

function cancelSweep(id, dir) {
  const s = getSweep(id, dir);
  if (!s) return null;
  s.status = 'cancelled';
  s.cancelledAt = Date.now();
  for (const r of s.runs || []) {
    if (r.status === 'pending') r.status = 'cancelled';
  }
  saveSweep(s, dir);
  return s;
}

function pauseSweep(id, dir) {
  const s = getSweep(id, dir);
  if (!s) return null;
  if (s.status === 'cancelled' || s.status === 'completed' || s.status === 'paused') return s;
  s.status = 'paused';
  s.pausedAt = Date.now();
  saveSweep(s, dir);
  return s;
}

function resumeSweep(id, dir) {
  const s = getSweep(id, dir);
  if (!s) return null;
  if (s.status !== 'paused') return s;
  const runs = s.runs || [];
  const allTerminal = runs.every(function (r) {
    return r.status === 'completed' || r.status === 'failed' || r.status === 'stopped' || r.status === 'cancelled';
  });
  const hasRunning = runs.some(function (r) { return r.status === 'running'; });
  s.status = allTerminal ? 'completed' : (hasRunning ? 'running' : 'queued');
  if (allTerminal) s.finishedAt = Date.now();
  delete s.pausedAt;
  saveSweep(s, dir);
  return s;
}

function bestRun(sweep, jobs) {
  if (!sweep || !Array.isArray(jobs) || !jobs.length) return null;
  const map = {};
  jobs.forEach(function (j) { if (j && j.id) map[j.id] = j; });
  let best = null;
  for (const r of sweep.runs || []) {
    if (!r.jobId || r.status !== 'completed') continue;
    const j = map[r.jobId];
    const m = j && j.evaluation && j.evaluation.metrics;
    if (!m) continue;
    let key = null, val = null;
    if (m.taskType === 'classification' && Number.isFinite(m.accuracy)) { key = 'accuracy'; val = m.accuracy; }
    else if (m.taskType === 'generation' && Number.isFinite(m.exactMatch)) { key = 'exactMatch'; val = m.exactMatch; }
    else if (Number.isFinite(m.accuracy)) { key = 'accuracy'; val = m.accuracy; }
    if (key == null) continue;
    if (!best || val > best.value) best = { index: r.index, jobId: r.jobId, metric: key, value: val };
  }
  return best;
}

const RUN_FROM_JOB = { running: 'running', completed: 'completed', failed: 'failed', stopped: 'stopped' };

// ── 早停 / 剪枝（early stopping）─────────────────────────────────────────
// 规则：每条完成的子任务取评估指标（job.evaluation.metrics），若优于历史最优
// （超过 minDelta）则刷新最优；否则累计 noImprove。连续 patience 次无提升且还有
// pending 组合时，把剩余组合标记为 cancelled，扫描置 completed 并记录 stoppedEarly。
const EARLY_METRICS = {
  accuracy: { direction: 'higher', get: function (m) { return m && m.accuracy; } },
  exactMatch: { direction: 'higher', get: function (m) { return m && m.exactMatch; } },
  macroF1: { direction: 'higher', get: function (m) { return m && m.macroF1; } },
  weightedF1: { direction: 'higher', get: function (m) { return m && m.weightedF1; } },
  tokenF1: { direction: 'higher', get: function (m) { return m && m.tokenF1; } },
  rougeL: { direction: 'higher', get: function (m) { return m && m.rougeL; } },
  judgePassRate: { direction: 'higher', get: function (m) { return m && m.judge && m.judge.passRate; } },
  judgeMeanScore: { direction: 'higher', get: function (m) { return m && m.judge && m.judge.meanScore; } },
};
const EARLY_MAX_PATIENCE = 20;

function normalizeEarlyStop(input) {
  if (input == null || input === false) return { earlyStop: null };
  const p = input === true ? {} : input;
  if (typeof p !== 'object' || Array.isArray(p)) return { error: 'earlyStop 必须是对象或 true' };
  const metric = String(p.metric || 'accuracy');
  const def = EARLY_METRICS[metric];
  if (!def) return { error: '不支持早停指标 ' + metric + '（可选：' + Object.keys(EARLY_METRICS).join(', ') + '）' };
  const direction = p.direction === 'lower' ? 'lower' : (p.direction === 'higher' ? 'higher' : def.direction);
  const patience = p.patience == null ? 2 : Number(p.patience);
  if (!Number.isInteger(patience) || patience < 1 || patience > EARLY_MAX_PATIENCE) {
    return { error: 'earlyStop.patience 必须是 1..' + EARLY_MAX_PATIENCE + ' 的整数' };
  }
  const minDelta = p.minDelta == null ? 0 : Number(p.minDelta);
  if (!Number.isFinite(minDelta) || minDelta < 0 || minDelta > 1) return { error: 'earlyStop.minDelta 必须在 [0, 1] 之间' };
  return { earlyStop: { metric: metric, direction: direction, patience: patience, minDelta: minDelta } };
}

function earlyMetricValue(job, metric) {
  const def = EARLY_METRICS[metric];
  if (!def) return null;
  const m = job && job.evaluation && job.evaluation.metrics;
  const v = def.get(m);
  return Number.isFinite(v) ? v : null;
}

/**
 * 把完成的子任务指标并入早停状态；满足条件时剪掉剩余 pending 组合。
 * 幂等：每个 run 用 earlyEvaluated 标记，只会被计入一次。返回是否有改动。
 */
function applyEarlyStop(sweep, jobs) {
  if (!sweep || !sweep.earlyStop) return false;
  const rule = sweep.earlyStop;
  if (!EARLY_METRICS[rule.metric]) return false;
  const map = {};
  (jobs || []).forEach(function (j) { if (j && j.id) map[j.id] = j; });
  const runs = sweep.runs || [];
  const state = sweep.earlyStopState || { best: null, bestIndex: null, bestJobId: null, noImprove: 0, evaluated: 0 };
  let changed = false;
  for (const r of runs) {
    if (r.status !== 'completed' || !r.jobId || r.earlyEvaluated) continue;
    const v = earlyMetricValue(map[r.jobId], rule.metric);
    if (v == null) continue;
    r.earlyEvaluated = true;
    const better = state.best == null ||
      (rule.direction === 'lower' ? v < state.best - rule.minDelta : v > state.best + rule.minDelta);
    if (better) {
      state.best = v; state.bestIndex = r.index; state.bestJobId = r.jobId; state.noImprove = 0;
    } else {
      state.noImprove = (state.noImprove || 0) + 1;
    }
    state.evaluated = (state.evaluated || 0) + 1;
    changed = true;
  }
  const pending = runs.filter(function (r) { return r.status === 'pending'; });
  if (!sweep.stoppedEarly && state.noImprove >= rule.patience && pending.length) {
    pending.forEach(function (r) {
      r.status = 'cancelled';
      r.endedAt = Date.now();
      r.error = '早停：' + rule.metric + ' 连续 ' + rule.patience + ' 次未提升（最优 ' + state.best + '），未执行即裁剪';
    });
    sweep.status = 'completed';
    sweep.finishedAt = Date.now();
    sweep.stoppedEarly = true;
    sweep.earlyStoppedAt = Date.now();
    sweep.earlyStopReason = 'no_improve';
    changed = true;
  }
  if (changed || JSON.stringify(state) !== JSON.stringify(sweep.earlyStopState)) {
    sweep.earlyStopState = state;
    sweep.updatedAt = Date.now();
  }
  return changed;
}

function syncWithJobs(sweep, jobs) {
  if (!sweep) return false;
  const map = {};
  (jobs || []).forEach(function (j) { if (j && j.id) map[j.id] = j; });
  let changed = false;
  for (const r of sweep.runs || []) {
    if (!r.jobId) continue;
    if (r.status === 'completed' || r.status === 'failed' || r.status === 'stopped') continue;
    const j = map[r.jobId];
    if (!j) {
      // 子任务记录被删除：run 不能永远停在 running
      if (r.status === 'running') {
        r.status = 'stopped'; r.endedAt = Date.now(); r.error = '子任务记录已删除'; changed = true;
      }
      continue;
    }
    const st = RUN_FROM_JOB[j.status] || r.status;
    if (st !== r.status) {
      r.status = st; changed = true;
      if (j.status === 'completed' || j.status === 'failed' || j.status === 'stopped') {
        r.endedAt = j.finishedAt || Date.now();
      }
      if (j.status === 'failed' && j.error) r.error = String(j.error).slice(0, 300);
    }
  }
  const terminal = (sweep.runs || []).every(function (r) {
    return r.status === 'completed' || r.status === 'failed' || r.status === 'stopped' || r.status === 'cancelled';
  });
  if (terminal && sweep.status !== 'cancelled' && sweep.status !== 'completed' && sweep.status !== 'paused') {
    sweep.status = 'completed'; sweep.finishedAt = Date.now(); changed = true;
  }
  return changed;
}

function pickNextRun(sweep) {
  if (!sweep || sweep.status === 'cancelled' || sweep.status === 'completed' || sweep.status === 'paused') return null;
  const hasRunning = (sweep.runs || []).some(function (r) { return r.status === 'running'; });
  if (hasRunning) return null;
  return (sweep.runs || []).find(function (r) { return r.status === 'pending'; }) || null;
}

function summarize(sweep, jobs) {
  if (!sweep) return null;
  const runs = sweep.runs || [];
  const progress = { total: runs.length, pending: 0, running: 0, completed: 0, failed: 0, stopped: 0, cancelled: 0 };
  runs.forEach(function (r) { if (progress[r.status] != null) progress[r.status]++; });
  progress.done = progress.completed + progress.failed + progress.stopped + progress.cancelled;
  const cur = runs.find(function (r) { return r.status === 'running'; });
  const o = Object.assign({}, sweep);
  delete o.base;
  if (sweep.base) {
    o.base = {};
    for (const k of ['modelName', 'template', 'stage', 'finetuningType']) {
      if (sweep.base[k] != null) o.base[k] = sweep.base[k];
    }
  }
  o.progress = progress;
  o.currentJobId = cur ? cur.jobId : null;
  o.bestRun = bestRun(sweep, jobs);
  return o;
}

module.exports = {
  DEFAULT_DIR, PARAMS, MAX_RUNS, MAX_RUNS_HARD, MAX_KEYS, MAX_VALUES,
  EARLY_METRICS, EARLY_MAX_PATIENCE,
  parseSpaceText, normalizeSpace, expandRuns,
  createSweep, getSweep, listSweeps, saveSweep, deleteSweep, cancelSweep,
  pauseSweep, resumeSweep, bestRun,
  normalizeEarlyStop, earlyMetricValue, applyEarlyStop,
  syncWithJobs, pickNextRun, summarize,
};
