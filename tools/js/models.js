'use strict';
// ── 测试对话 ──
var chatJobId = null;
var chatModelId = null;
function openChat(id) {
  chatJobId = id;
  chatModelId = null;
  var j = state.jobs.find(function (x) { return x.id === id; });
  $('chatJobName').textContent = j ? j.name : '';
  $('chatPrompt').value = '';
  $('chatOutput').classList.add('hidden');
  openModal('chatModal');
}
async function sendChat() {
  var prompt = $('chatPrompt').value.trim();
  if (!prompt) { toast('请输入测试问题', 'err'); return; }
  var btn = $('btnChat');
  btn.disabled = true;
  btn.textContent = '远端推理中…（首次加载模型可能需要几分钟）';
  var box = $('chatOutput');
  box.classList.remove('hidden');
  box.textContent = ' 远端正在加载模型并生成回答…';
  try {
    var data = chatModelId
      ? await api('/models/' + chatModelId + '/chat', 'POST', { prompt: prompt })
      : await api('/jobs/' + chatJobId + '/chat', 'POST', { prompt: prompt });
    box.textContent = data.output || '(空输出)';
  } catch (e) {
    box.textContent = ' ' + e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = '发送（远端加载模型，首次约需 1~5 分钟）';
  }
}

// ── 模型资产（导出产物闭环）──
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}
function syncModelsPolling() {
  var need = state.currentView === 'models' && (state.models || []).some(function (m) {
    return m.status === 'exporting' || (m.gguf && m.gguf.status === 'exporting');
  });
  if (need && !state.modelsTimer) state.modelsTimer = setInterval(function () { loadModels(); }, 5000);
  if (!need && state.modelsTimer) { clearInterval(state.modelsTimer); state.modelsTimer = null; }
}
// ── 超参扫描（Sweep）──
function sweepParamText(params) {
  return Object.keys(params || {}).map(function (k) { return k + '=' + params[k]; }).join(' · ');
}
async function loadSweeps(showToast) {
  try {
    var data = await api('/sweeps');
    state.sweeps = data.sweeps || [];
    renderSweeps();
    if (showToast) toast('扫参列表已刷新');
  } catch (e) {
    if (showToast) toast('扫参列表加载失败：' + e.message, 'err');
  } finally { syncSweepsPolling(); }
}
function syncSweepsPolling() {
  var need = (state.sweeps || []).some(function (s) {
    return s.status === 'running' || s.status === 'queued' ||
      (s.runs || []).some(function (r) { return r.status === 'pending' || r.status === 'running'; });
  });
  if (need && !state.sweepsTimer) {
    state.sweepsTimer = setInterval(function () { loadSweeps(); }, 5000);
  } else if (!need && state.sweepsTimer) {
    clearInterval(state.sweepsTimer); state.sweepsTimer = null;
  }
}
function renderSweeps() {
  var wrap = $('sweepList');
  if (!wrap) return;
  var list = state.sweeps || [];
  if (!list.length) {
    wrap.innerHTML = '<div class="empty">' + ic('package', 'e-icon') + '还没有超参扫描<br>点右上角「新建扫描」定义参数空间，平台会依次提交训练任务</div>';
    return;
  }
  var stMap = { queued: ['warn', '排队中'], running: ['warn', '运行中'], paused: ['unknown', '已暂停'], completed: ['ok', '已完成'], cancelled: ['unknown', '已取消'] };
  var rStatus = { pending: ['unknown', '待运行'], running: ['warn', '运行中'], completed: ['ok', '完成'], failed: ['bad', '失败'], stopped: ['unknown', '已停止'], cancelled: ['unknown', '已取消'] };
  wrap.innerHTML = list.map(function (s) {
    var p = s.progress || {};
    var st = stMap[s.status] || ['unknown', s.status || '未知'];
    var base = s.base || {};
    var server = (state.servers || []).find(function (x) { return x.id === s.serverId; });
    var ds = (state.datasets || []).find(function (x) { return x.id === s.datasetId; });
    var active = s.status === 'running' || s.status === 'queued';
    var paused = s.status === 'paused';
    var canLaunch = active && (p.pending || 0) > 0 && !(p.running || 0);
    var best = s.bestRun || null;
    var ops = '';
    if (canLaunch) ops += '<button class="btn btn-ghost btn-sm" onclick="launchSweep(\'' + s.id + '\')">' + ic('play') + '开始下一次</button>';
    if (active) ops += '<button class="btn btn-ghost btn-sm" onclick="pauseSweep(\'' + s.id + '\')">' + ic('pause') + '暂停</button>';
    if (paused) ops += '<button class="btn btn-primary btn-sm" onclick="resumeSweep(\'' + s.id + '\')">' + ic('play') + '继续</button>';
    if (active) ops += '<button class="btn btn-danger btn-sm" onclick="cancelSweep(\'' + s.id + '\')">取消</button>';
    else ops += '<button class="btn btn-danger btn-sm" onclick="deleteSweep(\'' + s.id + '\')">删除</button>';
    var runsHtml = (s.runs || []).map(function (r) {
      var rt = rStatus[r.status] || ['unknown', r.status || '未知'];
      var isBest = !!(best && best.index === r.index);
      return '<div class="sweep-run">' +
        '<span class="sweep-run-no">#' + (r.index + 1) + '</span>' +
        '<span class="sweep-run-params">' + esc(sweepParamText(r.params)) + '</span>' +
        '<span class="s-status ' + rt[0] + '">' + rt[1] + '</span>' +
        (isBest ? '<span class="kind-tag">最优</span>' : '') +
        (r.jobId ? '<button class="btn btn-ghost btn-sm" onclick="openSweepJob(\'' + r.jobId + '\')">查看任务</button>' : '') +
        (r.error ? '<span class="sweep-run-err" title="' + esc(r.error) + '">' + esc(r.error.length > 40 ? r.error.slice(0, 40) + '…' : r.error) + '</span>' : '') +
        '</div>';
    }).join('');
    return '<div class="model-item sweep-item">' +
      '<div class="s-icon">' + ic('settings') + '</div>' +
      '<div class="s-main">' +
        '<div class="s-title">' + esc(s.name || s.id) + ' <span class="s-status ' + st[0] + '">' + st[1] + '</span>' +
          '<span class="kind-tag">' + (s.method === 'random' ? 'random · seed ' + esc(s.seed) : 'grid') + '</span>' +
          (s.stoppedEarly ? '<span class="kind-tag">早停</span>' : '') +
          (s.earlyStop ? '<span class="kind-tag">' + esc(s.earlyStop.metric) + ' · 耐心 ' + esc(s.earlyStop.patience) + '</span>' : '') + '</div>' +
        '<div class="s-meta">' +
          '<span>' + ic('server') + esc((server && server.name) || s.serverId) + '</span>' +
          '<span>' + ic('package') + esc((ds && ds.name) || s.datasetId) + '</span>' +
          '<span>' + ic('cpu') + esc(base.modelName || '—') + '</span>' +
          '<span>' + ic('settings') + esc((base.stage || 'sft') + ' · ' + (base.finetuningType || 'lora')) + '</span>' +
          '<span>' + ic('clock') + esc(s.createdAt ? new Date(s.createdAt).toLocaleString() : '—') + '</span>' +
        '</div>' +
        '<div class="model-prov">' +
          '<span>进度 <b>' + (p.done || 0) + ' / ' + (p.total || 0) + '</b></span>' +
          '<span>运行中 <b>' + (p.running || 0) + '</b></span>' +
          (best ? '<span>最优 <b>#' + (best.index + 1) + ' ' + esc(best.metric) + '=' + esc(Number(best.value).toFixed(4)) + '</b></span>' : '') +
          (s.currentJobId ? '<span>当前任务 <b>' + esc(s.currentJobId) + '</b></span>' : '') +
        '</div>' +
        '<div class="sweep-runs">' + runsHtml + '</div>' +
      '</div>' +
      '<div class="s-ops">' + ops + '</div>' +
    '</div>';
  }).join('');
}
function openSweepModal() {
  var servers = state.servers || [];
  var datasets = state.datasets || [];
  if (!servers.length || !datasets.length) {
    toast('请先在「训练服务器」和「数据集」里创建至少各一项，再新建扫描', 'err');
    return;
  }
  $('sweepServer').innerHTML = servers.map(function (s) {
    return '<option value="' + esc(s.id) + '">' + esc(s.name || s.id) + '</option>';
  }).join('');
  $('sweepDataset').innerHTML = datasets.map(function (d) {
    return '<option value="' + esc(d.id) + '">' + esc(d.name || d.id) + ' · ' + esc(d.kind || '') + '</option>';
  }).join('');
  $('sweepName').value = '';
  $('sweepModel').value = '';
  $('sweepSpace').value = '';
  $('sweepMaxRuns').value = 8;
  $('sweepSeed').value = 42;
  if ($('sweepEarly')) $('sweepEarly').checked = false;
  if ($('sweepEarlyMetric')) $('sweepEarlyMetric').value = 'accuracy';
  if ($('sweepEarlyDir')) $('sweepEarlyDir').value = 'higher';
  if ($('sweepEarlyPatience')) $('sweepEarlyPatience').value = 2;
  if ($('sweepEarlyDelta')) $('sweepEarlyDelta').value = 0;
  openModal('sweepModal');
}
async function submitSweep() {
  var spaceText = $('sweepSpace').value.trim();
  if (!spaceText) { toast('请填写参数空间，例如 learningRate=1e-4,3e-4', 'err'); return; }
  var p = {
    name: $('sweepName').value.trim(),
    serverId: $('sweepServer').value,
    datasetId: $('sweepDataset').value,
    modelName: $('sweepModel').value.trim(),
    template: $('sweepTemplate').value.trim(),
    stage: $('sweepStage').value,
    finetuningType: $('sweepFt').value,
    method: $('sweepMethod').value,
    maxRuns: Number($('sweepMaxRuns').value) || 8,
    seed: Number($('sweepSeed').value) || 42,
    space: spaceText,
  };
  if ($('sweepEarly') && $('sweepEarly').checked) {
    p.earlyStop = {
      metric: $('sweepEarlyMetric').value,
      direction: $('sweepEarlyDir').value,
      patience: Number($('sweepEarlyPatience').value) || 2,
      minDelta: Number($('sweepEarlyDelta').value) || 0,
    };
  }
  var btn = $('btnSweepSubmit');
  if (btn) btn.disabled = true;
  try {
    var data = await api('/sweeps', 'POST', p);
    toast('扫描已创建：' + ((data.sweep && data.sweep.name) || ''));
    closeModal('sweepModal');
    await loadSweeps();
  } catch (e) {
    toast(e.message, 'err');
  } finally { if (btn) btn.disabled = false; }
}
async function cancelSweep(id) {
  if (!confirm('取消该扫描？会同时停止当前正在运行的子任务，剩余参数组合不再执行。')) return;
  try { await api('/sweeps/' + id + '/cancel', 'POST'); toast('扫描已取消'); await loadSweeps(); }
  catch (e) { toast(e.message, 'err'); }
}
async function pauseSweep(id) {
  try { await api('/sweeps/' + id + '/pause', 'POST'); toast('扫描已暂停，当前运行中的子任务会继续完成，剩余参数组合不再自动启动'); await loadSweeps(); }
  catch (e) { toast(e.message, 'err'); }
}
async function resumeSweep(id) {
  try { await api('/sweeps/' + id + '/resume', 'POST'); toast('扫描已继续'); await loadSweeps(); }
  catch (e) { toast(e.message, 'err'); }
}
async function launchSweep(id) {
  try { await api('/sweeps/' + id + '/launch', 'POST'); await loadSweeps(); }
  catch (e) { toast(e.message, 'err'); }
}
async function deleteSweep(id) {
  if (!confirm('删除该扫描记录？不会删除已创建的训练任务。')) return;
  try { await api('/sweeps/' + id + '/delete', 'POST'); toast('已删除'); await loadSweeps(); }
  catch (e) { toast(e.message, 'err'); }
}
function openSweepJob(jobId) {
  if (!jobId) return;
  switchView('home');
  Promise.resolve().then(function () { return loadJobs(); }).then(function () {
    if (state.openLogJobId !== jobId) { try { toggleDetail(jobId); } catch (e) {} }
    setTimeout(function () {
      var el = $('detail-' + jobId);
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
    }, 80);
  }).catch(function () {});
}

async function loadModels(showToast) {
  try {
    var data = await api('/models');
    state.models = data.models || [];
    renderModels();
    if (showToast) toast('模型列表已刷新');
  } catch (e) {
    if (showToast) toast('模型列表加载失败：' + e.message, 'err');
  } finally { syncModelsPolling(); }
}
function renderModels() {
  var wrap = $('modelList');
  if (!wrap) return;
  var list = state.models || [];
  if (!list.length) {
    wrap.innerHTML = '<div class="empty">' + ic('package', 'e-icon') + '还没有导出模型<br>在「任务首页」对已完成任务点「导出模型」即可登记</div>';
    return;
  }
  wrap.innerHTML = list.map(function (m) {
    var st = m.status === 'completed' ? 'ok' : m.status === 'failed' ? 'bad' : 'warn';
    var stText = m.status === 'completed' ? '已导出' : m.status === 'failed' ? '导出失败' : '导出中';
    var prov = m.provenance || {};
    var ev = prov.evaluation;
    var msrvMissing = modelServerMissing(m);
    var gguf = m.gguf || null;
    var meta = [
      '<span>' + ic('cpu') + esc(m.baseModel || '—') + '</span>',
      '<span>' + ic('server') + esc(m.serverLabel || '—') + '</span>',
      '<span>' + ic('settings') + esc((m.stage || 'sft') + ' · ' + (m.finetuningType || 'lora')) + '</span>',
      '<span>' + ic('package') + esc(m.datasetName || '—') + '</span>',
      '<span title="' + esc(m.quantization && m.quantization.dataset ? ('校准数据集：' + m.quantization.dataset + ' · 样本数 ' + m.quantization.nsamples) : '') + '">' + ic('settings') + esc(m.exportFormat === 'quantized-4' || m.exportFormat === 'quantized-8' ? ('量化导出 · ' + m.exportFormat.replace('quantized-', '') + '-bit') : '合并导出') + '</span>',
      '<span>' + ic('clock') + esc(m.createdAt ? new Date(m.createdAt).toLocaleString() : '—') + '</span>',
      m.fileCount ? '<span>' + ic('folder') + esc(m.fileCount + ' 个文件 · ' + fmtBytes(m.sizeBytes)) + '</span>' : '',
      gguf ? '<span title="' + esc(gguf.status === 'failed' ? (gguf.error || 'GGUF 转换失败') : ('GGUF 文件：' + (gguf.file || ''))) + '">' + ic('settings') + esc('GGUF ' + (gguf.label || gguf.type || '') + ' · ' +
        (gguf.status === 'completed' ? ('已完成 ' + fmtBytes(gguf.sizeBytes || 0)) : gguf.status === 'failed' ? '转换失败' : '转换中…')) + '</span>' : ''
    ].join('');
    var ops = '';
    if (msrvMissing) {
      ops += '<span class="kind-tag" title="该模型由其他实例同步而来，所属训练服务器未在本实例配置，无法在本实例对话/部署/下载">外部快照</span>';
    } else if (m.status === 'completed') {
      ops += '<button class="btn btn-primary btn-sm" onclick="openModelChat(\'' + m.id + '\')">' + ic('message') + '测试对话</button>';
      ops += '<button class="btn btn-ghost btn-sm" onclick="openSvcModal(\'' + m.id + '\')">' + ic('play') + '部署服务</button>';
      ops += '<button class="btn btn-ghost btn-sm" onclick="openModelFiles(\'' + m.id + '\')">' + ic('file') + '文件清单</button>';
      ops += '<button class="btn btn-ghost btn-sm" onclick="openGgufModal(\'' + m.id + '\')">' + ic('settings') + (gguf ? '重新转换 GGUF' : '转换 GGUF') + '</button>';
      if (gguf) ops += '<button class="btn btn-ghost btn-sm" onclick="openGgufLog(\'' + m.id + '\')">' + ic('terminal') + 'GGUF 日志</button>';
      ops += '<a class="btn btn-ghost btn-sm" href="/api/model-training/models/' + encodeURIComponent(m.id) + '/download" download>' + ic('download') + '下载</a>';
    } else if (m.status === 'exporting') {
      ops += '<button class="btn btn-ghost btn-sm" onclick="refreshModelOne(\'' + m.id + '\')">' + ic('refresh') + '刷新状态</button>';
    } else if (m.status === 'failed') {
      ops += '<button class="btn btn-primary btn-sm" onclick="retryExportModel(\'' + m.jobId + '\')">' + ic('repeat') + '重试导出</button>';
    }
    if (!msrvMissing) ops += '<button class="btn btn-ghost btn-sm" onclick="openModelLog(\'' + m.id + '\')">' + ic('terminal') + '导出日志</button>';
    ops += '<button class="btn btn-danger btn-sm" onclick="deleteModelOne(\'' + m.id + '\')">' + ic('trash') + '删除</button>';
    return '<div class="model-item">' +
      '<div class="s-icon">' + ic('package') + '</div>' +
      '<div class="s-main">' +
        '<div class="s-title">' + esc(m.name || m.id) + ' <span class="s-status ' + st + '">' + stText + '</span>' +
          (m.status === 'failed' && m.error ? '<span class="kind-tag" style="background:var(--red-soft);color:var(--red)" title="' + esc(m.error) + '">' + esc(m.error.length > 40 ? m.error.slice(0, 40) + '…' : m.error) + '</span>' : '') + '</div>' +
        '<div class="s-meta">' + meta + '</div>' +
        '<div class="model-prov">' +
          '<span>种子 <b>' + esc(prov.seed == null ? '—' : prov.seed) + '</b></span>' +
          '<span>LoRA rank <b>' + esc(prov.loraRank == null ? '—' : prov.loraRank) + '</b></span>' +
          '<span>学习率 <b>' + esc(prov.learningRate == null ? '—' : prov.learningRate) + '</b></span>' +
          '<span>轮数 <b>' + esc(prov.epochs == null ? '—' : prov.epochs) + '</b></span>' +
          (ev ? '<span>评估 <b>' + esc(ev.engine || '—') + '</b>' + (ev.metrics && ev.metrics.accuracy != null ? ' · accuracy ' + esc(Number(ev.metrics.accuracy).toFixed(3)) : '') + '</span>' : '<span>评估 <b>未评估</b></span>') +
        '</div>' +
        (m.status === 'failed' && m.error ? '<div class="note note-err model-error">' + esc(m.error) + '</div>' : '') +
        (gguf && gguf.status === 'failed' && gguf.error ? '<div class="note note-err model-error">GGUF：' + esc(gguf.error) + '</div>' : '') +
      '</div>' +
      '<div class="s-ops">' + ops + '</div>' +
    '</div>';
  }).join('');
}
var _exportJobId = '';
var _ggufModelId = '';
function openGgufModal(id) {
  var m = (state.models || []).find(function (x) { return x.id === id; });
  _ggufModelId = id;
  $('ggufModelName').textContent = m ? (m.name || m.id) : '';
  $('ggufType').value = 'f16';
  $('ggufLlamaDir').value = '';
  openModal('ggufModal');
}
async function ggufConvertConfirm() {
  var body = { ggufType: $('ggufType').value, llamaDir: $('ggufLlamaDir').value.trim() };
  try {
    var data = await api('/models/' + _ggufModelId + '/gguf', 'POST', body);
    closeModal('ggufModal');
    toast('已开始 GGUF 转换：' + ((data.model && data.model.gguf && data.model.gguf.label) || body.ggufType));
    await loadModels();
  } catch (e) { toast(e.message, 'err'); }
}
function openGgufLog(id) {
  var m = (state.models || []).find(function (x) { return x.id === id; });
  $('modelLogName').textContent = m ? ((m.name || '') + ' · GGUF') : '';
  var box = $('modelLogBox');
  box.textContent = '加载中…';
  openModal('modelLogModal');
  api('/models/' + id + '/gguf-log?lines=300').then(function (data) {
    box.textContent = data.log || '(空)';
  }).catch(function (e) { box.textContent = '加载失败：' + e.message; });
}
function exportModel(jobId) {
  _exportJobId = jobId;
  $('expQuant').value = '0';
  $('expDataset').value = 'data/c4_demo.jsonl';
  $('expNsamples').value = '128';
  $('expMaxlen').value = '1024';
  toggleExpQuant();
  openModal('exportModal');
}
function toggleExpQuant() {
  var q = $('expQuant').value !== '0';
  $('expQuantFields').classList.toggle('hidden', !q);
}
async function exportModelConfirm() {
  var body = { quantizationBit: parseInt($('expQuant').value, 10) || 0 };
  if (body.quantizationBit) {
    body.quantizationDataset = $('expDataset').value.trim();
    body.quantizationNsamples = parseInt($('expNsamples').value, 10) || 128;
    body.quantizationMaxlen = parseInt($('expMaxlen').value, 10) || 1024;
  }
  try {
    var data = await api('/jobs/' + _exportJobId + '/export-run', 'POST', body);
    closeModal('exportModal');
    toast('已开始导出：' + ((data.model && data.model.exportDir) || ''));
    await loadModels();
  } catch (e) { toast(e.message, 'err'); }
}
function retryExportModel(jobId) { exportModel(jobId); }
async function refreshModelOne(id) {
  try { await api('/models/' + id + '/refresh', 'POST'); await loadModels(); }
  catch (e) { toast(e.message, 'err'); }
}
async function deleteModelOne(id) {
  if (!confirm('确认删除该模型记录与远端导出目录？此操作不可恢复。')) return;
  try {
    var data = await api('/models/' + id, 'DELETE');
    toast(data.warning ? ('已删除（注意：' + data.warning + '）') : '已删除');
    await loadModels();
  } catch (e) { toast(e.message, 'err'); }
}
function openModelLog(id) {
  var m = (state.models || []).find(function (x) { return x.id === id; });
  $('modelLogName').textContent = m ? m.name : '';
  var box = $('modelLogBox');
  box.textContent = '加载中…';
  openModal('modelLogModal');
  api('/models/' + id + '/log?lines=300').then(function (data) {
    box.textContent = data.log || '(空)';
  }).catch(function (e) { box.textContent = '加载失败：' + e.message; });
}
async function openModelFiles(id) {
  var m = (state.models || []).find(function (x) { return x.id === id; });
  $('modelFilesName').textContent = m ? m.name : '';
  var body = $('modelFilesBody');
  body.innerHTML = '<div class="empty">加载中…</div>';
  openModal('modelFilesModal');
  try {
    var data = await api('/models/' + id + '/files', 'POST');
    var files = data.files || [];
    if (!files.length) { body.innerHTML = '<div class="empty">目录为空</div>'; return; }
    body.innerHTML = '<table class="dsp-table"><thead><tr><th>文件</th><th style="text-align:right;width:100px">大小</th></tr></thead><tbody>' +
      files.map(function (f) {
        return '<tr><td style="word-break:break-all">' + esc(f.name) + '</td><td style="text-align:right">' + esc(fmtBytes(f.size)) + '</td></tr>';
      }).join('') +
      '</tbody></table><div style="margin-top:8px;font-size:11.5px;color:var(--text3)">共 ' + files.length + ' 个文件 · ' + esc(fmtBytes(data.totalSize || 0)) + '</div>';
  } catch (e) {
    body.innerHTML = '<div class="note note-err">' + esc(e.message) + '</div>';
  }
}
function openModelChat(id) {
  chatModelId = id;
  chatJobId = null;
  var m = (state.models || []).find(function (x) { return x.id === id; });
  $('chatJobName').textContent = m ? m.name : '';
  $('chatPrompt').value = '';
  $('chatOutput').classList.add('hidden');
  openModal('chatModal');
}
