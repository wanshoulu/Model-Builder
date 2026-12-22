'use strict';
/**
 * 跨数据集去重：在多个数据集之间查找重复 / 近似重复样本。
 *
 * 规则：
 *  - 数据集按传入顺序视为优先级：靠前数据集里的样本是「保留方」，靠后数据集里与
 *    其重复的样本被标记为可清理（未命中的样本保留）。
 *  - 精确重复：规范化 JSON（小写 + 空白折叠）完全相同。
 *  - 近似重复：3-gram Jaccard ≥ threshold（与导入质检漏斗 ④ 同一套指纹口径：
 *    instruction+output+text，其次 state，最后 JSON）。
 *  - 只在「跨数据集」之间比较，同一数据集内部的重复由导入质检漏斗负责。
 */
const MAX_CANDIDATES = 4000;  // 单样本最多比较的候选数（防超大共享 gram 库拖死事件循环）

function fingerprint(s) {
  const iot = [s.instruction, s.output, s.text].filter(t => typeof t === 'string' && t).join(' ');
  if (iot) return iot;
  if (s.state != null) return Array.isArray(s.state) ? s.state.map(m => m && m.content).join(' ') : String(s.state);
  return JSON.stringify(s);
}
function ngrams(text, n) {
  const s = String(text || '').toLowerCase().replace(/\s+/g, '');
  const set = new Set();
  for (let i = 0; i + n <= s.length; i++) set.add(s.slice(i, i + n));
  return set;
}
function normKey(s) {
  return JSON.stringify(s).toLowerCase().replace(/\s+/g, ' ');
}
function previewText(s) {
  const t = fingerprint(s);
  return String(t == null ? '' : t).replace(/\s+/g, ' ').slice(0, 120);
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * 扫描跨数据集重复。
 * @param {Array<{id:string,name:string,samples:Array}>} datasets 按优先级排序
 * @param {{threshold?:number,maxPairs?:number}} opts
 * @returns {{threshold:number,datasetCount:number,totalSamples:number,duplicateSamples:number,
 *   pairCount:number,pairs:Array,truncated:boolean,byDataset:Array,marks:Array}}
 *   marks[i] 与 datasets[i].samples 对齐，null 表示保留，否则为
 *   {matchedDatasetId, matchedDatasetName, matchedIndex, similarity, type}
 */
function scan(datasets, opts) {
  opts = opts || {};
  let threshold = Number(opts.threshold);
  if (!Number.isFinite(threshold)) threshold = 0.85;
  threshold = Math.max(0, Math.min(1, threshold));
  const maxPairs = Math.max(1, Math.min(20000, Number(opts.maxPairs) || 500));
  const lists = (datasets || []).map(d => ({
    id: d && d.id, name: (d && d.name) || d && d.id,
    samples: Array.isArray(d && d.samples) ? d.samples : [],
  }));

  // 已处理数据集的索引：exact map（normKey → [{di,si,...}]）与 gram 倒排索引
  const exactMap = new Map();
  const gramIndex = new Map();
  const indexedKeys = [];   // 每条已索引样本的 normKey
  const indexedGrams = [];  // 每条已索引样本的 gram set
  const indexedRefs = [];   // {di, si}
  const pairs = [];
  let pairCount = 0;
  let truncated = false;
  const marks = lists.map(l => new Array(l.samples.length).fill(null));
  let totalSamples = 0, duplicateSamples = 0;

  for (let di = 0; di < lists.length; di++) {
    const ds = lists[di];
    totalSamples += ds.samples.length;
    const localStart = indexedRefs.length;
    const newGrams = [];
    const newKeys = [];
    for (let si = 0; si < ds.samples.length; si++) {
      const sample = ds.samples[si];
      const key = normKey(sample);
      const grams = ngrams(fingerprint(sample), 3);
      newKeys.push({ key, grams });
      let hit = null, sim = 0, type = '';
      // 1) 精确重复：先查 exactMap（只含前面数据集）
      const exact = exactMap.get(key);
      if (exact && exact.length) {
        const r = exact[0];
        hit = r; sim = 1; type = 'exact';
      } else if (grams.size) {
        // 2) 近似重复：只与前序数据集的样本比较（倒排索引预筛）
        const cand = new Set();
        for (const g of grams) {
          const list = gramIndex.get(g);
          if (list) for (const idx of list) { cand.add(idx); if (cand.size >= MAX_CANDIDATES) break; }
          if (cand.size >= MAX_CANDIDATES) break;
        }
        for (const idx of cand) {
          const b = indexedGrams[idx];
          const j = jaccard(grams, b);
          if (j >= threshold && j > sim) { sim = j; hit = indexedRefs[idx]; }
        }
        if (hit && sim >= threshold) type = 'similar';
      }
      if (hit) {
        duplicateSamples++;
        marks[di][si] = {
          matchedDatasetId: hit.di === di ? ds.id : lists[hit.di].id,
          matchedDatasetName: hit.di === di ? ds.name : lists[hit.di].name,
          matchedIndex: hit.si, similarity: Math.round(sim * 10000) / 10000, type,
        };
        pairCount++;
        if (pairs.length < maxPairs) {
          pairs.push({
            kept: {
              datasetId: lists[hit.di].id, datasetName: lists[hit.di].name,
              index: hit.si, preview: previewText(lists[hit.di].samples[hit.si]),
            },
            dup: { datasetId: ds.id, datasetName: ds.name, index: si, preview: previewText(sample) },
            similarity: Math.round(sim * 10000) / 10000, type,
          });
        } else truncated = true;
      }
      newGrams.push(grams);
    }
    // 本数据集全部样本入索引（只供后面的数据集比较）
    for (let si = 0; si < ds.samples.length; si++) {
      const { key, grams } = newKeys[si];
      const ref = { di, si };
      const idx = indexedRefs.length;
      indexedRefs.push(ref);
      indexedKeys.push(key);
      indexedGrams.push(grams);
      let arr = exactMap.get(key);
      if (!arr) { arr = []; exactMap.set(key, arr); }
      arr.push(ref);
      for (const g of grams) {
        let l = gramIndex.get(g);
        if (!l) { l = []; gramIndex.set(g, l); }
        l.push(idx);
      }
    }
    void localStart;
  }

  const byDataset = lists.map((ds, i) => {
    const dup = marks[i].filter(Boolean).length;
    return {
      id: ds.id, name: ds.name, count: ds.samples.length,
      duplicateSamples: dup,
      duplicateRate: ds.samples.length ? Math.round((dup / ds.samples.length) * 10000) / 10000 : 0,
    };
  });
  return {
    threshold, datasetCount: lists.length, totalSamples, duplicateSamples,
    pairCount, pairs, truncated, byDataset, marks,
  };
}

/**
 * 纯函数：按 scan 结果计算每个数据集保留的样本（去除被标记为重复的样本）。
 * @param {Array<{id:string,name:string,samples:Array}>} datasets
 * @param {Array} marks 与 datasets 对齐的标记数组
 * @returns {Array<{id:string,name:string,before:number,after:number,removed:number,samples:Array}>}
 */
function applyMarks(datasets, marks) {
  return (datasets || []).map((d, i) => {
    const samples = Array.isArray(d && d.samples) ? d.samples : [];
    const mk = (marks && marks[i]) || [];
    const kept = samples.filter((s, si) => !mk[si]);
    return {
      id: d && d.id, name: d && d.name,
      before: samples.length, after: kept.length, removed: samples.length - kept.length,
      samples: kept,
    };
  });
}

module.exports = { scan, applyMarks, fingerprint, ngrams, normKey, jaccard, previewText };
