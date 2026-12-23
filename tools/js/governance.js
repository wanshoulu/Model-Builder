'use strict';
// ── 数据集 PII 扫描 / 脱敏副本 ──
var _piiDatasetId = '';
var _PII_LABELS = { email: '邮箱', idcard: '身份证号', bankcard: '银行卡号', phone: '手机号', ip: 'IP 地址' };
async function piiScanDs(id) {
  _piiDatasetId = id;
  var d = (state.datasets || []).find(function (x) { return x.id === id; });
  $('piiDsName').textContent = d ? d.name : id;
  var box = $('piiResult');
  box.innerHTML = '扫描中…';
  $('btnPiiRedact').disabled = true;
  openModal('piiModal');
  try {
    var data = await api('/datasets/pii', 'POST', { id: id });
    var s = data.scan || {};
    var c = s.counts || {};
    var parts = Object.keys(c).filter(function (k) { return c[k] > 0; }).map(function (k) {
      return (c[k]) + ' 个' + (_PII_LABELS[k] || k);
    });
    var html = '<div class="note">共 ' + (s.total || 0) + ' 条样本，其中 <b>' + (s.flagged || 0) + '</b> 条疑似包含 PII' +
      (parts.length ? '（' + esc(parts.join('、')) + '）' : '') + (data.sha256 ? ' · 内容指纹 ' + esc(String(data.sha256).slice(0, 12)) + '…' : '') + '</div>';
    if (s.previews && s.previews.length) {
      html += '<div class="section-title" style="margin-top:10px">疑似样本（已脱敏展示，最多 5 条）</div>' + s.previews.map(function (p) {
        return '<div class="note" style="border:1px solid var(--border);border-radius:6px;padding:6px 8px;margin-top:6px;word-break:break-word">#' + (p.index + 1) + ' ' + esc(p.text) + '</div>';
      }).join('');
    }
    box.innerHTML = html;
    $('btnPiiRedact').disabled = !(s.flagged > 0);
  } catch (e) {
    box.innerHTML = '<div class="note" style="color:var(--red)">扫描失败：' + esc(e.message) + '</div>';
  }
}
async function piiRedactDs() {
  if (!_piiDatasetId) return;
  var btn = $('btnPiiRedact');
  btn.disabled = true;
  try {
    var data = await api('/datasets/pii', 'POST', { id: _piiDatasetId, redact: true });
    var nd = data.redactedDataset || {};
    toast('已生成脱敏副本「' + (nd.name || '') + '」（' + (nd.count || 0) + ' 条）');
    closeModal('piiModal');
    await loadDatasets();
  } catch (e) { toast('脱敏失败：' + e.message, 'err'); btn.disabled = false; }
}
// ── 个人 API 令牌 ──
// ── 数据集版本快照 / 对比 / 恢复 ──
var _versionsDsId = '';
async function openVersionsDs(id) {
  _versionsDsId = id;
  var d = (state.datasets || []).find(function (x) { return x.id === id; });
  $('versionsDsName').textContent = d ? d.name : id;
  $('versionNote').value = '';
  $('versionsDiffWrap').classList.add('hidden');
  $('versionsDiff').innerHTML = '';
  $('versionsList').innerHTML = '<div class="empty">加载中…</div>';
  openModal('versionsModal');
  await loadVersions();
}
async function loadVersions() {
  if (!_versionsDsId) return;
  try {
    var data = await api('/datasets/versions?id=' + encodeURIComponent(_versionsDsId));
    renderVersions(data);
  } catch (e) {
    $('versionsList').innerHTML = '<div class="empty" style="color:var(--red)">加载失败：' + esc(e.message) + '</div>';
  }
}
function renderVersions(data) {
  var vers = (data && data.versions) || [];
  var latest = data && data.dataset ? data.dataset.latestVersion : 0;
  var opts = vers.map(function (v) { return '<option value="' + v.version + '">v' + v.version + '</option>'; }).join('');
  $('diffFrom').innerHTML = opts;
  $('diffTo').innerHTML = opts;
  if (vers.length) {
    $('diffFrom').value = String(vers[vers.length - 1].version);
    $('diffTo').value = String(vers.length > 1 ? vers[vers.length - 2].version : vers[0].version);
  }
  if (!vers.length) {
    $('versionsList').innerHTML = '<div class="empty">暂无版本快照；当前内容会在下一次对账时自动记录为首个版本</div>';
    return;
  }
  $('versionsList').innerHTML = vers.slice().reverse().map(function (v) {
    var isLatest = v.version === latest;
    return '<div class="model-item">' +
      '<div class="d-main">' +
        '<div class="d-title">v' + v.version + (isLatest ? ' <span class="tag tag-green">当前</span>' : '') + ' <span style="font-size:11px;color:var(--text3);font-weight:400">' + esc(v.note || '') + '</span></div>' +
        '<div class="d-meta">' + (v.count == null ? '?' : v.count) + ' 条 · ' + fmtBytes(v.sizeBytes || 0) + ' · ' + esc(new Date(v.createdAt).toLocaleString()) + ' · 指纹 ' + esc(String(v.sha256 || '').slice(0, 12)) + '…</div>' +
      '</div>' +
      '<div class="s-ops">' +
        (isLatest ? '' : '<button class="btn btn-ghost btn-sm" onclick="restoreDsVersion(' + v.version + ')">恢复到此版本</button>') +
      '</div>' +
    '</div>';
  }).join('');
}
async function snapshotDs() {
  if (!_versionsDsId) return;
  var note = $('versionNote').value.trim();
  try {
    var data = await api('/datasets/versions/snapshot', 'POST', { id: _versionsDsId, note: note });
    $('versionNote').value = '';
    toast(data.created ? '已创建版本 v' + data.version.version : '内容未变化，已是最新版本 v' + data.version.version);
    await loadVersions();
    await loadDatasets();
  } catch (e) { toast('打快照失败：' + e.message, 'err'); }
}
async function diffVersions() {
  if (!_versionsDsId) return;
  var from = $('diffFrom').value, to = $('diffTo').value;
  var box = $('versionsDiff');
  $('versionsDiffWrap').classList.remove('hidden');
  box.innerHTML = '对比中…';
  try {
    var data = await api('/datasets/versions/diff?id=' + encodeURIComponent(_versionsDsId) + '&from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to));
    renderVersionsDiff(data.diff || {});
  } catch (e) { box.innerHTML = '<div class="note" style="color:var(--red)">对比失败：' + esc(e.message) + '</div>'; }
}
function renderVersionsDiff(df) {
  var box = $('versionsDiff');
  var html = '<div class="note">v' + df.from.version + ' → v' + df.to.version + '：' +
    (df.identical ? '内容相同（指纹一致）' : (df.truncated ? esc(df.message || '数据过大，仅返回计数与指纹') :
      '新增 <b>' + (df.addedCount == null ? '?' : df.addedCount) + '</b> 条、删除 <b>' + (df.removedCount == null ? '?' : df.removedCount) + '</b> 条、变更 <b>' + (df.changedCount == null ? '?' : df.changedCount) + '</b> 条')) + '</div>';
  if (df.fieldsAdded && df.fieldsAdded.length) html += '<div class="note">新增字段：' + esc(df.fieldsAdded.join('、')) + '</div>';
  if (df.fieldsRemoved && df.fieldsRemoved.length) html += '<div class="note">移除字段：' + esc(df.fieldsRemoved.join('、')) + '</div>';
  function sampleBox(title, list, isChanged) {
    if (!list || !list.length) return '';
    return '<div class="section-title" style="margin-top:8px">' + title + (isChanged ? '（按行号对比，最多 ' + df.previewLimit + ' 条）' : '（最多 ' + df.previewLimit + ' 条）') + '</div>' + list.map(function (p) {
      if (isChanged) {
        return '<div class="note" style="border:1px solid var(--border);border-radius:6px;padding:6px 8px;margin-top:6px;word-break:break-word">#' + (p.index + 1) +
          '<div style="color:var(--red)">-' + esc(JSON.stringify(p.before)) + '</div>' +
          '<div style="color:var(--green)">+' + esc(JSON.stringify(p.after)) + '</div></div>';
      }
      return '<div class="note" style="border:1px solid var(--border);border-radius:6px;padding:6px 8px;margin-top:6px;word-break:break-word">#' + (p.index + 1) + ' ' + esc(JSON.stringify(p.sample)) + '</div>';
    }).join('');
  }
  html += sampleBox('新增样本', df.added, false);
  html += sampleBox('删除样本', df.removed, false);
  html += sampleBox('变更样本', df.changed, true);
  box.innerHTML = html;
}
async function restoreDsVersion(version) {
  if (!_versionsDsId) return;
  if (!confirm('把数据集恢复为版本 v' + version + ' 的内容？当前内容会先作为新版本保留。')) return;
  try {
    var data = await api('/datasets/versions/restore', 'POST', { id: _versionsDsId, version: version });
    toast('已恢复到 v' + version + (data.latest ? '（已记录为新版本 v' + data.latest.version + '）' : ''));
    await loadVersions();
    await loadDatasets();
  } catch (e) { toast('恢复失败：' + e.message, 'err'); }
}
