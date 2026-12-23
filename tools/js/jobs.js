'use strict';
// ── 任务 ──
async function loadJobs(showToast) {
  try {
    var data = await api('/jobs');
    state.jobs = data.jobs || [];
    renderJobs();
    renderHeroStats();
    if (showToast) toast('已刷新');
  } catch (e) { toast(e.message, 'err'); }
}
function statusText(s) {
  return { queued: '排队中', running: ' 训练中', completed: ' 已完成', failed: ' 失败', stopped: ' 已停止', pending: '等待中' }[s] || s;
}
function filterJobs() {
  var q = ($('jobSearch').value || '').toLowerCase();
  var st = $('jobStatusFilter').value;
  return state.jobs.filter(function (j) {
    if (st && j.status !== st) return false;
    if (q && !((j.name || '') + ' ' + (j.serverLabel || '') + ' ' + ((j.config || {}).modelName || '')).toLowerCase().includes(q)) return false;
    return true;
  });
}
function renderJobs() {
  var wrap = $('jobList');
  var jobs;
  try { jobs = filterJobs(); }
  catch (e) { wrap.innerHTML = '<div class="note note-err">任务列表渲染失败：' + esc(e.message) + '（请 Ctrl+F5 刷新；若持续出现请把此信息反馈给开发者）</div>'; return; }
  if (!jobs.length) {
    wrap.innerHTML = '<div class="empty">' + ic('inbox', 'e-icon') + (state.jobs.length ? '没有匹配筛选条件的任务' : '还没有训练任务<br>去"训练配置"步骤提交第一个任务') + '</div>';
    return;
  }
  var html = '';
  try {
  wrap.innerHTML = jobs.map(function (j) {
    var prog = j.progress ? (j.progress.percent || 0) : 0;
    var open = state.openLogJobId === j.id;
    var canResume = (j.status === 'stopped' || j.status === 'failed') && (j.checkpoints || []).length;
    var srvMissing = jobServerMissing(j);
    var html = '<div class="job-item">' +
      '<div class="job-head">' +
        '<span class="job-name" title="双击重命名" ondblclick="renameJob(\'' + j.id + '\')">' + esc(j.name) + '</span>' +
        '<span class="job-status ' + j.status + '">' + statusText(j.status) + '</span>' +
        (j.clonedFrom ? '<span class="job-status stopped" title="克隆自 ' + esc(j.clonedFrom) + '">克隆</span>' : '') +
        (j.resumedFrom ? '<span class="job-status stopped" title="从 ' + esc(j.resumedFrom) + ' 续训">续训</span>' : '') +
        (j.retryOf ? '<span class="job-status stopped" title="重试自 ' + esc(j.retryOf) + '（第 ' + (j.retries || 1) + ' 次）">重试 #' + (j.retries || 1) + '</span>' : '') +
        (Number(j.priority) ? '<span class="job-status stopped" title="队列优先级（越大越先启动）">P' + j.priority + '</span>' : '') +
        (j.timedOut ? '<span class="job-status failed" title="超过运行时限自动终止">超时</span>' : '') +
        (srvMissing ? '<span class="job-status stopped" title="该任务由其他实例同步而来，所属训练服务器未在本实例配置">外部快照</span>' : '') +
        (j.unreachable ? '<span class="job-status stopped" title="服务器暂时不可达，显示的是缓存状态">服务器不可达</span>' : '') +
        '<div class="job-ops">' +
          '<button class="btn btn-ghost btn-sm" onclick="toggleDetail(\'' + j.id + '\')">' + (open ? '收起详情' : '详情') + '</button>' +
          ((j.status === 'running' || j.status === 'queued') && !srvMissing ? '<button class="btn btn-danger btn-sm" onclick="stopJob(\'' + j.id + '\')">' + (j.status === 'queued' ? '取消排队' : '停止') + '</button>' : '') +
          (canResume && !srvMissing ? '<button class="btn btn-primary btn-sm" title="从最新 checkpoint 恢复训练" onclick="resumeJob(\'' + j.id + '\')">' + ic('repeat') + '续训</button>' : '') +
          (j.status === 'completed' && !srvMissing ? '<button class="btn btn-primary btn-sm" onclick="openChat(\'' + j.id + '\')">' + ic('message') + '测试对话</button>' : '') +
      (j.status === 'completed' && j.trainMode !== 'kev' && j.trainMode !== 'rlcd' && !srvMissing ? '<button class="btn btn-ghost btn-sm" title="在训练服务器上执行合并导出并登记为模型" onclick="exportModel(\'' + j.id + '\')">' + ic('package') + '导出模型</button>' : '') +
          (!srvMissing ? '<button class="btn btn-ghost btn-sm" title="用相同配置提交新任务（可改参数）" onclick="cloneJob(\'' + j.id + '\')">克隆</button>' : '') +
          '<button class="btn btn-danger btn-sm" onclick="delJob(\'' + j.id + '\')">删除</button>' +
        '</div>' +
      '</div>' +
      '<div class="job-meta">' +
        '<span>' + ic('server') + esc(j.serverLabel && j.serverLabel !== '@' ? j.serverLabel : '本机') + '</span>' +
        '<span>' + ic('package') + esc(j.datasetName || '') + '</span>' +
        '<span>' + ic('cpu') + esc((j.config && j.config.modelName) || '') + '</span>' +
        '<span>' + ic('settings') + esc(((j.config && j.config.finetuningType) || '—') + ' · ' + ((j.config && j.config.stage) || '—')) + '</span>' +
        '<span>' + ic('clock') + new Date(j.createdAt).toLocaleString() + '</span>' +
        (j.epoch ? '<span>epoch: ' + j.epoch + '</span>' : '') +
        (j.loss ? '<span>loss: ' + j.loss + '</span>' : '') +
        (j.gradNorm ? '<span>grad_norm: ' + j.gradNorm + '</span>' : '') +
        ((j.checkpoints || []).length ? '<span>checkpoints: ' + j.checkpoints.length + '</span>' : '') +
        (j.status === 'queued' ? '<span>' + ic('clock') + '排队中' + (j.queuedAt ? ' · ' + new Date(j.queuedAt).toLocaleString() : '') + '</span>' : '') +
        (Number(j.maxRuntimeMin) ? '<span>超时: ' + j.maxRuntimeMin + ' 分钟</span>' : '') +
        (Number(j.maxRetries) ? '<span>重试: ' + (j.retries || 0) + '/' + j.maxRetries + '</span>' : '') +
        (j.config && j.config.gpuIds ? '<span>' + ic('cpu') + 'GPU ' + esc(String(j.config.gpuIds)) + '</span>' : '') +
      '</div>';
    // 耗时 / ETA（对标 job header 模式：elapsed + 剩余时间估计）
    if (j.status === 'running' || j.progress) {
      var elapsed = j.createdAt ? Math.max(0, ((j.lastCheckedAt || Date.now()) - j.createdAt) / 1000) : 0;
      var elapsedTxt = elapsed > 3600 ? (elapsed / 3600).toFixed(1) + ' 小时' : elapsed > 90 ? Math.round(elapsed / 60) + ' 分钟' : Math.round(elapsed) + ' 秒';
      var etaTxt = '';
      if (j.progress && j.progress.percent > 2) {
        var remain = elapsed * (100 - j.progress.percent) / j.progress.percent;
        etaTxt = remain > 3600 ? '，预计还剩 ' + (remain / 3600).toFixed(1) + ' 小时' : remain > 90 ? '，预计还剩 ' + Math.round(remain / 60) + ' 分钟' : '，即将完成';
      }
      html += '<div class="progress-label" style="margin-top:6px"><span>已训练 ' + elapsedTxt + etaTxt + '</span><span></span></div>';
    }
    if (j.status === 'running' || j.progress) {
      html += '<div class="job-progress">' +
        '<div class="progress-bar"><div class="fill" style="width:' + prog + '%"></div></div>' +
        '<div class="progress-label"><span>' + (j.progress ? ('step ' + j.progress.step + ' / ' + j.progress.total) : '进度解析中…') + '</span><span>' + prog + '%</span></div>' +
      '</div>';
    }
    if (j.error) {
      html += '<div class="note note-err">' + esc(j.error) + '</div>';
    }
    if (open) {
      html += '<div class="job-detail" id="detail-' + j.id + '"><div style="color:var(--text3);font-size:12px;padding:20px;text-align:center">加载详情中…</div></div>';
    }
    html += '</div>';
    return html;
  }).join('');
  } catch (renderErr) {
    // 单条任务渲染抛错（如旧缓存数据缺字段）不能吞掉整个列表——
    // 显示已渲染部分 + 明确的错误条，而不是整页白屏
    wrap.innerHTML = html + '<div class="note note-err">部分任务渲染失败：' +
      esc(renderErr.message) + '（通常因页面缓存了旧数据，Ctrl+F5 强制刷新即可恢复）</div>';
    return;
  }
  // 渲染打开的详情
  if (state.openLogJobId) { try { renderDetail(state.openLogJobId); } catch (e) {
    var box = $('detail-' + state.openLogJobId);
    if (box) box.innerHTML = '<div class="note note-err">详情渲染失败：' + esc(e.message) + '</div>';
  } }
}
function toggleDetail(id) {
  state.openLogJobId = state.openLogJobId === id ? null : id;
  var j = state.jobs.find(function (x) { return x.id === state.openLogJobId; });
  if (state.openLogJobId && !jobServerMissing(j)) refreshOne(id);
  renderJobs();
}
async function refreshOne(id) {
  try {
    var data = await api('/jobs/' + id + '/refresh', 'POST');
    var idx = state.jobs.findIndex(function (j) { return j.id === id; });
    if (idx >= 0 && data.job) state.jobs[idx] = data.job;
    if (state.openLogJobId === id) renderDetail(id);
    renderJobs();
  } catch (e) { /* 静默 */ }
}
