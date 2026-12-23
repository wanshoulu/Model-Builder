'use strict';
// ── 初始化 ──
async function loadMe() {
  try {
    var me = await api('/me');
    state.authRole = me.role || 'admin';
    state.authActor = me.actor || '';
    document.body.classList.add('role-' + (state.authRole === 'member' || state.authRole === 'viewer' || state.authRole === 'admin' ? state.authRole : 'member'));
    state.annotatorScope = me.annotator || '';
    if (me.twoFactor !== null && me.twoFactor !== undefined) {
      var b2 = $('btn2fa');
      if (b2) b2.style.display = '';
    }
    if (state.annotatorScope) {
      document.body.classList.add('annotator-scope');
      ['reviewAnnotator', 'prefAnnotator'].forEach(function (id) {
        var el = $(id);
        if (el) { el.value = state.annotatorScope; el.disabled = true; }
      });
    }
  } catch (e) { /* 忽略：老版本或公开页 */ }
}
(async function init() {
  if (window.MBI18n) {
    var curLang = MBI18n.init();
    var langSel = $('langSelect');
    if (langSel) langSel.value = curLang;
  }
  labelizeFields();
  await loadMe();
  // 支持 ?view=report 直达实验报告页签，便于分享 / 预览
  var initView = new URLSearchParams(location.search).get('view');
  switchView(VIEWS.indexOf(initView) >= 0 ? initView : (state.annotatorScope ? 'dataset' : 'home'));   // 首页 = 任务仪表盘（有任务看任务，没任务有空状态引导）
  try {
    if (state.annotatorScope) {
      await loadDatasets();
    } else {
      await Promise.all([loadServers(), loadDatasets(), loadJobs(), loadModels(), loadSweeps()]);
    }
  } catch (e) {
    toast('初始化失败：' + e.message, 'err');
  }
  // 默认选中第一个服务器，方便向导直接提交
  if (!state.annotatorScope && state.servers.length && !state.selectedServerId) {
    state.selectedServerId = state.servers[0].id;
    renderServers();
  }
  if (!state.annotatorScope) renderHeroStats();
})();
