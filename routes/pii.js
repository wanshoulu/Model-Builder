'use strict';

// 轻量 PII 检测与脱敏（无依赖正则）：邮箱、手机号、身份证号、银行卡号、IP 地址。
// 不是完整的 DLP，只用于数据集提交/导入前的快速自查与可选脱敏副本。
const PATTERNS = [
  { id: 'email', label: '邮箱', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, mask: '[邮箱]' },
  { id: 'idcard', label: '身份证号', re: /(?<!\d)\d{17}[\dXx](?!\d)/g, mask: '[身份证号]' },
  { id: 'bankcard', label: '银行卡号', re: /(?<!\d)\d{16,19}(?!\d)/g, mask: '[银行卡号]' },
  { id: 'phone', label: '手机号', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, mask: '[手机号]' },
  { id: 'ip', label: 'IP 地址', re: /(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/g, mask: '[IP]' },
];

function emptyCounts() {
  const c = {};
  for (const p of PATTERNS) c[p.id] = 0;
  return c;
}

function detectText(text) {
  let s = String(text == null ? '' : text);
  const counts = emptyCounts();
  for (const p of PATTERNS) {
    const m = s.match(p.re);
    if (m) {
      counts[p.id] = m.length;
      // 按优先级逐类遮蔽后再统计，避免身份证号的 17 位数字前缀被重复算作银行卡号
      s = s.replace(p.re, p.mask);
    }
  }
  return counts;
}

function redactText(text) {
  let s = String(text == null ? '' : text);
  for (const p of PATTERNS) s = s.replace(p.re, p.mask);
  return s;
}

function walkStrings(value, fn) {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => walkStrings(v, fn));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = walkStrings(value[k], fn);
    return out;
  }
  return value;
}

function scanSamples(samples) {
  const list = Array.isArray(samples) ? samples : [];
  const counts = emptyCounts();
  let flagged = 0;
  const previews = [];
  list.forEach((sample, index) => {
    let text = '';
    try { text = typeof sample === 'string' ? sample : JSON.stringify(sample); } catch (e) { text = ''; }
    const c = detectText(text);
    let hit = false;
    for (const p of PATTERNS) {
      if (c[p.id]) { counts[p.id] += c[p.id]; hit = true; }
    }
    if (hit) {
      flagged++;
      if (previews.length < 5) previews.push({ index, text: redactText(text).slice(0, 200) });
    }
  });
  return { total: list.length, flagged, counts, previews };
}

function redactSamples(samples) {
  const list = Array.isArray(samples) ? samples : [];
  return list.map((s) => walkStrings(s, redactText));
}

module.exports = { PATTERNS, detectText, redactText, scanSamples, redactSamples };
