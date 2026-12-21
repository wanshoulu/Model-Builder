// ═══ 可选 Embedding 语义去重（P1 数据治理补全）═══
// 质检漏斗的 3-gram Jaccard 只能抓字面近似；对同义改写（"怎么查余额" vs "如何查询账户余额"）
// 需要用向量余弦相似度。本模块提供：
//   - createEmbedder(params)：按参数构造 OpenAI 兼容 /embeddings 调用函数
//       · backend=cloud：复用 config/api-keys 的 embedding 模型与密钥（QWEN_KEY）
//       · backend=remote：任意 OpenAI 兼容 /v1/embeddings 端点（llamafactory/vllm/ollama 等）
//   - embeddingDedupAsync(samples, opts)：向量化 → 贪心去重（保留先出现者）→ 报告阶段
//   - embedderFromParams(p)：从请求参数构造 embedder（禁用时返回 null）
// 设计约束：
//   - 只对前 maxSamples 条做 embedding（默认 1000，上限 5000），其余样本原样保留并在报告记 skipped，
//     避免 20 万样本一次分析把接口/费用打爆；
//   - 调用失败 fail-open：样本全部保留，阶段标记 failed=true 与错误摘要（与 LLM 裁判一致）；
//   - 仅内存中持有向量与 apiKey，不落盘、不进日志。
'use strict';

const DEFAULT_THRESHOLD = 0.9;
const DEFAULT_MAX_SAMPLES = 1000;
const MAX_SAMPLES_CAP = 5000;
const MAX_TEXT_CHARS = 4000;
const DEFAULT_TIMEOUT_MS = 60000;
const CLOUD_EMBED_MODELS = ['qwen3.7-text-embedding-flash', 'text-embedding-v4'];

function sanitizeErr(msg, limit) {
  let s = String(msg == null ? '未知错误' : msg);
  s = s.replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***')
    .replace(/(key|token|secret|password|api_key)=[^\s&"'<>]+/gi, '$1=***')
    .replace(/[\r\n\t]+/g, ' ');
  return s.trim().slice(0, limit || 120) || '未知错误';
}

// 与质检漏斗 stage ④ 同源的指纹取材：SFT 用 instruction+output；decision 用 state；否则 JSON
function fingerprintText(s) {
  if (!s || typeof s !== 'object') return String(s == null ? '' : s);
  const iot = [s.instruction, s.output, s.text].filter(t => typeof t === 'string' && t).join(' ');
  if (iot) return iot;
  if (s.state != null) return Array.isArray(s.state) ? s.state.map(m => m && m.content).join(' ') : String(s.state);
  return JSON.stringify(s);
}
function clipText(t) {
  const s = String(t == null ? '' : t);
  return s.length > MAX_TEXT_CHARS ? s.slice(0, MAX_TEXT_CHARS) : s;
}
function normalizeVec(v) {
  if (!Array.isArray(v) || !v.length) return null;
  const out = new Array(v.length);
  let norm = 0;
  for (let i = 0; i < v.length; i++) {
    const x = Number(v[i]);
    if (!Number.isFinite(x)) return null;
    out[i] = x; norm += x * x;
  }
  if (!(norm > 0)) return null;
  const inv = 1 / Math.sqrt(norm);
  for (let i = 0; i < out.length; i++) out[i] *= inv;
  return out;
}
function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]) || 0, y = Number(b[i]) || 0;
    dot += x * y; na += x * x; nb += y * y;
  }
  if (!(na > 0) || !(nb > 0)) return 0;
  return dot / Math.sqrt(na * nb);
}

function clampThreshold(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}
function clampInt(v, min, max, fallback) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

async function embedCloud(texts, cfg) {
  const { API_ROUTES } = require('../config/api-keys');
  let route = null;
  if (cfg.model && API_ROUTES[cfg.model] && API_ROUTES[cfg.model].getKey && API_ROUTES[cfg.model].getKey()) {
    route = API_ROUTES[cfg.model];
  }
  if (!route) {
    for (const name of CLOUD_EMBED_MODELS) {
      if (API_ROUTES[name] && API_ROUTES[name].getKey && API_ROUTES[name].getKey()) { route = API_ROUTES[name]; break; }
    }
  }
  if (!route) {
    for (const r of Object.values(API_ROUTES)) {
      if (r && r.getKey && r.getKey() && /\/embeddings/.test(String(r.path || ''))) { route = r; break; }
    }
  }
  if (!route) throw new Error('云 API 未配置可用 embedding 密钥（设置 QWEN_KEY 后重启服务，或改用 remote 后端）');
  const https = require('node:https');
  const model = route.model || cfg.model || 'qwen3.7-text-embedding-flash';
  const batchSize = clampInt(route.batchSize || 10, 1, 64, 10);
  const vecs = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const body = JSON.stringify({ model, input: batch, encoding_format: 'float' });
    const data = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: route.host, port: 443, path: route.path || '/compatible-mode/v1/embeddings',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + route.getKey() },
        timeout: cfg.timeoutMs || DEFAULT_TIMEOUT_MS,
      }, resp => {
        let d = '';
        resp.on('data', c => d += c);
        resp.on('end', () => {
          if (resp.statusCode < 200 || resp.statusCode >= 300) { reject(new Error('embedding API HTTP ' + resp.statusCode + ': ' + d.slice(0, 150))); return; }
          try {
            const j = JSON.parse(d);
            if (j && j.error) { reject(new Error(j.error.message || j.error.code || 'embedding API error')); return; }
            const arr = Array.isArray(j && j.data) ? j.data.slice().sort((x, y) => (x.index || 0) - (y.index || 0)) : null;
            if (!arr || arr.length !== batch.length) { reject(new Error('embedding 响应条数不匹配（期望 ' + batch.length + '）')); return; }
            resolve(arr.map(x => x.embedding));
          } catch (e) { reject(new Error('embedding 响应解析失败: ' + d.slice(0, 120))); }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(new Error('embedding API 超时')); });
      req.write(body); req.end();
    });
    for (const v of data) {
      if (!Array.isArray(v) || !v.length) throw new Error('embedding 向量为空');
      vecs.push(v);
    }
  }
  return vecs;
}

async function embedRemote(texts, cfg) {
  const baseUrl = String(cfg.baseUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s"'<>]+$/.test(baseUrl)) {
    throw new Error('embedding 服务地址不合法（应为 http(s)://host[:port]/... 形式，如 http://localhost:8000/v1）');
  }
  const batchSize = clampInt(cfg.batchSize || 32, 1, 256, 32);
  const vecs = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const r = await fetch(baseUrl + '/embeddings', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, cfg.apiKey ? { Authorization: 'Bearer ' + cfg.apiKey } : {}),
      body: JSON.stringify({ model: cfg.model || 'default', input: batch }),
      signal: AbortSignal.timeout(cfg.timeoutMs || DEFAULT_TIMEOUT_MS),
    });
    if (!r.ok) throw new Error('embedding 服务 HTTP ' + r.status + ': ' + (await r.text()).slice(0, 150));
    const j = await r.json();
    const arr = Array.isArray(j && j.data) ? j.data.slice().sort((x, y) => (x.index || 0) - (y.index || 0)) : null;
    if (!arr || arr.length !== batch.length) throw new Error('embedding 响应条数不匹配（期望 ' + batch.length + '）');
    for (const x of arr) {
      if (!Array.isArray(x.embedding) || !x.embedding.length) throw new Error('embedding 向量为空');
      vecs.push(x.embedding);
    }
  }
  return vecs;
}

function normalizeConfig(p) {
  p = p || {};
  const backend = p.backend === 'remote' ? 'remote' : 'cloud';
  return {
    backend,
    model: p.model ? String(p.model).trim().slice(0, 120) : '',
    baseUrl: p.baseUrl ? String(p.baseUrl).trim().slice(0, 500) : '',
    apiKey: p.apiKey ? String(p.apiKey) : '',
    threshold: clampThreshold(p.threshold, DEFAULT_THRESHOLD),
    maxSamples: clampInt(p.maxSamples, 1, MAX_SAMPLES_CAP, DEFAULT_MAX_SAMPLES),
    batchSize: clampInt(p.batchSize, 1, 256, undefined),
    timeoutMs: clampInt(p.timeoutMs, 5000, 600000, DEFAULT_TIMEOUT_MS),
  };
}

// 构造 embedder：返回 async (texts) => vectors，并挂 .config 供质检漏斗读取阈值/上限
function createEmbedder(params) {
  const cfg = normalizeConfig(params);
  const fn = async function (texts) {
    if (!Array.isArray(texts) || !texts.length) return [];
    return cfg.backend === 'cloud' ? embedCloud(texts, cfg) : embedRemote(texts, cfg);
  };
  fn.config = cfg;
  return fn;
}

// 从请求参数 p 构造 embedder（仅在显式开启时）：p.embeddingDedup === true / 'true'
function embedderFromParams(p) {
  if (!p) return null;
  const on = p.embeddingDedup === true || p.embeddingDedup === 'true' || p.embeddingDedup === 1;
  if (!on) return null;
  return createEmbedder({
    backend: p.embeddingBackend || 'cloud',
    model: p.embeddingModel,
    baseUrl: p.embeddingBaseUrl,
    apiKey: p.embeddingApiKey,
    threshold: p.embeddingThreshold,
    maxSamples: p.embeddingMaxSamples,
    batchSize: p.embeddingBatchSize,
    timeoutMs: p.embeddingTimeoutMs,
  });
}

/**
 * Embedding 语义去重（异步）。
 * opts: { embedder: async (texts) => vectors, threshold?, maxSamples?, timeoutMs? }
 * 返回 { samples, report, duplicates }；report 为 null 表示未启用。
 * 失败 fail-open：samples 原样返回，report.failed=true 且 reason 写错误摘要。
 */
async function embeddingDedupAsync(samples, opts) {
  opts = opts || {};
  if (!Array.isArray(samples) || !samples.length) return { samples: samples || [], report: null };
  const embedder = opts.embedder;
  if (typeof embedder !== 'function') return { samples, report: null };
  const cfg = embedder.config || {};
  const threshold = clampThreshold(opts.threshold != null ? opts.threshold : cfg.threshold, DEFAULT_THRESHOLD);
  const maxSamples = clampInt(opts.maxSamples != null ? opts.maxSamples : cfg.maxSamples, 1, MAX_SAMPLES_CAP, DEFAULT_MAX_SAMPLES);
  const n = Math.min(samples.length, maxSamples);
  const texts = samples.slice(0, n).map(s => clipText(fingerprintText(s)));
  const report = {
    enabled: true, threshold, backend: cfg.backend || 'cloud', model: cfg.model || '',
    embedded: 0, removed: 0, skipped: Math.max(0, samples.length - n),
    failed: false, error: null, duplicates: [],
  };

  let vecs;
  try {
    const raw = await embedder(texts);
    if (!Array.isArray(raw) || raw.length !== n) throw new Error('embedding 返回条数不匹配');
    vecs = raw.map(v => normalizeVec(v));
    if (vecs.some(v => !v)) throw new Error('embedding 向量含非法元素');
  } catch (e) {
    report.failed = true;
    report.error = sanitizeErr(e && e.message, 160);
    return { samples, report };
  }
  report.embedded = n;

  const kept = [];
  const keptVecs = [];
  const keptSrcIdx = [];
  for (let i = 0; i < n; i++) {
    let dupOf = -1, best = 0;
    for (let j = 0; j < keptVecs.length; j++) {
      const sim = cosineSimilarity(vecs[i], keptVecs[j]);
      if (sim >= threshold && sim > best) { best = sim; dupOf = j; }
    }
    if (dupOf >= 0) {
      report.removed++;
      if (report.duplicates.length < 10) {
        report.duplicates.push({
          index: i, duplicateOf: keptSrcIdx[dupOf], similarity: +best.toFixed(4),
          excerpt: texts[i].slice(0, 80),
        });
      }
    } else {
      kept.push(samples[i]);
      keptVecs.push(vecs[i]);
      keptSrcIdx.push(i);
    }
  }
  // 超出 maxSamples 的尾部样本不去重，原样保留
  for (let i = n; i < samples.length; i++) kept.push(samples[i]);
  return { samples: kept, report, duplicates: report.duplicates };
}

module.exports = {
  embeddingDedupAsync, createEmbedder, embedderFromParams,
  fingerprintText, cosineSimilarity, normalizeVec, clampThreshold,
  DEFAULT_THRESHOLD, DEFAULT_MAX_SAMPLES, MAX_SAMPLES_CAP,
};
