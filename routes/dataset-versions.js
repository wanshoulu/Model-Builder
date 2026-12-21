'use strict';
/**
 * 数据集版本快照 / diff / 恢复（无新依赖）
 *
 * 存储布局：
 *   data/model-training/dataset-versions/<datasetId>/versions.json   版本索引（含签名缓存）
 *   data/model-training/dataset-versions/<datasetId>/v<N>.json|jsonl  原始数据文件快照
 *
 * 设计：
 *   - 任何创建/修改数据集的路径都会在下一次 listDatasets() 时由 syncDataset() 自动对账，
 *     内容指纹（sha256）变化时自动生成新版本，相同内容不会重复版本。
 *   - 版本号单调递增；恢复旧版本会把内容写回当前数据文件，并自动产生一个指向旧内容的新版本（线性历史）。
 *   - diff 为样本级多重集比较（规范化 JSON 作为键）：新增 / 删除 / 同位置变更 + 顶层字段增删。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const STORE = require('./json-store');

const DATASETS_DIR = path.join(__dirname, '..', 'data', 'model-training', 'datasets');
const VERSIONS_DIR = path.join(__dirname, '..', 'data', 'model-training', 'dataset-versions');
const MAX_DIFF_BYTES = 20 * 1024 * 1024;
const MAX_DIFF_SAMPLES = 200000;
const PREVIEW_N = 10;

function isSafeId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id);
}
function vdir(dsId) { return path.join(VERSIONS_DIR, dsId); }
function indexFile(dsId) { return path.join(vdir(dsId), 'versions.json'); }
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

/** 解析数据集文本（与 model-training 的 parseDatasetFile 语义一致：JSON 数组 / {samples} / JSONL） */
function parseSamples(fileName, content) {
  const text = String(content == null ? '' : content).replace(/^\uFEFF/, '');
  if (/\.jsonl$/i.test(String(fileName || ''))) {
    return text.split(/\r?\n/).filter(l => l.trim()).map(function (l, i) {
      try { return JSON.parse(l); } catch (e) { throw new Error('JSONL 第 ' + (i + 1) + ' 行不是合法 JSON：' + e.message); }
    });
  }
  try {
    const v = JSON.parse(text);
    if (Array.isArray(v)) return v;
    if (v && Array.isArray(v.samples)) return v.samples;
    if (v && Array.isArray(v.data)) return v.data;
    if (v && typeof v === 'object') return [v];
    throw new Error('顶层不是数组也不是对象');
  } catch (e) {
    const lines = text.split(/\r?\n/).filter(l => l.trim());
    if (lines.length > 1 && lines.every(l => /^[{[]/.test(l.trim()))) {
      return lines.map(function (l, i) {
        try { return JSON.parse(l.replace(/,\s*$/, '')); }
        catch (e2) { throw new Error('JSON 解析失败，且按 JSONL 回退时第 ' + (i + 1) + ' 行也失败：' + e2.message); }
      });
    }
    throw e;
  }
}

function stableStringify(v) {
  if (v === null || v === undefined) return JSON.stringify(v === undefined ? null : v);
  if (typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map(function (k) { return JSON.stringify(k) + ':' + stableStringify(v[k]); }).join(',') + '}';
}

function readMeta(dsId) {
  try {
    const j = JSON.parse(fs.readFileSync(indexFile(dsId), 'utf8'));
    if (Array.isArray(j)) return { versions: j, signature: '' };
    if (j && Array.isArray(j.versions)) return { versions: j.versions, signature: j.signature || '' };
  } catch (e) {}
  return { versions: [], signature: '' };
}
function writeMeta(dsId, meta) {
  fs.mkdirSync(vdir(dsId), { recursive: true });
  STORE.writeJsonSync(indexFile(dsId), { versions: meta.versions || [], signature: meta.signature || '' });
}

function snapshotName(version, fileName) {
  return 'v' + version + (/\.jsonl$/i.test(String(fileName || '')) ? '.jsonl' : '.json');
}

function addVersion(meta, dsId, fileName, buf, note, extra) {
  const versions = meta.versions || [];
  const last = versions[versions.length - 1];
  const sha = sha256(buf);
  if (last && last.sha256 === sha) return { version: last, created: false, total: versions.length };
  const n = (last ? last.version : 0) + 1;
  const name = snapshotName(n, fileName);
  fs.mkdirSync(vdir(dsId), { recursive: true });
  STORE.atomicWriteSync(path.join(vdir(dsId), name), buf.toString('utf8'));
  let count = null;
  try { count = parseSamples(fileName, buf.toString('utf8')).length; } catch (e) { count = extra && extra.count != null ? Number(extra.count) : null; }
  const entry = {
    version: n,
    sha256: sha,
    sizeBytes: buf.length,
    count: count,
    fileName: name,
    sourceFileName: String(fileName || ''),
    createdAt: Date.now(),
    note: String(note || '').slice(0, 200),
  };
  if (extra && extra.provenance) entry.provenance = extra.provenance;
  meta.versions = versions.concat([entry]);
  return { version: entry, created: true, total: meta.versions.length };
}

/**
 * 对账一个数据集：数据文件相对上次记录发生变化时自动生成新版本。
 * 返回值：{ version: 最新版本对象 | null, created: 是否新建版本, total: 版本数 }
 */
function syncDataset(ds) {
  if (!ds || !ds.id || !isSafeId(ds.id) || !ds.fileName) return null;
  const f = path.join(DATASETS_DIR, String(ds.fileName));
  if (!fs.existsSync(f)) return null;
  const st = fs.statSync(f);
  const meta = readMeta(ds.id);
  const sig = ds.fileName + '|' + st.mtimeMs + '|' + st.size;
  const last = meta.versions.length ? meta.versions[meta.versions.length - 1] : null;
  if (last && meta.signature === sig) return { version: last, created: false, total: meta.versions.length };
  const buf = fs.readFileSync(f);
  const sha = sha256(buf);
  let res;
  if (last && last.sha256 === sha) {
    res = { version: last, created: false, total: meta.versions.length };
  } else {
    const note = last ? '内容变更自动快照' : '初始版本';
    res = addVersion(meta, ds.id, ds.fileName, buf, note, { count: ds.count, provenance: ds.provenance });
  }
  meta.signature = sig;
  writeMeta(ds.id, meta);
  return res;
}

function listVersions(ds) {
  if (!ds || !ds.id || !isSafeId(ds.id)) {
    const e = new Error('非法数据集 id');
    e.status = 400;
    throw e;
  }
  try { syncDataset(ds); } catch (e) {}
  const meta = readMeta(ds.id);
  return meta.versions;
}

/** 手动打快照（内容与最新版本相同时返回 created:false） */
function createSnapshot(ds, note) {
  if (!ds || !ds.id || !isSafeId(ds.id)) {
    const e = new Error('非法数据集 id');
    e.status = 400;
    throw e;
  }
  if (!ds.fileName) { const e = new Error('数据集缺少数据文件'); e.status = 400; throw e; }
  const f = path.join(DATASETS_DIR, String(ds.fileName));
  if (!fs.existsSync(f)) { const e = new Error('数据文件不存在'); e.status = 404; throw e; }
  const buf = fs.readFileSync(f);
  const st = fs.statSync(f);
  const meta = readMeta(ds.id);
  const res = addVersion(meta, ds.id, ds.fileName, buf, note || '手动快照', { count: ds.count });
  meta.signature = ds.fileName + '|' + st.mtimeMs + '|' + st.size;
  writeMeta(ds.id, meta);
  return res;
}

function findVersion(dsId, version) {
  const n = Number(version);
  if (!Number.isFinite(n) || n < 1 || Math.floor(n) !== n) return null;
  const meta = readMeta(dsId);
  return meta.versions.find(function (v) { return v.version === n; }) || null;
}

function readVersionSamples(dsId, entry) {
  const f = path.join(vdir(dsId), entry.fileName);
  if (!fs.existsSync(f)) { const e = new Error('快照文件不存在：v' + entry.version); e.status = 404; throw e; }
  const buf = fs.readFileSync(f);
  const actual = sha256(buf);
  if (entry.sha256 && actual !== entry.sha256) {
    const e = new Error('快照 v' + entry.version + ' 校验失败（内容指纹不匹配）');
    e.status = 409;
    throw e;
  }
  return { buf: buf, samples: parseSamples(entry.sourceFileName || 'x.json', buf.toString('utf8')) };
}

/** 恢复某个版本到当前数据文件；返回写入统计（meta 由调用方持久化） */
function restoreVersion(ds, version) {
  if (!ds || !ds.id || !isSafeId(ds.id)) { const e = new Error('非法数据集 id'); e.status = 400; throw e; }
  if (!ds.fileName) { const e = new Error('数据集缺少数据文件'); e.status = 400; throw e; }
  const entry = findVersion(ds.id, version);
  if (!entry) { const e = new Error('版本 v' + version + ' 不存在'); e.status = 404; throw e; }
  const got = readVersionSamples(ds.id, entry);
  const f = path.join(DATASETS_DIR, String(ds.fileName));
  STORE.atomicWriteSync(f, got.buf.toString('utf8'));
  const st = fs.statSync(f);
  return {
    version: entry.version,
    sha256: entry.sha256,
    sizeBytes: st.size,
    count: got.samples.length,
  };
}

function sampleObjKeys(samples) {
  const keys = new Set();
  for (const s of samples) {
    if (s && typeof s === 'object' && !Array.isArray(s)) for (const k of Object.keys(s)) keys.add(k);
  }
  return keys;
}

/** 比较两个版本；返回样本级多重集差异摘要与最多 PREVIEW_N 条预览 */
function diffVersions(ds, fromVersion, toVersion) {
  if (!ds || !ds.id || !isSafeId(ds.id)) { const e = new Error('非法数据集 id'); e.status = 400; throw e; }
  const a = findVersion(ds.id, fromVersion);
  const b = findVersion(ds.id, toVersion);
  if (!a) { const e = new Error('版本 v' + fromVersion + ' 不存在'); e.status = 404; throw e; }
  if (!b) { const e = new Error('版本 v' + toVersion + ' 不存在'); e.status = 404; throw e; }
  const base = {
    from: { version: a.version, sha256: a.sha256, count: a.count, createdAt: a.createdAt, note: a.note },
    to: { version: b.version, sha256: b.sha256, count: b.count, createdAt: b.createdAt, note: b.note },
  };
  if (a.version === b.version || a.sha256 === b.sha256) {
    return Object.assign(base, {
      identical: true, addedCount: 0, removedCount: 0, changedCount: 0,
      added: [], removed: [], changed: [], fieldsAdded: [], fieldsRemoved: [],
    });
  }
  const tooBig = (a.sizeBytes || 0) > MAX_DIFF_BYTES || (b.sizeBytes || 0) > MAX_DIFF_BYTES;
  if (tooBig) {
    return Object.assign(base, {
      truncated: true,
      message: '数据文件超过 20MB，跳过逐样本 diff（仅返回计数与指纹）',
      addedCount: null, removedCount: null, changedCount: null,
      added: [], removed: [], changed: [], fieldsAdded: [], fieldsRemoved: [],
    });
  }
  const A = readVersionSamples(ds.id, a).samples;
  const B = readVersionSamples(ds.id, b).samples;
  if (A.length > MAX_DIFF_SAMPLES || B.length > MAX_DIFF_SAMPLES) {
    return Object.assign(base, {
      truncated: true,
      message: '样本数超过 20 万，跳过逐样本 diff（仅返回计数与指纹）',
      addedCount: null, removedCount: null, changedCount: null,
      added: [], removed: [], changed: [], fieldsAdded: [], fieldsRemoved: [],
    });
  }
  const keysA = A.map(stableStringify);
  const keysB = B.map(stableStringify);
  const cntA = new Map(); const cntB = new Map();
  for (const k of keysA) cntA.set(k, (cntA.get(k) || 0) + 1);
  for (const k of keysB) cntB.set(k, (cntB.get(k) || 0) + 1);
  const added = []; let addedCount = 0;
  const seenB = new Map();
  for (let i = 0; i < B.length; i++) {
    const k = keysB[i];
    const seen = seenB.get(k) || 0;
    seenB.set(k, seen + 1);
    if (seen >= (cntA.get(k) || 0)) {
      addedCount++;
      if (added.length < PREVIEW_N) added.push({ index: i, sample: B[i] });
    }
  }
  const removed = []; let removedCount = 0;
  const seenA = new Map();
  for (let i = 0; i < A.length; i++) {
    const k = keysA[i];
    const seen = seenA.get(k) || 0;
    seenA.set(k, seen + 1);
    if (seen >= (cntB.get(k) || 0)) {
      removedCount++;
      if (removed.length < PREVIEW_N) removed.push({ index: i, sample: A[i] });
    }
  }
  const changed = []; let changedCount = 0;
  const minLen = Math.min(A.length, B.length);
  for (let i = 0; i < minLen; i++) {
    if (keysA[i] !== keysB[i]) {
      changedCount++;
      if (changed.length < PREVIEW_N) changed.push({ index: i, before: A[i], after: B[i] });
    }
  }
  const fa = sampleObjKeys(A); const fb = sampleObjKeys(B);
  const fieldsAdded = [...fb].filter(k => !fa.has(k));
  const fieldsRemoved = [...fa].filter(k => !fb.has(k));
  return Object.assign(base, {
    identical: false,
    addedCount: addedCount, removedCount: removedCount, changedCount: changedCount,
    added: added, removed: removed, changed: changed,
    fieldsAdded: fieldsAdded, fieldsRemoved: fieldsRemoved,
    previewLimit: PREVIEW_N,
  });
}

function removeVersions(dsId) {
  if (!dsId || !isSafeId(dsId)) return;
  try { fs.rmSync(vdir(dsId), { recursive: true, force: true }); } catch (e) {}
}

module.exports = {
  DATASETS_DIR, VERSIONS_DIR, MAX_DIFF_BYTES, PREVIEW_N,
  isSafeId, parseSamples, stableStringify,
  syncDataset, listVersions, createSnapshot, restoreVersion, diffVersions, removeVersions,
};
