/**
 * 标准基准执行（lm-evaluation-harness）：参数校验、任务清单、结果解析。
 * 纯函数模块，不依赖 HTTP / 文件系统，便于单测。
 *
 * 对标 lm-eval CLI：
 *   python -m lm_eval --model hf --model_args pretrained=<base>,peft=<adapter> \
 *     --tasks mmlu,ceval,gsm8k --limit 200 --batch_size 8 --output_path <dir>/results.json
 */
'use strict';

// 内置常用标准基准（lm-eval 任务名）；其余 lm-eval 任务名也可自定义传入
const BUILTIN = {
  mmlu: { label: 'MMLU', metric: 'acc', desc: '多学科选择题（英文，57 学科）' },
  ceval: { label: 'C-Eval', metric: 'acc', desc: '中文综合考试选择题' },
  gsm8k: { label: 'GSM8K', metric: 'exact_match', desc: '小学数学应用题（生成式）' },
};

const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** 解析任务列表（数组或逗号/空白分隔文本）并校验任务名 */
function parseTasks(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(/[\s,]+/);
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const s = String(arr[i] == null ? '' : arr[i]).trim();
    if (!s) continue;
    if (!TASK_RE.test(s)) throw new Error('任务名非法（仅允许字母数字 _ . -）：' + s.slice(0, 40));
    if (out.indexOf(s) < 0) out.push(s);
  }
  if (!out.length) throw new Error('请至少选择一个标准基准任务（如 mmlu / ceval / gsm8k）');
  if (out.length > 10) throw new Error('一次最多运行 10 个基准任务');
  return out;
}

/**
 * 规整基准运行参数：
 *  tasks       任务数组（默认 mmlu）
 *  limit       每任务最多样本数，0=全量（默认 200，上限 50000）
 *  batchSize   批大小（1-128，默认 8）
 *  device      auto | cuda | cpu（默认 auto，不传 --device）
 *  numFewshot  few-shot 数（null=用 lm-eval 任务默认；0-10）
 *  timeoutMin  运行超时分钟（0=自动；1-1440）
 */
function normalizeOpts(p) {
  const o = p && typeof p === 'object' ? p : {};
  const tasks = parseTasks(o.tasks != null && o.tasks !== '' ? o.tasks : 'mmlu');
  const rawLimit = o.limit == null || o.limit === '' ? 200 : parseInt(o.limit, 10);
  if (!Number.isFinite(rawLimit) || rawLimit < 0 || rawLimit > 50000) throw new Error('limit 需为 0-50000 的整数（0=全量）');
  const limit = rawLimit;
  const rawBatch = o.batchSize == null || o.batchSize === '' ? 8 : parseInt(o.batchSize, 10);
  if (!Number.isFinite(rawBatch) || rawBatch < 1 || rawBatch > 128) throw new Error('batchSize 需为 1-128 的整数');
  const batchSize = rawBatch;
  const device = String(o.device == null ? 'auto' : o.device).trim().toLowerCase() || 'auto';
  if (['auto', 'cuda', 'cpu'].indexOf(device) < 0) throw new Error('device 仅支持 auto / cuda / cpu');
  let numFewshot = null;
  if (o.numFewshot != null && o.numFewshot !== '') {
    const nf = parseInt(o.numFewshot, 10);
    if (!Number.isFinite(nf) || nf < 0 || nf > 10) throw new Error('numFewshot 需为 0-10 的整数');
    numFewshot = nf;
  }
  let timeoutMin = 0;
  if (o.timeoutMin != null && o.timeoutMin !== '') {
    const tm = parseInt(o.timeoutMin, 10);
    if (!Number.isFinite(tm) || tm < 1 || tm > 1440) throw new Error('timeoutMin 需为 1-1440 的整数（0/留空=自动）');
    timeoutMin = tm;
  }
  return { tasks, limit, batchSize, device, numFewshot, timeoutMin };
}

/** 按任务名与指标名挑主指标（优先内置任务的惯用指标，否则取第一个非 stderr 指标） */
function primaryMetric(task, metrics) {
  const pref = BUILTIN[task] && BUILTIN[task].metric;
  if (pref && metrics && metrics[pref] != null) return { metric: pref, value: metrics[pref] };
  const keys = metrics ? Object.keys(metrics) : [];
  if (!keys.length) return null;
  return { metric: keys[0], value: metrics[keys[0]] };
}

/**
 * 解析 lm-evaluation-harness results JSON：
 *   { results: { mmlu: { "acc,none": 0.45, "acc_stderr,none": 0.01, alias: "mmlu" } }, "n-shot": { mmlu: 5 }, configs }
 * 返回 { results: [{ task, metrics, stderr, primary, nShot }], raw, configs }
 */
function parseResultsJson(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t) throw new Error('基准结果为空');
  let obj;
  try { obj = JSON.parse(t); } catch (e) { throw new Error('基准结果 JSON 解析失败：' + e.message); }
  let resMap = null;
  if (obj && obj.results && typeof obj.results === 'object' && !Array.isArray(obj.results)) {
    resMap = obj.results;
  } else if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const keys = Object.keys(obj);
    if (keys.length && keys.every(function (k) { return obj[k] && typeof obj[k] === 'object' && !Array.isArray(obj[k]); })) resMap = obj;
  }
  if (!resMap) throw new Error('不是 lm-eval results JSON（缺少 results 对象）');
  const nshot = obj && obj['n-shot'] && typeof obj['n-shot'] === 'object' ? obj['n-shot'] : {};
  const results = [];
  Object.keys(resMap).forEach(function (task) {
    const cell = resMap[task];
    if (!cell || typeof cell !== 'object' || Array.isArray(cell)) return;
    const metrics = {}, stderr = {};
    Object.keys(cell).forEach(function (k) {
      const v = cell[k];
      if (typeof v !== 'number' && typeof v !== 'string') return;
      const num = Number(v);
      if (!Number.isFinite(num)) return;
      const base = String(k).split(',')[0].trim();
      if (!base || /alias/i.test(k)) return;
      if (/stderr/i.test(base)) { stderr[base.replace(/_stderr$/i, '')] = num; return; }
      metrics[base] = num;
    });
    const primary = primaryMetric(task, metrics);
    results.push({
      task: task, metrics: metrics, stderr: stderr, primary: primary,
      nShot: nshot[task] != null ? nshot[task] : (cell['n-shot'] != null ? cell['n-shot'] : null),
    });
  });
  if (!results.length) throw new Error('lm-eval results JSON 中没有可用的任务指标');
  return { results: results, raw: resMap, configs: (obj && obj.configs) || null };
}

/** 生成可直接喂给实验报告导入接口的 lm-eval 形状 JSON 文本 */
function importText(entry) {
  if (!entry || !entry.rawResults) return '';
  const obj = { results: entry.rawResults };
  if (entry.configs) obj.configs = entry.configs;
  return JSON.stringify(obj);
}

module.exports = { BUILTIN, parseTasks, normalizeOpts, primaryMetric, parseResultsJson, importText };
