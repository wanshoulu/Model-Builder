/**
 * 数据集人工审核 / 偏好标注队列 测试：
 *  1) 模块：sampleKey 稳定、loadReview 空记录、decide 通过/拒绝/撤回与计数、
 *     decideMany 批量、listReview 过滤/搜索/分页、approvedSamples/rejectedSamples 保持顺序、
 *     错误处理（非法 id / 索引越界 / 非法状态）、removeReviews；
 *  2) 真实 server.js：未鉴权 401、GET review 待审计数、decide 后过滤与计数、
 *     decide-many 批量、export 生成新数据集（count、meta、审核记录沿血缘）、无通过样本时 400、
 *     删除数据集联动删除审核记录。
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const DR = require('../routes/dataset-review');

const repoRoot = path.join(__dirname, '..');
const DATA_DIR = path.join(repoRoot, 'data', 'model-training');
const REVIEWS_DIR = DR.REVIEWS_DIR;
const DATASETS_DIR = path.join(DATA_DIR, 'datasets');
const stamp = Date.now() + '-' + Math.floor(Math.random() * 1e6);
const dsId = 'testrev-' + stamp;
const serversFile = path.join(DATA_DIR, 'servers.json');
const serversBackup = fs.existsSync(serversFile) ? fs.readFileSync(serversFile, 'utf8') : null;

function listDir(d) { try { return new Set(fs.readdirSync(d)); } catch (e) { return new Set(); } }
const dataBefore = listDir(DATA_DIR);
const reviewsBefore = listDir(REVIEWS_DIR);
const datasetsBefore = listDir(DATASETS_DIR);
function cleanup() {
  try { fs.rmSync(path.join(REVIEWS_DIR, dsId + '.json'), { force: true }); } catch (e) {}
  for (const [dir, before] of [[REVIEWS_DIR, reviewsBefore], [DATASETS_DIR, datasetsBefore], [DATA_DIR, dataBefore]]) {
    for (const f of listDir(dir)) {
      if (!before.has(f)) { try { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); } catch (e) {} }
    }
  }
  try {
    if (serversBackup != null) fs.writeFileSync(serversFile, serversBackup);
    else { try { fs.unlinkSync(serversFile); } catch (e) {} }
  } catch (e) {}
}

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function request(port, method, p, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const data = opts.body ? JSON.stringify(opts.body) : null;
    const headers = Object.assign({}, opts.headers || {});
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      let buf = ''; res.on('data', c => buf += c); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async function main() {
  console.log('\n=== 模块测试 ===');
  const samples = [
    { instruction: 'q1', output: 'a1' },
    { instruction: 'q2', output: 'a2' },
    { instruction: 'q3', output: 'a3' },
  ];

  await check('sampleKey 稳定且不同内容不同键', async function () {
    const k1 = DR.sampleKey(samples[0]);
    assert.strictEqual(k1, DR.sampleKey({ instruction: 'q1', output: 'a1' }));
    assert.notStrictEqual(k1, DR.sampleKey(samples[1]));
    assert.strictEqual(k1.length, 16);
  });

  await check('loadReview 空记录；decide 通过/拒绝/撤回并持久化', async function () {
    const empty = DR.loadReview(dsId);
    assert.deepStrictEqual(empty.items, {});
    const r1 = DR.decide(dsId, samples, 0, 'approved', 'ok');
    assert.strictEqual(r1.status, 'approved');
    assert.strictEqual(r1.counts.approved, 1);
    assert.strictEqual(r1.counts.pending, 2);
    DR.decide(dsId, samples, 1, 'rejected', '重复样本');
    const rec = DR.loadReview(dsId);
    assert.strictEqual(Object.keys(rec.items).length, 2);
    assert.strictEqual(rec.items[DR.sampleKey(samples[1])].note, '重复样本');
    DR.decide(dsId, samples, 0, 'pending', '');
    assert.strictEqual(DR.counts(samples, DR.loadReview(dsId)).approved, 0);
  });

  await check('decideMany 批量拒绝；非法索引忽略', async function () {
    DR.decide(dsId, samples, 0, 'pending', '');
    DR.decide(dsId, samples, 1, 'pending', '');
    const r = DR.decideMany(dsId, samples, [0, 1, 99], 'rejected', '批量');
    assert.strictEqual(r.changed, 2);
    assert.strictEqual(r.counts.rejected, 2);
    assert.strictEqual(r.counts.pending, 1);
  });

  await check('listReview 过滤 / 搜索 / 分页 / 总数', async function () {
    let r = DR.listReview(dsId, samples, { filter: 'rejected' });
    assert.strictEqual(r.items.length, 2);
    assert.strictEqual(r.matched, 2);
    r = DR.listReview(dsId, samples, { filter: 'pending' });
    assert.strictEqual(r.items.length, 1);
    assert.strictEqual(r.items[0].index, 2);
    r = DR.listReview(dsId, samples, { q: 'q2' });
    assert.strictEqual(r.items.length, 1);
    assert.strictEqual(r.items[0].index, 1);
    r = DR.listReview(dsId, samples, { offset: 1, limit: 1 });
    assert.strictEqual(r.items.length, 1);
    assert.strictEqual(r.items[0].index, 1);
    assert.strictEqual(r.counts.total, 3);
    assert.strictEqual(r.counts.reviewed, 2);
  });

  await check('approvedSamples / rejectedSamples 保持顺序', async function () {
    DR.decide(dsId, samples, 0, 'approved', '');
    DR.decide(dsId, samples, 2, 'approved', '');
    const ap = DR.approvedSamples(dsId, samples);
    assert.strictEqual(ap.length, 2);
    assert.deepStrictEqual(ap[0], samples[0]);
    assert.deepStrictEqual(ap[1], samples[2]);
    const rj = DR.rejectedSamples(dsId, samples);
    assert.strictEqual(rj.length, 1);
    assert.deepStrictEqual(rj[0], samples[1]);
  });

  await check('多标注员：marks 分桶保存，listReview 可按标注员过滤', async function () {
    DR.decide(dsId, samples, 0, 'approved', '甲通过', '甲');
    DR.decide(dsId, samples, 0, 'rejected', '乙拒绝', '乙');
    const rec = DR.loadReview(dsId);
    const key = DR.sampleKey(samples[0]);
    assert.strictEqual(rec.marks['甲'][key].status, 'approved');
    assert.strictEqual(rec.marks['乙'][key].status, 'rejected');
    assert.ok(rec.items[key].by === '乙' || rec.items[key].by === '甲');
    const listA = DR.listReview(dsId, samples, { annotator: '甲' });
    assert.strictEqual(listA.annotators.indexOf('甲') >= 0, true);
    assert.strictEqual(listA.items.filter(function (it) { return it.index === 0; })[0].status, 'approved');
    const listB = DR.listReview(dsId, samples, { annotator: '乙' });
    assert.strictEqual(listB.items.filter(function (it) { return it.index === 0; })[0].status, 'rejected');
    // 撤回甲的判定后 items 回填乙的最新判定
    DR.decide(dsId, samples, 0, 'pending', '', '甲');
    assert.strictEqual(DR.loadReview(dsId).items[key].status, 'rejected');
    assert.strictEqual(DR.loadReview(dsId).items[key].by, '乙');
  });

  await check('Cohen kappa：共同判定样本上计算 po/pe/κ 与解释；同人报错', async function () {
    const ks = [
      { instruction: 'k1', output: 'a' }, { instruction: 'k2', output: 'a' },
      { instruction: 'k3', output: 'a' }, { instruction: 'k4', output: 'a' },
    ];
    const kid = dsId + '-k';
    try {
      DR.decide(kid, ks, 0, 'approved', '', '甲');
      DR.decide(kid, ks, 1, 'approved', '', '甲');
      DR.decide(kid, ks, 2, 'rejected', '', '甲');
      DR.decide(kid, ks, 3, 'rejected', '', '甲');
      DR.decide(kid, ks, 0, 'approved', '', '乙');
      DR.decide(kid, ks, 1, 'approved', '', '乙');
      DR.decide(kid, ks, 2, 'rejected', '', '乙');
      DR.decide(kid, ks, 3, 'approved', '', '乙');
      const r = DR.kappa(kid, ks, { a: '甲', b: '乙' });
      assert.strictEqual(r.n, 4);
      assert.strictEqual(r.po, 0.75);
      assert.strictEqual(r.pe, 0.5);
      assert.strictEqual(r.kappa, 0.5);
      assert.strictEqual(r.interpretation, 'moderate');
      assert.throws(function () { DR.kappa(kid, ks, { a: '甲', b: '甲' }); }, function (e) { return e.status === 400; });
      // 不足两位标注员
      const only = DR.kappa(dsId + '-none', ks, {});
      assert.strictEqual(only.kappa, null);
      assert.strictEqual(only.interpretation, 'insufficient');
    } finally {
      DR.removeReviews(kid);
    }
  });

  await check('偏好比较对标注：decidePreference / listPreference / preferenceSamples', async function () {
    const ps = [
      { instruction: 'p1', chosen: 'good1', rejected: 'bad1' },
      { instruction: 'p2', chosen: 'good2', rejected: 'bad2' },
      { instruction: 'p3', response_a: 'ra', response_b: 'rb' },
    ];
    const pid = dsId + '-p';
    try {
      DR.decidePreference(pid, ps, 0, 'B', 'B 更完整', '甲');
      DR.decidePreference(pid, ps, 1, 'tie', '平局', '甲');
      const r = DR.decidePreference(pid, ps, 2, 'A', '', '乙');
      assert.strictEqual(r.counts.A, 1);
      assert.strictEqual(r.counts.B, 1);
      assert.strictEqual(r.counts.tie, 1);
      assert.strictEqual(r.counts.pending, 0);
      const listB = DR.listPreference(pid, ps, { filter: 'B' });
      assert.strictEqual(listB.matched, 1);
      assert.strictEqual(listB.items[0].index, 0);
      assert.strictEqual(listB.items[0].by, '甲');
      const noTie = DR.preferenceSamples(pid, ps, {});
      assert.strictEqual(noTie.samples.length, 2);
      // 样本 0 choice=B → 交换：chosen=bad1, rejected=good1
      assert.strictEqual(noTie.samples[0].chosen, 'bad1');
      assert.strictEqual(noTie.samples[0].rejected, 'good1');
      // 样本 2 是 response_a/response_b 布局 → 保持字段名
      assert.strictEqual(noTie.samples[1].response_a, 'ra');
      assert.strictEqual(noTie.samples[1].response_b, 'rb');
      assert.strictEqual(noTie.counts.skipped.tie, 1);
      const withTie = DR.preferenceSamples(pid, ps, { includeTie: true });
      assert.strictEqual(withTie.samples.length, 3);
      assert.strictEqual(withTie.samples[1].chosen, 'good2');
      assert.throws(function () { DR.decidePreference(pid, ps, 0, 'X', ''); }, function (e) { return e.status === 400; });
    } finally {
      DR.removeReviews(pid);
    }
  });

  await check('多数票仲裁与标注进度：minVotes / conflict / applyArbitration 幂等', async function () {
    const as = [
      { instruction: 'a1', output: 'x' }, { instruction: 'a2', output: 'x' },
      { instruction: 'a3', output: 'x' }, { instruction: 'a4', output: 'x' },
    ];
    const aid = dsId + '-arb';
    try {
      DR.decide(aid, as, 0, 'approved', '', '甲');
      DR.decide(aid, as, 0, 'approved', '', '乙');
      DR.decide(aid, as, 1, 'rejected', '', '甲');
      DR.decide(aid, as, 1, 'rejected', '', '乙');
      DR.decide(aid, as, 1, 'approved', '', '丙');
      DR.decide(aid, as, 2, 'approved', '', '甲');
      DR.decide(aid, as, 2, 'rejected', '', '乙');
      DR.decide(aid, as, 3, 'approved', '', '甲');
      const a = DR.arbitration(aid, as, { minVotes: 2 });
      assert.strictEqual(a.summary.approved, 1);
      assert.strictEqual(a.summary.rejected, 1);
      assert.strictEqual(a.summary.conflict, 1);
      assert.strictEqual(a.summary.pending, 1);
      assert.strictEqual(a.items.length, 2);
      const ap = DR.applyArbitration(aid, as, { minVotes: 2 });
      assert.strictEqual(ap.changed, 2);
      const rec = DR.loadReview(aid);
      assert.strictEqual(rec.items[DR.sampleKey(as[0])].status, 'approved');
      assert.strictEqual(rec.items[DR.sampleKey(as[0])].by, '仲裁');
      assert.strictEqual(rec.items[DR.sampleKey(as[1])].status, 'rejected');
      // 争议样本保持最近判定
      assert.strictEqual(rec.items[DR.sampleKey(as[2])].status, 'rejected');
      // 幂等
      assert.strictEqual(DR.applyArbitration(aid, as, { minVotes: 2 }).changed, 0);
      const p = DR.progress(aid, as);
      assert.strictEqual(p.total, 4);
      assert.strictEqual(p.annotators.find(function (r) { return r.annotator === '甲'; }).reviewed, 4);
      assert.strictEqual(p.annotators.find(function (r) { return r.annotator === '甲'; }).percent, 100);
      const bing = p.annotators.find(function (r) { return r.annotator === '丙'; });
      assert.strictEqual(bing.reviewed, 1);
      assert.strictEqual(bing.percent, 25);
    } finally {
      DR.removeReviews(aid);
    }
  });

  await check('v1.3 标注分派：all / round-robin、我分派的过滤、进度含分派量', async function () {
    const as = [
      { instruction: 'b1', output: 'y' }, { instruction: 'b2', output: 'y' },
      { instruction: 'b3', output: 'y' }, { instruction: 'b4', output: 'y' },
    ];
    const aid = dsId + '-assign';
    try {
      let r = DR.assignReview(aid, as, { annotators: '甲,乙', mode: 'round-robin' });
      assert.strictEqual(r.added, 4);
      assert.strictEqual(r.annotators.length, 2);
      assert.strictEqual(r.annotators[0].assigned, 2);
      let list = DR.listReview(aid, as, { annotator: '甲', filter: 'assigned' });
      assert.strictEqual(list.matched, 2);
      assert.strictEqual(list.assigned, 2);
      assert.deepStrictEqual(list.items.map(function (i) { return i.index; }), [0, 2]);
      assert.strictEqual(DR.assignReview(aid, as, { annotators: '甲', mode: 'all' }).added, 2);
      DR.decide(aid, as, 0, 'approved', '', '甲');
      const p = DR.progress(aid, as);
      const jia = p.annotators.find(function (x) { return x.annotator === '甲'; });
      assert.strictEqual(jia.assigned, 4);
      assert.strictEqual(jia.assignedReviewed, 1);
      assert.strictEqual(jia.assignedPercent, 25);
      assert.ok(p.annotators.find(function (x) { return x.annotator === '乙'; }));
      DR.unassignReview(aid, { annotator: '甲' });
      assert.strictEqual(DR.loadReview(aid).assign['甲'], undefined);
      DR.unassignReview(aid);
      assert.deepStrictEqual(DR.loadReview(aid).assign, {});
      assert.throws(function () { DR.assignReview(aid, as, { annotators: '' }); }, function (e) { return e.status === 400; });
    } finally { DR.removeReviews(aid); }
  });

  await check('v1.3 争议队列：conflicts / resolveConflict 人工裁决优先、幂等', async function () {
    const as = [{ instruction: 'c1', output: 'z' }, { instruction: 'c2', output: 'z' }, { instruction: 'c3', output: 'z' }];
    const aid = dsId + '-conf';
    try {
      DR.decide(aid, as, 0, 'approved', '', '甲');
      DR.decide(aid, as, 0, 'rejected', '', '乙');
      DR.decide(aid, as, 1, 'approved', '', '甲');
      let c = DR.conflicts(aid, as, { minVotes: 2 });
      assert.strictEqual(c.summary.conflict, 1);
      assert.strictEqual(c.summary.pending, 2);
      assert.strictEqual(c.items.length, 3);
      const r = DR.resolveConflict(aid, as, 0, 'approved', '人工复核通过', '丙');
      assert.strictEqual(r.status, 'approved');
      c = DR.conflicts(aid, as, { minVotes: 2 });
      assert.strictEqual(c.summary.conflict, 0);
      assert.strictEqual(c.summary.resolved, 1);
      const a = DR.arbitration(aid, as, { minVotes: 2 });
      assert.strictEqual(a.summary.approved, 1);
      assert.strictEqual(a.summary.resolved, 1);
      assert.strictEqual(DR.applyArbitration(aid, as, { minVotes: 2 }).changed, 0);
      const rec = DR.loadReview(aid);
      assert.strictEqual(rec.items[DR.sampleKey(as[0])].by, '丙');
      assert.strictEqual(rec.resolutions[DR.sampleKey(as[0])].note, '人工复核通过');
      DR.resolveConflict(aid, as, 0, 'pending', '', '丙');
      c = DR.conflicts(aid, as, { minVotes: 2 });
      assert.strictEqual(c.summary.conflict, 1);
      assert.strictEqual(c.summary.resolved, 0);
      assert.throws(function () { DR.resolveConflict(aid, as, 0, 'bogus', '', '丙'); }, function (e) { return e.status === 400; });
    } finally { DR.removeReviews(aid); }
  });

  await check('v1.3 偏好多人一致性：prefKappa 三分类与加权', async function () {
    const ps = [
      { instruction: 'p1', chosen: 'a1', rejected: 'b1' },
      { instruction: 'p2', chosen: 'a2', rejected: 'b2' },
      { instruction: 'p3', chosen: 'a3', rejected: 'b3' },
    ];
    const pid = dsId + '-prefk';
    try {
      DR.decidePreference(pid, ps, 0, 'A', '', '甲');
      DR.decidePreference(pid, ps, 0, 'A', '', '乙');
      DR.decidePreference(pid, ps, 1, 'B', '', '甲');
      DR.decidePreference(pid, ps, 1, 'tie', '', '乙');
      DR.decidePreference(pid, ps, 2, 'tie', '', '甲');
      DR.decidePreference(pid, ps, 2, 'tie', '', '乙');
      const k = DR.prefKappa(pid, ps, { a: '甲', b: '乙', weighted: 'none' });
      assert.strictEqual(k.n, 3);
      assert.strictEqual(k.counts[0][0], 1);
      assert.strictEqual(k.counts[2][1], 1);
      assert.strictEqual(k.counts[1][1], 1);
      assert.ok(k.kappa != null);
      const kw = DR.prefKappa(pid, ps, { a: '甲', b: '乙', weighted: 'quadratic' });
      assert.strictEqual(kw.weighted, 'quadratic');
      assert.ok(kw.po > k.po);
      assert.throws(function () { DR.prefKappa(pid, ps, { a: '甲', b: '甲' }); }, function (e) { return e.status === 400; });
      const lp = DR.listPreference(pid, ps, { annotator: '乙' });
      assert.strictEqual(lp.items.find(function (i) { return i.index === 0; }).choice, 'A');
      assert.strictEqual(lp.items.find(function (i) { return i.index === 1; }).choice, 'tie');
      assert.strictEqual(lp.items.find(function (i) { return i.index === 2; }).choice, 'tie');
    } finally { DR.removeReviews(pid); }
  });

  await check('v1.3 跨数据集偏好合并：mergePreferences 去重与 includeTie', async function () {
    const p1 = [{ instruction: 'm1', chosen: 'a1', rejected: 'b1' }, { instruction: 'm2', chosen: 'a2', rejected: 'b2' }];
    const p2 = [{ instruction: 'm1', chosen: 'a1', rejected: 'b1' }, { instruction: 'm3', chosen: 'a3', rejected: 'b3' }];
    const id1 = dsId + '-m1', id2 = dsId + '-m2';
    try {
      DR.decidePreference(id1, p1, 0, 'A', '', '甲');
      DR.decidePreference(id1, p1, 1, 'B', '', '甲');
      DR.decidePreference(id2, p2, 0, 'A', '', '甲');
      DR.decidePreference(id2, p2, 1, 'tie', '', '甲');
      const m = DR.mergePreferences([{ id: id1, samples: p1 }, { id: id2, samples: p2 }], { includeTie: false });
      assert.strictEqual(m.stats.datasets, 2);
      assert.strictEqual(m.samples.length, 2);
      assert.strictEqual(m.stats.duplicates, 1);
      assert.strictEqual(m.stats.skipped.tie, 1);
      assert.strictEqual(m.samples[1].chosen, 'b2');
      assert.strictEqual(m.samples[1].rejected, 'a2');
      const mt = DR.mergePreferences([{ id: id1, samples: p1 }, { id: id2, samples: p2 }], { includeTie: true });
      assert.strictEqual(mt.samples.length, 3);
    } finally { DR.removeReviews(id1); DR.removeReviews(id2); }
  });

  await check('v1.4 偏好冲突仲裁：prefConflicts / resolvePreferenceConflict', async function () {
    const ps = [
      { instruction: 'c1', chosen: 'a1', rejected: 'b1' },
      { instruction: 'c2', chosen: 'a2', rejected: 'b2' },
      { instruction: 'c3', chosen: 'a3', rejected: 'b3' },
    ];
    const pid = dsId + '-prefc';
    try {
      DR.decidePreference(pid, ps, 0, 'A', '', '甲');
      DR.decidePreference(pid, ps, 0, 'B', '', '乙');
      DR.decidePreference(pid, ps, 1, 'A', '', '甲');
      DR.decidePreference(pid, ps, 1, 'A', '', '乙');
      DR.decidePreference(pid, ps, 2, 'B', '', '甲');
      let cf = DR.prefConflicts(pid, ps, { minVotes: 2 });
      assert.strictEqual(cf.summary.conflict, 1);
      assert.strictEqual(cf.summary.pending, 1);
      assert.strictEqual(cf.summary.decided, 1);
      assert.strictEqual(cf.items.length, 2);
      const c0 = cf.items.find(function (i) { return i.index === 0; });
      assert.strictEqual(c0.A, 1);
      assert.strictEqual(c0.B, 1);
      assert.strictEqual(c0.votes.length, 2);
      const rs = DR.resolvePreferenceConflict(pid, ps, 0, 'B', '人工裁决', '丙');
      assert.strictEqual(rs.choice, 'B');
      cf = DR.prefConflicts(pid, ps, { minVotes: 2 });
      assert.strictEqual(cf.summary.conflict, 0);
      assert.strictEqual(cf.summary.resolved, 1);
      assert.strictEqual(DR.listPreference(pid, ps, {}).items.find(function (i) { return i.index === 0; }).choice, 'B');
      // 标注员再标不覆盖裁决
      DR.decidePreference(pid, ps, 0, 'A', '', '乙');
      assert.strictEqual(DR.listPreference(pid, ps, {}).items.find(function (i) { return i.index === 0; }).choice, 'B');
      // 撤销裁决 → 回到按票数判定（甲乙均 A → decided）
      DR.resolvePreferenceConflict(pid, ps, 0, 'pending', '', '丙');
      cf = DR.prefConflicts(pid, ps, { minVotes: 2 });
      assert.strictEqual(cf.summary.resolved, 0);
      assert.strictEqual(cf.summary.conflict, 0);
      assert.strictEqual(cf.summary.decided, 2);
      // 导出尊重裁决
      DR.resolvePreferenceConflict(pid, ps, 0, 'B', '', '丙');
      const ex = DR.preferenceSamples(pid, ps, {});
      assert.strictEqual(ex.samples[0].chosen, 'b1');
      // 非法参数
      assert.throws(function () { DR.resolvePreferenceConflict(pid, ps, 99, 'A'); }, function (e) { return e.status === 400; });
      assert.throws(function () { DR.resolvePreferenceConflict(pid, ps, 0, 'X'); }, function (e) { return e.status === 400; });
      assert.throws(function () { DR.prefConflicts('../x', ps); }, function (e) { return e.status === 400; });
    } finally { DR.removeReviews(pid); }
  });

  await check('多分类评级：标签集 / setRating / listReview 回显 / multiKappa 加权', async function () {
    const ms = [
      { instruction: 'm1', output: 'o1' }, { instruction: 'm2', output: 'o2' },
      { instruction: 'm3', output: 'o3' }, { instruction: 'm4', output: 'o4' },
    ];
    const mid = dsId + '-multi';
    try {
      assert.deepStrictEqual(DR.loadReview(mid).labels, ['1', '2', '3', '4', '5']);
      // 标签校验：不足 2 个 / 重复 / 非法类型 → 400
      assert.throws(function () { DR.setLabels(mid, ['only']); }, function (e) { return e.status === 400; });
      assert.throws(function () { DR.setLabels(mid, ['a', 'a']); }, function (e) { return e.status === 400; });
      assert.throws(function () { DR.setLabels(mid, 'not-array'); }, function (e) { return e.status === 400; });
      assert.throws(function () { DR.setLabels(mid, new Array(13).fill(0).map(function (_, i) { return 'L' + i; })); }, function (e) { return e.status === 400; });
      const sl = DR.setLabels(mid, ['差', '中', '好']);
      assert.deepStrictEqual(sl.labels, ['差', '中', '好']);
      // 评级值不在标签集中 → 400
      assert.throws(function () { DR.setRating(mid, ms, 0, '优', '', '甲'); }, function (e) { return e.status === 400; });
      assert.throws(function () { DR.setRating(mid, ms, 99, '好', '', '甲'); }, function (e) { return e.status === 400; });
      DR.setRating(mid, ms, 0, '好', '', '甲');
      DR.setRating(mid, ms, 0, '好', '', '乙');
      DR.setRating(mid, ms, 1, '中', '', '甲');
      DR.setRating(mid, ms, 1, '中', '', '乙');
      DR.setRating(mid, ms, 2, '差', '', '甲');
      DR.setRating(mid, ms, 2, '中', '', '乙');
      DR.setRating(mid, ms, 3, '中', '', '甲');
      DR.setRating(mid, ms, 3, '差', '', '乙');
      // listReview 回显评级
      const lr = DR.listReview(mid, ms, { annotator: '甲' });
      const row0 = lr.items.find(function (it) { return it.index === 0; });
      assert.strictEqual(row0.rating, '好');
      assert.deepStrictEqual(lr.labels, ['差', '中', '好']);
      // 未加权 κ：matrix [[0,1,0],[1,1,0],[0,0,1]] → po=0.5, pe=0.375, κ=0.2
      const k = DR.multiKappa(mid, ms, { a: '甲', b: '乙' });
      assert.strictEqual(k.n, 4);
      assert.deepStrictEqual(k.categories, ['差', '中', '好']);
      assert.strictEqual(k.counts[0][1], 1);
      assert.strictEqual(k.counts[1][1], 1);
      assert.strictEqual(k.counts[2][2], 1);
      assert.strictEqual(k.po, 0.5);
      assert.strictEqual(k.pe, 0.375);
      assert.strictEqual(k.kappa, 0.2);
      // 线性加权 κ 应更高
      const kl = DR.multiKappa(mid, ms, { a: '甲', b: '乙', weighted: 'linear' });
      assert.strictEqual(kl.weighted, 'linear');
      assert.ok(kl.kappa > k.kappa, '线性加权 κ 应大于未加权 κ');
      const kq = DR.multiKappa(mid, ms, { a: '甲', b: '乙', weighted: 'quadratic' });
      assert.strictEqual(kq.weighted, 'quadratic');
      assert.ok(kq.kappa > k.kappa, '二次加权 κ 应大于未加权 κ');
      // 同人 / 不足两人 / 非法 id
      assert.throws(function () { DR.multiKappa(mid, ms, { a: '甲', b: '甲' }); }, function (e) { return e.status === 400; });
      const only = DR.multiKappa(dsId + '-none', ms, {});
      assert.strictEqual(only.kappa, null);
      assert.strictEqual(only.interpretation, 'insufficient');
      assert.throws(function () { DR.multiKappa('../x', ms, {}); }, function (e) { return e.status === 400; });
      // 空值撤回评级
      DR.setRating(mid, ms, 0, '', '', '甲');
      assert.strictEqual(DR.listReview(mid, ms, { annotator: '甲' }).items.find(function (i) { return i.index === 0; }).rating, '');
      // 分派范围：未分派样本不能评级；已分派可以
      DR.assignReview(mid, ms, { annotators: '甲', mode: 'all', indices: [1] });
      assert.throws(function () { DR.setRating(mid, ms, 2, '好', '', '甲', { scopeAnnotator: '甲' }); }, function (e) { return e.status === 403; });
      const ok = DR.setRating(mid, ms, 1, '好', '', '甲', { scopeAnnotator: '甲' });
      assert.strictEqual(ok.value, '好');
      // 改标签集会清理旧评级
      DR.setLabels(mid, ['低', '高']);
      assert.deepStrictEqual(DR.loadReview(mid).ratings, {});
    } finally { DR.removeReviews(mid); }
  });

  await check('错误处理：非法 id / 索引越界 / 非法状态', async function () {
    assert.throws(function () { DR.loadReview('../x'); }, function (e) { return e.status === 400; });
    assert.throws(function () { DR.decide(dsId, samples, 99, 'approved', ''); }, function (e) { return e.status === 400; });
    assert.throws(function () { DR.decide(dsId, samples, 0, 'bogus', ''); }, function (e) { return e.status === 400; });
  });

  await check('removeReviews 删除记录文件', async function () {
    DR.removeReviews(dsId);
    assert.strictEqual(fs.existsSync(path.join(REVIEWS_DIR, dsId + '.json')), false);
    assert.deepStrictEqual(DR.loadReview(dsId).items, {});
  });

  console.log('\n=== 真实服务测试 ===');
  const TOKEN = 'rev-token-' + Math.floor(Math.random() * 1e9);
  const port = 4900 + Math.floor(Math.random() * 300);
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'revadmin', MT_PASSWORD: 'rev-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let childErr = '';
  child.stdout.on('data', function () {});
  child.stderr.on('data', function (c) { childErr += c.toString(); });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(150);
  }
  try {
    if (!up) throw new Error('server did not start: ' + childErr.slice(0, 300));
    const H = { Authorization: 'Bearer ' + TOKEN };
    const api = function (method, p, body) { return request(port, method, p, { headers: H, body }); };

    await check('未鉴权 GET review → 401', async function () {
      const r = await request(port, 'GET', '/api/model-training/datasets/review?id=' + dsId);
      assert.strictEqual(r.status, 401);
    });

    let createdId = '';
    await check('创建数据集 → GET review 3 条待审；decide 后计数与过滤正确', async function () {
      const r = await api('POST', '/api/model-training/datasets', {
        name: '审核测试集_' + stamp, kind: 'sft', samples: samples,
      });
      assert.strictEqual(r.status, 200, r.body);
      createdId = JSON.parse(r.body).dataset.id;
      let v = await api('GET', '/api/model-training/datasets/review?id=' + createdId);
      assert.strictEqual(v.status, 200, v.body);
      let j = JSON.parse(v.body).review;
      assert.strictEqual(j.items.length, 3);
      assert.strictEqual(j.counts.pending, 3);
      assert.strictEqual(j.counts.approved, 0);
      // 非法 id → 400
      assert.strictEqual((await api('GET', '/api/model-training/datasets/review?id=../x')).status, 400);
      // 通过索引 0
      let d = await api('POST', '/api/model-training/datasets/review/decide', { id: createdId, index: 0, status: 'approved', note: '质量好' });
      assert.strictEqual(d.status, 200, d.body);
      assert.strictEqual(JSON.parse(d.body).review.counts.approved, 1);
      // 拒绝索引 1
      d = await api('POST', '/api/model-training/datasets/review/decide', { id: createdId, index: 1, status: 'rejected', note: '重复' });
      assert.strictEqual(JSON.parse(d.body).review.counts.rejected, 1);
      // 过滤 approved
      v = await api('GET', '/api/model-training/datasets/review?id=' + createdId + '&filter=approved');
      j = JSON.parse(v.body).review;
      assert.strictEqual(j.items.length, 1);
      assert.strictEqual(j.items[0].index, 0);
      // 非法索引 → 400
      const bad = await api('POST', '/api/model-training/datasets/review/decide', { id: createdId, index: 99, status: 'approved' });
      assert.strictEqual(bad.status, 400);
    });

    let exportedId = '';
    await check('decide-many 批量通过；export 生成新数据集（含来源血缘）', async function () {
      let d = await api('POST', '/api/model-training/datasets/review/decide-many', { id: createdId, indices: [2], status: 'approved', note: '' });
      assert.strictEqual(d.status, 200, d.body);
      assert.strictEqual(JSON.parse(d.body).review.counts.approved, 2);
      const ex = await api('POST', '/api/model-training/datasets/review/export', { id: createdId });
      assert.strictEqual(ex.status, 200, ex.body);
      const dj = JSON.parse(ex.body).dataset;
      exportedId = dj.id;
      assert.strictEqual(dj.count, 2);
      assert.ok(/_approved$/.test(dj.name), dj.name);
      assert.ok(dj.sha256);
      // 新数据集文件 2 条，审核记录不串号
      const f = path.join(DATASETS_DIR, exportedId + '.json');
      assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).length, 2);
      const meta = JSON.parse(fs.readFileSync(path.join(DATASETS_DIR, exportedId + '.meta.json'), 'utf8'));
      assert.strictEqual(meta.provenance.reviewedFrom, createdId);
      assert.strictEqual(meta.provenance.reviewedStatus, 'approved');
      // 新数据集版本自动 v1
      const dv = await api('GET', '/api/model-training/datasets/versions?id=' + exportedId);
      assert.strictEqual(dv.status, 200, dv.body);
      assert.strictEqual(JSON.parse(dv.body).versions.length, 1);
    });

    await check('真实服务：多标注员 kappa + 偏好标注/导出', async function () {
      // 两位标注员共同判定索引 0 与 2
      let r = await api('POST', '/api/model-training/datasets/review/decide', { id: createdId, index: 2, status: 'approved', note: '', annotator: '甲' });
      assert.strictEqual(r.status, 200, r.body);
      r = await api('POST', '/api/model-training/datasets/review/decide', { id: createdId, index: 2, status: 'rejected', note: '', annotator: '乙' });
      assert.strictEqual(r.status, 200, r.body);
      await api('POST', '/api/model-training/datasets/review/decide', { id: createdId, index: 0, status: 'approved', note: '', annotator: '甲' });
      await api('POST', '/api/model-training/datasets/review/decide', { id: createdId, index: 0, status: 'approved', note: '', annotator: '乙' });
      const k = await api('GET', '/api/model-training/datasets/review/kappa?id=' + createdId + '&a=' + encodeURIComponent('甲') + '&b=' + encodeURIComponent('乙'));
      assert.strictEqual(k.status, 200, k.body);
      const kj = JSON.parse(k.body);
      assert.strictEqual(kj.kappa.n, 2);
      assert.strictEqual(kj.kappa.po, 0.5);
      assert.ok(kj.annotators.indexOf('甲') >= 0 && kj.annotators.indexOf('乙') >= 0);
      // 偏好数据集
      const pr = await api('POST', '/api/model-training/datasets', { name: '偏好测试_' + stamp, kind: 'preference', samples: [
        { instruction: 'p1', chosen: 'good1', rejected: 'bad1' },
        { instruction: 'p2', chosen: 'good2', rejected: 'bad2' },
      ] });
      assert.strictEqual(pr.status, 200, pr.body);
      const pid = JSON.parse(pr.body).dataset.id;
      const g = await api('GET', '/api/model-training/datasets/preference?id=' + pid);
      assert.strictEqual(g.status, 200, g.body);
      assert.strictEqual(JSON.parse(g.body).preference.counts.pending, 2);
      const d = await api('POST', '/api/model-training/datasets/preference/decide', { id: pid, index: 0, choice: 'B', note: '', annotator: '甲' });
      assert.strictEqual(d.status, 200, d.body);
      assert.strictEqual(JSON.parse(d.body).preference.counts.B, 1);
      const ex = await api('POST', '/api/model-training/datasets/preference/export', { id: pid, includeTie: false });
      assert.strictEqual(ex.status, 200, ex.body);
      const ej = JSON.parse(ex.body).dataset;
      assert.strictEqual(ej.kind, 'preference');
      assert.strictEqual(ej.count, 1);
      const saved = JSON.parse(fs.readFileSync(path.join(DATASETS_DIR, ej.id + '.json'), 'utf8'));
      assert.strictEqual(saved[0].chosen, 'bad1');
      assert.strictEqual(saved[0].rejected, 'good1');
      // 无已标注样本时导出 400
      const pr2 = await api('POST', '/api/model-training/datasets', { name: '偏好空_' + stamp, kind: 'preference', samples: [{ instruction: 'p', chosen: 'a', rejected: 'b' }] });
      const pid2 = JSON.parse(pr2.body).dataset.id;
      const ex2 = await api('POST', '/api/model-training/datasets/preference/export', { id: pid2 });
      assert.strictEqual(ex2.status, 400);
    });

    await check('真实服务：多数票仲裁接口与进度接口', async function () {
      const ar = await api('POST', '/api/model-training/datasets', { name: '仲裁测试_' + stamp, kind: 'sft', samples: [
        { instruction: 'z1', output: 'o1' }, { instruction: 'z2', output: 'o2' },
      ] });
      assert.strictEqual(ar.status, 200, ar.body);
      const aid = JSON.parse(ar.body).dataset.id;
      await api('POST', '/api/model-training/datasets/review/decide', { id: aid, index: 0, status: 'approved', annotator: '甲' });
      await api('POST', '/api/model-training/datasets/review/decide', { id: aid, index: 0, status: 'approved', annotator: '乙' });
      await api('POST', '/api/model-training/datasets/review/decide', { id: aid, index: 1, status: 'approved', annotator: '甲' });
      await api('POST', '/api/model-training/datasets/review/decide', { id: aid, index: 1, status: 'rejected', annotator: '乙' });
      const g = await api('GET', '/api/model-training/datasets/review/arbitration?id=' + aid + '&minVotes=2');
      assert.strictEqual(g.status, 200, g.body);
      const ga = JSON.parse(g.body).arbitration;
      assert.strictEqual(ga.summary.approved, 1);
      assert.strictEqual(ga.summary.conflict, 1);
      const ap = await api('POST', '/api/model-training/datasets/review/arbitration/apply', { id: aid, minVotes: 2 });
      assert.strictEqual(ap.status, 200, ap.body);
      assert.strictEqual(JSON.parse(ap.body).result.changed, 1);
      const pr = await api('GET', '/api/model-training/datasets/review/progress?id=' + aid);
      assert.strictEqual(pr.status, 200, pr.body);
      const pj = JSON.parse(pr.body).progress;
      assert.strictEqual(pj.total, 2);
      assert.strictEqual(pj.annotators.length, 2);
      // 未鉴权
      assert.strictEqual((await request(port, 'GET', '/api/model-training/datasets/review/arbitration?id=' + aid)).status, 401);
    });

    await check('真实服务：分派 / 争议裁决 / 偏好多人 κ / 跨数据集偏好合并', async function () {
      const r = await api('POST', '/api/model-training/datasets', { name: '分派测试_' + stamp, kind: 'sft', samples: [
        { instruction: 's1', output: 'o' }, { instruction: 's2', output: 'o' }, { instruction: 's3', output: 'o' },
      ] });
      assert.strictEqual(r.status, 200, r.body);
      const sid = JSON.parse(r.body).dataset.id;
      const as = await api('POST', '/api/model-training/datasets/review/assign', { id: sid, annotators: '甲,乙', mode: 'round-robin' });
      assert.strictEqual(as.status, 200, as.body);
      assert.strictEqual(JSON.parse(as.body).assign.added, 3);
      const list = await api('GET', '/api/model-training/datasets/review?id=' + sid + '&annotator=' + encodeURIComponent('甲') + '&filter=assigned');
      assert.strictEqual(list.status, 200, list.body);
      assert.strictEqual(JSON.parse(list.body).review.matched, 2);
      await api('POST', '/api/model-training/datasets/review/decide', { id: sid, index: 0, status: 'approved', annotator: '甲' });
      await api('POST', '/api/model-training/datasets/review/decide', { id: sid, index: 0, status: 'rejected', annotator: '乙' });
      const cf = await api('GET', '/api/model-training/datasets/review/conflicts?id=' + sid + '&minVotes=2');
      assert.strictEqual(cf.status, 200, cf.body);
      assert.strictEqual(JSON.parse(cf.body).conflicts.summary.conflict, 1);
      const rs = await api('POST', '/api/model-training/datasets/review/resolve', { id: sid, index: 0, status: 'approved', note: '人工', annotator: '丙' });
      assert.strictEqual(rs.status, 200, rs.body);
      assert.strictEqual(JSON.parse(rs.body).resolve.status, 'approved');
      const cf2 = await api('GET', '/api/model-training/datasets/review/conflicts?id=' + sid + '&minVotes=2');
      assert.strictEqual(JSON.parse(cf2.body).conflicts.summary.resolved, 1);
      // 偏好数据集：多人 κ + 合并
      const pr1 = await api('POST', '/api/model-training/datasets', { name: '偏好A_' + stamp, kind: 'preference', samples: [
        { instruction: 'q1', chosen: 'c1', rejected: 'r1' }, { instruction: 'q2', chosen: 'c2', rejected: 'r2' },
      ] });
      const pid1 = JSON.parse(pr1.body).dataset.id;
      await api('POST', '/api/model-training/datasets/preference/decide', { id: pid1, index: 0, choice: 'A', annotator: '甲' });
      await api('POST', '/api/model-training/datasets/preference/decide', { id: pid1, index: 0, choice: 'A', annotator: '乙' });
      await api('POST', '/api/model-training/datasets/preference/decide', { id: pid1, index: 1, choice: 'B', annotator: '甲' });
      await api('POST', '/api/model-training/datasets/preference/decide', { id: pid1, index: 1, choice: 'B', annotator: '乙' });
      const kp = await api('GET', '/api/model-training/datasets/preference/kappa?id=' + pid1 + '&a=' + encodeURIComponent('甲') + '&b=' + encodeURIComponent('乙') + '&weighted=quadratic');
      assert.strictEqual(kp.status, 200, kp.body);
      assert.strictEqual(JSON.parse(kp.body).kappa.n, 2);
      const pr2 = await api('POST', '/api/model-training/datasets', { name: '偏好B_' + stamp, kind: 'preference', samples: [
        { instruction: 'q1', chosen: 'c1', rejected: 'r1' }, { instruction: 'q3', chosen: 'c3', rejected: 'r3' },
      ] });
      const pid2 = JSON.parse(pr2.body).dataset.id;
      await api('POST', '/api/model-training/datasets/preference/decide', { id: pid2, index: 0, choice: 'A', annotator: '甲' });
      await api('POST', '/api/model-training/datasets/preference/decide', { id: pid2, index: 1, choice: 'tie', annotator: '甲' });
      const mg = await api('POST', '/api/model-training/datasets/preference/merge', { ids: [pid1, pid2], includeTie: false });
      assert.strictEqual(mg.status, 200, mg.body);
      const mj = JSON.parse(mg.body);
      assert.strictEqual(mj.dataset.count, 2);
      assert.strictEqual(mj.stats.duplicates, 1);
      assert.strictEqual(mj.dataset.kind, 'preference');
      // 偏好冲突仲裁：票数并列 → 人工裁决 → 导出尊重裁决
      const pr3 = await api('POST', '/api/model-training/datasets', { name: '偏好冲突_' + stamp, kind: 'preference', samples: [
        { instruction: 'q4', chosen: 'c4', rejected: 'r4' }, { instruction: 'q5', chosen: 'c5', rejected: 'r5' },
      ] });
      const pid3 = JSON.parse(pr3.body).dataset.id;
      await api('POST', '/api/model-training/datasets/preference/decide', { id: pid3, index: 0, choice: 'A', annotator: '甲' });
      await api('POST', '/api/model-training/datasets/preference/decide', { id: pid3, index: 0, choice: 'B', annotator: '乙' });
      await api('POST', '/api/model-training/datasets/preference/decide', { id: pid3, index: 1, choice: 'A', annotator: '甲' });
      const pcf = await api('GET', '/api/model-training/datasets/preference/conflicts?id=' + pid3 + '&minVotes=2');
      assert.strictEqual(pcf.status, 200, pcf.body);
      const pcfj = JSON.parse(pcf.body).conflicts;
      assert.strictEqual(pcfj.summary.conflict, 1);
      assert.strictEqual(pcfj.summary.pending, 1);
      const prs = await api('POST', '/api/model-training/datasets/preference/resolve', { id: pid3, index: 0, choice: 'B', note: '人工', annotator: '丙' });
      assert.strictEqual(prs.status, 200, prs.body);
      assert.strictEqual(JSON.parse(prs.body).resolve.choice, 'B');
      const pcf2 = await api('GET', '/api/model-training/datasets/preference/conflicts?id=' + pid3 + '&minVotes=2');
      assert.strictEqual(JSON.parse(pcf2.body).conflicts.summary.resolved, 1);
      const plist = await api('GET', '/api/model-training/datasets/preference?id=' + pid3);
      assert.strictEqual(JSON.parse(plist.body).preference.items.find(function (i) { return i.index === 0; }).choice, 'B');
      assert.strictEqual((await request(port, 'GET', '/api/model-training/datasets/preference/conflicts?id=' + pid3)).status, 401);
      await api('POST', '/api/model-training/datasets/delete', { id: pid3 });
      // 未鉴权
      assert.strictEqual((await request(port, 'GET', '/api/model-training/datasets/review/conflicts?id=' + sid)).status, 401);
      await api('POST', '/api/model-training/datasets/delete', { id: pid1 });
      await api('POST', '/api/model-training/datasets/delete', { id: pid2 });
    });

    await check('真实服务：多分类评级标签 / 评级 / κ 接口', async function () {
      const r = await api('POST', '/api/model-training/datasets', { name: '多分类评级_' + stamp, kind: 'sft', samples: [
        { instruction: 'mm1', output: 'o' }, { instruction: 'mm2', output: 'o' },
      ] });
      assert.strictEqual(r.status, 200, r.body);
      const mid = JSON.parse(r.body).dataset.id;
      let g = await api('GET', '/api/model-training/datasets/review?id=' + mid);
      assert.deepStrictEqual(JSON.parse(g.body).review.labels, ['1', '2', '3', '4', '5']);
      let p = await api('POST', '/api/model-training/datasets/review/labels', { id: mid, labels: ['差', '中', '好'] });
      assert.strictEqual(p.status, 200, p.body);
      assert.deepStrictEqual(JSON.parse(p.body).labels, ['差', '中', '好']);
      assert.strictEqual((await api('POST', '/api/model-training/datasets/review/labels', { id: mid, labels: [] })).status, 400);
      assert.strictEqual((await api('POST', '/api/model-training/datasets/review/rating', { id: mid, index: 0, value: '优', annotator: '甲' })).status, 400);
      p = await api('POST', '/api/model-training/datasets/review/rating', { id: mid, index: 0, value: '好', annotator: '甲' });
      assert.strictEqual(p.status, 200, p.body);
      await api('POST', '/api/model-training/datasets/review/rating', { id: mid, index: 0, value: '好', annotator: '乙' });
      await api('POST', '/api/model-training/datasets/review/rating', { id: mid, index: 1, value: '中', annotator: '甲' });
      await api('POST', '/api/model-training/datasets/review/rating', { id: mid, index: 1, value: '中', annotator: '乙' });
      g = await api('GET', '/api/model-training/datasets/review?id=' + mid + '&annotator=' + encodeURIComponent('甲'));
      assert.strictEqual(JSON.parse(g.body).review.items[0].rating, '好');
      const k = await api('GET', '/api/model-training/datasets/review/kappa-multi?id=' + mid + '&a=' + encodeURIComponent('甲') + '&b=' + encodeURIComponent('乙'));
      assert.strictEqual(k.status, 200, k.body);
      const kj = JSON.parse(k.body).kappa;
      assert.strictEqual(kj.n, 2);
      assert.strictEqual(kj.kappa, 1);
      const kw = await api('GET', '/api/model-training/datasets/review/kappa-multi?id=' + mid + '&a=' + encodeURIComponent('甲') + '&b=' + encodeURIComponent('乙') + '&weighted=linear');
      assert.strictEqual(JSON.parse(kw.body).kappa.weighted, 'linear');
      await api('POST', '/api/model-training/datasets/delete', { id: mid });
      assert.strictEqual((await request(port, 'GET', '/api/model-training/datasets/review/kappa-multi?id=' + mid)).status, 401);
    });

    await check('无通过样本时 export → 400；删除数据集联动清理审核记录', async function () {
      // 新建一个全部待审的数据集 → export 应 400
      const r = await api('POST', '/api/model-training/datasets', {
        name: '待审空集_' + stamp, kind: 'sft', samples: [{ instruction: 'x', output: 'y' }],
      });
      const emptyId = JSON.parse(r.body).dataset.id;
      const ex = await api('POST', '/api/model-training/datasets/review/export', { id: emptyId });
      assert.strictEqual(ex.status, 400);
      // 给原数据集删掉审核记录
      await api('POST', '/api/model-training/datasets/review/decide', { id: createdId, index: 0, status: 'approved' });
      assert.ok(fs.existsSync(path.join(REVIEWS_DIR, createdId + '.json')));
      const del = await api('POST', '/api/model-training/datasets/delete', { id: createdId });
      assert.strictEqual(del.status, 200, del.body);
      assert.strictEqual(fs.existsSync(path.join(REVIEWS_DIR, createdId + '.json')), false);
    });
  } finally {
    try { child.kill(); } catch (e) {}
    await sleep(200);
    cleanup();
  }
  console.log('\n=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); cleanup(); process.exit(2); });
