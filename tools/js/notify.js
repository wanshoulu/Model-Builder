'use strict';
// ── 通知设置（Webhook）──
var _notifyDrafts = [];
var _notifyEvents = [];
var _emailCfg = null;
var _notifyTypes = [];
var _auditEvents = [];
function auditEventLabel(id) {
  var e = _auditEvents.find(function (x) { return x.id === id; });
  return e ? e.label : (id || '');
}
async function openAuditModal() {
  openModal('auditModal');
  try {
    var data = await api('/audit?limit=200');
    _auditEvents = data.events || [];
    var sel = $('auditEvent');
    var cur = sel.value;
    sel.innerHTML = '<option value="">全部类型</option>' + _auditEvents.map(function (e) {
      return '<option value="' + esc(e.id) + '">' + esc(e.label) + '</option>';
    }).join('');
    sel.value = cur || '';
    renderAudit(data.entries || []);
  } catch (e) { $('auditList').innerHTML = '<div class="note">加载失败：' + esc(e.message) + '</div>'; }
}
async function loadAudit() {
  var ev = $('auditEvent').value;
  var q = $('auditQuery').value.trim();
  try {
    var data = await api('/audit?limit=200' + (ev ? '&event=' + encodeURIComponent(ev) : '') + (q ? '&q=' + encodeURIComponent(q) : ''));
    renderAudit(data.entries || []);
  } catch (e) { toast('审计日志加载失败：' + e.message, 'err'); }
}
function renderAudit(entries) {
  var wrap = $('auditList');
  if (!entries.length) { wrap.innerHTML = '<div class="note">暂无记录。</div>'; return; }
  wrap.innerHTML = '<table class="dsp-table"><thead><tr><th>时间</th><th>类型</th><th>操作者</th><th>IP</th><th>方法</th><th>路径</th><th>状态</th><th>说明</th></tr></thead><tbody>' +
    entries.map(function (e) {
      var color = (e.status >= 200 && e.status < 300) ? 'var(--green)' : (e.status ? 'var(--red)' : 'var(--text3)');
      return '<tr><td>' + esc(new Date(e.at).toLocaleString()) + '</td><td>' + esc(auditEventLabel(e.event)) + '</td><td>' + esc(e.actor) + '</td><td>' + esc(e.ip) + '</td><td>' + esc(e.method) + '</td>' +
        '<td style="max-width:200px;overflow-wrap:anywhere">' + esc(e.path) + '</td><td style="color:' + color + '">' + esc(String(e.status || '-')) + '</td><td>' + esc(e.detail) + '</td></tr>';
    }).join('') + '</tbody></table>';
}
