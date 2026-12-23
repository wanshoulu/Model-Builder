'use strict';
// ── 数据集 ──
async function loadDatasets() {
  var data = await api('/datasets');
  state.datasets = data.datasets || [];
  renderDatasets();
  renderDatasetOptions();
}
function renderDatasets() {
  var wrap = $('dsList');
  if (!state.datasets.length) {
    wrap.innerHTML = '<div class="empty">' + ic('chart', 'e-icon') + '还没有数据集<br>点击"新建数据集"添加训练样本</div>';
    return;
  }
  wrap.innerHTML = state.datasets.map(function (d) {
    var kindName = { sft: '指令微调', preference: '偏好对齐', pretrain: '预训练', multimodal: '多模态', decision: '决策(类Jev)' }[d.kind] || d.kind;
    // 来源标识：优先读结构化 provenance，历史数据集由列表接口自动推断补齐
    var pv = d.provenance || {};
    var srcStyle = {
      synthesis: ['tag-violet', '合成'],
      import: ['tag-green', '导入'],
      open_source: ['tag-blue', '开源'],
      manual: ['tag-neutral', '手动'],
    }[pv.source] || ['tag-neutral', esc(dspSourceName(pv.source))];
    var src = ' <span class="tag ' + srcStyle[0] + '">' + srcStyle[1] + (pv.inferred ? '(推断)' : '') + '</span>';
    var funnelNote = pv.funnel ? ' · 质检通过 ' + (Number(pv.funnel.passRate) * 100).toFixed(0) + '%' : '';
    return '<div class="ds-item' + (state.selectedDatasetId === d.id ? ' selected' : '') + '" onclick="selectDataset(\'' + d.id + '\')">' +
      '<span class="kind-tag ' + d.kind + '">' + kindName + '</span>' + src +
      '<div class="d-main">' +
        '<div class="d-title">' + esc(d.name) + '</div>' +
        '<div class="d-meta">' + (d.count || 0) + ' 条样本 · ' + (d.formatting || 'alpaca') + ' 格式' + funnelNote + (d.description ? ' · ' + esc(d.description).slice(0, 50) : '') + '</div>' +
        (d.sha256 ? '<div class="d-meta" title="' + esc(d.sha256) + '">内容指纹 ' + esc(d.sha256.slice(0, 12)) + '…</div>' : '') +
      '</div>' +
      '<div class="s-ops">' +
        '<button class="btn btn-ghost btn-sm" onclick="event.stopPropagation();previewDs(\'' + d.id + '\')">预览</button>' +
        '<button class="btn btn-ghost btn-sm" onclick="event.stopPropagation();openVersionsDs(\'' + d.id + '\')">版本' + (d.latestVersion ? ' <span class="tag tag-blue">v' + d.latestVersion + '</span>' : '') + '</button>' +
        '<button class="btn btn-ghost btn-sm" onclick="event.stopPropagation();openReviewDs(\'' + d.id + '\')">审核</button>' +
        (d.kind === 'preference' ? '<button class="btn btn-ghost btn-sm" onclick="event.stopPropagation();openPrefDs(\'' + d.id + '\')">偏好标注</button>' : '') +
        '<button class="btn btn-ghost btn-sm" onclick="event.stopPropagation();piiScanDs(\'' + d.id + '\')">PII 扫描</button>' +
        '<button class="btn btn-danger btn-sm" onclick="event.stopPropagation();delDs(\'' + d.id + '\')">删除</button>' +
      '</div>' +
    '</div>';
  }).join('');
}
function selectDataset(id) {
  state.selectedDatasetId = id;
  renderDatasets();
  renderDatasetOptions();
  var d = state.datasets.find(function (x) { return x.id === id; });
  if (d) {
    $('cfgDataset').value = d.id;
    // 偏好数据集自动切 DPO 阶段提示
    if (d.kind === 'preference' && $('cfgStage').value === 'sft') {
      toast('该数据集是偏好类型，建议训练阶段选 DPO/ORPO/SimPO/KTO', 'err');
    }
  }
}
function renderDatasetOptions() {
  var options = state.datasets.map(function (d) {
    var kindName = { sft: '指令微调', preference: '偏好', pretrain: '预训练', multimodal: '多模态', decision: '决策' }[d.kind] || d.kind;
    return '<option value="' + d.id + '">' + esc(d.name) + '（' + kindName + ' · ' + (d.count || 0) + ' 条）</option>';
  }).join('');
  var sel = $('cfgDataset');
  sel.innerHTML = '<option value="">— 请选择 —</option>' + options;
  if (state.selectedDatasetId) sel.value = state.selectedDatasetId;
  var ev = $('cfgEvalDataset');
  if (ev) {
    var prev = ev.value;
    ev.innerHTML = '<option value="">— 与训练集相同（会有泄漏警告）—</option>' + options;
    ev.value = state.datasets.some(function (d) { return d.id === prev; }) ? prev : '';
  }
}
// ── 跨数据集去重 ──
var crossDedupSel = [];
function openCrossDedup() {
  crossDedupSel = [];
  $('cdReport').textContent = '';
  $('cdReportList').innerHTML = '';
  $('cdThreshold').value = '0.85';
  renderCrossDedupList();
  openModal('crossDedupModal');
}
function renderCrossDedupList() {
  var wrap = $('cdDsList');
  if (!state.datasets.length) { wrap.innerHTML = '<div class="empty">还没有数据集</div>'; return; }
  wrap.innerHTML = state.datasets.map(function (d) {
    var idx = crossDedupSel.indexOf(d.id);
    var sel = idx >= 0;
    var kindName = { sft: '指令微调', preference: '偏好', pretrain: '预训练', multimodal: '多模态', decision: '决策' }[d.kind] || d.kind;
    return '<div class="ds-item" style="cursor:default">' +
      '<input type="checkbox" style="width:auto" aria-label="选择 ' + esc(d.name) + '" ' + (sel ? 'checked ' : '') +
        'onchange="toggleCrossDedup(\'' + d.id + '\', this.checked)">' +
      '<span class="kind-tag ' + esc(d.kind) + '">' + kindName + '</span>' +
      '<div class="d-main">' +
        '<div class="d-title">' + esc(d.name) + (sel ? ' <span class="tag tag-blue">优先级 ' + (idx + 1) + '</span>' : '') + '</div>' +
        '<div class="d-meta">' + (d.count || 0) + ' 条样本</div>' +
      '</div>' +
      (sel ? '<div class="s-ops">' +
        '<button class="btn btn-ghost btn-sm" aria-label="上移" ' + (idx === 0 ? 'disabled ' : '') + 'onclick="moveCrossDedup(\'' + d.id + '\',-1)">↑</button>' +
        '<button class="btn btn-ghost btn-sm" aria-label="下移" ' + (idx === crossDedupSel.length - 1 ? 'disabled ' : '') + 'onclick="moveCrossDedup(\'' + d.id + '\',1)">↓</button>' +
      '</div>' : '') +
    '</div>';
  }).join('');
}
function toggleCrossDedup(id, checked) {
  var i = crossDedupSel.indexOf(id);
  if (checked && i < 0) crossDedupSel.push(id);
  if (!checked && i >= 0) crossDedupSel.splice(i, 1);
  renderCrossDedupList();
}
function moveCrossDedup(id, dir) {
  var i = crossDedupSel.indexOf(id);
  var j = i + dir;
  if (i < 0 || j < 0 || j >= crossDedupSel.length) return;
  var t = crossDedupSel[i]; crossDedupSel[i] = crossDedupSel[j]; crossDedupSel[j] = t;
  renderCrossDedupList();
}
function renderCrossDedupReport(res, applied) {
  var rep = res.report || {};
  var html = '比较 ' + (rep.datasetCount || 0) + ' 个数据集、共 ' + (rep.totalSamples || 0) + ' 条样本：发现 ' +
    (rep.duplicateSamples || 0) + ' 条跨数据集重复（' + (rep.pairCount || 0) + ' 对' +
    (rep.truncated ? '，明细已截断' : '') + '）';
  if (applied && res.applied) {
    html += '。已清理：' + res.applied.filter(function (x) { return x.removed > 0; })
      .map(function (x) { return esc(x.name) + ' 移除 ' + x.removed + ' 条'; }).join('；');
  }
  $('cdReport').textContent = html;
  var pairs = rep.pairs || [];
  if (!pairs.length) { $('cdReportList').innerHTML = '<div class="empty">没有发现跨数据集重复</div>'; return; }
  $('cdReportList').innerHTML = '<div class="dsp-table-wrap"><table class="dsp-table"><thead><tr>' +
    '<th>保留方（靠前数据集）</th><th>重复方（被清理）</th><th style="width:80px">相似度</th><th style="width:70px">类型</th>' +
    '</tr></thead><tbody>' +
    pairs.slice(0, 300).map(function (p) {
      return '<tr>' +
        '<td>' + esc(p.kept.datasetName) + ' #' + (p.kept.index + 1) + '<br><span style="color:var(--text2)">' + esc(p.kept.preview) + '</span></td>' +
        '<td>' + esc(p.dup.datasetName) + ' #' + (p.dup.index + 1) + '<br><span style="color:var(--text2)">' + esc(p.dup.preview) + '</span></td>' +
        '<td>' + Number(p.similarity).toFixed(3) + '</td>' +
        '<td>' + (p.type === 'exact' ? '精确' : '近似') + '</td>' +
      '</tr>';
    }).join('') + '</tbody></table></div>';
}
async function runCrossDedup(apply) {
  if (crossDedupSel.length < 2) { toast('请至少选择两个数据集', 'err'); return; }
  var thr = parseFloat($('cdThreshold').value);
  if (!isFinite(thr)) thr = 0.85;
  if (apply) {
    if (!confirm('将按优先级顺序删除靠后数据集中的重复样本，并更新数据集血缘与版本。确定继续？')) return;
  }
  try {
    var res = await api2('/api/dataset-tools/cross-dedup', 'POST', { datasetIds: crossDedupSel.slice(), threshold: thr, apply: !!apply });
    renderCrossDedupReport(res, apply);
    if (apply) {
      toast('已清理跨数据集重复样本');
      await loadDatasets();
      renderCrossDedupList();
    }
  } catch (e) { toast(e.message || '跨数据集去重失败', 'err'); }
}
// ── 数据集导入质检（模块A）──
function openImportModal() {
  $('impPath').value = ''; $('impContent').value = '';
  $('impTargetKind').value = ''; $('impLang').value = '';
  $('impSemFilter').checked = true;
  $('impDedupStrategy').value = 'drop';
  $('impMinScore').value = '0'; $('impJudge').checked = false;
  $('impJudgeBackend').value = 'cloud'; $('impJudgeLimit').value = '20'; $('impJudgeThreshold').value = '0.5';
  $('impEmbedFilter').checked = false; $('impEmbedBackend').value = 'cloud';
  $('impEmbedThreshold').value = '0.9'; $('impEmbedMax').value = '1000';
  $('impPathInfo').textContent = '';
  $('impReport').classList.add('hidden');
  $('impConvertBtn').disabled = true;
  impAnalyzed = null;
  impPathSamples = null;
  openModal('importModal');
}
// 质检参数（分析 / 转换共用同一套，保证"所见即所得"）
function impQualityParams() {
  var jt = parseFloat($('impJudgeThreshold').value);
  return {
    minScore: parseFloat($('impMinScore').value) || 0,
    dedupStrategy: ($('impDedupStrategy') && $('impDedupStrategy').value) || 'drop',
    llmJudge: $('impJudge').checked,
    judgeBackend: $('impJudgeBackend').value,
    judgeModel: $('impJudgeModel').value.trim() || undefined,
    judgeBaseUrl: $('impJudgeBaseUrl').value.trim() || undefined,
    judgeLimit: parseInt($('impJudgeLimit').value, 10) || 20,
    judgeThreshold: Number.isFinite(jt) ? jt : 0.5,
    embeddingDedup: $('impEmbedFilter') ? $('impEmbedFilter').checked : false,
    embeddingBackend: $('impEmbedBackend') ? $('impEmbedBackend').value : 'cloud',
    embeddingThreshold: parseFloat($('impEmbedThreshold') && $('impEmbedThreshold').value) || 0.9,
    embeddingMaxSamples: parseInt($('impEmbedMax') && $('impEmbedMax').value, 10) || undefined,
    embeddingModel: ($('impEmbedModel') && $('impEmbedModel').value.trim()) || undefined,
    embeddingBaseUrl: ($('impEmbedBaseUrl') && $('impEmbedBaseUrl').value.trim()) || undefined,
    embeddingApiKey: ($('impEmbedKey') && $('impEmbedKey').value.trim()) || undefined,
    embeddingPythonBin: ($('impEmbedPython') && $('impEmbedPython').value.trim()) || undefined,
  };
}
var impAnalyzed = null;
var impPathSamples = null;  // 从路径/上传加载的样本（analyze 时优先用）
// 拖拽事件绑定
(function () {
  document.addEventListener('DOMContentLoaded', function () {
    var drop = $('impDrop');
    if (!drop) return;
    ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, function (e) { e.preventDefault(); drop.style.borderColor = 'var(--blue)'; drop.style.background = 'var(--blue-soft)'; }));
    ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, function (e) { e.preventDefault(); drop.style.borderColor = 'var(--border2)'; drop.style.background = 'var(--soft)'; }));
    drop.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('impFile').click(); }
    });
    drop.addEventListener('drop', function (e) {
      var files = Array.from(e.dataTransfer.files || []).filter(f => /\.(json|jsonl|csv)$/i.test(f.name));
      if (!files.length) { toast('只支持 json / jsonl / csv 文件', 'err'); return; }
      uploadImportFiles(files);
    });
  });
})();
async function uploadImportFiles(files) {
  if (!files || !files.length) return;
  $('impPathInfo').innerHTML = ' 上传解析中（' + files.length + ' 个文件）…';
  try {
    var fd = new FormData();
    for (var i = 0; i < files.length; i++) fd.append('files', files[i]);
    var r = await fetch('/api/dataset-tools/upload', { method: 'POST', body: fd });
    var data = await r.json();
    if (!data.ok) throw new Error(data.error + (data.files ? '<br>' + data.files.filter(f => f.error).map(f => f.file + ': ' + f.error).join('<br>') : ''));
    impPathSamples = data.samples;
    var ok = data.files.filter(f => !f.error);
    var bad = data.files.filter(f => f.error);
    $('impPathInfo').innerHTML = '<span style="color:var(--green)"> 已加载 ' + data.samples.length + ' 条</span>（' + ok.length + ' 个文件' + (bad.length ? ' · <span style="color:var(--red)">' + bad.length + ' 个失败</span>' : '') + '）' +
      '<table style="margin-top:8px;width:100%;font-size:11px;border-collapse:collapse">' +
      '<tr><th style="text-align:left;padding:4px 8px;border-bottom:1px solid var(--border2)">文件</th><th style="text-align:right;padding:4px 8px;border-bottom:1px solid var(--border2)">条数</th><th style="text-align:left;padding:4px 8px;border-bottom:1px solid var(--border2)">状态</th></tr>' +
      data.files.map(f => '<tr><td style="padding:4px 8px">' + esc(f.file) + '</td><td style="padding:4px 8px;text-align:right">' + f.count + '</td><td style="padding:4px 8px;color:' + (f.error ? 'var(--red)' : 'var(--green)') + '">' + (f.error ? ' ' + esc(f.error.slice(0, 40)) : '') + '</td></tr>').join('') +
      '</table>';
    if (bad.length) toast(bad.length + ' 个文件解析失败', 'err');
    analyzeImport();
  } catch (e) {
    impPathSamples = null;
    $('impPathInfo').innerHTML = '<span style="color:var(--red)"> ' + esc(String(e.message).replace(/<br>/g, ' ')).slice(0, 150) + '</span>';
  }
}
async function loadFromPath() {
  var p = $('impPath').value.trim();
  if (!p) { toast('请填写本地路径', 'err'); return; }
  $('impPathInfo').textContent = '读取中…';
  try {
    var data = await api2('/api/dataset-tools/import-path', 'POST', { path: p });
    impPathSamples = data.samples;
    var ok = data.files.filter(f => !f.error);
    var bad = data.files.filter(f => f.error);
    $('impPathInfo').innerHTML = '<span style="color:var(--green)"> 已加载 ' + data.samples.length + ' 条</span>' +
      '（' + (data.isDir ? '文件夹 ' : '文件') + ' · ' + ok.length + ' 个文件' + (bad.length ? ' · <span style="color:var(--red)">' + bad.length + ' 个失败</span>' : '') + '）';
    if (bad.length) toast(bad.length + ' 个文件解析失败：' + bad[0].file + ' — ' + bad[0].error, 'err');
    // 顺手自动分析
    analyzeImport();
  } catch (e) {
    impPathSamples = null;
    $('impPathInfo').innerHTML = '<span style="color:var(--red)"> ' + esc(e.message) + '</span>';
  }
}
async function analyzeImport() {
  var samples = impPathSamples;
  if (!samples) {
    var content = $('impContent').value.trim();
    if (!content) { toast('请填写路径或粘贴数据内容', 'err'); return; }
    try {
      var isJsonl = content.indexOf('{"') === 0 && !content.trim().startsWith('[{');
      samples = isJsonl
        ? content.split('\n').filter(l => l.trim()).map(l => JSON.parse(l))
        : JSON.parse(content);
    } catch (e) { toast('内容解析失败：' + e.message, 'err'); return; }
  }
  $('impReport').classList.remove('hidden');
  $('impReport').innerHTML = '<div class="note">分析中（语义去重可能较慢）…</div>';
  try {
    var data = await api2('/api/dataset-tools/analyze', 'POST', Object.assign({
      samples: samples,
      targetKind: $('impTargetKind').value || undefined,
      targetLang: $('impLang').value || undefined,
      semanticThreshold: $('impSemFilter').checked ? undefined : 1.01,  // 关闭语义去重
    }, impQualityParams()));
    impAnalyzed = { samples: samples, layout: data.layout };
    var f = data.funnel;
    var qHtml = '';
    if (f.quality) {
      qHtml += '<br><b>质量评分（⑥）</b>：均值 ' + f.quality.average + '（中位 ' + f.quality.median + '，最低 ' + f.quality.min + '）· ' +
        f.quality.distribution.map(function (x) { return x.range + ':' + x.count; }).join(' / ') +
        (f.quality.threshold > 0 ? ' · 低于 ' + f.quality.threshold + ' 已拦截' : ' · 仅报告未拦截');
      if (f.quality.lowExamples && f.quality.lowExamples.length) {
        qHtml += '<br><span class="hint">低分信号：' + esc((f.quality.lowExamples[0].flags || []).join('、') || '—') + '</span>';
      }
    }
    if (f.llmJudge) {
      var j = f.llmJudge;
      qHtml += '<br><b>LLM 裁判（⑦）</b>：判定 ' + j.judgedOk + '/' + j.judged + ' 条（调用 ' + j.calls + ' 次 · 失败 ' + j.failed +
        ' · 未覆盖 ' + j.unjudged + '）· 均分 ' + (j.average == null ? '—' : j.average) + ' · 阈值 ' + j.threshold;
    }
    if (f.embeddingDedup) {
      var ed = f.embeddingDedup;
      qHtml += '<br><b>Embedding 语义去重（⑥b）</b>：' + (ed.failed
        ? '<span style="color:var(--red)">失败（样本已保留）：' + esc(ed.error || '未知错误') + '</span>'
        : '向量化 ' + ed.embedded + ' 条 · 去重 ' + ed.removed + ' 条 · 阈值 ' + ed.threshold + ' · 后端 ' + esc(ed.backend || '') +
          (ed.model ? ' / ' + esc(ed.model) : '') + (ed.skipped ? ' · 超出上限保留 ' + ed.skipped + ' 条' : ''));
    }
    $('impReport').innerHTML =
      '<div class="note note-ok">' +
        '<b>布局嗅探</b>：' + esc(data.layout.layout) + '（置信度 ' + Math.round(data.layout.confidence * 100) + '%）— ' + esc(data.layout.reason) + '<br>' +
        '<b>质检漏斗（7 段）</b>：' + f.total + ' 条 → <b>' + f.passed + ' 条</b> 通过（' + (f.passRate * 100).toFixed(0) + '%）<br>' +
        f.stages.filter(s => s.removed > 0).map(s => '· ' + esc(s.stage) + ' 拦 ' + s.removed + ' 条：' + esc(s.reason)).join('<br>') +
        thresholdHintHtml(f) +
        (f.mergedCount ? '<br><b>去重策略</b>：合并（' + f.mergedCount + ' 条重复样本并入保留样本）' : '') +
        qHtml +
      '</div>' +
      (data.preview.length ? '<div class="hint">通过样本预览：' + esc(String((data.preview[0] || {}).instruction || JSON.stringify(data.preview[0]).slice(0, 80))) + '…</div>' : '');
    $('impConvertBtn').disabled = f.passed === 0;
    toast('质检完成：' + f.passed + '/' + f.total + ' 通过', f.passed ? 'ok' : 'err');
  } catch (e) {
    $('impReport').innerHTML = '<div class="note note-err">解析失败：' + esc(e.message) + '</div>';
  }
}
async function convertImport() {
  if (!impAnalyzed) { toast('请先分析质检', 'err'); return; }
  var name = prompt('数据集名称：', '导入-' + impAnalyzed.layout.layout);
  if (!name) return;
  $('impConvertBtn').disabled = true;
  $('impConvertBtn').textContent = '转换中…';
  try {
    var data = await api2('/api/dataset-tools/convert', 'POST', Object.assign({
      samples: impAnalyzed.samples,
      targetKind: $('impTargetKind').value || undefined,
      targetLang: $('impLang').value || undefined,
      semanticThreshold: $('impSemFilter').checked ? undefined : 1.01,
      name: name,
    }, impQualityParams()));
    toast('已注册：' + data.dataset.name + '（' + data.dataset.count + '条）', 'ok');
    closeModal('importModal');
    await loadDatasets();
    switchView('dataset');
  } catch (e) { toast('转换失败：' + e.message, 'err'); }
  finally { $('impConvertBtn').disabled = false; $('impConvertBtn').textContent = '转换并注册'; }
}
