'use strict';
// ── SSE 实时日志：任务日志页签与服务日志弹窗（支持时启用，失败自动降级为手动/轮询刷新）──
var _jobStream = null;
var _jobStreamFallback = null;
var _svcLogStream = null;
function stopJobStream() {
  if (_jobStream) { try { _jobStream.close(); } catch (e) {} _jobStream = null; }
  if (_jobStreamFallback) { clearInterval(_jobStreamFallback); _jobStreamFallback = null; }
}
function stopSvcLogStream() {
  if (_svcLogStream) { try { _svcLogStream.close(); } catch (e) {} _svcLogStream = null; }
}
function startJobStream(id) {
  stopJobStream();
  if (typeof EventSource === 'undefined') { startJobStreamFallback(id); return; }
  var es = new EventSource('/api/model-training/jobs/' + encodeURIComponent(id) + '/stream');
  _jobStream = es;
  es.addEventListener('job', function (ev) {
    var d = null;
    try { d = JSON.parse(ev.data); } catch (e) { return; }
    if (!d) return;
    var box = $('fullLog-' + id);
    if (box && detailTab === 'log') {
      var atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
      box.textContent = d.logTail || '(空)';
      if (atBottom) box.scrollTop = box.scrollHeight;
      var pager = $('logPager-' + id);
      if (pager) pager.innerHTML = '<span>实时更新中（SSE，显示末尾 8000 字符）</span>';
    }
    var idx = state.jobs.findIndex(function (x) { return x.id === id; });
    if (idx >= 0) {
      var was = state.jobs[idx].status;
      state.jobs[idx] = Object.assign({}, state.jobs[idx], {
        status: d.status, progress: d.progress || null, logTail: d.logTail || '',
        loss: d.loss != null ? d.loss : state.jobs[idx].loss,
      });
      if (was !== d.status && !(was === 'running' && d.status === 'completed')) {
        renderJobs(); renderHeroStats();
      } else if (was !== d.status) {
        state.jobs[idx].evaluation = d.evaluation || state.jobs[idx].evaluation;
        renderJobs(); renderHeroStats();
      }
    }
    if (d.status === 'completed' || d.status === 'failed' || d.status === 'stopped') {
      stopJobStream();
    }
  });
  es.onerror = function () {
    // SSE 不可用（鉴权拒绝 / 代理不支持 / 服务端断开）时自动降级为轮询刷新
    stopJobStream();
    startJobStreamFallback(id);
  };
}
/** SSE 不可用时的自动降级：每 5 秒拉取日志 + 刷新任务状态，任务终态后自动停止 */
function startJobStreamFallback(id) {
  if (_jobStreamFallback) return;
  var pager = $('logPager-' + id);
  if (pager) pager.innerHTML = '<span>SSE 不可用，已自动切换为轮询刷新（每 5 秒）</span>';
  _jobStreamFallback = setInterval(function () {
    var box = $('fullLog-' + id);
    if (!box || detailTab !== 'log') { stopJobStream(); return; }
    loadFullLog(id);
    api('/jobs/' + id).then(function (d) {
      if (!d || !d.job) return;
      var idx = state.jobs.findIndex(function (x) { return x.id === id; });
      if (idx >= 0) state.jobs[idx] = Object.assign({}, state.jobs[idx], d.job);
      var st = d.job.status;
      if (st === 'completed' || st === 'failed' || st === 'stopped') stopJobStream();
    }).catch(function () {});
  }, 5000);
}
async function loadFullLog(id) {
  var box = $('fullLog-' + id);
  var pager = $('logPager-' + id);
  if (!box) return;
  try {
    var data = await api('/jobs/' + id + '/log', 'POST', { skip: detailLogState.skip, lines: detailLogState.lines });
    box.textContent = data.lines || '(空)';
    pager.innerHTML =
      '<span>第 ' + (data.skip + 1) + '–' + (data.skip + (data.lines ? data.lines.split('\n').length : 0)) + ' 行 / 共 ' + data.totalLines + ' 行</span>' +
      (data.skip > 0 ? '<button class="btn btn-ghost btn-sm" onclick="pageLog(-1,\'' + id + '\')">← 上一页</button>' : '') +
      (data.hasMore ? '<button class="btn btn-ghost btn-sm" onclick="pageLog(1,\'' + id + '\')">下一页 →</button>' : '') +
      '<button class="btn btn-ghost btn-sm" onclick="pageLog(0,\'' + id + '\')">跳到最新</button>';
  } catch (e) {
    box.textContent = ' ' + e.message;
  }
}
function pageLog(dir, id) {
  if (dir === 1) detailLogState.skip += detailLogState.lines;
  else if (dir === -1) detailLogState.skip = Math.max(0, detailLogState.skip - detailLogState.lines);
  else detailLogState.skip = 999999; // 最新页由后端 clamp——改为先取 total
  if (detailLogState.skip === 999999) {
    // 取最新一页
    api('/jobs/' + id + '/log', 'POST', { skip: 0, lines: 1 }).then(function (meta) {
      detailLogState.skip = Math.max(0, (meta.totalLines || 0) - detailLogState.lines);
      loadFullLog(id);
    });
    return;
  }
  loadFullLog(id);
}
/** 内联 SVG loss 曲线（无外部依赖；train 蓝 + eval 紫） */
// ── Loss 曲线（对标学术论文 + TensorBoard/W&B 工程标准）──
// 规范来源：PaperOrchestra chart-patterns（serif/去spines/细网格/muted色/轴标签带量纲）、
// TensorBoard/W&B（EMA 平滑叠 raw、可调平滑系数）、tensorboard_smoothing 复刻算法（去偏置 EMA）
var lossSmoothAlpha = 0.6;  // EMA 平滑系数（TensorBoard 默认 0.6；学术常用 0.8-0.99）
function emaSmooth(values, alpha) {
  // TensorBoard 同款去偏置 EMA：s = s_prev*α + x*(1-α)，首点去偏置
  if (!values.length || alpha <= 0) return values.slice();
  var out = [], s = values[0], w = 1;
  out.push(values[0]);
  for (var i = 1; i < values.length; i++) {
    s = s * alpha + values[i] * (1 - alpha);
    w = w * alpha + (1 - alpha);       // 去偏置：抵消冷启动的低估
    out.push(s / w);
  }
  return out;
}
function drawLossChart(container, hist, evalHist) {
  if (!container || !hist.length) return;
  var W = 760, H = 300;
  var PAD = { l: 64, r: 20, t: 40, b: 52 };
  var SERIF = 'Georgia, "Times New Roman", "Songti SC", serif';
  var MONO = '"SF Mono", Consolas, monospace';
  var C_TRAIN = '#2060cc', C_TRAIN_RAW = 'rgba(32,96,204,0.28)';
  var C_EVAL = '#8040cc', C_EVAL_RAW = 'rgba(128,64,204,0.28)';
  var GRID = '#dfe3ea', TICK = '#8a94a6', INK = '#3a4250';

  var hasStep = hist.every(function (h) { return typeof h.step === 'number'; });
  var xs = hist.map(function (h, i) { return hasStep ? h.step : i; });
  var raw = hist.map(function (h) { return h.loss; });
  var smoothed = emaSmooth(raw, lossSmoothAlpha);
  var evalRaw = evalHist.slice();
  var evalSmooth = evalHist.length ? emaSmooth(evalRaw, lossSmoothAlpha) : [];

  var all = raw.concat(evalRaw);
  var minL = Math.min.apply(null, all), maxL = Math.max.apply(null, all);
  if (minL === maxL) maxL = minL + 1;
  var pad10 = (maxL - minL) * 0.08; maxL += pad10; minL -= pad10;  // 上下留 8% 呼吸空间
  var xMin = Math.min.apply(null, xs), xMax = Math.max.apply(null, xs);
  if (xMin === xMax) xMax = xMin + 1;

  function x(v) { return PAD.l + (W - PAD.l - PAD.r) * (v - xMin) / (xMax - xMin); }
  function y(v) { return H - PAD.b - (H - PAD.t - PAD.b) * (v - minL) / (maxL - minL); }
  function fmt(v) { return Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(3); }
  function path(vals) {
    return vals.map(function (v, i) { return (i === 0 ? 'M' : 'L') + x(xs[i]).toFixed(1) + ',' + y(v).toFixed(1); }).join(' ');
  }

  var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block;background:#fff" xmlns="http://www.w3.org/2000/svg" font-family="' + SERIF + '">';

  // 标题（左对齐，学术风格）
  svg += '<text x="' + PAD.l + '" y="22" font-size="13" font-weight="bold" fill="' + INK + '">Training Loss Curve</text>' +
    '<text x="' + PAD.l + '" y="38" font-size="10.5" fill="' + TICK + '">' + hist.length + ' points · EMA α=' + lossSmoothAlpha.toFixed(2) + ' (TensorBoard-style)</text>';

  // y 网格 + 刻度（5 档）
  for (var g = 0; g <= 4; g++) {
    var gy = PAD.t + (H - PAD.t - PAD.b) * g / 4;
    var gv = maxL - (maxL - minL) * g / 4;
    svg += '<line x1="' + PAD.l + '" y1="' + gy.toFixed(1) + '" x2="' + (W - PAD.r) + '" y2="' + gy.toFixed(1) + '" stroke="' + GRID + '" stroke-width="0.8"/>' +
      '<text x="' + (PAD.l - 8) + '" y="' + (gy + 3.5).toFixed(1) + '" font-size="10" fill="' + TICK + '" text-anchor="end">' + fmt(gv) + '</text>';
  }
  // x 刻度（5 档）
  for (var t = 0; t <= 4; t++) {
    var xv = xMin + (xMax - xMin) * t / 4;
    svg += '<line x1="' + x(xv).toFixed(1) + '" y1="' + (H - PAD.b) + '" x2="' + x(xv).toFixed(1) + '" y2="' + (H - PAD.b + 5) + '" stroke="' + TICK + '" stroke-width="1"/>' +
      '<text x="' + x(xv).toFixed(1) + '" y="' + (H - PAD.b + 18) + '" font-size="10" fill="' + TICK + '" text-anchor="middle">' + Math.round(xv) + '</text>';
  }
  // 轴线：只保留 left + bottom（学术规范：去 top/right spines）
  svg += '<line x1="' + PAD.l + '" y1="' + PAD.t + '" x2="' + PAD.l + '" y2="' + (H - PAD.b) + '" stroke="' + INK + '" stroke-width="1.2"/>' +
    '<line x1="' + PAD.l + '" y1="' + (H - PAD.b) + '" x2="' + (W - PAD.r) + '" y2="' + (H - PAD.b) + '" stroke="' + INK + '" stroke-width="1.2"/>';
  // 轴标签（带量纲——学术硬性要求）
  svg += '<text x="' + ((W + PAD.l - PAD.r) / 2) + '" y="' + (H - 12) + '" font-size="11.5" fill="' + INK + '" text-anchor="middle">' + (hasStep ? 'Training Step' : 'Logging Point Index') + '</text>' +
    '<text x="16" y="' + ((H - PAD.b + PAD.t) / 2) + '" font-size="11.5" fill="' + INK + '" text-anchor="middle" transform="rotate(-90 16 ' + ((H - PAD.b + PAD.t) / 2) + ')">Cross-Entropy Loss</text>';

  // raw 曲线（细、半透明——底层，防 EMA 掩盖尖峰）
  svg += '<path d="' + path(raw) + '" fill="none" stroke="' + C_TRAIN_RAW + '" stroke-width="1"/>';
  // EMA 平滑曲线（粗、醒目——主趋势）
  svg += '<path d="' + path(smoothed) + '" fill="none" stroke="' + C_TRAIN + '" stroke-width="2.2"/>';
  if (evalHist.length) {
    svg += '<path d="' + path(evalRaw) + '" fill="none" stroke="' + C_EVAL_RAW + '" stroke-width="1" stroke-dasharray="2 2"/>' +
      '<path d="' + path(evalSmooth) + '" fill="none" stroke="' + C_EVAL + '" stroke-width="2" stroke-dasharray="7 4"/>';
  }

  // 数据点 + hover tooltip（≤80 点全画）
  if (hist.length <= 80) {
    svg += hist.map(function (h, i) {
      return '<circle cx="' + x(xs[i]).toFixed(1) + '" cy="' + y(raw[i]).toFixed(1) + '" r="2.6" fill="' + C_TRAIN + '" fill-opacity="0.85"><title>step ' + xs[i] + '\nraw: ' + raw[i] + '\nEMA: ' + smoothed[i].toFixed(4) + '</title></circle>';
    }).join('');
  }

  // legend（右上，带边框——学术规范）
  var lx = W - PAD.r - 218, ly = PAD.t + 6;
  svg += '<g>' +
    '<rect x="' + lx + '" y="' + ly + '" width="205" height="' + (evalHist.length ? 46 : 32) + '" rx="3" fill="#fff" fill-opacity="0.92" stroke="#c8ccd4" stroke-width="0.8"/>';
  svg += '<line x1="' + (lx + 10) + '" y1="' + (ly + 11) + '" x2="' + (lx + 30) + '" y2="' + (ly + 11) + '" stroke="' + C_TRAIN_RAW + '" stroke-width="1"/>' +
    '<line x1="' + (lx + 10) + '" y1="' + (ly + 11) + '" x2="' + (lx + 30) + '" y2="' + (ly + 11) + '" stroke="' + C_TRAIN + '" stroke-width="2.2"/>' +
    '<text x="' + (lx + 36) + '" y="' + (ly + 14) + '" font-size="10" fill="' + INK + '">train loss (raw + EMA)</text>';
  if (evalHist.length) {
    svg += '<line x1="' + (lx + 10) + '" y1="' + (ly + 26) + '" x2="' + (lx + 30) + '" y2="' + (ly + 26) + '" stroke="' + C_EVAL_RAW + '" stroke-width="1" stroke-dasharray="2 2"/>' +
      '<line x1="' + (lx + 10) + '" y1="' + (ly + 26) + '" x2="' + (lx + 30) + '" y2="' + (ly + 26) + '" stroke="' + C_EVAL + '" stroke-width="2" stroke-dasharray="7 4"/>' +
      '<text x="' + (lx + 36) + '" y="' + (ly + 29) + '" font-size="10" fill="' + INK + '">eval loss (raw + EMA)</text>' +
      '<text x="' + (lx + 10) + '" y="' + (ly + 41) + '" font-size="9" fill="' + TICK + '" font-family="' + MONO + '">final: train ' + raw[raw.length - 1] + (evalHist.length ? ' · eval ' + evalRaw[evalRaw.length - 1] : '') + '</text>';
  }
  svg += '</g></svg>';
  container.innerHTML = svg;
}
function drawGpuChart(container, gpuHist) {
  if (!container || !gpuHist || !gpuHist.length) return;
  var W = 760, H = 320;
  var PAD = { l: 64, r: 68, t: 44, b: 54 };
  var SERIF = 'Georgia, "Times New Roman", "Songti SC", serif';
  var COLORS = ['#2060cc', '#2f9e6e', '#d9822b', '#8040cc', '#c0392b', '#0e8a9a'];
  var GRID = '#dfe3ea', TICK = '#8a94a6', INK = '#3a4250';
  var idxs = [];
  gpuHist.forEach(function (s) {
    (s.gpus || []).forEach(function (g) {
      var k = g.index != null ? g.index : 0;
      if (idxs.indexOf(k) < 0) idxs.push(k);
    });
  });
  if (!idxs.length) { container.innerHTML = '<div class="note">该任务没有 GPU 指标字段。</div>'; return; }
  idxs.sort(function (a, b) { return a - b; });
  function series(gi, field) {
    return gpuHist.map(function (s) {
      var g = (s.gpus || []).filter(function (x) { return (x.index != null ? x.index : 0) === gi; })[0];
      return g && typeof g[field] === 'number' ? g[field] : null;
    });
  }
  var util = {}, mem = {}, allMem = [], hasUtil = false, hasMem = false;
  idxs.forEach(function (gi) {
    util[gi] = series(gi, 'utilizationPct');
    mem[gi] = series(gi, 'memoryUsedMiB');
    util[gi].forEach(function (v) { if (v != null) hasUtil = true; });
    mem[gi].forEach(function (v) { if (v != null) { hasMem = true; allMem.push(v); } });
  });
  if (!hasUtil && !hasMem) { container.innerHTML = '<div class="note">采样中没有可用的算力或显存数据。</div>'; return; }
  var maxMem = hasMem ? Math.max.apply(null, allMem) : 0;
  maxMem = Math.max(maxMem * 1.15, 100);
  var N = gpuHist.length;
  function x(i) { return PAD.l + (W - PAD.l - PAD.r) * (N <= 1 ? 0.5 : i / (N - 1)); }
  function yU(v) { return H - PAD.b - (H - PAD.t - PAD.b) * Math.max(0, Math.min(100, v)) / 100; }
  function yM(v) { return H - PAD.b - (H - PAD.t - PAD.b) * Math.max(0, Math.min(maxMem, v)) / maxMem; }
  function pathFor(vals, yFn) {
    var d = '', started = false;
    vals.forEach(function (v, i) {
      if (v == null) { started = false; return; }
      d += (started ? ' L' : 'M') + x(i).toFixed(1) + ',' + yFn(v).toFixed(1);
      started = true;
    });
    return d;
  }
  var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block;background:#fff" xmlns="http://www.w3.org/2000/svg" font-family="' + SERIF + '">';
  svg += '<text x="' + PAD.l + '" y="22" font-size="13" font-weight="bold" fill="' + INK + '">GPU Utilization &amp; Memory Timeline</text>' +
    '<text x="' + PAD.l + '" y="38" font-size="10.5" fill="' + TICK + '">' + N + ' samples · ' + idxs.length + ' GPU(s) · solid = utilization %, dashed = memory MiB</text>';
  // 网格与左轴（算力 %）
  for (var g = 0; g <= 4; g++) {
    var gy = H - PAD.b - (H - PAD.t - PAD.b) * g / 4;
    svg += '<line x1="' + PAD.l + '" y1="' + gy.toFixed(1) + '" x2="' + (W - PAD.r) + '" y2="' + gy.toFixed(1) + '" stroke="' + GRID + '" stroke-width="0.8"/>' +
      '<text x="' + (PAD.l - 8) + '" y="' + (gy + 3.5).toFixed(1) + '" font-size="10" fill="' + TICK + '" text-anchor="end">' + (g * 25) + '%</text>';
    if (hasMem) {
      svg += '<text x="' + (W - PAD.r + 8) + '" y="' + (gy + 3.5).toFixed(1) + '" font-size="10" fill="' + TICK + '" text-anchor="start">' + Math.round(maxMem * g / 4) + '</text>';
    }
  }
  // x 刻度（时间）
  for (var t = 0; t <= 4; t++) {
    var ti = Math.round((N - 1) * t / 4);
    var tx = x(ti);
    svg += '<line x1="' + tx.toFixed(1) + '" y1="' + (H - PAD.b) + '" x2="' + tx.toFixed(1) + '" y2="' + (H - PAD.b + 5) + '" stroke="' + TICK + '" stroke-width="1"/>' +
      '<text x="' + tx.toFixed(1) + '" y="' + (H - PAD.b + 18) + '" font-size="9.5" fill="' + TICK + '" text-anchor="middle">' + esc(new Date(gpuHist[ti].t).toLocaleTimeString()) + '</text>';
  }
  // 轴线
  svg += '<line x1="' + PAD.l + '" y1="' + PAD.t + '" x2="' + PAD.l + '" y2="' + (H - PAD.b) + '" stroke="' + INK + '" stroke-width="1.2"/>' +
    '<line x1="' + PAD.l + '" y1="' + (H - PAD.b) + '" x2="' + (W - PAD.r) + '" y2="' + (H - PAD.b) + '" stroke="' + INK + '" stroke-width="1.2"/>';
  if (hasMem) {
    svg += '<line x1="' + (W - PAD.r) + '" y1="' + PAD.t + '" x2="' + (W - PAD.r) + '" y2="' + (H - PAD.b) + '" stroke="' + INK + '" stroke-width="1.2"/>';
  }
  svg += '<text x="' + ((W + PAD.l - PAD.r) / 2) + '" y="' + (H - 12) + '" font-size="11.5" fill="' + INK + '" text-anchor="middle">Sample Time</text>' +
    '<text x="16" y="' + ((H - PAD.b + PAD.t) / 2) + '" font-size="11.5" fill="' + INK + '" text-anchor="middle" transform="rotate(-90 16 ' + ((H - PAD.b + PAD.t) / 2) + ')">GPU Utilization (%, left)</text>';
  if (hasMem) {
    svg += '<text x="' + (W - 10) + '" y="' + ((H - PAD.b + PAD.t) / 2) + '" font-size="11.5" fill="' + INK + '" text-anchor="middle" transform="rotate(90 ' + (W - 10) + ' ' + ((H - PAD.b + PAD.t) / 2) + ')">GPU Memory Used (MiB, right)</text>';
  }
  // 曲线
  idxs.forEach(function (gi, ci) {
    var col = COLORS[ci % COLORS.length];
    if (hasUtil) {
      var du = pathFor(util[gi], yU);
      if (du) svg += '<path d="' + du + '" fill="none" stroke="' + col + '" stroke-width="2"/>';
    }
    if (hasMem) {
      var dm = pathFor(mem[gi], yM);
      if (dm) svg += '<path d="' + dm + '" fill="none" stroke="' + col + '" stroke-width="1.6" stroke-dasharray="6 3" opacity="0.75"/>';
    }
  });
  // 数据点 + hover（≤80 点）
  if (N <= 80) {
    idxs.forEach(function (gi, ci) {
      var col = COLORS[ci % COLORS.length];
      if (hasUtil) {
        svg += util[gi].map(function (v, i) {
          if (v == null) return '';
          return '<circle cx="' + x(i).toFixed(1) + '" cy="' + yU(v).toFixed(1) + '" r="2.4" fill="' + col + '" fill-opacity="0.85"><title>GPU ' + gi + ' · ' + esc(new Date(gpuHist[i].t).toLocaleTimeString()) + '\nutil: ' + v + '%' + (mem[gi][i] != null ? '\nmem: ' + mem[gi][i] + ' MiB' : '') + '</title></circle>';
        }).join('');
      }
    });
  }
  // legend
  var lx = W - PAD.r - 168, ly = PAD.t + 4;
  svg += '<g><rect x="' + lx + '" y="' + ly + '" width="160" height="' + (14 + idxs.length * 13) + '" rx="3" fill="#fff" fill-opacity="0.92" stroke="#c8ccd4" stroke-width="0.8"/>';
  idxs.forEach(function (gi, ci) {
    var yy = ly + 14 + ci * 13;
    svg += '<line x1="' + (lx + 8) + '" y1="' + yy + '" x2="' + (lx + 24) + '" y2="' + yy + '" stroke="' + COLORS[ci % COLORS.length] + '" stroke-width="2"/>' +
      '<text x="' + (lx + 30) + '" y="' + (yy + 3.5) + '" font-size="10" fill="' + INK + '">GPU ' + gi + '</text>';
  });
  svg += '</g></svg>';
  container.innerHTML = svg;
}
async function resumeJob(id, checkpoint) {
  var j = state.jobs.find(function (x) { return x.id === id; });
  if (!j) return;
  var ckptLabel = checkpoint ? ('从 ' + checkpoint) : '从最新 checkpoint';
  if (!confirm('确认续训？\n\n' + ckptLabel + '恢复：模型权重、优化器状态、学习率调度器都会还原，从中断步继续。')) return;
  try {
    var data = await api('/jobs/' + id + '/resume', 'POST', checkpoint ? { checkpoint: checkpoint } : {});
    toast('已恢复训练 ', 'ok');
    var idx = state.jobs.findIndex(function (x) { return x.id === id; });
    if (idx >= 0) state.jobs[idx] = data.job;
    renderJobs();
  } catch (e) { toast('续训失败：' + e.message, 'err'); }
}
async function cloneJob(id) {
  var j = state.jobs.find(function (x) { return x.id === id; });
  if (!j) return;
  var newName = prompt('新任务名称：', (j.name || '') + ' (克隆)');
  if (newName === null) return;
  var changeLr = prompt('要修改学习率吗？留空则沿用原值（' + (((j.config || {}).learningRate) || '自动') + '）：', '');
  var overrides = {};
  if (changeLr && changeLr.trim()) overrides.learningRate = changeLr.trim();
  if (!confirm('用相同配置提交新训练任务？\n\n模型：' + ((j.config || {}).modelName || '?') + '\n数据集：' + (j.datasetName || '?') + (Object.keys(overrides).length ? '\n覆盖参数：' + JSON.stringify(overrides) : ''))) return;
  try {
    var data = await api('/jobs/' + id + '/clone', 'POST', { name: newName || undefined, overrides: overrides });
    toast('已提交克隆任务 ', 'ok');
    await loadJobs();
    state.openLogJobId = data.job.id;
    renderJobs();
  } catch (e) { toast('克隆失败：' + e.message, 'err'); }
}
async function renameJob(id) {
  var j = state.jobs.find(function (x) { return x.id === id; });
  if (!j) return;
  var name = prompt('新名称：', j.name || '');
  if (!name || !name.trim() || name === j.name) return;
  try {
    await api('/jobs/' + id + '/rename', 'POST', { name: name.trim() });
    j.name = name.trim();
    renderJobs();
    toast('已重命名', 'ok');
  } catch (e) { toast(e.message, 'err'); }
}
async function stopJob(id) {
  if (!confirm('确认停止该训练任务？')) return;
  try {
    await api('/jobs/' + id + '/stop', 'POST');
    toast('停止命令已发送', 'ok');
    await loadJobs();
  } catch (e) { toast(e.message, 'err'); }
}
async function delJob(id) {
  if (!confirm('确认删除该任务记录？（远端产物不受影响）')) return;
  await api('/jobs/' + id + '/delete', 'POST');
  await loadJobs();
  toast('已删除');
}
function startJobsAutoRefresh() {
  stopJobsAutoRefresh();
  state.jobsTimer = setInterval(function () {
    var hasRunning = state.jobs.some(function (j) { return j.status === 'running'; });
    if (hasRunning) loadJobs();
  }, 10000);
  $('jobsAutoHint').textContent = '运行中的任务每 10 秒自动刷新';
}
function stopJobsAutoRefresh() {
  if (state.jobsTimer) { clearInterval(state.jobsTimer); state.jobsTimer = null; }
}

