/**
 * LLM-as-judge 评估：对逐样本预测按评分标准（rubric）打分。
 *
 * 设计要点：
 *  - 纯逻辑 + 注入 generate(messages, opts) -> Promise<string>，不绑定任何云厂商，
 *    便于单测与替换后端（cloud 自动路由 / remote OpenAI 兼容 / 任意自定义实现）。
 *  - 分批送审（默认 5 条/批，上限 20），要求裁判严格输出 JSON 数组；
 *    单批失败只记 warning 并把该批样本计入 failed，不让整次评估失败。
 *  - 通过率用 Wilson 95% 区间（与分类 accuracy 同口径），均分用 t 分布 95% 区间；
 *    逐样本 score/pass/reason 留痕，供人工复核与报告追溯。
 */

'use strict';

const M = require('./eval-metrics');
const S = require('./experiment-stats');

const DEFAULT_RUBRIC = '判断模型回答是否在语义上正确回应了问题，并且与标准答案的关键信息一致（可接受同义表述与等价数字；关键事实或数值错误记为不通过）。';
const MAX_SAMPLES = 500;
const MAX_BATCH = 20;
const DEFAULT_BATCH = 5;
const DEFAULT_THRESHOLD = 0.6;

function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

/** 裁判分数归一化：<=1 视为 0-1，>1 视为 0-10 分制 */
function normScore(v) {
  let s = Number(v);
  if (!Number.isFinite(s)) return null;
  if (s > 1) s = s / 10;
  return clamp(s, 0, 1);
}

/** 从裁判文本中抽取 JSON 数组（剥掉 <think> 段，取最外层 []） */
function extractJsonArray(text) {
  const s = String(text == null ? '' : text).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const a = s.indexOf('['), b = s.lastIndexOf(']');
  if (a < 0 || b <= a) throw new Error('裁判响应中未找到 JSON 数组');
  let arr;
  try { arr = JSON.parse(s.slice(a, b + 1)); }
  catch (e) { throw new Error('裁判响应 JSON 解析失败：' + e.message); }
  if (!Array.isArray(arr)) throw new Error('裁判响应不是 JSON 数组');
  return arr;
}

/** 构造发给裁判的 messages */
function buildMessages(batch, rubric) {
  const items = (batch || []).map(function (r, i) {
    return {
      i: i,
      question: String(r && r.question != null ? r.question : '').slice(0, 800),
      gold: String(r && r.gold != null ? r.gold : '').slice(0, 800),
      prediction: String(r && r.prediction != null ? r.prediction : '(弃权)').slice(0, 1200)
    };
  });
  const sys = '你是严格的模型评估裁判。请依据评分标准逐条判断模型预测是否合格，给出 0-10 的分数（10 表示完全正确，0 表示完全错误）。' +
    '只输出一个 JSON 数组，不要输出任何其他文字。数组长度必须等于输入样本数，顺序与样本编号 i 一致，元素格式：{"i":0,"score":8,"reason":"简短理由"}。';
  const user = '评分标准：' + (rubric || DEFAULT_RUBRIC) + '\n\n待评样本（JSON）：\n' + JSON.stringify(items);
  return [{ role: 'system', content: sys }, { role: 'user', content: user }];
}

/** 解析裁判输出为 {i: {score, pass, reason}}（越界/重复/非法条目丢弃） */
function parseJudgements(text, expected, threshold) {
  const arr = Array.isArray(text) ? text : extractJsonArray(text);
  const th = Number.isFinite(Number(threshold)) ? Number(threshold) : DEFAULT_THRESHOLD;
  const out = {};
  arr.forEach(function (it) {
    if (!it || typeof it !== 'object') return;
    const i = Number(it.i);
    if (!Number.isInteger(i) || i < 0 || i >= expected || out[i]) return;
    const score = normScore(it.score);
    if (score == null) return;
    out[i] = { score: score, pass: score >= th, reason: String(it.reason == null ? '' : it.reason).slice(0, 300) };
  });
  return out;
}

/** 汇总：通过率（Wilson CI）+ 均分（t CI）+ 逐样本留痕 */
function aggregate(perSample, n, opts) {
  const o = opts || {};
  const th = Number.isFinite(Number(o.passThreshold)) ? Number(o.passThreshold) : DEFAULT_THRESHOLD;
  const judged = perSample.length;
  const passCount = perSample.filter(function (p) { return p.pass; }).length;
  const desc = S.describe(perSample.map(function (p) { return p.score; }));
  const ci = judged ? M.wilsonInterval(passCount, judged) : { low: null, high: null };
  return {
    enabled: true, status: judged ? 'succeeded' : 'failed',
    backend: o.backend || 'cloud', model: o.model || '',
    rubric: o.rubric || DEFAULT_RUBRIC, passThreshold: th,
    n: n, judged: judged, failed: n - judged, passCount: passCount,
    passRate: judged ? passCount / judged : null,
    passRateCI95: judged ? ci : null,
    meanScore: judged ? desc.mean : null,
    scoreCI95: desc.ci95 || null,
    details: { perSample: perSample.slice(0, 200) }
  };
}

/**
 * 运行 LLM judge。
 * @param rows [{id, question?, gold, prediction}]
 * @param opts {generate, rubric, maxSamples, batchSize, passThreshold, backend, model, baseUrl, apiKey, timeoutMs, onProgress}
 *             generate(messages, genOpts) -> Promise<string>（必填）
 */
async function runJudge(rows, opts) {
  const o = opts || {};
  if (typeof o.generate !== 'function') throw new Error('LLM judge 缺少 generate 回调');
  const all = Array.isArray(rows) ? rows : [];
  if (!all.length) throw new Error('没有可评审的样本');
  const maxSamples = clamp(parseInt(o.maxSamples, 10) || Math.min(all.length, MAX_SAMPLES), 1, MAX_SAMPLES);
  const limit = all.slice(0, maxSamples);
  const th = Number.isFinite(Number(o.passThreshold)) ? Number(o.passThreshold) : DEFAULT_THRESHOLD;
  const batchSize = clamp(parseInt(o.batchSize, 10) || DEFAULT_BATCH, 1, MAX_BATCH);
  const startedAt = Date.now();
  const perSample = [], failedIds = [], warnings = [];

  for (let off = 0; off < limit.length; off += batchSize) {
    const batch = limit.slice(off, off + batchSize);
    let judgements = {};
    try {
      const text = await o.generate(buildMessages(batch, o.rubric || DEFAULT_RUBRIC), {
        backend: o.backend || 'cloud',
        model: o.model, baseUrl: o.baseUrl, apiKey: o.apiKey,
        temperature: 0, maxTokens: Math.min(Number(o.maxTokens) || 1600, 4000),
        timeoutMs: Number(o.timeoutMs) || 120000
      });
      judgements = parseJudgements(text, batch.length, th);
    } catch (e) {
      warnings.push('第 ' + (Math.floor(off / batchSize) + 1) + ' 批评审失败：' + String((e && e.message) || e).slice(0, 200));
    }
    batch.forEach(function (r, i) {
      const j = judgements[i];
      if (j) {
        perSample.push({
          id: r && r.id != null ? r.id : String(off + i),
          gold: r && r.gold != null ? String(r.gold) : '',
          prediction: r && r.prediction != null ? String(r.prediction) : '',
          score: j.score, pass: j.pass, reason: j.reason
        });
      } else failedIds.push(r && r.id != null ? r.id : String(off + i));
    });
    if (typeof o.onProgress === 'function') {
      try { o.onProgress(off + batch.length, limit.length); } catch (e) {}
    }
  }

  const res = aggregate(perSample, limit.length, o);
  res.failedIds = failedIds.slice(0, 100);
  res.warnings = warnings;
  if (res.failed) warnings.push('有 ' + res.failed + '/' + res.n + ' 条样本未得到有效裁判结果，不计入通过率分母。');
  res.startedAt = startedAt;
  res.finishedAt = Date.now();
  res.method = 'LLM-as-judge：batch=' + batchSize + '，裁判只打分不参与任何统计计算；passRate = pass/judged（Wilson 95% CI），meanScore 为 0-1 归一化均分（t 95% CI）。分数 0-10 分制会自动除以 10。';
  return res;
}

module.exports = {
  DEFAULT_RUBRIC, MAX_SAMPLES, MAX_BATCH, DEFAULT_BATCH, DEFAULT_THRESHOLD,
  normScore, extractJsonArray, buildMessages, parseJudgements, aggregate, runJudge
};
