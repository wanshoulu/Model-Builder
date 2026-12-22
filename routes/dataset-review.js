/**
 * 数据集人工审核 / 偏好标注队列（v1）
 *
 * 目标：给「数据治理」补上人工闭环——对任何数据集逐条标记 通过/拒绝/待审，附备注，
 * 并可把「通过」样本导出为新的数据集（副本带 provenance 血缘）。
 *
 * v1.1 增强：
 *  - 多标注员：每条判定记录 by（标注员），按标注员分桶保存 marks[annotator][sampleKey]；
 *    顶层 items[sampleKey] 仍保存「最近一次判定」以兼容既有计数/过滤/导出。
 *  - 标注员一致性：Cohen's kappa（两两标注员在共同判定的 approved/rejected 样本上计算）。
 *  - 偏好比较对标注：对 preference（chosen/rejected）样本标记 A 更好 / B 更好 / 平局，
 *    可导出为新 preference 数据集（按标注交换 chosen/rejected）。
 *
 * v1.3 增强：
 *  - 标注任务分派：assign[annotator] = [sampleKey...]，支持 all / round-robin，
 *    列表可按「我分派的」过滤，进度看板显示分派量与完成率。
 *  - 争议队列：conflicts 列出平票/待补票样本，resolveConflict 写入人工裁决（resolutions），
 *    裁决结果优先于票数，applyArbitration 不再覆盖已裁决样本。
 *  - 偏好多人一致性：prefMarks[annotator][key] 按标注员保存偏好选择，
 *    prefKappa 支持三分类（A / tie / B）与线性/二次加权 κ。
 *  - 跨数据集偏好合并：mergePreferences 把多个 preference 数据集的已标注样本合并去重。
 *
 * 存储：data/model-training/reviews/<datasetId>.json（json-store 原子写）
 *   { id, updatedAt,
 *     items: { <sampleKey>: { status, note, at, by } },
 *     marks: { <annotator>: { <sampleKey>: { status, note, at } } },
 *     prefs: { <sampleKey>: { choice: 'A'|'B'|'tie', note, at, by } },
 *     prefMarks: { <annotator>: { <sampleKey>: { choice, note, at } } },
 *     assign: { <annotator>: [<sampleKey>...] },
 *     resolutions: { <sampleKey>: { status, note, at, by } } }
 * 以样本内容 SHA-256 前 16 位为键（同一内容复用同一条判定，数据集改版本后不串号）。
 *
 * 无外部依赖；所有函数同步执行（数据集样例本身在内存里，由调用方传入）。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const STORE = require('./json-store');

const REVIEWS_DIR = path.join(__dirname, '..', 'data', 'model-training', 'reviews');
const STATUSES = ['approved', 'rejected', 'pending'];
const CHOICES = ['A', 'B', 'tie'];
const DEFAULT_LABELS = ['1', '2', '3', '4', '5'];
const MAX_LABELS = 12;
const MAX_LABEL_LEN = 20;
const MAX_NOTE = 200;
const MAX_ANNOTATOR = 40;
const MAX_ASSIGN_ANNOTATORS = 20;
const DEFAULT_ANNOTATOR = '默认';
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
function isSafeId(id) { return typeof id === 'string' && ID_RE.test(id); }
function reviewFile(id) { return path.join(REVIEWS_DIR, id + '.json'); }
function ensureDir() { try { fs.mkdirSync(REVIEWS_DIR, { recursive: true }); } catch (e) {} }

/** 标注员名称清洗：去空白、截断；空值回退为「默认」 */
function cleanAnnotator(name) {
  const s = String(name == null ? '' : name).replace(/[\r\n\t]/g, ' ').trim().slice(0, MAX_ANNOTATOR);
  return s || DEFAULT_ANNOTATOR;
}

/** 多分类评级标签集清洗：2–12 个不重复非空标签，每个最长 20 字；不合法返回 null */
function normalizeLabels(labels) {
  if (!Array.isArray(labels)) return null;
  const out = [];
  for (let i = 0; i < labels.length; i++) {
    const s = String(labels[i] == null ? '' : labels[i]).replace(/[\r\n\t]/g, ' ').trim().slice(0, MAX_LABEL_LEN);
    if (!s) return null;
    if (out.indexOf(s) >= 0) return null;
    out.push(s);
  }
  if (out.length < 2 || out.length > MAX_LABELS) return null;
  return out;
}

/** 样本内容指纹（键）：稳定、与样本在数据集中的位置无关 */
function sampleKey(sample) {
  let s = '';
  try { s = JSON.stringify(sample); } catch (e) { s = String(sample); }
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
}

/** 读取审核记录；不存在时返回空记录（不落盘） */
function loadReview(id) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  ensureDir();
  let data = null;
  try { data = JSON.parse(fs.readFileSync(reviewFile(id), 'utf8')); } catch (e) { data = null; }
  if (!data || typeof data !== 'object') data = {};
  if (!data.items || typeof data.items !== 'object' || Array.isArray(data.items)) data.items = {};
  if (!data.marks || typeof data.marks !== 'object' || Array.isArray(data.marks)) data.marks = {};
  if (!data.prefs || typeof data.prefs !== 'object' || Array.isArray(data.prefs)) data.prefs = {};
  if (!data.prefMarks || typeof data.prefMarks !== 'object' || Array.isArray(data.prefMarks)) data.prefMarks = {};
  if (!data.assign || typeof data.assign !== 'object' || Array.isArray(data.assign)) data.assign = {};
  if (!data.resolutions || typeof data.resolutions !== 'object' || Array.isArray(data.resolutions)) data.resolutions = {};
  if (!data.prefResolutions || typeof data.prefResolutions !== 'object' || Array.isArray(data.prefResolutions)) data.prefResolutions = {};
  if (!data.ratings || typeof data.ratings !== 'object' || Array.isArray(data.ratings)) data.ratings = {};
  const labels = normalizeLabels(data.labels) || DEFAULT_LABELS.slice();
  return {
    id: id, updatedAt: Number(data.updatedAt) || 0, items: data.items, marks: data.marks,
    prefs: data.prefs, prefMarks: data.prefMarks, assign: data.assign, resolutions: data.resolutions,
    prefResolutions: data.prefResolutions, ratings: data.ratings, labels: labels,
  };
}

/** 保存审核记录（原子写） */
function saveReview(rec) {
  if (!rec || !isSafeId(rec.id)) throw httpError(400, '非法数据集 id');
  ensureDir();
  rec.updatedAt = Date.now();
  STORE.writeJsonSync(reviewFile(rec.id), rec);
  return rec;
}

function normalizeStatus(v) {
  return STATUSES.indexOf(v) >= 0 ? v : 'pending';
}

/** 列出出现过的标注员（按名称排序，排除默认占位；含仅被分派但尚未标注的标注员） */
function listAnnotators(rec) {
  const names = Object.keys((rec && rec.marks) || {});
  Object.keys((rec && rec.assign) || {}).forEach(function (n) { if (names.indexOf(n) < 0) names.push(n); });
  return names.sort(function (a, b) { return a.localeCompare(b, 'zh-CN'); });
}

/** 某样本最近一次判定（跨标注员取 at 最大者） */
function latestMark(rec, key) {
  let best = null;
  Object.keys(rec.marks || {}).forEach(function (who) {
    const m = rec.marks[who][key];
    if (m && STATUSES.indexOf(m.status) >= 0 && m.status !== 'pending') {
      if (!best || (Number(m.at) || 0) >= (Number(best.at) || 0)) best = Object.assign({ by: who }, m);
    }
  });
  return best;
}

/** 统计：approved / rejected / pending 数量（samples 为当前数据集的样本数组） */
function counts(samples, rec) {
  const c = { approved: 0, rejected: 0, pending: 0 };
  (samples || []).forEach(function (s) {
    const it = rec && rec.items ? rec.items[sampleKey(s)] : null;
    c[normalizeStatus(it && it.status)]++;
  });
  c.total = (samples || []).length;
  c.reviewed = c.approved + c.rejected;
  return c;
}

/** 某标注员是否被分派了该样本键 */
function isAssigned(rec, who, key) {
  const arr = rec && rec.assign ? rec.assign[who] : null;
  return Array.isArray(arr) && arr.indexOf(key) >= 0;
}

/** 按标注员隔离的统计：只统计分派给该标注员的样本，状态只取该标注员自己的判定 */
function scopedCounts(samples, rec, who) {
  const c = { approved: 0, rejected: 0, pending: 0, total: 0, reviewed: 0 };
  const bucket = rec && rec.marks[who] ? rec.marks[who] : null;
  (samples || []).forEach(function (s) {
    const key = sampleKey(s);
    if (!isAssigned(rec, who, key)) return;
    c.total++;
    const it = bucket ? bucket[key] : null;
    c[normalizeStatus(it && it.status)]++;
  });
  c.reviewed = c.approved + c.rejected;
  return c;
}

/**
 * 分页/筛选列出审核项。
 * opts: { filter: 'all'|'pending'|'approved'|'rejected', offset, limit, q, annotator }
 *   传 annotator 时，status/note 取自该标注员的判定（未判定为 pending）；不传时取最近一次判定。
 */
function listReview(id, samples, opts) {
  opts = opts || {};
  const rec = loadReview(id);
  const list = Array.isArray(samples) ? samples : [];
  const filter = opts.filter === 'assigned' ? 'assigned' : (STATUSES.indexOf(opts.filter) >= 0 ? opts.filter : 'all');
  const limit = Math.max(1, Math.min(Number(opts.limit) || 50, 200));
  const offset = Math.max(0, Number(opts.offset) || 0);
  const q = String(opts.q || '').trim().toLowerCase().slice(0, 120);
  const scope = opts.scopeAnnotator ? cleanAnnotator(opts.scopeAnnotator) : '';
  const who = scope || (opts.annotator ? cleanAnnotator(opts.annotator) : '');
  const bucket = who && rec.marks[who] ? rec.marks[who] : null;
  const ratingBucket = who && rec.ratings[who] ? rec.ratings[who] : null;
  const assignedKeys = who && Array.isArray(rec.assign[who]) ? rec.assign[who] : null;
  const assignedSet = assignedKeys ? new Set(assignedKeys) : null;
  const onlyAssigned = !!scope || !!opts.onlyAssigned || filter === 'assigned';
  const rows = [];
  list.forEach(function (sample, index) {
    const key = sampleKey(sample);
    if (onlyAssigned && (!who || !assignedSet || !assignedSet.has(key))) return;
    const it = who ? (bucket ? bucket[key] : null) : rec.items[key];
    const status = normalizeStatus(it && it.status);
    if (filter !== 'all' && filter !== 'assigned' && filter !== status) return;
    if (q && JSON.stringify(sample).toLowerCase().indexOf(q) < 0) return;
    rows.push({
      index: index, key: key, sample: sample,
      status: status, note: (it && it.note) || '', at: (it && it.at) || 0,
      by: (it && it.by) || (who || ''),
      rating: (ratingBucket && ratingBucket[key] && ratingBucket[key].value) || '',
      ratingNote: (ratingBucket && ratingBucket[key] && ratingBucket[key].note) || '',
    });
  });
  const c = scope ? scopedCounts(list, rec, scope) : counts(list, rec);
  return {
    id: id, total: c.total, counts: c, filter: filter, q: q,
    offset: offset, limit: limit,
    matched: rows.length,
    items: rows.slice(offset, offset + limit),
    annotators: scope ? [scope] : listAnnotators(rec),
    annotator: who || null,
    assigned: assignedSet ? assignedSet.size : 0,
    labels: rec.labels.slice(),
  };
}

/** 记录一条判定到 marks[annotator][key] 与 items[key]（最近判定） */
function applyDecision(rec, key, status, note, who) {
  if (!rec.marks[who]) rec.marks[who] = {};
  if (status === 'pending') {
    delete rec.marks[who][key];
    if (!Object.keys(rec.marks[who]).length) delete rec.marks[who];
    const latest = latestMark(rec, key);
    if (latest) rec.items[key] = latest;
    else delete rec.items[key];
  } else {
    const entry = { status: status, note: note, at: Date.now(), by: who };
    rec.marks[who][key] = { status: status, note: note, at: entry.at };
    rec.items[key] = entry;
  }
}

/** 对指定索引的样本做判定：approved | rejected | pending（pending = 撤回） */
function decide(id, samples, index, status, note, annotator, opts) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  const list = Array.isArray(samples) ? samples : [];
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= list.length) throw httpError(400, '样本索引越界');
  if (STATUSES.indexOf(status) < 0) throw httpError(400, '非法状态（approved / rejected / pending）');
  const scope = opts && opts.scopeAnnotator ? cleanAnnotator(opts.scopeAnnotator) : '';
  const who = scope || cleanAnnotator(annotator);
  const key = sampleKey(list[i]);
  const rec = loadReview(id);
  if (scope && !isAssigned(rec, scope, key)) throw httpError(403, '该样本未分派给你，无法操作');
  const cleanNote = String(note == null ? '' : note).slice(0, MAX_NOTE);
  applyDecision(rec, key, status, cleanNote, who);
  saveReview(rec);
  return { id: id, index: i, key: key, status: status, note: cleanNote, by: who, counts: scope ? scopedCounts(list, rec, scope) : counts(list, rec) };
}

/** 批量按索引判定（供「全部通过」等快捷操作）；返回成功数 */
function decideMany(id, samples, indices, status, note, annotator, opts) {
  const list = Array.isArray(samples) ? samples : [];
  const arr = Array.isArray(indices) ? indices : [];
  const rec = loadReview(id);
  const scope = opts && opts.scopeAnnotator ? cleanAnnotator(opts.scopeAnnotator) : '';
  const who = scope || cleanAnnotator(annotator);
  if (scope) {
    arr.forEach(function (raw) {
      const i = Number(raw);
      if (!Number.isInteger(i) || i < 0 || i >= list.length) return;
      if (!isAssigned(rec, scope, sampleKey(list[i]))) throw httpError(403, '包含未分派给你的样本，无法批量操作');
    });
  }
  const cleanNote = String(note == null ? '' : note).slice(0, MAX_NOTE);
  let changed = 0;
  arr.forEach(function (raw) {
    const i = Number(raw);
    if (!Number.isInteger(i) || i < 0 || i >= list.length) return;
    if (STATUSES.indexOf(status) < 0) return;
    const key = sampleKey(list[i]);
    applyDecision(rec, key, status, cleanNote, who);
    changed++;
  });
  if (changed) saveReview(rec);
  return { changed: changed, counts: scope ? scopedCounts(list, rec, scope) : counts(list, rec) };
}

/** 取出全部「通过」样本（保持原顺序） */
function approvedSamples(id, samples) {
  const rec = loadReview(id);
  const list = Array.isArray(samples) ? samples : [];
  return list.filter(function (s) {
    const it = rec.items[sampleKey(s)];
    return it && it.status === 'approved';
  });
}

/** 取出全部「拒绝」样本（用于对比或弃用） */
function rejectedSamples(id, samples) {
  const rec = loadReview(id);
  const list = Array.isArray(samples) ? samples : [];
  return list.filter(function (s) {
    const it = rec.items[sampleKey(s)];
    return it && it.status === 'rejected';
  });
}

/**
 * Cohen's kappa：两位标注员在共同判定（approved/rejected）样本上的一致性。
 * opts: { a, b } 标注员名称；缺省取前两位出现过的标注员。
 * 返回 { a, b, n, po, pe, kappa, interpretation, counts, note }。
 */
function kappa(id, samples, opts) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  opts = opts || {};
  const rec = loadReview(id);
  const names = listAnnotators(rec);
  const hasA = opts.a != null && opts.a !== '';
  const hasB = opts.b != null && opts.b !== '';
  let a = hasA ? cleanAnnotator(opts.a) : names[0];
  let b = hasB ? cleanAnnotator(opts.b) : names.find(function (n) { return n !== a; });
  if (hasA && hasB && a === b) {
    throw httpError(400, '两位标注员不能相同');
  }
  const list = Array.isArray(samples) ? samples : [];
  const base = { a: a || null, b: b || null, n: 0, po: null, pe: null, kappa: null,
    interpretation: 'insufficient', counts: { bothApproved: 0, bothRejected: 0, aApprovedOnly: 0, bApprovedOnly: 0 },
    note: '' };
  if (!a || !b) { base.note = '至少需要两位标注员对同一样本作出判定'; return base; }
  const ma = rec.marks[a] || {};
  const mb = rec.marks[b] || {};
  const c = base.counts;
  list.forEach(function (s) {
    const key = sampleKey(s);
    const x = ma[key], y = mb[key];
    const sx = x && (x.status === 'approved' || x.status === 'rejected') ? x.status : '';
    const sy = y && (y.status === 'approved' || y.status === 'rejected') ? y.status : '';
    if (!sx || !sy) return;
    base.n++;
    if (sx === 'approved' && sy === 'approved') c.bothApproved++;
    else if (sx === 'rejected' && sy === 'rejected') c.bothRejected++;
    else if (sx === 'approved' && sy === 'rejected') c.aApprovedOnly++;
    else c.bApprovedOnly++;
  });
  if (!base.n) { base.note = '两位标注员没有共同判定的样本'; return base; }
  const po = (c.bothApproved + c.bothRejected) / base.n;
  const aYes = c.bothApproved + c.aApprovedOnly, bYes = c.bothApproved + c.bApprovedOnly;
  const aNo = c.bothRejected + c.bApprovedOnly, bNo = c.bothRejected + c.aApprovedOnly;
  const pe = (aYes * bYes + aNo * bNo) / (base.n * base.n);
  base.po = Number(po.toFixed(4));
  base.pe = Number(pe.toFixed(4));
  if (Math.abs(1 - pe) < 1e-12) {
    base.kappa = po === 1 ? 1 : null;
    base.note = po === 1 ? '两位标注员判定完全一致（无变异，κ 记 1）' : '边际分布退化，无法计算 κ';
  } else {
    base.kappa = Number(((po - pe) / (1 - pe)).toFixed(4));
  }
  const k = base.kappa;
  base.interpretation = k == null ? 'insufficient'
    : k < 0 ? 'poor' : k < 0.2 ? 'slight' : k < 0.4 ? 'fair' : k < 0.6 ? 'moderate' : k < 0.8 ? 'substantial' : 'almost perfect';
  return base;
}

/**
 * 偏好标注的多标注员一致性：三分类（A / tie / B）Cohen's kappa，可选线性/二次加权。
 * opts: { a, b, weighted: 'none'|'linear'|'quadratic' }
 * 返回 { a, b, n, categories, po, pe, kappa, weighted, counts(matrix), interpretation, note }。
 */
function prefKappa(id, samples, opts) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  opts = opts || {};
  const rec = loadReview(id);
  const names = Object.keys(rec.prefMarks || {}).sort();
  const hasA = opts.a != null && opts.a !== '';
  const hasB = opts.b != null && opts.b !== '';
  const a = hasA ? cleanAnnotator(opts.a) : names[0];
  const b = hasB ? cleanAnnotator(opts.b) : names.find(function (n) { return n !== a; });
  if (hasA && hasB && a === b) throw httpError(400, '两位标注员不能相同');
  const weighted = opts.weighted === 'linear' || opts.weighted === 'quadratic' ? opts.weighted : 'none';
  const cats = ['A', 'tie', 'B'];
  const idx = { A: 0, tie: 1, B: 2 };
  const matrix = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const base = { a: a || null, b: b || null, n: 0, categories: cats, po: null, pe: null, kappa: null,
    weighted: weighted, counts: matrix, interpretation: 'insufficient', note: '' };
  if (!a || !b) { base.note = '至少需要两位标注员对同一样本作出偏好标注'; return base; }
  const ma = rec.prefMarks[a] || {};
  const mb = rec.prefMarks[b] || {};
  const list = Array.isArray(samples) ? samples : [];
  list.forEach(function (s) {
    const key = sampleKey(s);
    const x = ma[key], y = mb[key];
    const cx = x && CHOICES.indexOf(x.choice) >= 0 ? x.choice : '';
    const cy = y && CHOICES.indexOf(y.choice) >= 0 ? y.choice : '';
    if (!cx || !cy) return;
    base.n++;
    matrix[idx[cx]][idx[cy]]++;
  });
  if (!base.n) { base.note = '两位标注员没有共同标注的偏好样本'; return base; }
  const K = cats.length;
  const row = [0, 0, 0], col = [0, 0, 0];
  for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) { row[i] += matrix[i][j]; col[j] += matrix[i][j]; }
  let poSum = 0, peSum = 0;
  for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) {
    const d = Math.abs(i - j) / (K - 1);
    const w = weighted === 'quadratic' ? 1 - d * d : (weighted === 'linear' ? 1 - d : (i === j ? 1 : 0));
    poSum += w * matrix[i][j];
    peSum += w * row[i] * col[j];
  }
  const po = poSum / base.n;
  const pe = peSum / (base.n * base.n);
  base.po = Number(po.toFixed(4));
  base.pe = Number(pe.toFixed(4));
  if (Math.abs(1 - pe) < 1e-12) {
    base.kappa = po === 1 ? 1 : null;
    base.note = po === 1 ? '两位标注员偏好完全一致（无变异，κ 记 1）' : '边际分布退化，无法计算 κ';
  } else {
    base.kappa = Number(((po - pe) / (1 - pe)).toFixed(4));
  }
  const k = base.kappa;
  base.interpretation = k == null ? 'insufficient'
    : k < 0 ? 'poor' : k < 0.2 ? 'slight' : k < 0.4 ? 'fair' : k < 0.6 ? 'moderate' : k < 0.8 ? 'substantial' : 'almost perfect';
  return base;
}

/** 设置多分类评级的标签集（2–12 个不重复标签）；会清理不再属于标签集的旧评级 */
function setLabels(id, labels) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  const clean = normalizeLabels(labels);
  if (!clean) throw httpError(400, '评级标签需为 2–12 个不重复的非空标签（每个最多 ' + MAX_LABEL_LEN + ' 字）');
  const rec = loadReview(id);
  rec.labels = clean;
  const set = new Set(clean);
  Object.keys(rec.ratings || {}).forEach(function (who) {
    const bucket = rec.ratings[who] || {};
    Object.keys(bucket).forEach(function (key) {
      if (!bucket[key] || !set.has(bucket[key].value)) delete bucket[key];
    });
    if (!Object.keys(bucket).length) delete rec.ratings[who];
  });
  saveReview(rec);
  return { id: id, labels: rec.labels.slice() };
}

/** 对指定索引的样本打多分类评级：value 必须属于当前标签集，空字符串=撤回 */
function setRating(id, samples, index, value, note, annotator, opts) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  const list = Array.isArray(samples) ? samples : [];
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= list.length) throw httpError(400, '样本索引越界');
  const cleanNote = String(note == null ? '' : note).slice(0, MAX_NOTE);
  const scope = opts && opts.scopeAnnotator ? cleanAnnotator(opts.scopeAnnotator) : '';
  const who = scope || cleanAnnotator(annotator);
  const key = sampleKey(list[i]);
  const rec = loadReview(id);
  if (scope && !isAssigned(rec, scope, key)) throw httpError(403, '该样本未分派给你，无法操作');
  const v = String(value == null ? '' : value).trim();
  if (v && rec.labels.indexOf(v) < 0) throw httpError(400, '评级值不在标签集中（可选：' + rec.labels.join(' / ') + '）');
  if (!rec.ratings[who]) rec.ratings[who] = {};
  if (!v) {
    delete rec.ratings[who][key];
    if (!Object.keys(rec.ratings[who]).length) delete rec.ratings[who];
  } else {
    rec.ratings[who][key] = { value: v, note: cleanNote, at: Date.now() };
  }
  saveReview(rec);
  return { id: id, index: i, key: key, value: v, note: cleanNote, by: who, labels: rec.labels.slice() };
}

/**
 * 多分类评级的多标注员一致性：K 类 Cohen's kappa，支持 none/linear/quadratic 加权。
 * opts: { a, b, weighted: 'none'|'linear'|'quadratic' }
 * 返回 { a, b, n, categories, po, pe, kappa, weighted, counts(matrix), interpretation, note }。
 */
function multiKappa(id, samples, opts) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  opts = opts || {};
  const rec = loadReview(id);
  const names = Object.keys(rec.ratings || {}).sort();
  const hasA = opts.a != null && opts.a !== '';
  const hasB = opts.b != null && opts.b !== '';
  const a = hasA ? cleanAnnotator(opts.a) : names[0];
  const b = hasB ? cleanAnnotator(opts.b) : names.find(function (n) { return n !== a; });
  if (hasA && hasB && a === b) throw httpError(400, '两位标注员不能相同');
  const weighted = opts.weighted === 'linear' || opts.weighted === 'quadratic' ? opts.weighted : 'none';
  const cats = rec.labels.slice();
  const K = cats.length;
  const cidx = {};
  cats.forEach(function (c, i) { cidx[c] = i; });
  const matrix = [];
  for (let i = 0; i < K; i++) { const row = []; for (let j = 0; j < K; j++) row.push(0); matrix.push(row); }
  const base = { a: a || null, b: b || null, n: 0, categories: cats, po: null, pe: null, kappa: null,
    weighted: weighted, counts: matrix, interpretation: 'insufficient', note: '' };
  if (!a || !b) { base.note = '至少需要两位标注员对同一样本作出评级'; return base; }
  const ma = rec.ratings[a] || {};
  const mb = rec.ratings[b] || {};
  const list = Array.isArray(samples) ? samples : [];
  list.forEach(function (s) {
    const key = sampleKey(s);
    const x = ma[key], y = mb[key];
    const cx = x && x.value && cidx[x.value] != null ? x.value : '';
    const cy = y && y.value && cidx[y.value] != null ? y.value : '';
    if (!cx || !cy) return;
    base.n++;
    matrix[cidx[cx]][cidx[cy]]++;
  });
  if (!base.n) { base.note = '两位标注员没有共同评级的样本'; return base; }
  const row = new Array(K).fill(0), col = new Array(K).fill(0);
  for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) { row[i] += matrix[i][j]; col[j] += matrix[i][j]; }
  let poSum = 0, peSum = 0;
  for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) {
    const d = Math.abs(i - j) / (K - 1);
    const w = weighted === 'quadratic' ? 1 - d * d : (weighted === 'linear' ? 1 - d : (i === j ? 1 : 0));
    poSum += w * matrix[i][j];
    peSum += w * row[i] * col[j];
  }
  const po = poSum / base.n;
  const pe = peSum / (base.n * base.n);
  base.po = Number(po.toFixed(4));
  base.pe = Number(pe.toFixed(4));
  if (Math.abs(1 - pe) < 1e-12) {
    base.kappa = po === 1 ? 1 : null;
    base.note = po === 1 ? '两位标注员评级完全一致（无变异，κ 记 1）' : '边际分布退化，无法计算 κ';
  } else {
    base.kappa = Number(((po - pe) / (1 - pe)).toFixed(4));
  }
  const k = base.kappa;
  base.interpretation = k == null ? 'insufficient'
    : k < 0 ? 'poor' : k < 0.2 ? 'slight' : k < 0.4 ? 'fair' : k < 0.6 ? 'moderate' : k < 0.8 ? 'substantial' : 'almost perfect';
  return base;
}

// ── 偏好比较对标注（A / B / tie） ──

function prefCounts(samples, rec) {
  const c = { A: 0, B: 0, tie: 0, pending: 0, total: 0, decided: 0 };
  (samples || []).forEach(function (s) {
    const it = rec && rec.prefs ? rec.prefs[sampleKey(s)] : null;
    const ch = it && CHOICES.indexOf(it.choice) >= 0 ? it.choice : 'pending';
    c[ch]++;
  });
  c.total = (samples || []).length;
  c.decided = c.A + c.B + c.tie;
  return c;
}

/** 按标注员隔离的偏好统计：只统计分派给该标注员的样本 */
function scopedPrefCounts(samples, rec, who) {
  const c = { A: 0, B: 0, tie: 0, pending: 0, total: 0, decided: 0 };
  const bucket = rec && rec.prefMarks[who] ? rec.prefMarks[who] : null;
  (samples || []).forEach(function (s) {
    const key = sampleKey(s);
    if (!isAssigned(rec, who, key)) return;
    c.total++;
    const it = bucket ? bucket[key] : null;
    const ch = it && CHOICES.indexOf(it.choice) >= 0 ? it.choice : 'pending';
    c[ch]++;
  });
  c.decided = c.A + c.B + c.tie;
  return c;
}

function listPreference(id, samples, opts) {
  opts = opts || {};
  const rec = loadReview(id);
  const list = Array.isArray(samples) ? samples : [];
  const filter = (opts.filter === 'pending' || CHOICES.indexOf(opts.filter) >= 0) ? opts.filter : 'all';
  const limit = Math.max(1, Math.min(Number(opts.limit) || 50, 200));
  const offset = Math.max(0, Number(opts.offset) || 0);
  const q = String(opts.q || '').trim().toLowerCase().slice(0, 120);
  const scope = opts.scopeAnnotator ? cleanAnnotator(opts.scopeAnnotator) : '';
  const who = scope || (opts.annotator ? cleanAnnotator(opts.annotator) : '');
  const pbucket = who && rec.prefMarks[who] ? rec.prefMarks[who] : null;
  const assignedKeys = scope && Array.isArray(rec.assign[scope]) ? rec.assign[scope] : null;
  const assignedSet = assignedKeys ? new Set(assignedKeys) : null;
  const rows = [];
  list.forEach(function (sample, index) {
    const key = sampleKey(sample);
    if (scope && (!assignedSet || !assignedSet.has(key))) return;
    const it = who ? (pbucket ? pbucket[key] : null) : rec.prefs[key];
    const choice = it && CHOICES.indexOf(it.choice) >= 0 ? it.choice : 'pending';
    if (filter !== 'all' && filter !== choice) return;
    if (q && JSON.stringify(sample).toLowerCase().indexOf(q) < 0) return;
    rows.push({
      index: index, key: key, sample: sample, choice: choice,
      note: (it && it.note) || '', at: (it && it.at) || 0, by: (it && it.by) || (who || ''),
    });
  });
  return {
    id: id, total: scope ? (assignedSet ? assignedSet.size : 0) : list.length,
    counts: scope ? scopedPrefCounts(list, rec, scope) : prefCounts(list, rec), filter: filter, q: q,
    offset: offset, limit: limit, matched: rows.length,
    items: rows.slice(offset, offset + limit),
    annotator: who || null,
    annotators: scope ? [scope] : Object.keys(rec.prefMarks || {}).sort(),
  };
}

function decidePreference(id, samples, index, choice, note, annotator, opts) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  const list = Array.isArray(samples) ? samples : [];
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= list.length) throw httpError(400, '样本索引越界');
  if (choice !== 'pending' && CHOICES.indexOf(choice) < 0) throw httpError(400, '非法偏好选择（A / B / tie / pending）');
  const scope = opts && opts.scopeAnnotator ? cleanAnnotator(opts.scopeAnnotator) : '';
  const who = scope || cleanAnnotator(annotator);
  const key = sampleKey(list[i]);
  const rec = loadReview(id);
  if (scope && !isAssigned(rec, scope, key)) throw httpError(403, '该样本未分派给你，无法操作');
  const cleanNote = String(note == null ? '' : note).slice(0, MAX_NOTE);
  if (!rec.prefMarks[who]) rec.prefMarks[who] = {};
  if (choice === 'pending') {
    delete rec.prefMarks[who][key];
    if (!Object.keys(rec.prefMarks[who]).length) delete rec.prefMarks[who];
    if (rec.prefResolutions[key]) {
      rec.prefs[key] = Object.assign({ resolved: true }, rec.prefResolutions[key]);
    } else {
      let best = null;
      Object.keys(rec.prefMarks).forEach(function (w) {
        const m = rec.prefMarks[w] && rec.prefMarks[w][key];
        if (m && CHOICES.indexOf(m.choice) >= 0 && (!best || (Number(m.at) || 0) >= (Number(best.at) || 0))) best = Object.assign({ by: w }, m);
      });
      if (best) rec.prefs[key] = best;
      else delete rec.prefs[key];
    }
  } else {
    const entry = { choice: choice, note: cleanNote, at: Date.now(), by: who };
    rec.prefMarks[who][key] = { choice: choice, note: cleanNote, at: entry.at };
    if (rec.prefResolutions[key]) rec.prefs[key] = Object.assign({ resolved: true }, rec.prefResolutions[key]);
    else rec.prefs[key] = entry;
  }
  saveReview(rec);
  return { id: id, index: i, key: key, choice: choice, note: cleanNote, by: who, counts: scope ? scopedPrefCounts(list, rec, scope) : prefCounts(list, rec) };
}

/** 汇总某偏好样本在所有标注员处的 A/B/tie 票数 */
function prefVotes(rec, key) {
  const out = { A: 0, B: 0, tie: 0, total: 0, annotators: [] };
  Object.keys(rec.prefMarks || {}).forEach(function (who) {
    const m = rec.prefMarks[who] && rec.prefMarks[who][key];
    if (!m || CHOICES.indexOf(m.choice) < 0) return;
    out[m.choice]++;
    out.total++;
    out.annotators.push({ who: who, choice: m.choice, note: m.note || '', at: m.at || 0 });
  });
  return out;
}

function prefArbitrationOf(rec, sample) {
  const key = sampleKey(sample);
  const v = prefVotes(rec, key);
  const minVotes = Math.max(1, Math.min(Number(rec._minVotes) || 2, 9));
  const res = rec.prefResolutions ? rec.prefResolutions[key] : null;
  if (res && CHOICES.indexOf(res.choice) >= 0) {
    return { key: key, votes: v, n: v.total, minVotes: minVotes, result: res.choice, resolved: true, resolution: res };
  }
  let result = 'pending';
  if (v.total >= minVotes) {
    const max = Math.max(v.A, v.B, v.tie);
    const winners = ['A', 'B', 'tie'].filter(function (c) { return v[c] === max; });
    result = winners.length === 1 ? winners[0] : 'conflict';
  }
  return { key: key, votes: v, n: v.total, minVotes: minVotes, result: result, resolved: false };
}

/**
 * 偏好标注争议队列：票数达到 minVotes 但最高票并列（conflict）的样本，以及票数不足（pending）的样本。
 * 已有人工裁决（prefResolutions）的样本不再出现，单独计入 summary.resolved。
 */
function prefConflicts(id, samples, opts) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  opts = opts || {};
  const rec = loadReview(id);
  rec._minVotes = opts.minVotes != null ? opts.minVotes : 2;
  const list = Array.isArray(samples) ? samples : [];
  const items = [];
  const summary = { total: list.length, conflict: 0, pending: 0, resolved: 0, decided: 0 };
  list.forEach(function (sample, index) {
    const a = prefArbitrationOf(rec, sample);
    if (a.resolved) { summary.resolved++; summary.decided++; return; }
    if (a.result === 'conflict') summary.conflict++;
    else if (a.result === 'pending') summary.pending++;
    else { summary.decided++; return; }
    items.push({
      index: index, key: a.key, sample: sample, result: a.result,
      A: a.votes.A, B: a.votes.B, tie: a.votes.tie, total: a.votes.total,
      votes: a.votes.annotators,
    });
  });
  return { id: id, minVotes: Math.max(1, Math.min(Number(opts.minVotes) || 2, 9)), summary: summary, items: items };
}

/**
 * 人工裁决一条偏好争议/待补票样本：写入 prefResolutions[key]（优先于票数），同时同步 prefMarks 顶层 prefs。
 * choice: A | B | tie | pending（pending = 撤销裁决，回到按票数判定）。
 */
function resolvePreferenceConflict(id, samples, index, choice, note, annotator) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  const list = Array.isArray(samples) ? samples : [];
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= list.length) throw httpError(400, '样本索引越界');
  if (choice !== 'pending' && CHOICES.indexOf(choice) < 0) throw httpError(400, '非法裁决选择（A / B / tie / pending）');
  const who = cleanAnnotator(annotator || '仲裁人');
  const key = sampleKey(list[i]);
  const rec = loadReview(id);
  const cleanNote = String(note == null ? '' : note).slice(0, MAX_NOTE);
  if (choice === 'pending') {
    delete rec.prefResolutions[key];
    let best = null;
    Object.keys(rec.prefMarks || {}).forEach(function (w) {
      const m = rec.prefMarks[w] && rec.prefMarks[w][key];
      if (m && CHOICES.indexOf(m.choice) >= 0 && (!best || (Number(m.at) || 0) >= (Number(best.at) || 0))) best = Object.assign({ by: w }, m);
    });
    if (best) rec.prefs[key] = best;
    else delete rec.prefs[key];
  } else {
    const entry = { choice: choice, note: cleanNote || '偏好裁决', at: Date.now(), by: who };
    rec.prefResolutions[key] = entry;
    rec.prefs[key] = Object.assign({ resolved: true }, entry);
  }
  saveReview(rec);
  return { id: id, index: i, key: key, choice: choice, note: cleanNote, by: who, counts: prefCounts(list, rec) };
}

/** 取样本的 A/B 两段回答（兼容 chosen/rejected 与 response_a/response_b 两种布局） */
function prefSides(sample) {
  if (!sample || typeof sample !== 'object') return null;
  let a = null, b = null;
  if (typeof sample.chosen === 'string' && typeof sample.rejected === 'string') { a = sample.chosen; b = sample.rejected; }
  else if (typeof sample.response_a === 'string' && typeof sample.response_b === 'string') { a = sample.response_a; b = sample.response_b; }
  if (a == null || b == null) return null;
  return { a: a, b: b };
}

/** 是否是可做偏好对比标注的样本（有 A/B 两段回答） */
function isPreferenceSample(sample) {
  return !!prefSides(sample);
}

/**
 * 按标注导出偏好样本：choice A 保留（chosen=A, rejected=B）；choice B 交换；tie 默认跳过。
 * opts: { includeTie }。返回 { samples, counts }（只保留带 chosen/rejected 字段的对象）。
 */
function preferenceSamples(id, samples, opts) {
  opts = opts || {};
  const rec = loadReview(id);
  const list = Array.isArray(samples) ? samples : [];
  const out = [];
  const skipped = { tie: 0, pending: 0, invalid: 0 };
  list.forEach(function (sample) {
    const key = sampleKey(sample);
    const it = rec.prefs[key];
    const choice = it && CHOICES.indexOf(it.choice) >= 0 ? it.choice : 'pending';
    const sides = prefSides(sample);
    if (!sides) { skipped.invalid++; return; }
    if (choice === 'pending') { skipped.pending++; return; }
    if (choice === 'tie') {
      if (!opts.includeTie) { skipped.tie++; return; }
      const copy = Object.assign({}, sample);
      if ('chosen' in sample || 'rejected' in sample) { copy.chosen = sides.a; copy.rejected = sides.b; }
      else { copy.response_a = sides.a; copy.response_b = sides.b; }
      out.push(copy);
      return;
    }
    const copy = Object.assign({}, sample);
    const better = choice === 'A' ? sides.a : sides.b;
    const worse = choice === 'A' ? sides.b : sides.a;
    if ('chosen' in sample || 'rejected' in sample) { copy.chosen = better; copy.rejected = worse; }
    else { copy.response_a = better; copy.response_b = worse; }
    out.push(copy);
  });
  return { samples: out, counts: { exported: out.length, skipped: skipped } };
}

/** 删除某个数据集对应的审核记录（数据集被删除时联动调用） */
function removeReviews(id) {
  if (!isSafeId(id)) return;
  try { fs.unlinkSync(reviewFile(id)); } catch (e) {}
}

// ── 多数票仲裁 / 争议队列 / 标注进度 ──

/** 汇总某样本在所有标注员处的 approved/rejected 票数 */
function votes(rec, key) {
  const out = { approved: 0, rejected: 0, annotators: [] };
  Object.keys(rec.marks || {}).forEach(function (who) {
    const m = rec.marks[who] && rec.marks[who][key];
    if (!m || (m.status !== 'approved' && m.status !== 'rejected')) return;
    out[m.status]++;
    out.annotators.push({ who: who, status: m.status, note: m.note || '', at: m.at || 0 });
  });
  return out;
}

function arbitrationOf(rec, sample) {
  const key = sampleKey(sample);
  const v = votes(rec, key);
  const n = v.approved + v.rejected;
  const minVotes = Math.max(1, Math.min(Number(rec._minVotes) || 2, 9));
  const res = resolutionOf(rec, key);
  if (res) {
    return { key: key, votes: v, n: n, minVotes: minVotes, result: res.status, resolved: true, resolution: res };
  }
  let result = 'pending';
  if (n >= minVotes) {
    if (v.approved > v.rejected) result = 'approved';
    else if (v.rejected > v.approved) result = 'rejected';
    else result = 'conflict';
  }
  return { key: key, votes: v, n: n, minVotes: minVotes, result: result, resolved: false };
}

/** 取样本的人工裁决（resolutions），仅 approved/rejected 生效 */
function resolutionOf(rec, key) {
  const r = rec && rec.resolutions ? rec.resolutions[key] : null;
  if (r && (r.status === 'approved' || r.status === 'rejected')) return r;
  return null;
}

/**
 * 多数票仲裁视图：按 minVotes（默认 2）汇总每个样本的票数。
 * 返回 summary（consensus/conflict/pending）与争议/待补票样本列表。
 */
function arbitration(id, samples, opts) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  opts = opts || {};
  const rec = loadReview(id);
  rec._minVotes = opts.minVotes != null ? opts.minVotes : 2;
  const list = Array.isArray(samples) ? samples : [];
  const items = [];
  const summary = { total: list.length, approved: 0, rejected: 0, conflict: 0, pending: 0, resolved: 0 };
  list.forEach(function (sample, index) {
    const a = arbitrationOf(rec, sample);
    summary[a.result]++;
    if (a.resolved) summary.resolved++;
    if (a.result === 'conflict' || a.result === 'pending') {
      items.push({
        index: index, key: a.key, sample: sample, result: a.result,
        approved: a.votes.approved, rejected: a.votes.rejected,
        votes: a.votes.annotators,
      });
    }
  });
  return { id: id, minVotes: Math.max(1, Math.min(Number(opts.minVotes) || 2, 9)), summary: summary, items: items };
}

/**
 * 应用多数票：对票数达到 minVotes 且多数明确的样本写入 items（by='仲裁'）。
 * 平票/票数不足的样本保持原状（进入争议队列人工裁决）。
 */
function applyArbitration(id, samples, opts) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  opts = opts || {};
  const rec = loadReview(id);
  rec._minVotes = opts.minVotes != null ? opts.minVotes : 2;
  const list = Array.isArray(samples) ? samples : [];
  const now = Date.now();
  let changed = 0;
  const resolved = [];
  list.forEach(function (sample, index) {
    const a = arbitrationOf(rec, sample);
    if (a.resolved) return;
    if (a.result !== 'approved' && a.result !== 'rejected') return;
    const prev = rec.items[a.key];
    if (prev && prev.status === a.result && prev.by === '仲裁') return;
    rec.items[a.key] = {
      status: a.result,
      note: '多数票仲裁 ' + a.votes.approved + ':' + a.votes.rejected + '（minVotes=' + a.minVotes + '）',
      at: now,
      by: '仲裁',
    };
    changed++;
    resolved.push({ index: index, key: a.key, status: a.result });
  });
  if (changed) saveReview(rec);
  return { id: id, changed: changed, resolved: resolved, counts: counts(list, rec) };
}

/** 标注进度看板：按标注员统计已判定/待审数量与覆盖率，外加整体仲裁概况 */
function progress(id, samples) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  const rec = loadReview(id);
  const list = Array.isArray(samples) ? samples : [];
  const total = list.length;
  const keys = list.map(sampleKey);
  const rows = listAnnotators(rec).map(function (who) {
    const bucket = rec.marks[who] || {};
    const assignKeys = Array.isArray(rec.assign[who]) ? rec.assign[who] : null;
    const assignSet = assignKeys ? new Set(assignKeys) : null;
    let approved = 0, rejected = 0, assigned = 0, assignedReviewed = 0;
    keys.forEach(function (k) {
      const m = bucket[k];
      if (m) {
        if (m.status === 'approved') approved++;
        else if (m.status === 'rejected') rejected++;
      }
      if (assignSet && assignSet.has(k)) {
        assigned++;
        if (m && (m.status === 'approved' || m.status === 'rejected')) assignedReviewed++;
      }
    });
    const reviewed = approved + rejected;
    return {
      annotator: who, total: total, approved: approved, rejected: rejected,
      pending: total - reviewed, reviewed: reviewed,
      percent: total ? Math.round((reviewed / total) * 100) : 0,
      assigned: assigned, assignedReviewed: assignedReviewed,
      assignedPercent: assigned ? Math.round((assignedReviewed / assigned) * 100) : 0,
    };
  });
  const overall = counts(list, rec);
  return { id: id, total: total, annotators: rows, overall: overall };
}

// ── 标注任务分派 ──

/** 解析标注员列表：数组或逗号/分号/换行分隔的字符串，去重、清洗、截断 */
function parseAnnotators(input) {
  const arr = Array.isArray(input) ? input : String(input == null ? '' : input).split(/[,，;；\n]/);
  const out = [];
  arr.forEach(function (v) {
    const raw = String(v == null ? '' : v).replace(/[\r\n\t]/g, ' ').trim();
    if (!raw) return;
    const s = cleanAnnotator(raw);
    if (s && out.indexOf(s) < 0 && out.length < MAX_ASSIGN_ANNOTATORS) out.push(s);
  });
  return out;
}

/**
 * 分派标注任务：把样本按标注员分桶（assign[annotator] = [key...]）。
 * opts: { annotators: '甲,乙' | ['甲','乙'], mode: 'all' | 'round-robin', indices?: [index...] }
 *   all：每个样本分给全部标注员；round-robin：按顺序轮流分给各标注员。
 * 返回 { id, annotators: [{annotator, assigned}], added, total }。
 */
function assignReview(id, samples, opts) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  opts = opts || {};
  const list = Array.isArray(samples) ? samples : [];
  const who = parseAnnotators(opts.annotators);
  if (!who.length) throw httpError(400, '请指定标注员（逗号分隔）');
  const mode = opts.mode === 'round-robin' ? 'round-robin' : 'all';
  const rec = loadReview(id);
  who.forEach(function (w) { if (!Array.isArray(rec.assign[w])) rec.assign[w] = []; });
  const indices = Array.isArray(opts.indices) && opts.indices.length
    ? opts.indices.map(Number).filter(function (i) { return Number.isInteger(i) && i >= 0 && i < list.length; })
    : list.map(function (_, i) { return i; });
  let added = 0;
  indices.forEach(function (i, pos) {
    const key = sampleKey(list[i]);
    const targets = mode === 'round-robin' ? [who[pos % who.length]] : who;
    targets.forEach(function (w) {
      if (rec.assign[w].indexOf(key) < 0) { rec.assign[w].push(key); added++; }
    });
  });
  saveReview(rec);
  return {
    id: id, mode: mode, added: added, total: list.length,
    annotators: who.map(function (w) { return { annotator: w, assigned: rec.assign[w].length }; }),
  };
}

/** 清空分派：opts.annotator 指定只清该标注员，否则清全部 */
function unassignReview(id, opts) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  opts = opts || {};
  const rec = loadReview(id);
  if (opts.annotator) delete rec.assign[cleanAnnotator(opts.annotator)];
  else rec.assign = {};
  saveReview(rec);
  return { id: id, annotators: Object.keys(rec.assign).sort() };
}

// ── 争议队列（人工裁决） ──

/**
 * 争议队列：列出票数达到 minVotes 但平票（conflict）的样本，以及票数不足（pending）的样本。
 * 已有人工裁决（resolutions）的样本不再出现在队列中，单独计入 summary.resolved。
 */
function conflicts(id, samples, opts) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  opts = opts || {};
  const rec = loadReview(id);
  rec._minVotes = opts.minVotes != null ? opts.minVotes : 2;
  const list = Array.isArray(samples) ? samples : [];
  const items = [];
  const summary = { total: list.length, conflict: 0, pending: 0, resolved: 0 };
  list.forEach(function (sample, index) {
    const a = arbitrationOf(rec, sample);
    if (a.resolved) { summary.resolved++; return; }
    if (a.result === 'conflict') summary.conflict++;
    else if (a.result === 'pending') summary.pending++;
    else return;
    items.push({
      index: index, key: a.key, sample: sample, result: a.result,
      approved: a.votes.approved, rejected: a.votes.rejected,
      votes: a.votes.annotators,
    });
  });
  return { id: id, minVotes: Math.max(1, Math.min(Number(opts.minVotes) || 2, 9)), summary: summary, items: items };
}

/**
 * 人工裁决一条争议/待补票样本：写入 resolutions[key]（优先于票数），同时更新 items 以兼容导出/计数。
 * status: approved | rejected | pending（pending = 撤销裁决，回到按票数判定）。
 */
function resolveConflict(id, samples, index, status, note, annotator) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  const list = Array.isArray(samples) ? samples : [];
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= list.length) throw httpError(400, '样本索引越界');
  if (status !== 'approved' && status !== 'rejected' && status !== 'pending') {
    throw httpError(400, '非法裁决状态（approved / rejected / pending）');
  }
  const who = cleanAnnotator(annotator || '仲裁人');
  const key = sampleKey(list[i]);
  const rec = loadReview(id);
  const cleanNote = String(note == null ? '' : note).slice(0, MAX_NOTE);
  if (status === 'pending') {
    delete rec.resolutions[key];
    const latest = latestMark(rec, key);
    if (latest) rec.items[key] = latest;
    else delete rec.items[key];
  } else {
    const entry = { status: status, note: cleanNote || '争议裁决', at: Date.now(), by: who };
    rec.resolutions[key] = entry;
    rec.items[key] = { status: status, note: entry.note, at: entry.at, by: who };
  }
  saveReview(rec);
  return { id: id, index: i, key: key, status: status, note: cleanNote, by: who, counts: counts(list, rec) };
}

// ── 跨数据集偏好合并 ──

/**
 * 把多个 preference 数据集的已标注偏好样本合并去重（按合并后样本内容指纹）。
 * entries: [{ id, samples }]；opts: { includeTie }
 * 返回 { samples, stats: { datasets, exported, duplicates, skipped: { tie, pending, invalid } } }。
 */
function mergePreferences(entries, opts) {
  opts = opts || {};
  const out = [];
  const seen = new Set();
  const stats = { datasets: 0, exported: 0, duplicates: 0, skipped: { tie: 0, pending: 0, invalid: 0 } };
  (Array.isArray(entries) ? entries : []).forEach(function (e) {
    if (!e || !isSafeId(e.id) || !Array.isArray(e.samples)) return;
    stats.datasets++;
    const picked = preferenceSamples(e.id, e.samples, { includeTie: !!opts.includeTie });
    stats.skipped.tie += picked.counts.skipped.tie;
    stats.skipped.pending += picked.counts.skipped.pending;
    stats.skipped.invalid += picked.counts.skipped.invalid;
    picked.samples.forEach(function (s) {
      const k = sampleKey(s);
      if (seen.has(k)) { stats.duplicates++; return; }
      seen.add(k);
      out.push(s);
    });
  });
  stats.exported = out.length;
  return { samples: out, stats: stats };
}

module.exports = {
  REVIEWS_DIR, STATUSES, CHOICES, MAX_NOTE, MAX_ANNOTATOR, MAX_ASSIGN_ANNOTATORS, DEFAULT_ANNOTATOR, sampleKey,
  cleanAnnotator, parseAnnotators, loadReview, saveReview, counts, listReview, decide, decideMany,
  approvedSamples, rejectedSamples, removeReviews,
  listAnnotators, kappa, prefKappa,
  DEFAULT_LABELS, MAX_LABELS, MAX_LABEL_LEN, normalizeLabels, setLabels, setRating, multiKappa,
  prefCounts, listPreference, decidePreference, preferenceSamples, prefSides, isPreferenceSample,
  prefVotes, prefArbitrationOf, prefConflicts, resolvePreferenceConflict,
  votes, arbitration, applyArbitration, progress,
  assignReview, unassignReview, conflicts, resolveConflict, mergePreferences,
};
