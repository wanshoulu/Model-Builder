/**
 * 自定义确定性评分器：把「规则 → 逐样本 pass/fail → 通过率 + Wilson CI」
 * 应用到评估结果上，作为内建指标（accuracy/exact_match/...）的补充。
 *
 * 支持的规则类型（均只使用预测文本，不执行用户代码）：
 *  - contains / not_contains：子串匹配（默认忽略大小写）
 *  - equals：去首尾空白后完全相等
 *  - regex：正则匹配（JS RegExp，pattern 长度上限 500，编译失败直接抛错）
 *  - json：预测可被 JSON.parse
 *  - length：字符长度满足 [min, max]
 *
 * 纯函数：不读写文件、不发网络请求，便于单测。
 */

'use strict';

const M = require('./eval-metrics');

const TYPES = ['contains', 'not_contains', 'equals', 'regex', 'json', 'length'];
const MAX_RULES = 12;
const MAX_PATTERN = 500;

function normalizeRule(rule) {
  const r = rule && typeof rule === 'object' ? rule : {};
  const name = String(r.name == null ? '' : r.name).trim().slice(0, 60);
  if (!name) throw new Error('自定义评分器缺少 name');
  if (TYPES.indexOf(r.type) < 0) throw new Error('自定义评分器类型无效：' + name + '（可选 ' + TYPES.join('/') + '）');
  const out = { name: name, type: r.type, ignoreCase: r.ignoreCase !== false };
  if (r.type === 'length') {
    out.min = r.min == null || r.min === '' ? null : Number(r.min);
    out.max = r.max == null || r.max === '' ? null : Number(r.max);
    if (out.min != null && !Number.isFinite(out.min)) throw new Error('自定义评分器 min 无效：' + name);
    if (out.max != null && !Number.isFinite(out.max)) throw new Error('自定义评分器 max 无效：' + name);
    if (out.min == null && out.max == null) throw new Error('自定义评分器 length 需要 min 或 max：' + name);
    if (out.min != null && out.max != null && out.min > out.max) throw new Error('自定义评分器 min > max：' + name);
  } else if (r.type !== 'json') {
    out.pattern = String(r.pattern == null ? '' : r.pattern);
    if (!out.pattern) throw new Error('自定义评分器缺少 pattern：' + name);
    if (out.pattern.length > MAX_PATTERN) throw new Error('自定义评分器 pattern 过长（上限 ' + MAX_PATTERN + '）：' + name);
    if (r.type === 'regex') {
      try { new RegExp(out.pattern, out.ignoreCase ? 'i' : ''); }
      catch (e) { throw new Error('自定义评分器正则无效（' + name + '）：' + e.message); }
    }
  }
  return out;
}

/** 解析 UI 文本：每行「名称:正则表达式」 */
function parseScorerText(text) {
  const lines = String(text || '').split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
  return lines.map(function (line) {
    const m = line.match(/^([^:：]+)[:：]([\s\S]+)$/);
    if (!m) throw new Error('自定义评分器格式应为「名称:正则表达式」，例如：含数字:\\d+');
    return normalizeRule({ name: m[1].trim(), type: 'regex', pattern: m[2].trim() });
  });
}

function matchRule(rule, prediction) {
  const raw = prediction == null ? '' : String(prediction);
  const pred = rule.ignoreCase ? raw.toLowerCase() : raw;
  switch (rule.type) {
    case 'contains': {
      const pat = rule.ignoreCase ? rule.pattern.toLowerCase() : rule.pattern;
      return pred.indexOf(pat) >= 0;
    }
    case 'not_contains': {
      const pat = rule.ignoreCase ? rule.pattern.toLowerCase() : rule.pattern;
      return pred.indexOf(pat) < 0;
    }
    case 'equals': {
      const pat = rule.ignoreCase ? rule.pattern.toLowerCase() : rule.pattern;
      return pred.trim() === pat.trim();
    }
    case 'regex': return new RegExp(rule.pattern, rule.ignoreCase ? 'i' : '').test(raw);
    case 'json': { try { JSON.parse(raw); return true; } catch (e) { return false; } }
    case 'length': {
      const len = raw.length;
      if (rule.min != null && len < rule.min) return false;
      if (rule.max != null && len > rule.max) return false;
      return true;
    }
  }
  return false;
}

/**
 * 对评估行应用规则列表。
 * @param rows [{id, gold, prediction}]（只统计有标准答案的行，与内建指标同分母）
 * @param rules [{name, type, pattern?, min?, max?, ignoreCase?}]
 * @returns [{name, type, n, passed, passRate, passRateCI95, perSample?...}]
 */
function scoreRows(rows, rules) {
  const list = Array.isArray(rules) ? rules : [];
  if (!list.length) return [];
  if (list.length > MAX_RULES) throw new Error('自定义评分器数量过多（上限 ' + MAX_RULES + '）');
  const norm = list.map(normalizeRule);
  const validRows = (rows || []).filter(function (r) { return r && r.gold != null && String(r.gold) !== ''; });
  const n = validRows.length;
  return norm.map(function (rule) {
    const flags = validRows.map(function (r) { return matchRule(rule, r.prediction); });
    const passed = flags.filter(Boolean).length;
    const ci = M.wilsonInterval(passed, n);
    return {
      name: rule.name, type: rule.type,
      pattern: rule.pattern == null ? null : rule.pattern,
      min: rule.min, max: rule.max, ignoreCase: rule.ignoreCase,
      n: n, passed: passed, passRate: n ? passed / n : null,
      passRateCI95: n ? ci : null,
      perSample: validRows.slice(0, 50).map(function (r, i) {
        return { id: r.id, pass: flags[i], prediction: r.prediction == null ? null : String(r.prediction).slice(0, 200) };
      })
    };
  });
}

module.exports = { TYPES, MAX_RULES, MAX_PATTERN, normalizeRule, parseScorerText, matchRule, scoreRows };
