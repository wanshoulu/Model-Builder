'use strict';
// ── 任务详情（对标 OpenAI 微调面板：概览/loss 曲线/checkpoint/日志/配置/YAML）──
var detailTab = 'overview';
var detailLogState = { skip: 0, lines: 300 };
async function renderDetail(id) {
  var box = $('detail-' + id);
  if (!box) return;
  var j = state.jobs.find(function (x) { return x.id === id; });
  if (!j) return;
  var tabs = [
    ['overview', '概览'], ['loss', 'Loss 曲线'], ['gpu', 'GPU 趋势'], ['eval', '评估结果'], ['ckpt', 'Checkpoints'],
    ['log', '完整日志'], ['config', '配置'], ['yaml', 'YAML'],
  ];
  var html = '<div class="detail-tabs">' + tabs.map(function (t) {
    return '<div class="detail-tab' + (detailTab === t[0] ? ' active' : '') + '" onclick="switchDetailTab(\'' + t[0] + '\',\'' + id + '\')">' + t[1] + '</div>';
  }).join('') + '</div><div id="detail-ext-' + id + '"></div><div id="detail-body-' + id + '"><div style="color:var(--text3);font-size:12px;padding:16px;text-align:center">加载详情数据中…</div></div>';
  box.innerHTML = html;
  // 详情数据必须用完整接口（列表接口为省流量删除了 lossHistory/yaml/logTail）
  try {
    var full = await api('/jobs/' + id);
    if (full.job) {
      j = full.job;
      var idx = state.jobs.findIndex(function (x) { return x.id === id; });
      if (idx >= 0) state.jobs[idx] = Object.assign({}, state.jobs[idx], full.job);
    }
  } catch (e) { /* 掉线时退回列表数据 */ }
  var body = $('detail-body-' + id);
  if (!body) return;
  var extBox = $('detail-ext-' + id);
  if (extBox) {
    extBox.innerHTML = jobServerMissing(j)
      ? '<div class="note note-info">该任务是从其他实例同步的历史快照：所属训练服务器「' + esc(j.serverLabel || j.serverId) + '」未在本实例配置。可查看已同步的详情、Loss 曲线、评估结果、配置与 YAML；刷新、日志、对话、续训、导出与克隆需到原实例操作。</div>'
      : '';
  }

  if (detailTab === 'overview') {
    var cfg = j.config || {};
    var rows = [
      ['任务 ID', j.id],
      ['状态', statusText(j.status) + (j.unreachable ? '（服务器不可达，缓存）' : '')],
      ['服务器', j.serverLabel],
      ['基座模型', cfg.modelName],
      ['训练阶段 / 方法', (cfg.stage || '-') + ' / ' + (cfg.finetuningType || '-')],
      ['对话模板', cfg.template],
      ['数据集', (j.datasetName || '') + (cfg.dataset ? '（注册名 ' + cfg.dataset + '）' : '')],
      ['学习率', cfg.learningRate || '（自动）'],
      ['轮数 / 截断', (cfg.epochs || 3) + ' / ' + (cfg.cutoffLen || 2048)],
      ['批次 × 累积', (cfg.batchSize || 1) + ' × ' + (cfg.gradAccum || 8)],
      ['当前 epoch / loss', (j.epoch || '-') + ' / ' + (j.loss || '-')],
      ['checkpoint 数', (j.checkpoints || []).length + (j.hasFinalAdapter ? '（含最终 adapter）' : '')],
      ['日志行数', j.logLines || 0],
      ['创建时间', new Date(j.createdAt).toLocaleString()],
      ['最近检查', j.lastCheckedAt ? new Date(j.lastCheckedAt).toLocaleString() : '-'],
    ];
    if (j.resumedFrom) rows.push(['续训自', j.resumedFrom]);
    if (j.clonedFrom) rows.push(['克隆自', j.clonedFrom]);
    if (Number(j.priority)) rows.push(['队列优先级', String(j.priority)]);
    if (Number(j.maxRuntimeMin)) rows.push(['运行超时（分钟）', String(j.maxRuntimeMin)]);
        if (Number(j.maxRetries)) rows.push(['重试次数', (j.retries || 0) + ' / ' + j.maxRetries]);
        if (j.config && j.config.gpuIds) rows.push(['GPU 编号', String(j.config.gpuIds)]);
    if (j.retryOf) rows.push(['重试自', j.retryOf]);
    if (j.queuedAt) rows.push(['入队时间', new Date(j.queuedAt).toLocaleString()]);
    var gpuHist = j.gpuHistory || [];
    if (gpuHist.length) {
      var lastGpu = gpuHist[gpuHist.length - 1];
      (lastGpu.gpus || []).forEach(function (g, gi) {
        var parts = [];
        if (g.utilizationPct != null) parts.push(g.utilizationPct + '% 算力');
        if (g.memoryUsedMiB != null && g.memoryTotalMiB != null) parts.push(g.memoryUsedMiB + '/' + g.memoryTotalMiB + ' MiB 显存');
        if (g.temperatureC != null) parts.push(g.temperatureC + '°C');
        if (g.powerW != null) parts.push(g.powerW + 'W');
        rows.push(['GPU ' + (g.index != null ? g.index : gi), (parts.join(' · ') || '—') + '（采样于 ' + new Date(lastGpu.t).toLocaleTimeString() + '）']);
      });
    }
    body.innerHTML = '<table class="kv-table">' + rows.map(function (r) {
      return '<tr><th>' + esc(r[0]) + '</th><td>' + esc(r[1]) + '</td></tr>';
    }).join('') + '</table>';
  } else if (detailTab === 'loss') {
    var hist = j.lossHistory || [];
    var evalHist = j.evalLossHistory || [];
    var isRlcd = j.trainMode === 'rlcd' || hist.some(function (h) { return typeof h.reward === 'number'; });
    if (!hist.length) {
      body.innerHTML = '<div class="note">暂无 loss 记录——任务刚开始或日志中还没有 loss 输出。</div>';
    } else {
      var rlcdSummary = '';
      if (isRlcd) {
        var rewards = hist.filter(function (h) { return typeof h.reward === 'number'; });
        var accs = hist.filter(function (h) { return typeof h.acc === 'number'; });
        var stateds = hist.filter(function (h) { return typeof h.statedConf === 'number'; });
        if (rewards.length) {
          rlcdSummary = '<div class="note" style="margin-bottom:10px"><b>RLCD 校准训练指标</b><br>' +
            'RLCR 奖励：首 ' + rewards[0].reward.toFixed(3) + ' → 末 ' + rewards[rewards.length - 1].reward.toFixed(3) +
            '（越高越好：正确性 + Brier 校准）<br>' +
            (accs.length ? '训练批准确率：首 ' + evPct(accs[0].acc) + ' → 末 ' + evPct(accs[accs.length - 1].acc) + '<br>' : '') +
            (stateds.length ? '平均自报置信度：首 ' + evPct(stateds[0].statedConf) + ' → 末 ' + evPct(stateds[stateds.length - 1].statedConf) +
              '（理想：与准确率同向收敛——「又对又诚实」）' : '') +
          '</div>';
        }
      }
      body.innerHTML = rlcdSummary +
        '<div style="display:flex;align-items:center;gap:10px;margin:4px 0 10px;font-size:12px;color:var(--text2)">' +
          '<span>EMA 平滑</span>' +
          '<input type="range" id="smoothSlider-' + id + '" min="0" max="0.99" step="0.01" value="' + lossSmoothAlpha + '" style="width:160px" oninput="lossSmoothAlpha=parseFloat(this.value);drawLossChart(document.getElementById(\'lossChart-' + id + '\'), (state.jobs.find(function(x){return x.id===\'' + id + '\';})||{}).lossHistory||[], (state.jobs.find(function(x){return x.id===\'' + id + '\';})||{}).evalLossHistory||[]);document.getElementById(\'smoothVal-' + id + '\').textContent=this.value">' +
          '<span id="smoothVal-' + id + '" style="font-family:monospace;min-width:32px">' + lossSmoothAlpha.toFixed(2) + '</span>' +
          '<span style="color:var(--text3);font-size:11px">0=原始曲线 · 0.99=强平滑（TensorBoard 同款算法）</span>' +
        '</div>' +
        '<div class="loss-chart" id="lossChart-' + id + '"></div>' +
        '<div class="note">最新 train loss: <b>' + hist[hist.length - 1].loss + '</b>（epoch ' + hist[hist.length - 1].epoch + (hist[hist.length - 1].step ? ' · step ' + hist[hist.length - 1].step : '') + '）' +
        (evalHist.length ? ' · 最新 eval loss: <b>' + evalHist[evalHist.length - 1] + '</b>' : '') +
        ' · 共 <b>' + hist.length + '</b> 个记录点（完整日志全量重建，不丢点）。细线为原始值，粗线为 EMA 平滑。</div>';
      drawLossChart($('lossChart-' + id), hist, evalHist);
    }
  } else if (detailTab === 'gpu') {
    var gpuHist = j.gpuHistory || [];
    if (!gpuHist.length) {
      body.innerHTML = '<div class="note">暂无 GPU 采样记录——训练进行中对账时每秒/每轮采集一次 nvidia-smi 指标（需要任务所在服务器有 NVIDIA GPU 且 nvidia-smi 可用）。</div>';
    } else {
      body.innerHTML = '<div class="loss-chart" id="gpuChart-' + id + '"></div>' +
        '<div class="note">共 <b>' + gpuHist.length + '</b> 个采样点（最近 300 个）。实线 = GPU 算力利用率（左轴 %），虚线 = 显存占用（右轴 MiB）。' +
        ' 最新采样于 ' + esc(new Date(gpuHist[gpuHist.length - 1].t).toLocaleString()) + '。</div>';
      drawGpuChart($('gpuChart-' + id), gpuHist);
    }
  } else if (detailTab === 'eval') {
    body.innerHTML = '<div class="note">读取评估结果…</div>';
    renderEvalTab(id, body, j);
  } else if (detailTab === 'ckpt') {
    var cks = j.checkpoints || [];
    if (!cks.length && !j.hasFinalAdapter) {
      body.innerHTML = '<div class="note">暂无 checkpoint——训练还未保存过（save_steps=' + ((j.config || {}).saveSteps || 500) + '），或任务刚创建。</div>';
    } else {
      body.innerHTML = '<div class="ckpt-list">' +
        (j.hasFinalAdapter ? '<div class="ckpt-item"><span class="ckpt-name">(final adapter)</span><span class="spacer"></span><span style="color:var(--green);font-weight:600"> 最终产物</span>' + (jobServerMissing(j) ? '' : '<button class="btn btn-primary btn-sm" onclick="openChat(\'' + id + '\')">测试</button>') + '</div>' : '') +
        cks.map(function (c) {
          return '<div class="ckpt-item"><span class="ckpt-name">' + esc(c) + '</span><span class="spacer"></span>' +
            (jobServerMissing(j) ? '' : '<button class="btn btn-ghost btn-sm" onclick="resumeJob(\'' + id + '\',\'' + c + '\')">从此续训</button>') + '</div>';
        }).join('') +
      '</div>' +
      '<div class="note">续训说明：LLaMA-Factory 会恢复模型权重 + 优化器 + 学习率调度器状态（<code>optimizer.pt / scheduler.pt / trainer_state.json</code>），从中断步继续。注意不要跨不同 batch size 配置续训。</div>';
    }
  } else if (detailTab === 'log') {
    if (jobServerMissing(j)) {
      body.innerHTML = '<div class="note">该任务是从其他实例同步的历史快照，完整日志保存在原训练服务器上，本实例无法读取。</div>';
    } else {
      body.innerHTML = '<div class="log-box" id="fullLog-' + id + '" style="max-height:420px">加载中…</div>' +
        '<div class="log-pager" id="logPager-' + id + '"></div>';
      loadFullLog(id);
      startJobStream(id);
    }
  } else if (detailTab === 'config') {
    var cfg2 = j.config || {};
    var keys = Object.keys(cfg2).filter(function (k) { return k !== 'serverId'; });
    body.innerHTML = '<table class="kv-table">' + keys.map(function (k) {
      var v = typeof cfg2[k] === 'object' ? JSON.stringify(cfg2[k]) : cfg2[k];
      return '<tr><th>' + esc(k) + '</th><td>' + esc(v) + '</td></tr>';
    }).join('') + '</table>';
  } else if (detailTab === 'yaml') {
    body.innerHTML = '<div class="yaml-box">' + esc(j.yaml || '(无)') + '</div>';
  }
}
// ── 训练后评估面板：状态 / 指标 / 口径 / 逐样本留痕 / 手动重跑 ──
function evNum(v, d) { return (v == null || !isFinite(Number(v))) ? '—' : Number(v).toFixed(d == null ? 4 : d); }
function evPct(v) { return v == null || !isFinite(Number(v)) ? '—' : (Number(v) * 100).toFixed(2) + '%'; }
function evRow(k, v, tip) {
  // tip：可选的术语解释悬浮提示（指标中文名 + 口径说明）
  var th = '<th>' + esc(k);
  if (tip) th += ' <span class="term-tip" title="' + esc(tip) + '">?</span>';
  return '<tr>' + th + '</th><td>' + v + '</td></tr>';
}

async function renderEvalTab(id, body, j) {
  var d;
  try { d = await api('/jobs/' + id + '/evaluate'); }
  catch (e) {
    if (document.body.contains(body)) body.innerHTML = '<div class="note">读取评估状态失败：' + esc(e.message) + '</div>';
    return;
  }
  if (!document.body.contains(body)) return;
  var bd = null;
  try { bd = await api('/jobs/' + id + '/benchmarks'); } catch (e) {}
  if (!document.body.contains(body)) return;
  var benches = (bd && bd.benchmarks) || [];
  var benchRunning = benches.some(function (b) { return b && b.status === 'running'; });
  var ev = d.evaluation || null;
  var task = d.task || null;
  var running = !!(task && (task.state === 'running' || task.state === 'queued' || task.state === 'cancelling'));
  var html = '';
  if (running) {
    html += '<div class="note note-info">评估进行中：' + esc(task.progress || '推理中') +
      ' <button class="btn btn-ghost btn-sm" onclick="evalRefresh(\'' + id + '\')">刷新</button>' +
      ' <button class="btn btn-ghost btn-sm" onclick="evalCancel(\'' + id + '\')">取消</button></div>';
  }

  if (ev && ev.status === 'succeeded' && ev.metrics) {
    var m = ev.metrics, ed = ev.evalDataset || {};
    var ci = m.accuracyCI95 && m.accuracyCI95.low != null
      ? 'CI ' + evNum(m.accuracyCI95.low) + '–' + evNum(m.accuracyCI95.high) : null;
    var isCls = m.taskType === 'classification';

    // ═══ 主角：校准曲线大图（760×300，与 Loss 曲线同规格）═══
    // 先算数据（有 bins 才有大图；没有则退化为指标大卡）
    var calibBins = null, calibSignalName = null;
    var calSig = ev.details && ev.details.calibrationSignals ? ev.details.calibrationSignals : null;
    if (calSig && calSig.signals) {
      var order = ['softmax_ts', 'softmax', 'stated'];
      for (var oi = 0; oi < order.length; oi++) {
        if (calSig.signals[order[oi]] && calSig.signals[order[oi]].bins && calSig.signals[order[oi]].bins.length) {
          calibBins = calSig.signals[order[oi]].bins; calibSignalName = order[oi]; break;
        }
      }
    }
    var cal = m.calibration;
    var primaryVal = isCls ? evPct(m.accuracy) : evPct(m.exactMatch);
    var primaryLabel = isCls ? '准确率' : '完全匹配';

    html += '<div class="eval-wrap">';
    if (calibBins) {
      // 学术大图规格：760×300、serif、灰网格、双轴标题（对齐 drawLossChart 的范式）
      var plotW = 760, plotH = 300, pad = { l: 64, r: 24, t: 40, b: 52 };
      var pts = calibBins.filter(function (b) { return b.n > 0; });
      var SERIF_E = 'Georgia, "Times New Roman", "Songti SC", serif';
      var GRID_E = '#dfe3ea', TICK_E = '#8a94a6', INK_E = '#3a4250';
      var sx = function (v) { return pad.l + v * (plotW - pad.l - pad.r); };
      var sy = function (v) { return plotH - pad.b - v * (plotH - pad.b - pad.t); };
      var svg = '<svg viewBox="0 0 ' + plotW + ' ' + plotH + '" style="width:100%;height:auto;display:block;background:#fff" font-family="' + SERIF_E + '">';
      // 网格
      for (var gi = 0; gi <= 4; gi++) {
        var gv = gi / 4;
        svg += '<line x1="' + pad.l + '" y1="' + sy(gv) + '" x2="' + (plotW - pad.r) + '" y2="' + sy(gv) + '" stroke="' + GRID_E + '" stroke-width="1"/>';
        svg += '<line x1="' + sx(gv) + '" y1="' + pad.t + '" x2="' + sx(gv) + '" y2="' + (plotH - pad.b) + '" stroke="' + GRID_E + '" stroke-width="1"/>';
        svg += '<text x="' + (pad.l - 10) + '" y="' + (sy(gv) + 4) + '" font-size="11" fill="' + TICK_E + '" text-anchor="end">' + (gv * 100) + '</text>';
        svg += '<text x="' + sx(gv) + '" y="' + (plotH - pad.b + 20) + '" font-size="11" fill="' + TICK_E + '" text-anchor="middle">' + (gv * 100) + '</text>';
      }
      // 完美校准对角线
      svg += '<line x1="' + sx(0) + '" y1="' + sy(0) + '" x2="' + sx(1) + '" y2="' + sy(1) + '" stroke="#a8b2c2" stroke-dasharray="6 4" stroke-width="1.5"/>';
      svg += '<text x="' + sx(0.97) + '" y="' + sy(0.90) + '" font-size="11" fill="' + TICK_E + '" text-anchor="end">完美校准 (y = x)</text>';
      // 校准点（含规模连线）
      var ptsSorted = pts.slice().sort(function (a, b) { return (a.lo + a.hi) - (b.lo + b.hi); });
      var linePath = ptsSorted.map(function (b, i) { return (i ? 'L' : 'M') + sx((b.lo + b.hi) / 2).toFixed(1) + ' ' + sy(b.acc).toFixed(1); }).join(' ');
      svg += '<path d="' + linePath + '" fill="none" stroke="#3b6ff5" stroke-width="1.5" stroke-opacity="0.5"/>';
      ptsSorted.forEach(function (b) {
        var cx = sx((b.lo + b.hi) / 2), cy = sy(b.acc);
        var r = Math.max(4, Math.min(11, Math.sqrt(b.n) * 1.5));
        svg += '<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + r + '" fill="#2060cc" fill-opacity="0.8" stroke="#fff" stroke-width="1.5"><title>置信度 [' + b.lo.toFixed(2) + ', ' + b.hi.toFixed(2) + ') · n=' + b.n + ' · 实际准确率=' + (b.acc * 100).toFixed(1) + '%</title></circle>';
      });
      // 标题与轴
      svg += '<text x="' + pad.l + '" y="22" font-size="13" font-weight="bold" fill="' + INK_E + '">Calibration Curve（置信度-准确率）</text>';
      svg += '<text x="' + (plotW - pad.r) + '" y="22" font-size="11" fill="' + TICK_E + '" text-anchor="end">' + esc(calibSignalName) + ' · 点大小=样本数</text>';
      svg += '<text x="' + ((plotW + pad.l) / 2) + '" y="' + (plotH - 12) + '" font-size="12" fill="' + INK_E + '" text-anchor="middle">模型自报置信度 (%)</text>';
      svg += '<text x="14" y="' + (plotH / 2) + '" font-size="12" fill="' + INK_E + '" text-anchor="middle" transform="rotate(-90 14 ' + (plotH / 2) + ')">实际准确率 (%)</text>';
      svg += '</svg>';
      html += '<div class="loss-chart">' + svg + '</div>';
      // 图下一行口径说明（对齐 loss 页的 note 风格）
      html += '<div class="note" style="margin-top:8px">点紧贴虚线 = 校准良好（说多准就有多准）；整体偏左上 = 置信度膨胀（说得很自信但没那么准）；偏右下 = 过度保守。</div>';
    } else {
      // 无校准数据时：主指标做大卡（保持视觉焦点）
      var bootSub = m.accuracyCI95Record && m.accuracyCI95Record.low != null
        ? '记录级 bootstrap 95% CI ' + evNum(m.accuracyCI95Record.low) + '–' + evNum(m.accuracyCI95Record.high) : null;
      html += '<div class="eval-hero"><div class="hc primary" style="padding:20px 24px">' +
        '<div class="hc-label">' + primaryLabel + ' <span class="term-tip" title="' + (isCls ? '留出集上预测正确的比例' : '与标准答案完全一致的比例') + '">?</span></div>' +
        '<div class="hc-value" style="font-size:32px">' + primaryVal + '</div>' +
        '<div class="hc-sub" title="' + (bootSub ? '按独立记录重采样的区间（一条记录多问题时不偏窄）；另有 Wilson 区间 ' + (ci || '') : '威尔逊 95% 置信区间') + '">' +
        (bootSub || (ci ? '威尔逊 95% 置信区间 ' + ci : 'n=' + evNum(m.n, 0))) + '</div></div></div>';
    }

    // ═══ 数据条：紧凑一行核心指标（附属信息，不与大图抢戏）═══
    html += '<div class="eval-statbar">' +
      '<span class="sb"><b>' + primaryVal + '</b>' + primaryLabel + (ci ? ' <i>' + ci + '</i>' : '') + '</span>' +
      '<span class="sb"><b>' + evNum(isCls ? m.macroF1 : m.tokenF1) + '</b>宏F1</span>' +
      '<span class="sb"><b>' + evNum(isCls ? m.weightedF1 : m.rougeL) + '</b>' + (isCls ? '加权F1' : 'ROUGE-L') + '</span>' +
      (cal ? '<span class="sb"><b>' + evNum(cal.ece) + '</b>ECE <i>' + (cal.ece <= 0.1 ? '校准良好' : cal.ece <= 0.2 ? '轻度偏差' : '偏差明显') + '</i></span>' : '') +
      (cal ? '<span class="sb"><b>' + evNum(cal.brier) + '</b>Brier</span>' : '') +
      '</div>';

    // ═══ 一行元信息（评估条件）═══
    html += '<div class="eval-oneline">' +
      esc(ed.name || '—') + ' · ' + esc(ev.engine || '—') + ' · 预测单元 ' + evNum(m.n, 0) + ' / 记录 ' + evNum(m.independentN, 0) +
      ' · 覆盖 ' + evPct(m.coverage) + ' · ' + new Date(ev.finishedAt || Date.now()).toLocaleString() +
      ' <span title="数据集内容指纹，两臂对比时应一致">[' + esc(String(ed.sha256 || '').slice(0, 8)) + ']</span></div>';

    // ═══ 其余全部折叠（附属信息）═══
    var methodTxt = (ev.method && (ev.method.classification || ev.method.generation)) || '';
    var detailRows = '';
    if (isCls) {
      detailRows += evRow('微平均 F1 <span class="term-tip" title="所有预测合并统计的 F1，受多数类主导">?</span>', evNum(m.microF1)) +
        evRow('精确率 / 召回率（宏平均）', evNum(m.macroPrecision) + ' / ' + evNum(m.macroRecall),
          '精确率=查准率；召回率=查全率；此处为各类别等权平均') +
        evRow('覆盖率（弃权计入分母）', evPct(m.coverage), '弃权的预测也计入分母，压低准确率但保证口径诚实');
    } else {
      detailRows += evRow('完全匹配口径', 'SQuAD 归一化后比对', '忽略大小写、冠词、标点差异后完全一致');
    }
    if (cal) {
      detailRows += evRow('校准准确率（官方）', evNum(cal.accuracy),
        '训练框架自报的精度，与上方自算准确率交叉验证——两者应一致') +
        evRow('负对数似然 NLL', evNum(cal.nll), '预测概率下的对数损失，越小越好');
    }
    if (detailRows) {
      html += '<details class="eval-sec"><summary class="sec-head" style="cursor:pointer;list-style:none"> 完整指标与口径<span class="sec-tag">点开查看</span></summary>' +
        '<div class="sec-body"><table class="eval-mini">' + detailRows + '</table>' +
        (methodTxt ? '<div style="font-size:11px;color:var(--text3);margin-top:8px">方法：' + esc(methodTxt) + '</div>' : '') +
        '</div></details>';
    }

    // ── 按问题类型（折叠）──
    var byType = ev.byType || {};
    var btKeys = Object.keys(byType);
    if (btKeys.length) {
      var typeNames = { choice: '选项分类', noul: '布尔判断', score: '档位评分' };
      html += '<details class="eval-sec"><summary class="sec-head" style="cursor:pointer;list-style:none"> 按问题类型<span class="sec-tag">' + btKeys.length + ' 类 · 点开查看</span></summary>' +
        '<div class="sec-body"><div class="eval-typegrid">' +
        btKeys.map(function (k) {
          var v = byType[k];
          var tci = v.ci95 && v.ci95.low != null ? evNum(v.ci95.low) + '–' + evNum(v.ci95.high) : null;
          return '<div class="tc"><div class="tc-name">' + esc(typeNames[k] || k) + ' <span style="color:var(--text3);font-weight:500;font-size:11px">' + esc(k) + '</span></div>' +
            '<div class="tc-acc">' + evPct(v.accuracy) + '</div>' +
            '<div class="tc-sub">n=' + evNum(v.n, 0) + ' · 宏F1 ' + evNum(v.macroF1) + (tci ? ' · CI ' + tci : '') + '</div></div>';
        }).join('') + '</div></div></details>';
    }

    // ── 逐样本留痕（折叠）──
    var samples = (ev.details && ev.details.perSample) || [];
    if (samples.length) {
      html += '<details class="eval-sec"><summary class="sec-head" style="cursor:pointer;list-style:none"> 逐样本预测留痕<span class="sec-tag">前 ' + Math.min(samples.length, 20) + ' 条</span></summary>' +
        '<div class="sec-body"><div class="log-box" style="max-height:240px">' + esc(samples.slice(0, 20).map(function (s) {
          return s.id + '  标准答案=' + String(s.gold).slice(0, 60) + '  预测=' + String(s.prediction == null ? '(弃权)' : s.prediction).slice(0, 60);
        }).join('\n')) + '</div></div></details>';
    }

    // ── 口径警告（有泄漏等问题时高亮，无问题不打扰）──
    if ((ev.warnings || []).length) {
      html += '<div class="note note-alert"><b> 口径提示</b><br>' +
        ev.warnings.map(function (w) { return '· ' + esc(w); }).join('<br>') + '</div>';
    }
    if (ev.leakage && ev.leakage.ratio > 0) {
      html += '<div class="note note-danger"><b> 训练/评估数据泄漏</b><br>' +
        '评估集中有 ' + ev.leakage.duplicated + '/' + ev.leakage.evalCount + ' 条与训练集完全相同（' + evPct(ev.leakage.ratio) + '），分数可能虚高，建议换独立留出集。</div>';
    }
    if (ev.lastError) html += '<div class="note note-danger">最近一次重跑失败：' + esc(ev.lastError) + '（上方保留的是上一次成功结果）</div>';
    // ── LLM 评审（可选）──
    if (ev.judge) {
      var jd = ev.judge;
      if (jd.status === 'succeeded') {
        var jci2 = jd.passRateCI95 && jd.passRateCI95.low != null
          ? ' · Wilson 95% CI ' + evPct(jd.passRateCI95.low) + '–' + evPct(jd.passRateCI95.high) : '';
        html += '<details class="eval-sec"><summary class="sec-head" style="cursor:pointer;list-style:none">LLM 评审（LLM-as-judge）<span class="sec-tag">通过率 ' + evPct(jd.passRate) + ' · 均分 ' + evNum(jd.meanScore) + '</span></summary>' +
          '<div class="sec-body"><div class="eval-oneline">裁判 ' + esc(jd.model || jd.backend || '—') +
          ' · 通过 ' + (jd.judged || 0) + ' / ' + (jd.n || 0) + ' · 阈值 ' + (jd.passThreshold == null ? '—' : jd.passThreshold) + jci2 + '</div>' +
          '<div class="note" style="margin-top:8px">评分标准：' + esc(String(jd.rubric || '').slice(0, 400)) + (String(jd.rubric || '').length > 400 ? '…' : '') + '</div>' +
          '<div class="hint">LLM 只对每个预测打分（0-1 归一化）并判定是否达标；通过率/均分的统计由后端确定性计算，裁判不参与统计。</div>' +
          '</div></details>';
      } else {
        html += '<div class="note note-alert"><b>LLM 评审</b> ' + (jd.status === 'failed' ? '失败：' + esc(jd.error || '未知错误') : '未完成') + '（主指标不受影响）</div>';
      }
    }
    // ── 自定义评分器（可选，确定性匹配）──
    if (Array.isArray(ev.custom) && ev.custom.length) {
      html += '<details class="eval-sec"><summary class="sec-head" style="cursor:pointer;list-style:none">自定义评分器<span class="sec-tag">' + ev.custom.length + ' 条规则 · 确定性匹配</span></summary>' +
        '<div class="sec-body"><table class="eval-mini">' +
        ev.custom.map(function (c) {
          var cci = c.passRateCI95 && c.passRateCI95.low != null
            ? ' · CI ' + evPct(c.passRateCI95.low) + '–' + evPct(c.passRateCI95.high) : '';
          return '<tr><th>' + esc(c.name) + ' <span style="color:var(--text3);font-weight:500">' + esc(c.type) + '</span></th>' +
            '<td>' + evPct(c.passRate) + '（' + (c.passed == null ? 0 : c.passed) + '/' + (c.n == null ? 0 : c.n) + '）' + cci + '</td></tr>';
        }).join('') +
        '</table><div class="hint">确定性文本匹配（contains / regex / equals / json / length），不等价于语义正确性。</div></div></details>';
    }
    html += '</div>'; // /eval-wrap
  } else if (ev && ev.status === 'failed') {
    html += '<div class="note note-danger">评估失败：' + esc(ev.lastError || '未知错误') + '</div>';
  } else if (!running) {
    html += '<div class="note">尚无评估结果。训练完成后可在独立留出集上自动评估；也可在这里手动运行。<br>' +
      '注意：评估与训练解耦，失败不会改变任务状态；训练 loss 不是留出集精度。</div>';
  }

  // ── 操作条（发起/重跑评估）──
  var defaultDs = (ev && ev.evalDataset && ev.evalDataset.id) ||
    (j.evalConfig && j.evalConfig.evalDatasetId) || j.datasetId || '';
  var defaultEngine = (ev && ev.engine) || (j.evalConfig && j.evalConfig.engine) || 'auto';
  if (jobServerMissing(j)) {
    body.innerHTML = html + '<div class="note">该任务是从其他实例同步的历史快照：评估所需的训练服务器未在本实例配置，无法在本实例发起评估；仅可查看已同步的评估结果。</div>' + benchListHtml(id, benches);
    return;
  }
  html += '<div class="eval-toolbar" style="margin-top:12px">' +
    '<div class="field" style="min-width:220px;margin:0"><label>评估集（留出集）</label><select id="evalDs-' + id + '">' +
      state.datasets.map(function (d) {
        return '<option value="' + d.id + '"' + (d.id === defaultDs ? ' selected' : '') + '>' + esc(d.name) + '（' + (d.count || 0) + ' 条）</option>';
      }).join('') + '</select></div>' +
    '<div class="field" style="min-width:170px;margin:0"><label>评估引擎</label><select id="evalEngine-' + id + '">' +
      [['auto', '自动选择'], ['kev', 'kev.benchmark（决策模型）'], ['llamafactory', 'LLaMA-Factory（生成/指令）'], ['import', '导入外部预测']]
        .map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === defaultEngine ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') +
      '</select></div>' +
    '<div class="field" style="width:110px;margin:0"><label>最大样本</label><input id="evalMax-' + id + '" type="number" min="1" max="5000" value="' +
      ((j.evalConfig && j.evalConfig.maxSamples) || 200) + '"></div>' +
    '<label style="display:flex;align-items:center;gap:6px;font-size:12px;margin:0;min-height:0"><input type="checkbox" id="evalJudge-' + id + '" style="width:auto"' +
      (ev && ev.judge && ev.judge.status === 'succeeded' ? ' checked' : '') + '> LLM 评审</label>' +
    '<button class="btn btn-primary btn-sm" ' + (running ? 'disabled' : '') + ' onclick="runEvalJob(\'' + id + '\')">' +
      (ev && ev.status === 'succeeded' ? ' 重新评估' : ' 运行评估') + '</button>' +
    (ev && ev.status === 'succeeded'
      ? '<button class="btn btn-ghost btn-sm" ' + (running ? 'disabled' : '') + ' onclick="runJudgeOnly(\'' + id + '\')">仅重跑 LLM 评审</button>' : '') +
    '</div>';
  html += '<details class="eval-sec" style="margin-top:10px"><summary class="sec-head" style="cursor:pointer;list-style:none">评估增强（可选）：LLM 评审标准与自定义评分器<span class="sec-tag">点开配置</span></summary>' +
    '<div class="sec-body">' +
    '<div class="field"><label for="evalRubric-' + id + '">LLM 评分标准（rubric，1-10 分，留空用默认标准）</label>' +
      '<textarea id="evalRubric-' + id + '" rows="3" placeholder="例如：答案正确且引用依据得 8-10 分；部分正确 4-7 分；错误或编造 0-3 分">' +
      esc((ev && ev.judge && ev.judge.rubric) || '') + '</textarea></div>' +
    '<div class="field" style="max-width:180px"><label for="evalJudgeN-' + id + '">评审最大样本</label>' +
      '<input id="evalJudgeN-' + id + '" type="number" min="1" max="500" value="100"></div>' +
    '<div class="field"><label for="evalScorers-' + id + '">自定义评分器（每行 名称:正则表达式，例如 含数字:\\d+）</label>' +
      '<textarea id="evalScorers-' + id + '" rows="2" placeholder="名称:正则表达式"></textarea></div>' +
    '<div class="hint">评分器为确定性文本匹配，与 LLM 评审相互独立；LLM 评审失败不影响主指标。LLM 评审需要已配置云密钥（QWEN_KEY / DEEPSEEK_KEY 等）。</div>' +
    '</div></details>';
  html += benchListHtml(id, benches) +
    '<div class="eval-toolbar" style="margin-top:10px">' +
    '<div class="field" style="min-width:220px;margin:0"><label for="benchTasks-' + id + '">标准基准任务（逗号分隔，如 mmlu,ceval,gsm8k）</label><input id="benchTasks-' + id + '" value="mmlu"></div>' +
    '<div class="field" style="width:100px;margin:0"><label for="benchLimit-' + id + '">每任务样本</label><input id="benchLimit-' + id + '" type="number" min="0" max="50000" value="200" title="0 = 全量"></div>' +
    '<div class="field" style="width:88px;margin:0"><label for="benchBatch-' + id + '">批大小</label><input id="benchBatch-' + id + '" type="number" min="1" max="128" value="8"></div>' +
    '<div class="field" style="width:104px;margin:0"><label for="benchDevice-' + id + '">设备</label><select id="benchDevice-' + id + '"><option value="auto">自动</option><option value="cuda">cuda</option><option value="cpu">cpu</option></select></div>' +
    '<div class="field" style="width:88px;margin:0"><label for="benchFew-' + id + '">few-shot</label><input id="benchFew-' + id + '" type="number" min="0" max="10" placeholder="默认"></div>' +
    '<div class="field" style="width:100px;margin:0"><label for="benchTimeout-' + id + '">超时(分)</label><input id="benchTimeout-' + id + '" type="number" min="1" max="1440" placeholder="自动"></div>' +
    '<button class="btn btn-primary btn-sm" ' + (benchRunning ? 'disabled' : '') + ' onclick="runBenchmark(\'' + id + '\')">运行基准</button>' +
    '</div>';
  body.innerHTML = html;
}
function benchListHtml(id, benches) {
  var stMap = { running: ['运行中', 'var(--amber)'], succeeded: ['完成', 'var(--green)'], failed: ['失败', 'var(--red)'] };
  var h = '<div class="eval-sec" style="margin-top:12px">' +
    '<div class="sec-head" style="cursor:default;list-style:none">标准基准（lm-eval：MMLU / C-Eval / GSM8K 等）</div>' +
    '<div class="sec-body"><div class="hint">在独立标准基准集上评测通用能力（lm-evaluation-harness，<code>python -m lm_eval</code>），与训练评估指标相互独立。</div>';
  if (!benches || !benches.length) {
    h += '<div class="note">尚未运行标准基准。选择任务后点击下方「运行基准」；首次运行会加载基准数据，耗时取决于任务规模与 GPU。</div>';
  } else {
    h += benches.map(function (b) {
      if (!b) return '';
      var st = stMap[b.status] || [b.status || '—', 'var(--text3)'];
      var rows = (b.results || []).map(function (r) {
        var keys = r.metrics ? Object.keys(r.metrics) : [];
        var pm = r.primary || (keys.length ? { metric: keys[0], value: r.metrics[keys[0]] } : null);
        var val = pm && pm.value != null ? (Number(pm.value) * 100).toFixed(2) + '%' : '—';
        var se = pm && r.stderr && r.stderr[pm.metric] != null ? ' ± ' + (Number(r.stderr[pm.metric]) * 100).toFixed(2) + '%' : '';
        var extra = keys.filter(function (k) { return !pm || k !== pm.metric; }).map(function (k) {
          return esc(k) + ' ' + evNum(r.metrics[k], 4);
        }).join(' · ');
        return '<tr><th>' + esc(r.task) + '</th><td><b>' + val + '</b>' + se +
          ' <span style="color:var(--text3);font-size:11px">' + esc(pm ? pm.metric : '') + (r.nShot != null ? ' · ' + r.nShot + '-shot' : '') + '</span>' +
          (extra ? '<div style="color:var(--text3);font-size:11px">' + extra + '</div>' : '') + '</td></tr>';
      }).join('');
      var body = '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
        '<b>' + esc((b.tasks || []).join(' / ')) + '</b>' +
        '<span style="font-size:11px;font-weight:600;color:' + st[1] + ';border:1px solid ' + st[1] + ';border-radius:3px;padding:0 6px">' + st[0] + '</span>' +
        '<span style="color:var(--text3);font-size:11px">limit=' + (b.limit || 0) + ' · batch=' + (b.batchSize || 0) +
        ' · device=' + esc(b.device || 'auto') + (b.numFewshot != null ? ' · fewshot=' + b.numFewshot : '') +
        ' · ' + new Date(b.startedAt || Date.now()).toLocaleString() + '</span>' +
        '<span style="flex:1"></span>' +
        (b.status === 'succeeded' ? '<button class="btn btn-ghost btn-sm" onclick="importBenchToReport(\'' + esc(id) + '\',\'' + esc(b.id) + '\')">导入实验报告</button>' : '') +
        (b.status === 'running' ? '' : '<button class="btn btn-ghost btn-sm" onclick="deleteBenchmark(\'' + esc(id) + '\',\'' + esc(b.id) + '\')">删除</button>') +
        '</div>';
      if (b.status === 'succeeded' && rows) body += '<table class="eval-mini" style="margin-top:8px">' + rows + '</table>';
      if (b.status === 'failed') body += '<div class="note note-danger" style="margin-top:6px">' + esc(b.error || '运行失败') + '</div>';
      if (b.status === 'running') body += '<div class="note" style="margin-top:6px">正在运行标准基准（' + esc((b.tasks || []).join(', ')) + '）…' +
        ' <button class="btn btn-ghost btn-sm" onclick="evalRefresh(\'' + esc(id) + '\')">刷新</button></div>';
      return '<div style="border:1px solid var(--border);border-radius:8px;padding:10px 12px;margin:8px 0">' + body + '</div>';
    }).join('');
  }
  return h + '</div></div>';
}
async function runBenchmark(id) {
  var tasksEl = $('benchTasks-' + id), limitEl = $('benchLimit-' + id), batchEl = $('benchBatch-' + id);
  var devEl = $('benchDevice-' + id), fewEl = $('benchFew-' + id), toEl = $('benchTimeout-' + id);
  var p = {
    tasks: tasksEl ? tasksEl.value.trim() : 'mmlu',
    limit: limitEl ? (parseInt(limitEl.value, 10) || 0) : 200,
    batchSize: batchEl ? (parseInt(batchEl.value, 10) || 8) : 8,
    device: devEl ? devEl.value : 'auto',
  };
  if (fewEl && fewEl.value !== '') p.numFewshot = parseInt(fewEl.value, 10);
  if (toEl && toEl.value !== '') p.timeoutMin = parseInt(toEl.value, 10);
  try {
    var r = await api('/jobs/' + id + '/benchmarks', 'POST', p);
    toast(r.note || '已提交标准基准', 'ok');
    renderDetail(id);
    pollBenchmark(id);
  } catch (e) { toast('基准启动失败：' + e.message, 'err'); }
}
function pollBenchmark(id) {
  clearTimeout(pollBenchmark._t);
  pollBenchmark._t = setTimeout(async function () {
    if (detailTab !== 'eval') return;
    var box = $('detail-' + id);
    if (!box || !document.body.contains(box)) return;
    try {
      var bd = await api('/jobs/' + id + '/benchmarks');
      var list = (bd && bd.benchmarks) || [];
      if (list.some(function (b) { return b && b.status === 'running'; })) {
        renderDetail(id);
        pollBenchmark(id);
      }
    } catch (e) {}
  }, 3000);
}
async function deleteBenchmark(id, bid) {
  try {
    await api('/jobs/' + id + '/benchmarks/' + bid + '/delete', 'POST', {});
    toast('已删除基准记录');
    renderDetail(id);
  } catch (e) { toast('删除失败：' + e.message, 'err'); }
}
async function importBenchToReport(id, bid) {
  try {
    var bd = await api('/jobs/' + id + '/benchmarks');
    var b = ((bd && bd.benchmarks) || []).find(function (x) { return x && x.id === bid; });
    if (!b || !b.rawResults) { toast('该基准没有可导入的结果', 'err'); return; }
    var job = state.jobs.find(function (x) { return x.id === id; });
    var text = JSON.stringify({ results: b.rawResults, configs: b.configs || undefined });
    var r = await repApi('/metrics/import', 'POST', { text: text, run: (job && job.name) || id });
    toast('已导入 ' + r.added + ' 条基准指标（解析 ' + r.parsed + ' 行）', 'ok');
    if (typeof loadReportData === 'function') await loadReportData();
  } catch (e) { toast('导入失败：' + e.message, 'err'); }
}
function evalRefresh(id) { renderDetail(id); }
async function evalCancel(id) {
  try { await api('/jobs/' + id + '/evaluate/cancel', 'POST', {}); toast('已请求取消评估'); renderDetail(id); }
  catch (e) { toast('取消失败：' + e.message, 'err'); }
}
async function runEvalJob(id) {
  var ds = $('evalDs-' + id), eng = $('evalEngine-' + id), mx = $('evalMax-' + id);
  var p = {
    evalDatasetId: ds ? ds.value : '',
    engine: eng ? eng.value : 'auto',
    maxSamples: mx ? (parseInt(mx.value, 10) || 200) : 200
  };
  if (!p.evalDatasetId) { toast('请选择评估集', 'err'); return; }
  if (p.engine === 'import') {
    var txt = prompt('粘贴 predictions（JSONL 每行或 JSON 数组，每项含 prediction/predict，可选 id、gold）：');
    if (!txt) return;
    p.predictions = txt;
  }
  var judgeEl = $('evalJudge-' + id);
  if (judgeEl && judgeEl.checked) {
    var rubricEl = $('evalRubric-' + id), judgeNEl = $('evalJudgeN-' + id);
    p.judge = { enabled: true, rubric: rubricEl ? rubricEl.value : '', maxSamples: judgeNEl ? (parseInt(judgeNEl.value, 10) || 100) : 100 };
  }
  var scEl = $('evalScorers-' + id);
  if (scEl && scEl.value.trim()) p.customScorersText = scEl.value;
  try {
    var r = await api('/jobs/' + id + '/evaluate', 'POST', p);
    toast('评估任务已提交（' + (r.engine || p.engine) + '）', 'ok');
    renderDetail(id);
    pollEvalTask(id, r.taskId);
  } catch (e) { toast('评估启动失败：' + e.message, 'err'); }
}
async function runJudgeOnly(id) {
  var rubricEl = $('evalRubric-' + id), judgeNEl = $('evalJudgeN-' + id);
  var judge = { enabled: true, rubric: rubricEl ? rubricEl.value : '', maxSamples: judgeNEl ? (parseInt(judgeNEl.value, 10) || 100) : 100 };
  try {
    var r = await api('/jobs/' + id + '/evaluate/judge', 'POST', { judge: judge });
    toast('LLM 评审任务已提交', 'ok');
    renderDetail(id);
    pollEvalTask(id, r.taskId);
  } catch (e) { toast('LLM 评审启动失败：' + e.message, 'err'); }
}
async function pollEvalTask(id, taskId) {
  if (!taskId) return;
  for (var i = 0; i < 240; i++) {
    await new Promise(function (r) { setTimeout(r, 1500); });
    if (detailTab !== 'eval') return;
    try {
      var t = await api('/eval/tasks/' + taskId);
      if (!t.task) return;
      if (t.task.state === 'succeeded' || t.task.state === 'failed') {
        toast(t.task.state === 'succeeded' ? '评估完成 ' : '评估失败：' + (t.task.error || ''), t.task.state === 'succeeded' ? 'ok' : 'err');
        renderDetail(id);
        return;
      }
    } catch (e) { return; }
  }
}
function switchDetailTab(tab, id) {
  stopJobStream();
  detailTab = tab;
  detailLogState = { skip: 0, lines: 300 };
  renderDetail(id);
}
