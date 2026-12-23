'use strict';
// ── 数据集人工审核 / 偏好标注队列 ──
var _reviewDsId = '';
var _reviewOffset = 0;
var _reviewLimit = 20;
var _reviewMatched = 0;
var _reviewItems = [];
var _reviewLabels = [];
var _reviewTimer = null;
function reviewAnnotator() {
  if (state.annotatorScope) return state.annotatorScope;
  var el = $('reviewAnnotator');
  return el ? el.value.trim() : '';
}
function saveReviewAnnotator() {
  try { localStorage.setItem('mb-review-annotator', reviewAnnotator()); } catch (e) {}
}
function restoreReviewAnnotator() {
  if (state.annotatorScope) {
    if ($('reviewAnnotator')) $('reviewAnnotator').value = state.annotatorScope;
    if ($('prefAnnotator')) $('prefAnnotator').value = state.annotatorScope;
    return;
  }
  try {
    var v = localStorage.getItem('mb-review-annotator');
    if (v && $('reviewAnnotator')) $('reviewAnnotator').value = v;
    if (v && $('prefAnnotator')) $('prefAnnotator').value = v;
  } catch (e) {}
}
async function openReviewDs(id) {
  _reviewDsId = id;
  _reviewOffset = 0;
  $('reviewFilter').value = 'all';
  $('reviewSearch').value = '';
  $('reviewKappa').textContent = '';
  $('reviewMultiKappa').textContent = '';
  $('reviewLabels').value = '';
  $('reviewArbSummary').textContent = '';
  $('reviewArbBox').classList.add('hidden');
  $('reviewArbBox').innerHTML = '';
  $('reviewConflictBox').classList.add('hidden');
  $('reviewConflictBox').innerHTML = '';
  restoreReviewAnnotator();
  $('reviewList').innerHTML = '<div class="note">加载中…</div>';
  openModal('reviewModal');
  await loadReview();
}
async function showReviewKappa() {
  if (!_reviewDsId) return;
  var el = $('reviewKappa');
  el.textContent = '计算中…';
  try {
    var who = reviewAnnotator();
    var data = await api('/datasets/review/kappa?id=' + encodeURIComponent(_reviewDsId) + (who ? '&a=' + encodeURIComponent(who) : ''), 'GET');
    var k = data.kappa || {};
    if (k.kappa == null) { el.textContent = k.note || '需要两位标注员共同判定的样本'; return; }
    var names = { 'poor': '差', 'slight': '轻微', 'fair': '一般', 'moderate': '中等', 'substantial': '较强', 'almost perfect': '几乎完全一致' };
    el.textContent = 'κ=' + Number(k.kappa).toFixed(2) + '（' + (names[k.interpretation] || k.interpretation) + '）· n=' + k.n + ' · 一致率 ' + Math.round((k.po || 0) * 100) + '% · ' + k.a + ' vs ' + k.b;
  } catch (e) { el.textContent = '计算失败：' + e.message; }
}
function _reviewLabelList() {
  var el = $('reviewLabels');
  if (!el || !el.value.trim()) return [];
  return el.value.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
}
async function saveReviewLabels() {
  if (!_reviewDsId) return;
  var labels = _reviewLabelList();
  try {
    var data = await api('/datasets/review/labels', 'POST', { id: _reviewDsId, labels: labels });
    toast('已设置 ' + (data.labels || []).length + ' 个评级标签');
    await loadReview();
  } catch (e) { toast('设置标签失败：' + e.message, 'err'); }
}
async function reviewRate(index, value) {
  if (!_reviewDsId) return;
  var noteEl = $('rvNote-' + index);
  var note = noteEl ? noteEl.value.trim() : '';
  try {
    await api('/datasets/review/rating', 'POST', { id: _reviewDsId, index: index, value: value, note: note, annotator: reviewAnnotator() });
  } catch (e) { toast('评级失败：' + e.message, 'err'); }
}
async function showMultiKappa() {
  if (!_reviewDsId) return;
  var el = $('reviewMultiKappa');
  el.textContent = '计算中…';
  try {
    var who = reviewAnnotator();
    var w = $('reviewMultiWeighted') ? $('reviewMultiWeighted').value : 'none';
    var data = await api('/datasets/review/kappa-multi?id=' + encodeURIComponent(_reviewDsId) + '&weighted=' + encodeURIComponent(w) + (who ? '&a=' + encodeURIComponent(who) : ''), 'GET');
    var k = data.kappa || {};
    if (k.kappa == null) { el.textContent = k.note || '需要两位标注员共同评级的样本'; return; }
    var names = { 'poor': '差', 'slight': '轻微', 'fair': '一般', 'moderate': '中等', 'substantial': '较强', 'almost perfect': '几乎完全一致' };
    var wt = k.weighted === 'linear' ? '线性' : (k.weighted === 'quadratic' ? '二次' : '');
    el.textContent = wt + 'κ=' + Number(k.kappa).toFixed(2) + '（' + (names[k.interpretation] || k.interpretation) + '）· n=' + k.n + ' · ' + k.categories.length + ' 类 · ' + k.a + ' vs ' + k.b;
  } catch (e) { el.textContent = '计算失败：' + e.message; }
}
function reviewMinVotes() {
  var el = $('reviewMinVotes');
  var n = el ? Number(el.value) : 2;
  return Number.isFinite(n) && n >= 1 ? Math.min(9, Math.floor(n)) : 2;
}
async function showArbitration() {
  if (!_reviewDsId) return;
  var sum = $('reviewArbSummary');
  var box = $('reviewArbBox');
  sum.textContent = '计算中…';
  try {
    var data = await api('/datasets/review/arbitration?id=' + encodeURIComponent(_reviewDsId) + '&minVotes=' + reviewMinVotes(), 'GET');
    var a = data.arbitration || {};
    var s = a.summary || {};
    sum.textContent = '共 ' + (s.total || 0) + ' 条 · 多数通过 ' + (s.approved || 0) + ' · 多数拒绝 ' + (s.rejected || 0) + ' · 争议 ' + (s.conflict || 0) + ' · 待补票 ' + (s.pending || 0) + '（minVotes=' + (a.minVotes || 2) + '）';
    var items = a.items || [];
    if (!items.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.classList.remove('hidden');
    box.innerHTML = items.map(function (it) {
      var vs = (it.votes || []).map(function (v) { return esc(v.who) + '：' + (v.status === 'approved' ? '通过' : '拒绝'); }).join(' · ');
      return '<div class="rv-item" style="padding:6px 8px">' +
        '<div class="rv-head"><span class="tag ' + (it.result === 'conflict' ? 'tag-red' : 'tag-neutral') + '">' + (it.result === 'conflict' ? '争议' : '待补票') + '</span>' +
        '<span class="note" style="margin:0;border:0;padding:0;background:none">#' + (it.index + 1) + ' · 通过 ' + it.approved + ' / 拒绝 ' + it.rejected + '</span></div>' +
        '<div class="rv-sample" style="padding:4px 6px">' + esc(JSON.stringify(it.sample).slice(0, 300)) + '</div>' +
        (vs ? '<div class="note" style="margin:4px 0 0;border:0;padding:0;background:none">' + vs + '</div>' : '') +
      '</div>';
    }).join('');
  } catch (e) { sum.textContent = '仲裁失败：' + e.message; }
}
async function applyReviewArbitration() {
  if (!_reviewDsId) return;
  try {
    var data = await api('/datasets/review/arbitration/apply', 'POST', { id: _reviewDsId, minVotes: reviewMinVotes() });
    var r = data.result || {};
    toast('已按多数票仲裁 ' + (r.changed || 0) + ' 条');
    await loadReview();
    await showArbitration();
  } catch (e) { toast('应用仲裁失败：' + e.message, 'err'); }
}
async function showReviewProgress() {
  if (!_reviewDsId) return;
  var sum = $('reviewArbSummary');
  var box = $('reviewArbBox');
  try {
    var data = await api('/datasets/review/progress?id=' + encodeURIComponent(_reviewDsId), 'GET');
    var p = data.progress || {};
    var rows = p.annotators || [];
    sum.textContent = '标注进度：' + (rows.length ? rows.map(function (r) {
      var extra = r.assigned ? '，分派 ' + r.assigned + '（完成 ' + r.assignedPercent + '%）' : '';
      return r.annotator + ' ' + r.reviewed + '/' + r.total + '（' + r.percent + '%）' + extra;
    }).join(' · ') : '暂无标注员');
    box.classList.remove('hidden');
    box.innerHTML = rows.length ? rows.map(function (r) {
      var extra = r.assigned ? ' · 分派 ' + r.assigned + '（已审 ' + r.assignedReviewed + '）' : '';
      return '<div class="note" style="margin:2px 0;border:0;padding:0;background:none">' + esc(r.annotator) + '：通过 ' + r.approved + ' · 拒绝 ' + r.rejected + ' · 待审 ' + r.pending + ' · 覆盖率 ' + r.percent + '%' + extra + '</div>';
    }).join('') : '';
  } catch (e) { sum.textContent = '进度加载失败：' + e.message; }
}
async function assignReview() {
  if (!_reviewDsId) return;
  var who = ($('reviewAssignAnnotators').value || '').trim();
  if (!who) { toast('请先填写要分派的标注员（逗号分隔）', 'err'); return; }
  try {
    var data = await api('/datasets/review/assign', 'POST', { id: _reviewDsId, annotators: who, mode: $('reviewAssignMode').value });
    var a = data.assign || {};
    toast('已分派 ' + (a.added || 0) + ' 条（' + (a.annotators || []).map(function (x) { return x.annotator + ' ' + x.assigned; }).join(' / ') + '）');
    await loadReview();
    await showReviewProgress();
  } catch (e) { toast('分派失败：' + e.message, 'err'); }
}
async function unassignReview() {
  if (!_reviewDsId) return;
  if (!confirm('清空该数据集的全部分派记录？')) return;
  try {
    await api('/datasets/review/unassign', 'POST', { id: _reviewDsId });
    toast('已清空分派');
    await loadReview();
  } catch (e) { toast('清空分派失败：' + e.message, 'err'); }
}
async function showConflicts() {
  if (!_reviewDsId) return;
  var sum = $('reviewArbSummary');
  var box = $('reviewConflictBox');
  sum.textContent = '加载争议队列…';
  try {
    var data = await api('/datasets/review/conflicts?id=' + encodeURIComponent(_reviewDsId) + '&minVotes=' + reviewMinVotes(), 'GET');
    var c = data.conflicts || {};
    var s = c.summary || {};
    sum.textContent = '争议队列：争议 ' + (s.conflict || 0) + ' · 待补票 ' + (s.pending || 0) + ' · 已裁决 ' + (s.resolved || 0) + '（minVotes=' + (c.minVotes || 2) + '）';
    var items = c.items || [];
    if (!items.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.classList.remove('hidden');
    box.innerHTML = items.map(function (it) {
      var vs = (it.votes || []).map(function (v) { return esc(v.who) + '：' + (v.status === 'approved' ? '通过' : '拒绝'); }).join(' · ');
      return '<div class="rv-item" style="padding:6px 8px">' +
        '<div class="rv-head"><span class="tag ' + (it.result === 'conflict' ? 'tag-red' : 'tag-neutral') + '">' + (it.result === 'conflict' ? '争议' : '待补票') + '</span>' +
        '<span class="note" style="margin:0;border:0;padding:0;background:none">#' + (it.index + 1) + ' · 通过 ' + it.approved + ' / 拒绝 ' + it.rejected + '</span></div>' +
        '<div class="rv-sample" style="padding:4px 6px">' + esc(JSON.stringify(it.sample).slice(0, 300)) + '</div>' +
        (vs ? '<div class="note" style="margin:4px 0 0;border:0;padding:0;background:none">' + vs + '</div>' : '') +
        '<div class="rv-ops">' +
          '<button class="btn btn-primary btn-sm" onclick="resolveConflict(' + it.index + ',\'approved\')">裁决通过</button>' +
          '<button class="btn btn-danger btn-sm" onclick="resolveConflict(' + it.index + ',\'rejected\')">裁决拒绝</button>' +
        '</div>' +
      '</div>';
    }).join('');
  } catch (e) { sum.textContent = '争议队列加载失败：' + e.message; }
}
async function resolveConflict(index, status) {
  if (!_reviewDsId) return;
  try {
    await api('/datasets/review/resolve', 'POST', { id: _reviewDsId, index: index, status: status, note: '', annotator: reviewAnnotator() });
    toast('已裁决为' + (status === 'approved' ? '通过' : '拒绝'));
    await loadReview();
    await showConflicts();
  } catch (e) { toast('裁决失败：' + e.message, 'err'); }
}
async function loadReview() {
  if (!_reviewDsId) return;
  var filter = $('reviewFilter').value;
  var q = $('reviewSearch').value.trim();
  var who = reviewAnnotator();
  var qs = 'id=' + encodeURIComponent(_reviewDsId) + '&filter=' + encodeURIComponent(filter) + '&offset=' + _reviewOffset + '&limit=' + _reviewLimit +
    (q ? '&q=' + encodeURIComponent(q) : '') +
    (who ? '&annotator=' + encodeURIComponent(who) : '') +
    (filter === 'assigned' ? '&assigned=1' : '');
  try {
    renderReview(await api('/datasets/review?' + qs, 'GET'));
  } catch (e) {
    $('reviewList').innerHTML = '<div class="note">加载失败：' + esc(e.message) + '</div>';
  }
}
function renderReview(data) {
  var rv = data.review || {};
  var c = rv.counts || {};
  $('reviewDsName').textContent = data.dataset ? (data.dataset.name || data.dataset.id) : '';
  $('reviewCounts').textContent = '共 ' + (c.total || 0) + ' 条 · 待审 ' + (c.pending || 0) + ' · 通过 ' + (c.approved || 0) + ' · 拒绝 ' + (c.rejected || 0);
  _reviewLabels = rv.labels || [];
  var labelsEl = $('reviewLabels');
  if (labelsEl && !labelsEl.value.trim()) labelsEl.value = _reviewLabels.join(',');
  _reviewMatched = rv.matched || 0;
  _reviewItems = rv.items || [];
  var box = $('reviewList');
  if (!_reviewItems.length) {
    box.innerHTML = '<div class="empty">' + ic('chart', 'e-icon') + '没有符合条件的样本</div>';
  } else {
    box.innerHTML = _reviewItems.map(function (it) {
      var st = it.status || 'pending';
      var tagCls = st === 'approved' ? 'tag-green' : (st === 'rejected' ? 'tag-red' : 'tag-neutral');
      var stName = st === 'approved' ? '已通过' : (st === 'rejected' ? '已拒绝' : '待审核');
      return '<div class="rv-item">' +
        '<div class="rv-head">' +
          '<span class="tag ' + tagCls + '">' + stName + '</span>' +
          '<span class="note" style="margin:0;border:0;padding:0;background:none">#' + (it.index + 1) + '</span>' +
        '</div>' +
        '<div class="rv-sample">' + esc(JSON.stringify(it.sample)) + '</div>' +
        '<div class="rv-ops">' +
          '<input id="rvNote-' + it.index + '" placeholder="备注（可选）" value="' + esc(it.note || '') + '" aria-label="审核备注">' +
          '<select id="rvRate-' + it.index + '" aria-label="评级" onchange="reviewRate(' + it.index + ', this.value)">' +
            '<option value="">未评级</option>' +
            _reviewLabels.map(function (lb) { return '<option value="' + esc(lb) + '"' + (it.rating === lb ? ' selected' : '') + '>' + esc(lb) + '</option>'; }).join('') +
          '</select>' +
          '<button class="btn btn-primary btn-sm" onclick="reviewDecide(' + it.index + ',\'approved\')">通过</button>' +
          '<button class="btn btn-danger btn-sm" onclick="reviewDecide(' + it.index + ',\'rejected\')">拒绝</button>' +
          (st !== 'pending' ? '<button class="btn btn-ghost btn-sm" onclick="reviewDecide(' + it.index + ',\'pending\')">撤回</button>' : '') +
        '</div>' +
      '</div>';
    }).join('');
  }
  var from = _reviewMatched ? _reviewOffset + 1 : 0;
  var to = Math.min(_reviewOffset + _reviewLimit, _reviewMatched);
  $('reviewPageInfo').textContent = from + '–' + to + ' / ' + _reviewMatched;
  $('reviewPrev').disabled = _reviewOffset <= 0;
  $('reviewNext').disabled = _reviewOffset + _reviewLimit >= _reviewMatched;
}
async function reviewDecide(index, status) {
  if (!_reviewDsId) return;
  var noteEl = $('rvNote-' + index);
  var note = noteEl ? noteEl.value.trim() : '';
  try {
    await api('/datasets/review/decide', 'POST', { id: _reviewDsId, index: index, status: status, note: note, annotator: reviewAnnotator() });
    await loadReview();
  } catch (e) { toast('审核失败：' + e.message, 'err'); }
}
async function reviewDecideMany(status) {
  if (!_reviewDsId || !_reviewItems.length) return;
  var indices = _reviewItems.map(function (it) { return it.index; });
  try {
    var data = await api('/datasets/review/decide-many', 'POST', { id: _reviewDsId, indices: indices, status: status, note: '', annotator: reviewAnnotator() });
    var changed = (data.review && data.review.changed) || 0;
    toast('本页 ' + changed + ' 条已更新');
    await loadReview();
  } catch (e) { toast('批量审核失败：' + e.message, 'err'); }
}
function reviewApproveAll() { if (confirm('把本页 ' + _reviewItems.length + ' 条样本全部标记为通过？')) reviewDecideMany('approved'); }
function reviewRejectAll() { if (confirm('把本页 ' + _reviewItems.length + ' 条样本全部标记为拒绝？')) reviewDecideMany('rejected'); }
async function reviewExport(status) {
  if (!_reviewDsId) return;
  try {
    var data = await api('/datasets/review/export', 'POST', { id: _reviewDsId, status: status });
    toast('已导出 ' + (data.dataset ? data.dataset.count : 0) + ' 条样本为新数据集');
    closeModal('reviewModal');
    await loadDatasets();
  } catch (e) { toast('导出失败：' + e.message, 'err'); }
}
function reviewPage(delta) {
  var next = _reviewOffset + delta * _reviewLimit;
  if (next < 0) next = 0;
  if (delta > 0 && next >= _reviewMatched) return;
  _reviewOffset = next;
  loadReview();
}
function reviewSearchDebounce() {
  if (_reviewTimer) clearTimeout(_reviewTimer);
  _reviewTimer = setTimeout(function () { _reviewOffset = 0; loadReview(); }, 300);
}
// ── 偏好比较对标注（A / B / tie） ──
var _prefDsId = '';
var _prefOffset = 0;
var _prefLimit = 20;
var _prefMatched = 0;
var _prefItems = [];
var _prefTimer = null;
function prefAnnotator() {
  if (state.annotatorScope) return state.annotatorScope;
  var el = $('prefAnnotator');
  return el ? el.value.trim() : '';
}
function savePrefAnnotator() {
  try { localStorage.setItem('mb-review-annotator', prefAnnotator()); } catch (e) {}
}
async function openPrefDs(id) {
  _prefDsId = id;
  _prefOffset = 0;
  $('prefFilter').value = 'all';
  $('prefSearch').value = '';
  $('prefKappa').textContent = '';
  $('prefConfSummary').textContent = '';
  $('prefConflictBox').classList.add('hidden');
  $('prefConflictBox').innerHTML = '';
  $('prefMergeName').value = '';
  $('prefList').innerHTML = '<div class="note">加载中…</div>';
  restoreReviewAnnotator();
  openModal('prefModal');
  await Promise.all([loadPref(), loadPrefMergeList()]);
}
async function loadPrefMergeList() {
  var box = $('prefMergeList');
  if (!box) return;
  try {
    var data = await api('/datasets', 'GET');
    var list = (data.datasets || []).filter(function (d) { return d.kind === 'preference'; });
    if (!list.length) { box.innerHTML = '<span class="note" style="margin:0;border:0;padding:0;background:none">暂无偏好数据集</span>'; return; }
    box.innerHTML = list.map(function (d) {
      return '<label class="note" style="margin:0;border:0;padding:0;background:none;display:inline-flex;align-items:center;gap:4px">' +
        '<input type="checkbox" class="prefMergeCb" value="' + esc(d.id) + '"' + (d.id === _prefDsId ? ' checked' : '') + '>' + esc(d.name || d.id) + '</label>';
    }).join('');
  } catch (e) { box.innerHTML = ''; }
}
async function showPrefKappa() {
  if (!_prefDsId) return;
  var el = $('prefKappa');
  el.textContent = '计算中…';
  try {
    var who = prefAnnotator();
    var w = $('prefKappaWeighted') ? $('prefKappaWeighted').value : 'none';
    var data = await api('/datasets/preference/kappa?id=' + encodeURIComponent(_prefDsId) + '&weighted=' + encodeURIComponent(w) + (who ? '&a=' + encodeURIComponent(who) : ''), 'GET');
    var k = data.kappa || {};
    if (k.kappa == null) { el.textContent = k.note || '需要两位标注员共同标注的偏好样本'; return; }
    var names = { 'poor': '差', 'slight': '轻微', 'fair': '一般', 'moderate': '中等', 'substantial': '较强', 'almost perfect': '几乎完全一致' };
    el.textContent = 'κ=' + Number(k.kappa).toFixed(2) + '（' + (names[k.interpretation] || k.interpretation) + '）· n=' + k.n + ' · 一致率 ' + Math.round((k.po || 0) * 100) + '% · ' + k.a + ' vs ' + k.b;
  } catch (e) { el.textContent = '计算失败：' + e.message; }
}
async function showPrefConflicts() {
  if (!_prefDsId) return;
  var box = $('prefConflictBox');
  var sum = $('prefConfSummary');
  sum.textContent = '加载中…';
  try {
    var minVotes = $('prefMinVotes') ? Number($('prefMinVotes').value) : 2;
    var data = await api('/datasets/preference/conflicts?id=' + encodeURIComponent(_prefDsId) + '&minVotes=' + minVotes, 'GET');
    var cf = data.conflicts || {};
    var s = cf.summary || {};
    sum.textContent = '冲突 ' + (s.conflict || 0) + ' · 待补票 ' + (s.pending || 0) + ' · 已裁决 ' + (s.resolved || 0) + ' · 已定 ' + (s.decided || 0) + ' / 共 ' + (s.total || 0);
    box.classList.remove('hidden');
    var items = cf.items || [];
    if (!items.length) { box.innerHTML = '<div class="note">当前没有冲突或待补票的偏好样本</div>'; return; }
    box.innerHTML = items.map(function (it) {
      var sides = prefSides(it.sample) || { a: '', b: '' };
      var votes = (it.votes || []).map(function (v) { return esc(v.who) + '→' + v.choice; }).join('，') || '无标注';
      return '<div class="rv-item">' +
        '<div class="rv-head"><span class="tag ' + (it.result === 'conflict' ? 'tag-red' : 'tag-neutral') + '">' + (it.result === 'conflict' ? '票数并列' : '待补票') + '</span>' +
        '<span class="note" style="margin:0;border:0;padding:0;background:none">#' + (it.index + 1) + ' · A ' + it.A + ' / B ' + it.B + ' / 平局 ' + it.tie + ' · ' + votes + '</span></div>' +
        '<div class="rv-sample">' + esc((sides.a || '').slice(0, 160)) + ' ||| ' + esc((sides.b || '').slice(0, 160)) + '</div>' +
        '<div class="rv-ops">' +
          '<button class="btn btn-primary btn-sm" onclick="resolvePrefConflict(' + it.index + ',\'A\')">裁定 A</button>' +
          '<button class="btn btn-primary btn-sm" onclick="resolvePrefConflict(' + it.index + ',\'B\')">裁定 B</button>' +
          '<button class="btn btn-ghost btn-sm" onclick="resolvePrefConflict(' + it.index + ',\'tie\')">裁定平局</button>' +
        '</div></div>';
    }).join('');
  } catch (e) { sum.textContent = '加载失败：' + e.message; }
}
async function resolvePrefConflict(index, choice) {
  if (!_prefDsId) return;
  try {
    await api('/datasets/preference/resolve', 'POST', { id: _prefDsId, index: index, choice: choice, annotator: prefAnnotator() });
    await loadPref();
    await showPrefConflicts();
  } catch (e) { toast('裁决失败：' + e.message, 'err'); }
}
async function mergePrefs() {
  var cbs = Array.prototype.slice.call(document.querySelectorAll('#prefMergeList .prefMergeCb:checked'));
  var ids = cbs.map(function (c) { return c.value; });
  if (!ids.length) { toast('请至少勾选一个偏好数据集', 'err'); return; }
  try {
    var data = await api('/datasets/preference/merge', 'POST', {
      ids: ids, includeTie: $('prefIncludeTie').checked, name: ($('prefMergeName').value || '').trim() || undefined,
    });
    toast('已合并导出 ' + (data.dataset ? data.dataset.count : 0) + ' 条偏好样本（重复 ' + ((data.stats && data.stats.duplicates) || 0) + '）');
    closeModal('prefModal');
    await loadDatasets();
  } catch (e) { toast('合并失败：' + e.message, 'err'); }
}
async function loadPref() {
  if (!_prefDsId) return;
  var filter = $('prefFilter').value;
  var q = $('prefSearch').value.trim();
  var who = prefAnnotator();
  var qs = 'id=' + encodeURIComponent(_prefDsId) + '&filter=' + encodeURIComponent(filter) + '&offset=' + _prefOffset + '&limit=' + _prefLimit +
    (q ? '&q=' + encodeURIComponent(q) : '') + (who ? '&annotator=' + encodeURIComponent(who) : '');
  try {
    renderPref(await api('/datasets/preference?' + qs, 'GET'));
  } catch (e) {
    $('prefList').innerHTML = '<div class="note">加载失败：' + esc(e.message) + '</div>';
  }
}
function prefSides(sample) {
  if (!sample || typeof sample !== 'object') return null;
  if (typeof sample.chosen === 'string' && typeof sample.rejected === 'string') return { a: sample.chosen, b: sample.rejected, ka: 'chosen', kb: 'rejected' };
  if (typeof sample.response_a === 'string' && typeof sample.response_b === 'string') return { a: sample.response_a, b: sample.response_b, ka: 'response_a', kb: 'response_b' };
  return null;
}
function renderPref(data) {
  var pv = data.preference || {};
  var c = pv.counts || {};
  $('prefDsName').textContent = data.dataset ? (data.dataset.name || data.dataset.id) : '';
  $('prefCounts').textContent = '共 ' + (c.total || 0) + ' 条 · 未标注 ' + (c.pending || 0) + ' · A ' + (c.A || 0) + ' · B ' + (c.B || 0) + ' · 平局 ' + (c.tie || 0);
  _prefMatched = pv.matched || 0;
  _prefItems = pv.items || [];
  var box = $('prefList');
  if (!_prefItems.length) {
    box.innerHTML = '<div class="empty">' + ic('chart', 'e-icon') + '没有符合条件的样本</div>';
  } else {
    box.innerHTML = _prefItems.map(function (it) {
      var ch = it.choice || 'pending';
      var tagCls = ch === 'A' || ch === 'B' ? 'tag-green' : (ch === 'tie' ? 'tag-blue' : 'tag-neutral');
      var chName = ch === 'A' ? 'A 更好' : (ch === 'B' ? 'B 更好' : (ch === 'tie' ? '平局' : '未标注'));
      var sides = prefSides(it.sample);
      var instr = it.sample && (it.sample.instruction || it.sample.question || it.sample.prompt) || JSON.stringify(it.sample);
      var body = '';
      if (sides) {
        body = '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
          '<div class="rv-sample" style="flex:1;min-width:220px"><b>A（' + sides.ka + '）</b><br>' + esc(sides.a) + '</div>' +
          '<div class="rv-sample" style="flex:1;min-width:220px"><b>B（' + sides.kb + '）</b><br>' + esc(sides.b) + '</div>' +
        '</div>';
      } else {
        body = '<div class="rv-sample">' + esc(JSON.stringify(it.sample)) + '</div>';
      }
      return '<div class="rv-item">' +
        '<div class="rv-head">' +
          '<span class="tag ' + tagCls + '">' + chName + '</span>' +
          '<span class="note" style="margin:0;border:0;padding:0;background:none">#' + (it.index + 1) + '</span>' +
        '</div>' +
        '<div class="rv-sample" style="margin-bottom:6px"><b>问题：</b>' + esc(String(instr).slice(0, 600)) + '</div>' +
        body +
        '<div class="rv-ops">' +
          '<input id="prefNote-' + it.index + '" placeholder="备注（可选）" value="' + esc(it.note || '') + '" aria-label="偏好备注">' +
          '<button class="btn btn-primary btn-sm" onclick="prefDecide(' + it.index + ',\'A\')">A 更好</button>' +
          '<button class="btn btn-primary btn-sm" onclick="prefDecide(' + it.index + ',\'B\')">B 更好</button>' +
          '<button class="btn btn-ghost btn-sm" onclick="prefDecide(' + it.index + ',\'tie\')">平局</button>' +
          (ch !== 'pending' ? '<button class="btn btn-ghost btn-sm" onclick="prefDecide(' + it.index + ',\'pending\')">撤回</button>' : '') +
        '</div>' +
      '</div>';
    }).join('');
  }
  var from = _prefMatched ? _prefOffset + 1 : 0;
  var to = Math.min(_prefOffset + _prefLimit, _prefMatched);
  $('prefPageInfo').textContent = from + '–' + to + ' / ' + _prefMatched;
  $('prefPrev').disabled = _prefOffset <= 0;
  $('prefNext').disabled = _prefOffset + _prefLimit >= _prefMatched;
}
async function prefDecide(index, choice) {
  if (!_prefDsId) return;
  var noteEl = $('prefNote-' + index);
  var note = noteEl ? noteEl.value.trim() : '';
  try {
    await api('/datasets/preference/decide', 'POST', { id: _prefDsId, index: index, choice: choice, note: note, annotator: prefAnnotator() });
    await loadPref();
  } catch (e) { toast('偏好标注失败：' + e.message, 'err'); }
}
async function prefExport() {
  if (!_prefDsId) return;
  try {
    var data = await api('/datasets/preference/export', 'POST', { id: _prefDsId, includeTie: $('prefIncludeTie').checked });
    toast('已导出 ' + (data.dataset ? data.dataset.count : 0) + ' 条偏好样本为新数据集');
    closeModal('prefModal');
    await loadDatasets();
  } catch (e) { toast('导出失败：' + e.message, 'err'); }
}
function prefPage(delta) {
  var next = _prefOffset + delta * _prefLimit;
  if (next < 0) next = 0;
  if (delta > 0 && next >= _prefMatched) return;
  _prefOffset = next;
  loadPref();
}
function prefSearchDebounce() {
  if (_prefTimer) clearTimeout(_prefTimer);
  _prefTimer = setTimeout(function () { _prefOffset = 0; loadPref(); }, 300);
}
