'use strict';
// ── 视图切换（首页仪表盘 / 服务器 / 数据集 / 模型 / 实验报告）──
var VIEWS = ['home', 'server', 'dataset', 'models', 'report'];
var VIEW_TITLES = { home: '任务首页', server: '训练服务器', dataset: '数据集', models: '模型', report: '实验报告' };
function switchView(view) {
  state.currentView = view;
  VIEWS.forEach(function (v) {
    var el = $('view-' + v);
    if (el) el.classList.toggle('hidden', v !== view);
  });
  var viewTitle = $('topViewTitle');
  if (viewTitle && VIEW_TITLES[view]) {
    viewTitle.textContent = VIEW_TITLES[view];
    document.title = VIEW_TITLES[view] + ' · 模型训练工作台';
  }
  document.querySelectorAll('.view-tab').forEach(function (tab) {
    var on = tab.dataset.view === view;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
    tab.setAttribute('tabindex', on ? '0' : '-1');
  });
  // 首页有运行任务时自动刷新
  if (view === 'home') startJobsAutoRefresh(); else stopJobsAutoRefresh();
  if (view === 'models') {
    loadModels().catch(function (e) { toast('模型列表加载失败：' + e.message, 'err'); });
    loadServices().catch(function (e) { toast('推理服务列表加载失败：' + e.message, 'err'); });
    loadSweeps().catch(function (e) { toast('扫参列表加载失败：' + e.message, 'err'); });
  } else { syncModelsPolling(); syncServicesPolling(); syncSweepsPolling(); }
  if (view === 'report') loadReportData().catch(function (e) { toast('实验报告数据加载失败：' + e.message, 'err'); });
  window.scrollTo({ top: 0 });
}
var _viewTabs = Array.prototype.slice.call(document.querySelectorAll('.view-tab'));
_viewTabs.forEach(function (tab, i) {
  tab.addEventListener('click', function () { switchView(tab.dataset.view); });
  tab.addEventListener('keydown', function (e) {
    var d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    var next = _viewTabs[(i + d + _viewTabs.length) % _viewTabs.length];
    next.focus();
    switchView(next.dataset.view);
  });
});
// 兼容旧调用（克隆/提示里可能还引用 gotoStep）
function gotoStep(step) { switchView(step === 'jobs' ? 'home' : step); }

// ── 首页统计 ──
function renderHeroStats() {
  var jobs = state.jobs || [];
  var cnt = function (s) { return jobs.filter(function (j) { return j.status === s; }).length; };
  $('statTotal').textContent = jobs.length;
  $('statRunning').textContent = cnt('running');
  $('statDone').textContent = cnt('completed');
  $('statFail').textContent = cnt('failed');
  var srv = state.servers.find(function (s) { return s.id === state.selectedServerId; }) || state.servers[0];
  if (srv) {
    $('statServerName').textContent = srv.name || srv.host;
    $('statServerGpu').textContent = (srv.gpus && srv.gpus.length) ? srv.gpus[0].split(',')[0] : 'GPU';
  } else {
    $('statServerName').textContent = '未添加服务器';
    $('statServerGpu').textContent = '';
  }
}

// ── 新建训练向导 ──
function openTrainWizard() {
  // 前置检查：服务器/数据集
  if (!state.servers.length) { toast('请先添加训练服务器', 'err'); switchView('server'); return; }
  if (!state.selectedServerId && state.servers.length) {
    state.selectedServerId = state.servers[0].id;
    renderServers();
  }
  if (!state.datasets.length) { toast('请先创建数据集', 'err'); switchView('dataset'); return; }
  // 弹窗内回显当前选择
  var srv = state.servers.find(function (s) { return s.id === state.selectedServerId; });
  $('wizardServerName').textContent = srv ? (srv.name || srv.host) : '-';
  var ds = state.datasets.find(function (d) { return d.id === $('cfgDataset').value; }) || state.datasets[0];
  if (ds && !$('cfgDataset').value) { $('cfgDataset').value = ds.id; onDatasetChange(); }
  $('wizardDatasetName').textContent = ds ? ds.name + '（' + (ds.count || 0) + ' 条）' : '-';
  updateChecks();
  openModal('trainWizard');
}
function closeWizard() { closeModal('trainWizard'); }

