/**
 * 数据集人工审核 / 偏好标注队列（v1）
 *
 * 目标：给「数据治理」补上人工闭环——对任何数据集逐条标记 通过/拒绝/待审，附备注，
 * 并可把「通过」样本导出为新的数据集（副本带 provenance 血缘）。
 *
 * 存储：data/model-training/reviews/<datasetId>.json（json-store 原子写）
 *   { id, updatedAt, items: { <sampleKey>: { status: 'approved'|'rejected', note, at } } }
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
const MAX_NOTE = 200;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
function isSafeId(id) { return typeof id === 'string' && ID_RE.test(id); }
function reviewFile(id) { return path.join(REVIEWS_DIR, id + '.json'); }
function ensureDir() { try { fs.mkdirSync(REVIEWS_DIR, { recursive: true }); } catch (e) {} }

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
  return { id: id, updatedAt: Number(data.updatedAt) || 0, items: data.items };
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

/**
 * 分页/筛选列出审核项。
 * opts: { filter: 'all'|'pending'|'approved'|'rejected', offset, limit, q }
 */
function listReview(id, samples, opts) {
  opts = opts || {};
  const rec = loadReview(id);
  const list = Array.isArray(samples) ? samples : [];
  const filter = STATUSES.indexOf(opts.filter) >= 0 ? opts.filter : 'all';
  const limit = Math.max(1, Math.min(Number(opts.limit) || 50, 200));
  const offset = Math.max(0, Number(opts.offset) || 0);
  const q = String(opts.q || '').trim().toLowerCase().slice(0, 120);
  const rows = [];
  list.forEach(function (sample, index) {
    const key = sampleKey(sample);
    const it = rec.items[key];
    const status = normalizeStatus(it && it.status);
    if (filter !== 'all' && filter !== status) return;
    if (q && JSON.stringify(sample).toLowerCase().indexOf(q) < 0) return;
    rows.push({
      index: index, key: key, sample: sample,
      status: status, note: (it && it.note) || '', at: (it && it.at) || 0,
    });
  });
  const c = counts(list, rec);
  return {
    id: id, total: c.total, counts: c, filter: filter, q: q,
    offset: offset, limit: limit,
    matched: rows.length,
    items: rows.slice(offset, offset + limit),
  };
}

/** 对指定索引的样本做判定：approved | rejected | pending（pending = 撤回） */
function decide(id, samples, index, status, note) {
  if (!isSafeId(id)) throw httpError(400, '非法数据集 id');
  const list = Array.isArray(samples) ? samples : [];
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= list.length) throw httpError(400, '样本索引越界');
  if (STATUSES.indexOf(status) < 0) throw httpError(400, '非法状态（approved / rejected / pending）');
  const key = sampleKey(list[i]);
  const rec = loadReview(id);
  const cleanNote = String(note == null ? '' : note).slice(0, MAX_NOTE);
  if (status === 'pending') {
    delete rec.items[key];
  } else {
    rec.items[key] = { status: status, note: cleanNote, at: Date.now() };
  }
  saveReview(rec);
  return { id: id, index: i, key: key, status: status, note: cleanNote, counts: counts(list, rec) };
}

/** 批量按索引判定（供「全部通过」等快捷操作）；返回成功数 */
function decideMany(id, samples, indices, status, note) {
  const list = Array.isArray(samples) ? samples : [];
  const arr = Array.isArray(indices) ? indices : [];
  const rec = loadReview(id);
  const cleanNote = String(note == null ? '' : note).slice(0, MAX_NOTE);
  let changed = 0;
  arr.forEach(function (raw) {
    const i = Number(raw);
    if (!Number.isInteger(i) || i < 0 || i >= list.length) return;
    const key = sampleKey(list[i]);
    if (status === 'pending') delete rec.items[key];
    else if (status === 'approved' || status === 'rejected') rec.items[key] = { status: status, note: cleanNote, at: Date.now() };
    else return;
    changed++;
  });
  if (changed) saveReview(rec);
  return { changed: changed, counts: counts(list, rec) };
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

/** 删除某个数据集对应的审核记录（数据集被删除时联动调用） */
function removeReviews(id) {
  if (!isSafeId(id)) return;
  try { fs.unlinkSync(reviewFile(id)); } catch (e) {}
}

module.exports = {
  REVIEWS_DIR, STATUSES, MAX_NOTE, sampleKey,
  loadReview, saveReview, counts, listReview, decide, decideMany,
  approvedSamples, rejectedSamples, removeReviews,
};
