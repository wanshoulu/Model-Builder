'use strict';
// ── 推理服务（vLLM / llama.cpp / 外部 OpenAI 兼容端点）──
function syncServicesPolling() {
  var need = state.currentView === 'models' && (state.services || []).some(function (s) { return s.status === 'starting'; });
  if (need && !state.servicesTimer) state.servicesTimer = setInterval(function () { loadServices(); }, 3000);
  if (!need && state.servicesTimer) { clearInterval(state.servicesTimer); state.servicesTimer = null; }
}
async function loadServices(showToast) {
  try {
    var data = await api('/services');
    state.services = data.services || [];
    renderServices();
    if (showToast) toast('推理服务列表已刷新');
  } catch (e) {
    if (showToast) toast('推理服务列表加载失败：' + e.message, 'err');
  } finally { syncServicesPolling(); }
}
function svcStatusInfo(s) {
  if (s.status === 'running') return { cls: 'ok', text: '运行中' };
  if (s.status === 'starting') return { cls: 'warn', text: '启动中' };
  if (s.status === 'failed') return { cls: 'bad', text: '失败' };
  return { cls: 'unknown', text: '已停止' };
}
function svcEngineLabel(s) {
  if (s.engine === 'vllm') return 'vLLM';
  if (s.engine === 'llamacpp') return 'llama.cpp';
  return '外部端点';
}
function svcEndpoint(s) {
  if (s.engine === 'external') return s.apiBase || '';
  var srv = (state.servers || []).find(function (x) { return x.id === s.serverId; });
  var host = srv && srv.local ? '127.0.0.1' : (srv && srv.host ? srv.host : '<服务器IP>');
  return 'http://' + host + ':' + s.port + '/v1';
}
function renderServices() {
  var wrap = $('svcList');
  if (!wrap) return;
  var list = state.services || [];
  if (!list.length) {
    wrap.innerHTML = '<div class="empty">' + ic('plug', 'e-icon') + '还没有推理服务<br>点击右上角「新建服务」，把已导出的模型托管为 OpenAI 兼容端点</div>';
    return;
  }
  wrap.innerHTML = list.map(function (s) {
    var st = svcStatusInfo(s);
    var meta = [
      '<span>' + ic('plug') + esc(svcEngineLabel(s)) + '</span>',
      '<span>' + ic('server') + esc(s.serverLabel || '—') + '</span>',
      s.engine !== 'external' ? '<span>' + ic('cloud') + esc(s.port) + '</span>' : '',
      s.lastCheckAt ? '<span>' + ic('clock') + '检查于 ' + esc(new Date(s.lastCheckAt).toLocaleTimeString()) + '</span>' : ''
    ].join('');
    var ops = '';
    if (s.status === 'running') {
      ops += '<button class="btn btn-primary btn-sm" onclick="openSvcChat(\'' + s.id + '\')">' + ic('message') + '对话</button>';
      ops += '<button class="btn btn-ghost btn-sm" onclick="stopSvc(\'' + s.id + '\')">' + ic('stop') + '停止</button>';
    } else if (s.status === 'starting') {
      ops += '<button class="btn btn-ghost btn-sm" onclick="refreshSvc(\'' + s.id + '\')">' + ic('refresh') + '刷新状态</button>';
      ops += '<button class="btn btn-ghost btn-sm" onclick="stopSvc(\'' + s.id + '\')">' + ic('stop') + '停止</button>';
    } else {
      ops += '<button class="btn btn-primary btn-sm" onclick="startSvc(\'' + s.id + '\')">' + ic('play') + '启动</button>';
    }
    if (s.engine !== 'external') ops += '<button class="btn btn-ghost btn-sm" onclick="openSvcLog(\'' + s.id + '\')">' + ic('terminal') + '日志</button>';
    if (s.hasApiKey) ops += '<button class="btn btn-ghost btn-sm" onclick="copySvcToken(\'' + s.id + '\')">' + ic('copy') + 'Token</button>';
    ops += '<button class="btn btn-ghost btn-sm" onclick="copySvcEndpoint(\'' + s.id + '\')">' + ic('copy') + '复制端点</button>';
    ops += '<button class="btn btn-danger btn-sm" onclick="deleteSvc(\'' + s.id + '\')">' + ic('trash') + '删除</button>';
    return '<div class="model-item">' +
      '<div class="s-icon">' + ic('plug') + '</div>' +
      '<div class="s-main">' +
        '<div class="s-title">' + esc(s.name || s.id) + ' <span class="s-status ' + st.cls + '">' + st.text + '</span>' +
          (s.engine === 'external' && s.hasApiKey ? '<span class="kind-tag">已配置 Key</span>' : '') + '</div>' +
        '<div class="s-meta">' + meta + '</div>' +
        '<div class="model-prov"><span>端点 <b>' + esc(svcEndpoint(s)) + '</b></span>' +
          (s.modelPath ? '<span>模型 <b>' + esc(s.modelPath) + '</b></span>' : '') +
          (s.port ? '<span>端口 <b>' + esc(s.port) + '</b></span>' : '') + '</div>' +
        (s.gpus && s.gpus.length ? '<div class="model-prov">' + s.gpus.map(function (g) {
          return '<span>GPU ' + esc(g.index) + ' <b>' + (g.utilizationPct != null ? esc(g.utilizationPct) + '%' : '—') + '</b></span>' +
            '<span>显存 <b>' + (g.memoryUsedMiB != null && g.memoryTotalMiB != null ? esc(Math.round(g.memoryUsedMiB / 102.4) / 10) + '/' + esc(Math.round(g.memoryTotalMiB / 102.4) / 10) + ' GiB' : '—') + '</b></span>' +
            (g.temperatureC != null ? '<span>温度 <b>' + esc(g.temperatureC) + '°C</b></span>' : '') +
            (g.powerW != null ? '<span>功耗 <b>' + esc(g.powerW) + 'W</b></span>' : '');
        }).join('') + '</div>' : '') +
        (s.error ? '<div class="note note-err model-error">' + esc(s.error) + '</div>' : '') +
      '</div>' +
      '<div class="s-ops">' + ops + '</div>' +
    '</div>';
  }).join('');
}
function openSvcModal(modelId) {
  var models = (state.models || []).filter(function (m) { return m.status === 'completed'; });
  $('svcModelSel').innerHTML = '<option value="">— 手动填写模型路径 —</option>' + models.map(function (m) {
    return '<option value="' + esc(m.id) + '">' + esc(m.name || m.id) + '（' + esc(m.baseModel || '') + '）</option>';
  }).join('');
  $('svcServerSel').innerHTML = (state.servers || []).map(function (s) {
    return '<option value="' + esc(s.id) + '">' + esc(s.name || s.host || s.id) + (s.local ? '（本机）' : '') + '</option>';
  }).join('') || '<option value="">— 请先在「训练服务器」添加服务器 —</option>';
  $('svcName').value = '';
  $('svcEngine').value = 'vllm';
  $('svcModelSel').value = modelId || '';
  $('svcModelPath').value = '';
  $('svcPort').value = 8000;
  $('svcGpuMem').value = 0.9;
  $('svcTP').value = 1;
  $('svcMaxLen').value = 0;
  $('svcTrust').checked = false;
  $('svcCtx').value = 0;
  $('svcGpuLayers').value = -1;
  $('svcExtraArgs').value = '';
  $('svcApiBase').value = '';
  $('svcApiKey').value = '';
  toggleSvcFields();
  openModal('svcModal');
}
function toggleSvcFields() {
  var eng = $('svcEngine').value;
  $('svcLocalFields').classList.toggle('hidden', eng === 'external');
  $('svcExtFields').classList.toggle('hidden', eng !== 'external');
  $('svcVllmFields').classList.toggle('hidden', eng !== 'vllm');
  $('svcLlamaFields').classList.toggle('hidden', eng !== 'llamacpp');
}
async function submitSvc() {
  var btn = $('btnSvcCreate');
  var eng = $('svcEngine').value;
  var payload = { engine: eng, name: $('svcName').value.trim() };
  if (eng === 'external') {
    payload.apiBase = $('svcApiBase').value.trim();
    payload.apiKey = $('svcApiKey').value;
  } else {
    var modelId = $('svcModelSel').value;
    payload.serverId = $('svcServerSel').value;
    payload.port = Number($('svcPort').value) || 8000;
    if (modelId) payload.modelId = modelId;
    else payload.modelPath = $('svcModelPath').value.trim();
    payload.extraArgs = $('svcExtraArgs').value.trim();
    if (eng === 'vllm') {
      payload.gpuMemoryUtilization = Number($('svcGpuMem').value) || 0.9;
      payload.tensorParallelSize = Number($('svcTP').value) || 1;
      payload.maxModelLen = Number($('svcMaxLen').value) || 0;
      payload.trustRemoteCode = !!$('svcTrust').checked;
    } else {
      payload.ctxSize = Number($('svcCtx').value) || 0;
      var gl = $('svcGpuLayers').value;
      payload.gpuLayers = gl === '' ? -1 : Number(gl);
    }
  }
  btn.disabled = true;
  try {
    var data = await api('/services', 'POST', payload);
    var s = data.service || {};
    toast('推理服务已创建：' + (s.name || ''));
    closeModal('svcModal');
    await loadServices();
  } catch (e) { toast(e.message, 'err'); }
  finally { btn.disabled = false; }
}
async function refreshSvc(id) {
  try { await api('/services/' + id + '/refresh', 'POST'); await loadServices(); }
  catch (e) { toast(e.message, 'err'); }
}
async function stopSvc(id) {
  if (!confirm('确认停止该推理服务？正在进行的推理请求会中断。')) return;
  try { await api('/services/' + id + '/stop', 'POST'); toast('已停止'); await loadServices(); }
  catch (e) { toast(e.message, 'err'); }
}
async function startSvc(id) {
  try { await api('/services/' + id + '/start', 'POST'); toast('正在启动服务…'); await loadServices(); }
  catch (e) { toast(e.message, 'err'); }
}
async function deleteSvc(id) {
  if (!confirm('确认删除该推理服务？运行中的服务会先被停止，远端日志一并清理。')) return;
  try {
    var data = await api('/services/' + id, 'DELETE');
    toast(data.warning ? ('已删除（注意：' + data.warning + '）') : '已删除');
    await loadServices();
  } catch (e) { toast(e.message, 'err'); }
}
var _svcLogTimer = null;
function openSvcLog(id) {
  var s = (state.services || []).find(function (x) { return x.id === id; });
  $('svcLogName').textContent = s ? s.name : '';
  var box = $('svcLogBox');
  box.textContent = '加载中…';
  openModal('svcLogModal');
  if (_svcLogTimer) { clearInterval(_svcLogTimer); _svcLogTimer = null; }
  stopSvcLogStream();
  var first = true;
  var load = function () {
    if (!$('svcLogModal').classList.contains('open')) { clearInterval(_svcLogTimer); _svcLogTimer = null; return; }
    api('/services/' + id + '/log?lines=300').then(function (data) {
      var atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
      box.textContent = data.note || data.log || '(空)';
      if (atBottom) box.scrollTop = box.scrollHeight;
    }).catch(function (e) {
      if (first) box.textContent = '加载失败：' + e.message;
    }).finally(function () { first = false; });
  };
  load();
  if (typeof EventSource !== 'undefined') {
    var es = new EventSource('/api/model-training/services/' + encodeURIComponent(id) + '/stream');
    _svcLogStream = es;
    es.addEventListener('service', function (ev) {
      if (!$('svcLogModal').classList.contains('open')) { stopSvcLogStream(); return; }
      var d = null;
      try { d = JSON.parse(ev.data); } catch (e) { return; }
      if (!d) return;
      var atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
      if (d.lastTail) box.textContent = d.lastTail;
      if (atBottom) box.scrollTop = box.scrollHeight;
      var idx = (state.services || []).findIndex(function (x) { return x.id === id; });
      if (idx >= 0) {
        var was = state.services[idx].status;
        state.services[idx] = Object.assign({}, state.services[idx], {
          status: d.status, health: d.health, error: d.error || null, gpus: d.gpus || state.services[idx].gpus,
        });
        if (was !== d.status) { renderServices(); syncServicesPolling(); }
      }
      if (d.status === 'stopped' || d.status === 'failed') stopSvcLogStream();
    });
    es.onerror = function () {
      // SSE 不可用（鉴权拒绝 / 代理不支持 / 服务端断开）时自动降级为轮询刷新
      stopSvcLogStream();
      if (!_svcLogTimer) _svcLogTimer = setInterval(load, 5000);
    };
  } else {
    _svcLogTimer = setInterval(load, 5000);
  }
}
function openSvcChat(id) {
  state.svcChatId = id;
  var s = (state.services || []).find(function (x) { return x.id === id; });
  $('svcChatName').textContent = s ? (s.name + ' · ' + svcEndpoint(s)) : '';
  $('svcChatPrompt').value = '';
  $('svcChatOut').classList.add('hidden');
  openModal('svcChatModal');
}
async function sendSvcChat() {
  var id = state.svcChatId;
  var prompt = $('svcChatPrompt').value.trim();
  if (!id || !prompt) { toast('请输入问题'); return; }
  var btn = $('btnSvcChat');
  btn.disabled = true;
  btn.textContent = '生成中…';
  var box = $('svcChatOut');
  box.classList.remove('hidden');
  box.textContent = ' 推理中…';
  try {
    var data = await api('/services/' + id + '/chat', 'POST', { prompt: prompt });
    box.textContent = data.output || '(空输出)';
  } catch (e) { box.textContent = ' ' + e.message; }
  finally {
    btn.disabled = false;
    btn.innerHTML = ic('message') + '发送';
  }
}
function copySvcEndpoint(id) {
  var s = (state.services || []).find(function (x) { return x.id === id; });
  if (!s) return;
  var url = svcEndpoint(s);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(function () { toast('已复制：' + url); }).catch(function () { toast(url); });
  } else { toast(url); }
}
async function copySvcToken(id) {
  try {
    var data = await api('/services/' + encodeURIComponent(id) + '/token');
    var token = data.apiKey || '';
    if (!token) { toast('该服务未配置令牌'); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(token).then(function () { toast('已复制访问令牌（Authorization: Bearer <token>）'); }).catch(function () { toast(token); });
    } else { toast(token); }
  } catch (e) { toast('读取令牌失败：' + e.message, 'err'); }
}

