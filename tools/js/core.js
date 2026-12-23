'use strict';

// ── 全局状态 ──
var state = {
  servers: [],
  serversLoaded: false,
  datasets: [],
  jobs: [],
  models: [],
  services: [],
  sweeps: [],
  selectedServerId: null,
  selectedDatasetId: null,
  selectedFt: 'lora',
  editingSrvId: null,
  editingDsId: null,
  samples: [],
  jobsTimer: null,
  modelsTimer: null,
  servicesTimer: null,
  sweepsTimer: null,
  svcChatId: null,
  currentView: 'home',
  openLogJobId: null,
  annotatorScope: '',
};

// 外部快照记录：任务/模型由其他实例同步而来，其所属训练服务器未在本实例配置
function jobServerMissing(j) {
  return !!(j && j.serverId && state.serversLoaded && !(state.servers || []).some(function (s) { return s.id === j.serverId; }));
}
function modelServerMissing(m) {
  return !!(m && m.serverId && state.serversLoaded && !(state.servers || []).some(function (s) { return s.id === m.serverId; }));
}

var $ = function (id) { return document.getElementById(id); };
function ic(name, extra) {
  return '<svg class="ic' + (extra ? ' ' + extra : '') + '" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
}
function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function toast(msg, type) {
  var el = document.createElement('div');
  el.className = 'toast-item ' + (type || '');
  el.textContent = msg;
  $('toast').appendChild(el);
  setTimeout(function () { el.remove(); }, 3500);
}
var _modalLastFocus = null;
function closeModal(id) {
  var m = $(id);
  if (!m) return;
  m.classList.remove('open');
  if (_modalLastFocus && document.contains(_modalLastFocus)) {
    try { _modalLastFocus.focus(); } catch (e) {}
  }
  _modalLastFocus = null;
}
function openModal(id) {
  var m = $(id);
  if (!m) return;
  _modalLastFocus = document.activeElement;
  m.classList.add('open');
  setTimeout(function () {
    if (!m.classList.contains('open')) return;
    var f = Array.prototype.filter.call(
      m.querySelectorAll('input:not([type="hidden"]):not([disabled]),select:not([disabled]),textarea:not([disabled]),button:not([disabled])'),
      function (el) { return el.getClientRects().length > 0; })[0];
    if (f) { try { f.focus(); } catch (e) {} }
  }, 30);
}

async function api(path, method, body) {
  var opts = { method: method || 'GET', headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined) opts.body = JSON.stringify(body);
  var r = await fetch('/api/model-training' + path, opts);
  if (r.status === 401) {
    location.href = '/tools/login.html?next=' + encodeURIComponent(location.pathname);
    throw new Error('未授权：请先登录');
  }
  var data = null;
  try { data = await r.json(); } catch (e) { data = null; }
  if (!r.ok || (data && data.ok === false)) {
    throw new Error((data && data.error) || ('HTTP ' + r.status));
  }
  return data;
}

