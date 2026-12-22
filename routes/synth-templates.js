// ═══ 合成模板（P1 数据治理补全）═══
// 把「模式 + 领域 + 后端 + 质检参数」打包成可复用的合成配方：
//   - 内置模板（只读）：开箱即用的常见场景（客服问答 / 文档问答 / 偏好对）
//   - 自定义模板：用户保存的配方，持久化到 data/model-training/synth-templates.json
// 安全约束：
//   - 模板字段白名单化——apiKey / judgeApiKey / baseUrl 等敏感参数绝不进模板文件；
//   - 模板只提供默认值，请求里显式传入的参数总是优先（applyTemplate）。
'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const STORE = require('./json-store');

const TPL_FILE = path.join(__dirname, '..', 'data', 'model-training', 'synth-templates.json');
const MAX_TEMPLATES = 100;
const MAX_HISTORY = 10;
const MAX_TAGS = 10;
const MAX_TAG_LEN = 24;
const MODES = ['doc', 'evol', 'persona', 'decision', 'label-variant', 'rule-map', 'preference'];
const TARGET_KINDS = ['sft', 'preference', 'pretrain', 'decision'];

// 模板可携带的字段（白名单）：只放非敏感、可复用的合成配置
const TEMPLATE_FIELDS = [
  'mode', 'domain', 'targetKind', 'lang', 'count',
  'minScore', 'semanticThreshold', 'llmJudge', 'judgeThreshold', 'judgeBackend', 'judgeModel',
  'embeddingDedup', 'embeddingBackend', 'embeddingModel', 'embeddingThreshold',
];

const BUILTIN_TEMPLATES = [
  {
    id: 'tpl-builtin-customer-qa', name: '客服问答·标准 SFT', builtin: true,
    description: '按用户画像生成客服场景问答对，SFT 格式，启用 3-gram 语义去重',
    mode: 'persona', domain: '客服', targetKind: 'sft', lang: 'zh', count: 20,
    minScore: 0.6, semanticThreshold: 0.85, llmJudge: false,
  },
  {
    id: 'tpl-builtin-doc-qa', name: '文档问答·RAG SFT', builtin: true,
    description: '仅依据给定文档片段生成问答对（doc 模式），SFT 格式',
    mode: 'doc', domain: '文档问答', targetKind: 'sft', lang: 'zh', count: 20,
    minScore: 0.6, semanticThreshold: 0.85, llmJudge: false,
  },
  {
    id: 'tpl-builtin-preference-ab', name: '偏好对·A/B 对比', builtin: true,
    description: '生成 chosen（优质）/ rejected（有缺陷）回答对，preference 格式',
    mode: 'preference', domain: '通用问答', targetKind: 'preference', lang: 'zh', count: 20,
    minScore: 0.5, semanticThreshold: 0.85, llmJudge: false,
  },
];

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

// 标签归一化：接受数组或逗号/空白分隔字符串，去重、截断、最多 10 个
function cleanTags(v) {
  const arr = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(/[,，\s]+/) : []);
  const out = [];
  for (const raw of arr) {
    const s = String(raw == null ? '' : raw).trim().replace(/^#+/, '').slice(0, MAX_TAG_LEN);
    if (!s || out.includes(s)) continue;
    out.push(s);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function sanitizeTemplateFields(p) {
  const out = {};
  if (p.mode !== undefined) {
    if (!MODES.includes(p.mode)) throw new Error('未知合成模式: ' + p.mode + '（可选: ' + MODES.join(' / ') + '）');
    out.mode = p.mode;
  }
  if (p.domain !== undefined) out.domain = String(p.domain).trim().slice(0, 120);
  if (p.targetKind !== undefined) {
    if (!TARGET_KINDS.includes(p.targetKind)) throw new Error('未知目标类型: ' + p.targetKind + '（可选: ' + TARGET_KINDS.join(' / ') + '）');
    out.targetKind = p.targetKind;
  }
  if (p.lang !== undefined) out.lang = String(p.lang).trim().slice(0, 16);
  if (p.count !== undefined) out.count = Math.round(clampNum(p.count, 1, 500, 20));
  if (p.minScore !== undefined) out.minScore = clampNum(p.minScore, 0, 1, 0);
  if (p.semanticThreshold !== undefined) out.semanticThreshold = clampNum(p.semanticThreshold, 0, 1, 0.85);
  if (p.llmJudge !== undefined) out.llmJudge = !!p.llmJudge;
  if (p.judgeThreshold !== undefined) out.judgeThreshold = clampNum(p.judgeThreshold, 0, 1, 0.5);
  if (p.judgeBackend !== undefined) out.judgeBackend = String(p.judgeBackend).slice(0, 32);
  if (p.judgeModel !== undefined) out.judgeModel = String(p.judgeModel).trim().slice(0, 120);
  if (p.embeddingDedup !== undefined) out.embeddingDedup = !!p.embeddingDedup;
  if (p.embeddingBackend !== undefined) out.embeddingBackend = ['remote', 'local'].includes(p.embeddingBackend) ? p.embeddingBackend : 'cloud';
  if (p.embeddingModel !== undefined) out.embeddingModel = String(p.embeddingModel).trim().slice(0, 120);
  if (p.embeddingThreshold !== undefined) out.embeddingThreshold = clampNum(p.embeddingThreshold, 0, 1, 0.9);
  return out;
}

function readCustom() {
  const arr = STORE.readJson(TPL_FILE, []);
  return Array.isArray(arr) ? arr.filter(t => t && typeof t === 'object' && t.id) : [];
}

function snapshotOf(t, at) {
  const snap = { version: t.version || 1, name: t.name, description: t.description || '', updatedAt: at || Date.now() };
  for (const k of TEMPLATE_FIELDS) if (t[k] !== undefined) snap[k] = t[k];
  if (Array.isArray(t.tags) && t.tags.length) snap.tags = t.tags.slice();
  return snap;
}

function stripTemplate(t) {
  const out = {
    id: t.id, name: t.name, description: t.description || '', builtin: !!t.builtin, version: t.version || 1,
    owner: t.owner || '', shared: !!t.shared, tags: Array.isArray(t.tags) ? t.tags.slice() : [], uses: Number(t.uses) || 0,
  };
  for (const k of TEMPLATE_FIELDS) if (t[k] !== undefined) out[k] = t[k];
  return out;
}

function listTemplates() {
  const custom = readCustom().map(t => Object.assign({
    builtin: false, version: t.version || 1, owner: '', shared: false, tags: [], uses: 0,
  }, t));
  return BUILTIN_TEMPLATES.map(t => Object.assign({}, t)).concat(custom);
}

function getTemplate(id) {
  if (!id) return null;
  return listTemplates().find(t => t.id === id) || null;
}

function saveTemplate(p, opts) {
  opts = opts || {};
  p = p || {};
  const name = String(p.name || '').trim().slice(0, 80);
  if (!name) throw new Error('模板名称必填');
  const all = listTemplates();
  const custom = readCustom();
  let id = p.id ? String(p.id).trim() : '';
  if (id) {
    const existing = all.find(t => t.id === id);
    if (!existing) throw new Error('模板不存在: ' + id);
    if (existing.builtin) throw new Error('内置模板不可修改（可另存为新模板）');
    if (existing.owner && opts.actor && existing.owner !== opts.actor && opts.role !== 'admin') {
      throw new Error('只有创建者或管理员可以修改该模板');
    }
  } else {
    if (custom.length >= MAX_TEMPLATES) throw new Error('自定义模板数量已达上限 ' + MAX_TEMPLATES);
    id = 'tpl-' + require('node:crypto').randomBytes(4).toString('hex');
  }
  const fields = sanitizeTemplateFields(p);
  const now = Date.now();
  const base = {
    id, name, description: String(p.description || '').slice(0, 200), createdAt: now,
  };
  const idx = custom.findIndex(t => t.id === id);
  const prev = idx >= 0 ? custom[idx] : null;
  const meta = {
    owner: prev && prev.owner ? prev.owner : String(opts.actor || p.owner || '').trim().slice(0, 64),
    shared: p.shared !== undefined ? !!p.shared : !!(prev && prev.shared),
    tags: p.tags !== undefined ? cleanTags(p.tags) : (prev && Array.isArray(prev.tags) ? prev.tags : []),
    uses: prev ? (Number(prev.uses) || 0) : 0,
  };
  if (prev && prev.sourceId) meta.sourceId = prev.sourceId;
  let record;
  if (idx >= 0) {
    const history = (Array.isArray(prev.history) ? prev.history.slice(-(MAX_HISTORY - 1)) : []);
    history.push(snapshotOf(prev, now));
    record = Object.assign({}, base, fields, meta, {
      createdAt: prev.createdAt || now, updatedAt: now,
      version: (prev.version || 1) + 1, history,
    });
    custom[idx] = record;
  } else {
    record = Object.assign({}, base, fields, meta, { version: 1, history: [] });
    custom.push(record);
  }
  STORE.writeJsonSync(TPL_FILE, custom);
  return record;
}

// 导出：默认只导出自定义模板（内置模板随代码分发）；includeBuiltin 可选
function exportTemplates(opts) {
  opts = opts || {};
  const custom = readCustom().map(t => Object.assign({ builtin: false, version: t.version || 1 }, t));
  const list = opts.includeBuiltin ? listTemplates() : custom;
  return {
    format: 'model-builder-synth-templates',
    version: 1,
    exportedAt: new Date().toISOString(),
    templates: list.map(stripTemplate),
  };
}

// 导入：接受 {templates:[...]} 或数组；忽略导入的 id 重新分配；
// 同名（自定义）默认跳过，opts.overwrite=true 时覆盖并递增版本；内置模板名跳过。
function importTemplates(data, opts) {
  opts = opts || {};
  let incoming = [];
  if (Array.isArray(data)) incoming = data;
  else if (data && Array.isArray(data.templates)) incoming = data.templates;
  else throw new Error('导入格式无效：需要 templates 数组');
  if (!incoming.length) throw new Error('导入内容为空');
  if (incoming.length > MAX_TEMPLATES) throw new Error('导入模板数量过多（最多 ' + MAX_TEMPLATES + ' 个）');
  const custom = readCustom();
  const builtinNames = new Set(BUILTIN_TEMPLATES.map(t => t.name));
  let created = 0, updated = 0, skipped = 0;
  const errors = [];
  incoming.forEach(function (raw, i) {
    try {
      if (!raw || typeof raw !== 'object') throw new Error('非对象');
      const name = String(raw.name || '').trim().slice(0, 80);
      if (!name) throw new Error('模板名称必填');
      if (builtinNames.has(name)) { skipped++; return; }
      const fields = sanitizeTemplateFields(raw);
      const desc = String(raw.description || '').slice(0, 200);
      const existing = custom.find(t => t.name === name);
      if (existing && !opts.overwrite) { skipped++; return; }
      const now = Date.now();
      if (existing) {
        const history = (Array.isArray(existing.history) ? existing.history.slice(-(MAX_HISTORY - 1)) : []);
        history.push(snapshotOf(existing, now));
        const next = Object.assign({ id: existing.id, name, description: desc, createdAt: existing.createdAt || now, updatedAt: now }, fields, {
          owner: existing.owner || String(opts.actor || '').trim().slice(0, 64),
          shared: !!existing.shared,
          tags: raw.tags !== undefined ? cleanTags(raw.tags) : (Array.isArray(existing.tags) ? existing.tags : []),
          uses: Number(existing.uses) || 0,
          version: (existing.version || 1) + 1, history,
        });
        custom[custom.indexOf(existing)] = next;
        updated++;
      } else {
        if (custom.length >= MAX_TEMPLATES) { skipped++; errors.push('已达上限，跳过: ' + name); return; }
        custom.push(Object.assign({
          id: 'tpl-' + crypto.randomBytes(4).toString('hex'), name, description: desc, createdAt: now,
        }, fields, {
          owner: String(opts.actor || '').trim().slice(0, 64),
          shared: false,
          tags: raw.tags !== undefined ? cleanTags(raw.tags) : [],
          uses: 0,
          version: 1, history: [],
        }));
        created++;
      }
    } catch (e) {
      errors.push('第 ' + (i + 1) + ' 项：' + e.message);
      skipped++;
    }
  });
  STORE.writeJsonSync(TPL_FILE, custom);
  return { created, updated, skipped, errors, total: listTemplates().length };
}

function templateHistory(id) {
  if (!id) throw new Error('id 必填');
  const t = listTemplates().find(x => x.id === id);
  if (!t) throw new Error('模板不存在: ' + id);
  return {
    id: t.id, name: t.name, builtin: !!t.builtin,
    current: snapshotOf(t, t.updatedAt || t.createdAt),
    history: t.builtin ? [] : (Array.isArray(t.history) ? t.history.slice().reverse() : []),
  };
}

function rollbackTemplate(id, version, opts) {
  opts = opts || {};
  if (!id) throw new Error('id 必填');
  const custom = readCustom();
  const idx = custom.findIndex(t => t.id === id);
  if (idx < 0) throw new Error('模板不存在: ' + id);
  const t = custom[idx];
  if (t.owner && opts.actor && t.owner !== opts.actor && opts.role !== 'admin') {
    throw new Error('只有创建者或管理员可以回滚该模板');
  }
  const ver = Number(version);
  const snap = (t.history || []).find(h => Number(h.version) === ver);
  if (!snap) throw new Error('历史版本不存在: ' + version);
  const fields = sanitizeTemplateFields(snap);
  const now = Date.now();
  const history = (t.history || []).slice(-(MAX_HISTORY - 1));
  history.push(snapshotOf(t, now));
  const next = Object.assign({}, t, fields, {
    name: snap.name || t.name, description: snap.description || '', updatedAt: now,
    tags: Array.isArray(snap.tags) ? snap.tags.slice() : (Array.isArray(t.tags) ? t.tags : []),
    version: (t.version || 1) + 1, history,
  });
  custom[idx] = next;
  STORE.writeJsonSync(TPL_FILE, custom);
  return next;
}

function deleteTemplate(id, opts) {
  opts = opts || {};
  if (!id) throw new Error('id 必填');
  const all = listTemplates();
  const existing = all.find(t => t.id === id);
  if (!existing) throw new Error('模板不存在: ' + id);
  if (existing.builtin) throw new Error('内置模板不可删除');
  if (existing.owner && opts.actor && existing.owner !== opts.actor && opts.role !== 'admin') {
    throw new Error('只有创建者或管理员可以删除该模板');
  }
  const rest = readCustom().filter(t => t.id !== id);
  STORE.writeJsonSync(TPL_FILE, rest);
  return true;
}

// 模板只提供默认值：请求参数里已显式给出（且非 undefined/null/空串）的优先
function applyTemplate(templateId, p) {
  const params = Object.assign({}, p || {});
  if (!templateId) return params;
  const tpl = getTemplate(templateId);
  if (!tpl) throw new Error('模板不存在: ' + templateId);
  for (const k of TEMPLATE_FIELDS) {
    if (tpl[k] === undefined) continue;
    const cur = params[k];
    if (cur === undefined || cur === null || cur === '') params[k] = tpl[k];
  }
  params.templateId = tpl.id;
  params.templateName = tpl.name;
  return params;
}

// 团队共享模板库：内置模板 + 已发布为 shared 的自定义模板；支持关键词与标签过滤
function listShared(opts) {
  opts = opts || {};
  const q = String(opts.q || '').trim().toLowerCase();
  const tag = String(opts.tag || '').trim().toLowerCase();
  let list = listTemplates().filter(t => t.builtin || t.shared);
  if (q) {
    list = list.filter(t => (String(t.name || '') + ' ' + String(t.description || '') + ' ' + (t.tags || []).join(' ') + ' ' + String(t.owner || '')).toLowerCase().includes(q));
  }
  if (tag) list = list.filter(t => (t.tags || []).some(x => String(x).toLowerCase() === tag));
  list.sort((a, b) => (Number(b.uses) || 0) - (Number(a.uses) || 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
  return list.map(t => Object.assign(stripTemplate(t), { from: t.builtin ? 'builtin' : 'team' }));
}

// 发布/取消共享（仅创建者或管理员）
function setShared(id, shared, opts) {
  opts = opts || {};
  if (!id) throw new Error('id 必填');
  const custom = readCustom();
  const idx = custom.findIndex(t => t.id === id);
  if (idx < 0) {
    const t = listTemplates().find(x => x.id === id);
    if (t && t.builtin) throw new Error('内置模板已全局共享，无需发布');
    throw new Error('模板不存在: ' + id);
  }
  const t = custom[idx];
  if (t.owner && opts.actor && t.owner !== opts.actor && opts.role !== 'admin') {
    throw new Error('只有创建者或管理员可以发布/取消共享该模板');
  }
  t.shared = !!shared;
  t.updatedAt = Date.now();
  custom[idx] = t;
  STORE.writeJsonSync(TPL_FILE, custom);
  return t;
}

// 从共享模板库导入（复制一份到调用者自己的模板库；同名自动加后缀）
function importShared(id, opts) {
  opts = opts || {};
  if (!id) throw new Error('id 必填');
  const src = listTemplates().find(t => t.id === id);
  if (!src) throw new Error('模板不存在: ' + id);
  if (!src.builtin && !src.shared) throw new Error('该模板未共享，无法导入');
  const custom = readCustom();
  if (custom.length >= MAX_TEMPLATES) throw new Error('自定义模板数量已达上限 ' + MAX_TEMPLATES);
  const baseName = String(opts.name || src.name || '共享模板').trim().slice(0, 80) || '共享模板';
  let name = baseName;
  if (custom.some(t => t.name === name)) {
    name = (baseName + '（共享副本）').slice(0, 80);
    let i = 2;
    while (custom.some(t => t.name === name)) name = (baseName + '（共享副本' + (i++) + '）').slice(0, 80);
  }
  const fields = sanitizeTemplateFields(src);
  const now = Date.now();
  const rec = Object.assign({
    id: 'tpl-' + crypto.randomBytes(4).toString('hex'),
    name, description: String(src.description || '').slice(0, 200), createdAt: now, updatedAt: now,
  }, fields, {
    owner: String(opts.actor || '').trim().slice(0, 64),
    shared: false,
    tags: Array.isArray(src.tags) ? src.tags.slice() : [],
    uses: 0,
    version: 1, history: [],
    sourceId: src.id, sourceName: src.name, sourceOwner: src.owner || '',
  });
  custom.push(rec);
  STORE.writeJsonSync(TPL_FILE, custom);
  return rec;
}

// 使用计数（合成成功时递增；内置模板不落盘计数）
function recordUse(id) {
  if (!id) return null;
  const custom = readCustom();
  const t = custom.find(x => x.id === id);
  if (!t) return null;
  t.uses = (Number(t.uses) || 0) + 1;
  STORE.writeJsonSync(TPL_FILE, custom);
  return t;
}

module.exports = {
  listTemplates, getTemplate, saveTemplate, deleteTemplate, applyTemplate,
  exportTemplates, importTemplates, templateHistory, rollbackTemplate,
  listShared, setShared, importShared, recordUse, cleanTags,
  BUILTIN_TEMPLATES, TEMPLATE_FIELDS, MODES, TARGET_KINDS,
};
