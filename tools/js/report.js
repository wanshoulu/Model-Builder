'use strict';
// ═══════════════════════════════════════════════════════════════════════════
// 实验报告 · 多实验对比分析
// 图表全部为内联 SVG 自绘（serif / 轴标签带量纲 / 去 top-right spines / 细网格），
// 数值由 /api/experiment-report/analyze 统一计算，前端不重算任何统计量。
// ═══════════════════════════════════════════════════════════════════════════
var rep = {
  runs: [], catalog: [], entries: [], savedReports: [],
  selected: new Set(), metricNames: [], result: null, diffOnly: false,
  ai: null, aiEngines: [], aiTaskId: null, aiTimer: null, aiStale: false
};
var repCfgTimer = null;

async function repApi(p, method, body) {
  var opts = { method: method || 'GET', headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined) opts.body = JSON.stringify(body);
  var resp = await fetch('/api/experiment-report' + p, opts);
  var d = null;
  try { d = await resp.json(); } catch (e) { d = null; }
  if (!resp.ok || (d && d.ok === false)) throw new Error((d && d.error) || ('HTTP ' + resp.status));
  return d;
}
function repEsc(s) { return esc(s); }
function repNum(v, d) {
  if (v == null || !isFinite(v)) return '—';
  d = d == null ? 4 : d;
  if (Math.abs(v) >= 10000) return Number(v.toFixed(0)).toString();
  return Number(v.toFixed(d)).toString();
}
function repTick(v) {
  var a = Math.abs(v);
  return a >= 1000 ? v.toFixed(0) : a >= 100 ? v.toFixed(1) : a >= 1 ? v.toFixed(2) : v.toFixed(3);
}
function repColorAlpha(hex, a) {
  var h = String(hex || '#2060cc').replace('#', '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  var n = parseInt(h, 16);
  return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
}

// ── 数据加载与选择器 ──
async function loadReportData() {
  var res = await Promise.all([
    repApi('/runs'), repApi('/metrics'), repApi('/reports'),
    repApi('/ai/engines').catch(function () { return { engines: [] }; })
  ]);
  rep.runs = res[0].runs || [];
  rep.catalog = res[0].catalog || [];
  rep.entries = res[1].entries || [];
  rep.savedReports = res[2].reports || [];
  rep.aiEngines = res[3].engines || [];
  renderAiEngines();
  if (!rep.selected.size) {
    // 默认：优先勾选有录入指标的 run；一条都没有时勾选全部本机训练任务
    var withMetrics = rep.runs.filter(function (r) { return r.metricCount > 0; });
    (withMetrics.length ? withMetrics : rep.runs.filter(function (r) { return r.origin === 'job'; }))
      .slice(0, 20).forEach(function (r) { rep.selected.add(r.id); });
  }
  var validIds = new Set(rep.runs.map(function (r) { return r.id; }));
  Array.from(rep.selected).forEach(function (id) { if (!validIds.has(id)) rep.selected.delete(id); });
  renderRunPicker();
  syncMetricChips();
  renderMetricTable();
  renderSavedReports();
}
function selectedCatalog() {
  return rep.catalog.filter(function (c) {
    return c.runIds.some(function (id) { return rep.selected.has(id); });
  });
}
function syncMetricChips() {
  var avail = selectedCatalog();
  var names = new Set(avail.map(function (c) { return c.name; }));
  rep.metricNames = rep.metricNames.filter(function (n) { return names.has(n); });
  if (!rep.metricNames.length) {
    // 默认优先选人工/导入的精度指标，最多 3 个；否则退回 loss 类自动指标
    var user = avail.filter(function (c) { return c.source !== 'auto'; }).slice(0, 3);
    var pick = (user.length ? user : avail.slice(0, 3)).map(function (c) { return c.name; });
    rep.metricNames = pick;
  }
  var html = avail.map(function (c) {
    var on = rep.metricNames.indexOf(c.name) >= 0;
    var src = c.source === 'auto-eval' ? '自动评估' : (c.source === 'auto' ? '日志' : '录入');
    var tip = c.source === 'auto-eval' ? '训练后独立留出集自动评估（带 n、评估集指纹与 Wilson CI）'
      : (c.source === 'auto' ? '训练日志代理指标（非留出集精度）' : '录入 / 导入指标');
    return '<span class="rep-chip' + (on ? ' on' : '') + '" data-metric="' + repEsc(c.name) + '" onclick="repToggleMetric(this.dataset.metric)" title="' + repEsc(tip) + '">' +
      (on ? ' ' : '+ ') + repEsc(c.name) + (c.unit ? ' <span class="u">' + repEsc(c.unit) + '</span>' : '') +
      ' <span class="u">' + src + '</span></span>';
  }).join('');
  $('repMetricChips').innerHTML = html || '<span class="rep-mini">暂无指标：勾选运行后录入评估指标，或选择带 loss 曲线的训练任务。</span>';
}
function repToggleMetric(name) {
  var i = rep.metricNames.indexOf(name);
  if (i >= 0) { if (rep.metricNames.length === 1) { toast('至少保留一个指标', 'err'); return; } rep.metricNames.splice(i, 1); }
  else {
    if (rep.metricNames.length >= 7) { toast('最多同时分析 7 个指标（雷达图轴数上限）', 'err'); return; }
    rep.metricNames.push(name);
  }
  syncMetricChips();
  repOnConfigChange();
}
function renderRunPicker() {
  var rows = rep.runs.map(function (r) {
    var on = rep.selected.has(r.id);
    var badge = r.origin === 'external' ? '<span class="rep-badge ext">外部导入</span>' : '';
    if ((r.autoMetrics || []).some(function (m) { return m.source === 'auto-eval'; })) {
      badge += '<span class="rep-badge" style="background:var(--green-soft);color:var(--green);margin-left:4px">已评估</span>';
    }
    var finalLoss = (r.autoMetrics || []).find(function (m) { return m.name === 'Final Train Loss'; });
    return '<tr>' +
      '<td><input type="checkbox" ' + (on ? 'checked' : '') + ' onchange="repToggleRun(\'' + r.id + '\',this.checked)"></td>' +
      '<td class="wrap"><b>' + repEsc(r.name) + '</b>' + badge + '<div class="sub">' + repEsc(r.id) + ' · ' + repEsc(r.status) + '</div></td>' +
      '<td title="' + repEsc(r.model || '') + '">' + repEsc(repShort(r.model, 14)) + '</td><td>' + repEsc(r.engine) + '</td>' +
      '<td title="' + repEsc(r.task || r.dataset || '') + '">' + repEsc(repShort(r.task || r.dataset, 18)) + '</td>' +
      '<td class="num">' + (finalLoss ? repNum(finalLoss.value, 4) : '—') + '</td>' +
      '<td class="num">' + r.metricCount + '</td>' +
      '</tr>';
  }).join('');
  $('repRunTable').innerHTML = '<thead><tr><th></th><th>运行</th><th>模型</th><th>引擎</th><th>任务 / 数据集</th><th>final loss</th><th>指标数</th></tr></thead><tbody>' +
    (rows || '<tr><td colspan="7" class="rep-empty">暂无运行</td></tr>') + '</tbody>';
  $('repPickCount').textContent = '已选 ' + rep.selected.size + ' / ' + rep.runs.length;
}
function repToggleRun(id, checked) {
  if (checked) rep.selected.add(id); else rep.selected.delete(id);
  renderRunPicker(); syncMetricChips(); repOnConfigChange();
}
function repSelectAll(v) {
  rep.selected = v ? new Set(rep.runs.map(function (r) { return r.id; })) : new Set();
  renderRunPicker(); syncMetricChips(); repOnConfigChange();
}
function renderMetricTable() {
  var byId = {}; rep.runs.forEach(function (r) { byId[r.id] = r; });
  var rows = rep.entries.slice().reverse().map(function (e) {
    var rn = byId[e.runId] ? byId[e.runId].name : e.runId;
    return '<tr><td>' + repEsc(rn) + '</td><td><b>' + repEsc(e.name) + '</b></td><td class="num">' + repNum(e.value, 4) + '</td>' +
      '<td>' + repEsc(e.unit || '—') + '</td><td>' + repEsc(e.task || '—') + '</td><td class="num">' + (e.seed == null ? '—' : e.seed) + '</td>' +
      '<td class="num">' + (e.n == null ? '—' : e.n) + '</td><td>' + repEsc(e.direction === 'lower' ? '越小越好' : '越大越好') + '</td>' +
      '<td>' + repEsc(e.source === 'manual' ? '手工录入' : '导入') + '</td>' +
      '<td><button class="btn btn-ghost btn-sm" onclick="deleteMetric(\'' + e.id + '\')">删除</button></td></tr>';
  }).join('');
  $('repMetricTable').innerHTML = '<thead><tr><th>运行</th><th>指标</th><th>数值</th><th>单位</th><th>任务</th><th>seed</th><th>n</th><th>方向</th><th>来源</th><th></th></tr></thead><tbody>' +
    (rows || '<tr><td colspan="10" class="rep-empty">还没有评估指标。训练曲线可以直接对比，但精度结论需要在这里录入或导入评测结果。</td></tr>') + '</tbody>';
  $('repMetricCount').textContent = '共 ' + rep.entries.length + ' 条';
}
function renderSavedReports() {
  var sel = $('repSaved');
  sel.innerHTML = '<option value="">已保存报告…</option>' + rep.savedReports.map(function (r) {
    return '<option value="' + r.id + '">' + repEsc(r.name) + ' · ' + new Date(r.createdAt).toLocaleDateString('zh-CN') + '</option>';
  }).join('');
}

// ── 生成报告 ──
function repConfig() {
  var hist = $('repHist').value;
  return {
    runIds: Array.from(rep.selected),
    metricNames: rep.metricNames.slice(),
    groupBy: $('repGroupBy').value,
    xMode: $('repXMode').value,
    emaAlpha: Number($('repEma').value),
    histogramMethod: /^\d+$/.test(hist) ? Number(hist) : hist,
    bandType: $('repBand').value
  };
}
function repOnConfigChange() {
  if (!rep.result) return;
  clearTimeout(repCfgTimer);
  repCfgTimer = setTimeout(function () { generateReport(true); }, 280);
}
async function generateReport(silent) {
  if (!rep.selected.size) { toast('请至少勾选一条实验运行', 'err'); return; }
  if (!rep.metricNames.length) { toast('请至少选择一个指标', 'err'); return; }
  try {
    var r = await repApi('/analyze', 'POST', repConfig());
    rep.result = r;
    if (rep.ai) rep.aiStale = true;   // AI 叙述基于上一次结果，配置变更后明确标记过期
    renderRepAll();
    if (!silent) toast('对比报告已生成（' + r.runs.length + ' 条运行 / ' + r.groups.length + ' 组）', 'ok');
  } catch (e) { toast('生成失败：' + e.message, 'err'); }
}
function renderRepHeader(r) {
  var m = r.meta || {};
  var parts = [
    (r.runs || []).length + ' 条运行',
    (r.groups || []).length + ' 个分组',
    (m.metricNames || []).length + ' 个指标'
  ];
  if (m.primary) parts.push('主指标 ' + m.primary);
  if (m.xLabel) parts.push('x 轴 ' + m.xLabel);
  $('repResultMeta').textContent = parts.join('   ·   ');
}
function renderRepAll() {
  if (!rep.result) return;
  $('repResults').classList.remove('hidden');
  $('repEmptyState').classList.add('hidden');
  renderRepHeader(rep.result);
  renderRepWarnings(rep.result);
  renderRepSummary(rep.result);
  renderRepTests(rep.result);
  renderRepAb(rep.result);
  renderRepJudge(rep.result);
  renderCurveChart(rep.result);
  renderBarChart(rep.result);
  renderHistChart(rep.result);
  renderRadarChart(rep.result);
  renderParallelChart(rep.result);
  renderRepAbChart(rep.result);
  renderRepTable();
  renderRepMethods(rep.result);
  renderAiReport();
}

// ── 指标录入 / 导入 ──
function openMetricModal(runId) {
  $('metRun').innerHTML = rep.runs.map(function (r) {
    return '<option value="' + r.id + '"' + (r.id === runId ? ' selected' : '') + '>' + repEsc(r.name) + '</option>';
  }).join('') || '<option value="">（暂无运行）</option>';
  $('metName').value = ''; $('metValue').value = ''; $('metSeed').value = ''; $('metN').value = '';
  $('metNote').value = ''; $('metTask').value = '';
  openModal('metricModal');
}
async function submitMetric() {
  var body = {
    runId: $('metRun').value, name: $('metName').value.trim(), value: $('metValue').value,
    unit: $('metUnit').value.trim(), seed: $('metSeed').value, n: $('metN').value,
    task: $('metTask').value.trim(), direction: $('metDirection').value, note: $('metNote').value.trim(),
    source: 'manual'
  };
  if (!body.runId || !body.name || body.value === '') { toast('运行、指标名、数值为必填', 'err'); return; }
  try {
    var d = await repApi('/metrics', 'POST', body);
    if (!d.added) { toast('数值必须是有效数字', 'err'); return; }
    closeModal('metricModal');
    toast('已录入指标（来源：手工录入）', 'ok');
    var hadResult = !!rep.result;
    rep.result = null;
    await loadReportData();
    if (hadResult) await generateReport(true);
  } catch (e) { toast(e.message, 'err'); }
}
async function deleteMetric(id) {
  try {
    var hadResult = !!rep.result;
    await repApi('/metrics/delete', 'POST', { ids: [id] });
    rep.result = null; await loadReportData(); toast('已删除');
    if (hadResult) await generateReport(true);
  } catch (e) { toast(e.message, 'err'); }
}
function openRepImportModal() { $('repImportInfo').textContent = ''; openModal('repImportModal'); }
function fillRepImportExample() {
  $('repImportText').value = [
    'run,metric,value,unit,task,seed,n',
    '示例A-LoRA-r8,accuracy,0.812,ratio,bank-intent,1,200',
    '示例A-LoRA-r8,accuracy,0.825,ratio,bank-intent,2,200',
    '示例A-LoRA-r8,accuracy,0.807,ratio,bank-intent,3,200',
    '示例B-LoRA-r16,accuracy,0.876,ratio,bank-intent,1,200',
    '示例B-LoRA-r16,accuracy,0.884,ratio,bank-intent,2,200',
    '示例B-LoRA-r16,accuracy,0.871,ratio,bank-intent,3,200'
  ].join('\n');
  $('repImportInfo').textContent = '这是格式演示数据，导入后会出现名为「示例A/B」的外部运行；请勿当作真实实验结论。';
}
async function submitRepImport() {
  var text = $('repImportText').value;
  if (!text.trim()) { toast('请粘贴 CSV 或 JSON 内容', 'err'); return; }
  try {
    var runEl = $('repImportRun');
    var d = await repApi('/metrics/import', 'POST', { text: text, run: runEl ? runEl.value.trim() : '' });
    closeModal('repImportModal');
    toast('导入 ' + d.added + ' 条指标（解析 ' + d.parsed + ' 行）', 'ok');
    rep.result = null;
    rep.metricNames = [];
    await loadReportData();
    repSelectAll(true);
    await generateReport(true);
  } catch (e) { $('repImportInfo').textContent = '导入失败：' + e.message; toast(e.message, 'err'); }
}

// ── 报告快照 / 导出 ──
async function saveReport() {
  if (!rep.result) { toast('请先生成对比报告', 'err'); return; }
  var name = prompt('报告名称', '实验对比 ' + new Date().toLocaleString('zh-CN'));
  if (!name) return;
  try {
    await repApi('/reports', 'POST', {
      name: name, config: repConfig(), result: rep.result,
      ai: rep.ai && rep.ai.markdown ? { markdown: rep.ai.markdown, model: rep.ai.model, generatedAt: rep.ai.generatedAt } : null
    });
    var d = await repApi('/reports'); rep.savedReports = d.reports; renderSavedReports();
    $('repSaved').value = d.reports[0] ? d.reports[0].id : '';
    toast('报告快照已保存', 'ok');
  } catch (e) { toast(e.message, 'err'); }
}
async function loadSavedReport() {
  var id = $('repSaved').value;
  if (!id) { toast('请先选择一份已保存的报告', 'err'); return; }
  try {
    var d = await repApi('/reports/' + encodeURIComponent(id));
    var r = d.report;
    if (!r.result) { toast('该报告没有内容快照', 'err'); return; }
    var c = r.config || {};
    if (c.groupBy != null) $('repGroupBy').value = c.groupBy;
    if (c.xMode != null) $('repXMode').value = c.xMode;
    if (c.histogramMethod != null) $('repHist').value = c.histogramMethod;
    if (c.bandType != null) $('repBand').value = c.bandType;
    if (c.emaAlpha != null) { $('repEma').value = c.emaAlpha; $('repEmaVal').textContent = Number(c.emaAlpha).toFixed(2); }
    rep.selected = new Set(c.runIds || []);
    rep.metricNames = (c.metricNames || []).slice();
    rep.result = r.result;
    rep.ai = r.ai && r.ai.markdown ? Object.assign({}, r.ai) : null;
    rep.aiStale = false;
    renderRunPicker(); syncMetricChips(); renderRepAll();
    toast('已打开报告：' + r.name, 'ok');
  } catch (e) { toast(e.message, 'err'); }
}
async function deleteSavedReport() {
  var id = $('repSaved').value;
  if (!id) return;
  if (!confirm('确认删除这份报告快照？')) return;
  try {
    await repApi('/reports/delete', 'POST', { id: id });
    var d = await repApi('/reports'); rep.savedReports = d.reports; renderSavedReports();
    toast('已删除');
  } catch (e) { toast(e.message, 'err'); }
}
function downloadText(filename, text, mime) {
  var blob = new Blob([text], { type: (mime || 'text/plain') + ';charset=utf-8' });
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a'); a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
}
async function exportReport(fmt) {
  if (!rep.result) { toast('请先生成对比报告', 'err'); return; }
  try {
    var d = await repApi('/export', 'POST', { result: rep.result, format: fmt });
    downloadText(d.filename, (fmt === 'csv' ? '\ufeff' : '') + d.text, fmt === 'csv' ? 'text/csv' : 'text/markdown');
    toast('已导出 ' + d.filename, 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

// ═══ AI 叙述报告（大模型加工层）═══════════════════════════════════════════
// 契约：结构化事实包由后端构造，数值来自 experiment-stats.js；模型只输出固定
// schema 的中文叙述，输出前经「引用键路径 + 数值白名单」fail-closed 校验；
// 章节结构与统计口径由后端模板确定性渲染，不随模型输出漂移。
function renderAiEngines() {
  var sel = $('repAiModel'); if (!sel) return;
  var cur = sel.value;
  sel.innerHTML = '<option value="">自动选择模型</option>' +
    rep.aiEngines.map(function (e) { return '<option value="' + repEsc(e.id) + '">' + repEsc(e.label) + '</option>'; }).join('');
  if (rep.aiEngines.some(function (e) { return e.id === cur; })) sel.value = cur;
  if (!rep.aiEngines.length) repAiSetStatus('未检测到云模型密钥（QWEN_KEY 等）；AI 叙述不可用，统计分析与图表不受影响。', 'err');
}
function repAiSetStatus(text, cls) {
  var el = $('repAiStatus'); if (!el) return;
  el.textContent = text;
  el.className = 'rep-ai-status' + (cls ? ' ' + cls : '');
}
/** 极简 Markdown → HTML（先转义再解析标记，避免注入） */
function repInlineMd(t) {
  return repEsc(String(t || ''))
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}
function repMdToHtml(md) {
  var lines = String(md || '').split('\n');
  var out = [], tbl = [], quote = [], list = null;
  function cells(r) { return r.replace(/^\||\|$/g, '').split('|').map(function (c) { return c.trim(); }); }
  function flushTbl() {
    if (!tbl.length) return;
    var rows = tbl.filter(function (r) { return !/^\|[\s|:-]+\|$/.test(r); });
    if (rows.length) {
      var h = '<div class="rep-scroll"><table class="rep-table"><thead><tr>' +
        cells(rows[0]).map(function (c) { return '<th>' + repInlineMd(c) + '</th>'; }).join('') + '</tr></thead><tbody>';
      rows.slice(1).forEach(function (r) {
        h += '<tr>' + cells(r).map(function (c) { return '<td>' + repInlineMd(c) + '</td>'; }).join('') + '</tr>';
      });
      out.push(h + '</tbody></table></div>');
    }
    tbl = [];
  }
  function flushList() { if (list) { out.push('</' + list + '>'); list = null; } }
  function flushQuote() {
    if (!quote.length) return;
    out.push('<blockquote>' + quote.map(function (q) { return '<div>' + repInlineMd(q) + '</div>'; }).join('') + '</blockquote>');
    quote = [];
  }
  function flushAll() { flushTbl(); flushList(); flushQuote(); }
  lines.forEach(function (ln) {
    var s = String(ln).trim();
    if (!s) { flushAll(); return; }
    if (/^\|/.test(s)) { flushList(); flushQuote(); tbl.push(s); return; }
    flushTbl(); flushQuote();
    var h = s.match(/^(#{1,4})\s+(.*)$/);
    if (h) { flushList(); var lv = Math.min(h[1].length + 1, 6); out.push('<h' + lv + '>' + repInlineMd(h[2]) + '</h' + lv + '>'); return; }
    if (/^>/.test(s)) { flushList(); quote.push(s.replace(/^>\s*/, '')); return; }
    var ul = s.match(/^[-*]\s+(.*)$/), ol = s.match(/^\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      var tag = ul ? 'ul' : 'ol';
      if (list !== tag) { flushList(); list = tag; out.push('<' + tag + '>'); }
      out.push('<li>' + repInlineMd((ul || ol)[1]) + '</li>'); return;
    }
    flushList();
    if (/^(-{3,}|\*{3,})$/.test(s)) { out.push('<hr>'); return; }
    out.push('<p>' + repInlineMd(s) + '</p>');
  });
  flushAll();
  return out.join('\n');
}
function renderAiReport() {
  var meta = $('repAiMeta'), body = $('repAiBody'), acts = $('repAiActions');
  if (!meta || !body || !acts) return;
  if (!rep.ai || !rep.ai.markdown) {
    meta.innerHTML = ''; acts.innerHTML = '';
    body.innerHTML = '<div class="rep-ai-placeholder"><b>完整实验报告 · 大模型叙述加工</b>' +
      '<p>把结构化统计结果交给大模型撰写中文叙述，按固定章节渲染成可读的完整报告。数值与统计口径仍由代码确定性产出。</p>' +
      '<p class="rep-mini">叙述层标注「AI 生成 · 未经人工复核」，结论以统计表为准。</p></div>';
    return;
  }
  var v = rep.ai.validation || {};
  var ok = v.ok !== false;
  var vtext = ok
    ? '证据回锚校验：<b>通过</b>（引用键 ' + (v.refsChecked || 0) + ' 个 / 合法数值 ' + (v.numbersChecked || 0) + ' 个）'
    : '证据回锚校验：<b style="color:var(--red)">未完全通过</b> · 无出处数值已由程序剔除' +
      (v.removed && v.removed.length ? '（' + repEsc(v.removed.slice(0, 6).join('、')) + '）' : '') +
      ' · 引用键 ' + (v.refsChecked || 0) + ' 个';
  meta.innerHTML = '<div class="rep-ai-meta"><b>AI 生成 · 未经人工复核</b>　模型：<b>' + repEsc(rep.ai.model || '—') + '</b>　' +
    vtext + '　耗时 ' + repNum((rep.ai.elapsedMs || 0) / 1000, 1) + ' s' +
    (rep.aiStale ? '　<span style="color:var(--red)"><b>配置已变更，本叙述基于上一次分析结果，建议重新生成</b></span>' : '') +
    '<br>所有统计数值来自平台统计内核；模型只撰写叙述，不参与计算。第 5 节统计表与页面汇总表为数值结论的唯一依据。</div>';
  body.innerHTML = '<article class="rep-md">' + repMdToHtml(rep.ai.markdown) + '</article>';
  acts.innerHTML = '<button class="btn btn-ghost btn-sm" onclick="copyAiMarkdown()">复制 Markdown</button>' +
    '<button class="btn btn-quiet btn-sm" onclick="downloadAiMarkdown()">下载 AI 报告 (.md)</button>' +
    '<button class="btn btn-quiet btn-sm" onclick="clearAiReport()">清除叙述</button>';
}
function copyAiMarkdown() {
  if (!rep.ai) return;
  var text = rep.ai.markdown;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(function () { toast('已复制 Markdown', 'ok'); })
      .catch(function () { toast('复制失败，请用「下载」', 'err'); });
  } else { downloadAiMarkdown(); }
}
function downloadAiMarkdown() {
  if (!rep.ai) return;
  downloadText('experiment-report-ai.md', rep.ai.markdown, 'text/markdown');
}
function clearAiReport() {
  rep.ai = null; rep.aiStale = false;
  renderAiReport(); repAiSetStatus('已清除 AI 叙述，结构化报告保持不变。', '');
}
async function generateAiReport() {
  if (!rep.result) { toast('请先生成对比报告', 'err'); return; }
  var btn = $('repAiGenBtn'); if (btn) btn.disabled = true;
  repAiSetStatus('正在构造结构化事实包并提交…', '');
  try {
    var d = await repApi('/ai/generate', 'POST', { result: rep.result, model: $('repAiModel') ? ($('repAiModel').value || undefined) : undefined });
    rep.aiTaskId = d.taskId;
    repAiSetStatus('任务已提交（模型 ' + d.model + '），大模型撰写叙述中…', '');
    if (rep.aiTimer) clearTimeout(rep.aiTimer);
    await pollAiTask();
  } catch (e) {
    if (btn) btn.disabled = false;
    repAiSetStatus('生成失败：' + e.message, 'err');
    toast(e.message, 'err');
  }
}
async function pollAiTask() {
  if (!rep.aiTaskId) return;
  try {
    var d = await repApi('/ai/task/' + encodeURIComponent(rep.aiTaskId));
    var t = d.task;
    if (t.status === 'running') {
      repAiSetStatus((t.progress || '处理中') + '…', '');
      rep.aiTimer = setTimeout(pollAiTask, 1500);
      return;
    }
    var btn = $('repAiGenBtn'); if (btn) btn.disabled = false;
    if (t.status === 'failed') {
      repAiSetStatus('证据回锚校验或模型调用失败：' + (t.error || '未知错误'), 'err');
      toast(t.error || 'AI 报告生成失败', 'err');
      return;
    }
    rep.ai = {
      markdown: t.markdown, model: t.model, validation: t.validation,
      elapsedMs: t.elapsedMs, generatedAt: t.finishedAt, evidence: t.evidence
    };
    rep.aiStale = false;
    var vok = !t.validation || t.validation.ok !== false;
    repAiSetStatus(vok ? '完成 · 证据回锚校验通过（引用键 / 数值白名单）'
      : '完成 · 部分数值未通过回锚校验，已由程序剔除并在报告中标注', vok ? 'ok' : '');
    renderAiReport();
    toast('AI 完整报告已生成', 'ok');
  } catch (e) {
    var b = $('repAiGenBtn'); if (b) b.disabled = false;
    repAiSetStatus('轮询失败：' + e.message, 'err');
  }
}
async function exportFullReport() {
  if (!rep.result) { toast('请先生成对比报告', 'err'); return; }
  if (!rep.ai || !rep.ai.markdown) { toast('请先生成 AI 完整报告；仅需结构化结果可用「导出 Markdown」', 'err'); return; }
  try {
    var d = await repApi('/export', 'POST', { result: rep.result, format: 'markdown' });
    var text = rep.ai.markdown + '\n\n---\n\n# 附录 C · 平台结构化导出（确定性）\n\n' + d.text;
    downloadText('experiment-report-full.md', text, 'text/markdown');
    toast('已导出完整报告（AI 叙述 + 结构化附录）', 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

// ── 文本型结果渲染 ──
function renderRepWarnings(r) {
  var w = r.warnings || [];
  $('repWarnings').innerHTML = w.length
    ? '<div class="rep-warn"><b> ' + w.length + ' 条注意事项</b><ul>' + w.map(function (x) { return '<li>' + repEsc(x) + '</li>'; }).join('') + '</ul></div>'
    : '<div class="val-report ok"><div class="v-title"> 未发现可比性问题</div>所选运行的模型 / 数据集 / 任务口径一致。</div>';
}
function renderRepSummary(r) {
  var html = '<div class="rep-stat-grid">' +
    '<div class="rep-stat"><div class="n">' + r.runs.length + '</div><div class="l">实验运行</div></div>' +
    '<div class="rep-stat"><div class="n">' + r.groups.length + '</div><div class="l">对比分组</div></div>' +
    '<div class="rep-stat"><div class="n">' + r.meta.metricNames.length + '</div><div class="l">分析指标</div></div>' +
    '<div class="rep-stat"><div class="n">' + r.curves.length + '</div><div class="l">含 loss 曲线</div></div>' +
    '</div>';
  r.meta.metricNames.forEach(function (name) {
    var cat = r.catalog.find(function (c) { return c.name === name; }) || {};
    var list = r.stats[name] || [];
    var means = list.map(function (g) { return g.stats.mean; }).filter(function (v) { return v != null; });
    var best = means.length ? (cat.direction === 'lower' ? Math.min.apply(null, means) : Math.max.apply(null, means)) : null;
    html += '<div class="rep-metric-title">' + repEsc(name) + (cat.unit ? ' <span class="rep-mini">(' + repEsc(cat.unit) + ')</span>' : '') +
      ' <span class="rep-mini">' + (cat.direction === 'lower' ? '越小越好' : '越大越好') + ' · ' + (cat.source === 'auto' ? '训练日志自动指标' : '录入 / 导入') + '</span></div>';
    html += '<div class="rep-scroll"><table class="rep-table"><thead><tr><th>分组</th><th>n</th><th>mean</th><th>sd (ddof=1)</th><th>95% CI (t)</th><th>min</th><th>max</th></tr></thead><tbody>';
    html += list.map(function (g) {
      var s = g.stats;
      var isBest = best != null && s.mean === best;
      return '<tr class="' + (isBest ? 'best' : '') + '"><td><span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:' + g.color + ';margin-right:6px"></span>' + repEsc(g.label) + (isBest ? ' ' : '') + '</td>' +
        '<td class="num">' + s.n + '</td><td class="num">' + repNum(s.mean) + '</td><td class="num">' + repNum(s.sd) + '</td>' +
        '<td class="num">' + (s.ci95 ? '[' + repNum(s.ci95[0]) + ', ' + repNum(s.ci95[1]) + ']' : '—') + '</td>' +
        '<td class="num">' + repNum(s.min) + '</td><td class="num">' + repNum(s.max) + '</td></tr>';
    }).join('') + '</tbody></table></div>';
  });
  $('repSummary').innerHTML = html;
}
function renderRepTests(r) {
  var t = r.tests || [];
  if (!t.length) {
    $('repTests').innerHTML = '<div class="rep-mini">当前只有 ' + r.groups.length + ' 组，没有组间比较。切换「分组维度」（如 task / model / loraRank）后即可做显著性检验。</div>';
    return;
  }
  var html = '<div class="rep-scroll"><table class="rep-table"><thead><tr><th>对比 (A vs B)</th><th>检验</th><th>nA / nB</th><th>差值 A−B</th><th>p</th><th>Bonferroni α</th><th>显著</th><th>Cohen\'s d</th></tr></thead><tbody>';
  html += t.map(function (x) {
    var s = x.result || {};
    return '<tr><td>' + repEsc(x.groupA) + ' vs ' + repEsc(x.groupB) + '</td>' +
      '<td>' + repEsc(s.test || '不适用') + '<div class="rep-mini">' + (x.mode === 'paired' ? '同 seed 配对' : '未配对（seed 无法对齐）') + '</div></td>' +
      '<td class="num">' + x.nA + ' / ' + x.nB + '</td><td class="num">' + repNum(s.meanDiff) + '</td>' +
      '<td class="num">' + (s.p == null ? '—' : s.p.toFixed(5)) + '</td><td class="num">' + repNum(x.alphaCorrected, 5) + '</td>' +
      '<td>' + (x.significant ? '<b style="color:var(--green)">是</b>' : '否') + '</td><td class="num">' + repNum(s.cohensD, 3) + '</td></tr>';
  }).join('') + '</tbody></table></div>';
  html += '<div class="rep-mini" style="margin-top:6px">' + t.map(function (x) { return repEsc(x.note); }).filter(function (v, i, a) { return a.indexOf(v) === i; }).join(' ') + '</div>';
  $('repTests').innerHTML = html;
}
function renderRepAb(r) {
  var ab = r.ab || [];
  var box = $('repAb');
  if (!box) return;
  if (!ab.length) {
    box.innerHTML = '<div class="rep-mini">A/B 对比：需要至少 2 条运行且两条运行都含同一指标。任意运行与任意指标两两比较，结果在这里与 CSV/Markdown 导出中同时给出。</div>';
    return;
  }
  var html = '<h4 style="margin:0 0 8px;font-size:13px">A/B 两两对比（任意两条运行 × 每个已选指标）</h4>';
  html += '<div class="rep-scroll"><table class="rep-table"><thead><tr><th>指标</th><th>运行 A</th><th>运行 B</th><th>检验</th><th>nA / nB</th><th>均值 A</th><th>均值 B</th><th>差值 A−B</th><th>相对差</th><th>p</th><th>Bonferroni α</th><th>显著</th></tr></thead><tbody>';
  html += ab.map(function (a) {
    var s = a.result || {};
    return '<tr><td>' + repEsc(a.metric) + '</td><td>' + repEsc(a.labelA) + '</td><td>' + repEsc(a.labelB) + '</td>' +
      '<td>' + repEsc(s.test || '不适用') + '<div class="rep-mini">' + (a.mode === 'paired' ? '同 seed 配对' : 'Welch 非配对') + '</div></td>' +
      '<td class="num">' + a.nA + ' / ' + a.nB + '</td>' +
      '<td class="num">' + repNum(a.meanA) + '</td><td class="num">' + repNum(a.meanB) + '</td>' +
      '<td class="num">' + repNum(a.diff) + '</td><td class="num">' + (a.pct == null ? '—' : (a.pct >= 0 ? '+' : '') + a.pct.toFixed(2) + '%') + '</td>' +
      '<td class="num">' + (s.p == null ? '—' : s.p.toFixed(5)) + '</td><td class="num">' + repNum(a.alphaCorrected, 5) + '</td>' +
      '<td>' + (a.significant ? '<b style="color:var(--green)">是</b>' : '否') + '</td></tr>';
  }).join('') + '</tbody></table></div>';
  html += '<div class="rep-mini" style="margin-top:6px">' + ab.map(function (a) { return repEsc(a.note); }).filter(function (v, i, arr) { return arr.indexOf(v) === i; }).join(' ') + '</div>';
  box.innerHTML = html;
}
/** 跨 run 汇总 LLM-as-judge 评审结果（后端 buildJudgeSummary 已按 model+rubric 聚合 Wilson 区间） */
function renderRepJudge(r) {
  var box = $('repJudge');
  if (!box) return;
  var js = r && r.judgeSummary;
  if (!js || !js.pooled) { box.innerHTML = ''; return; }
  var p = js.pooled;
  function ci(g) { return g && g.ci95 && g.ci95.low != null ? '[' + repNum(g.ci95.low) + ', ' + repNum(g.ci95.high) + ']' : '—'; }
  var html = '<h4 style="margin:0 0 8px;font-size:13px">LLM 评审跨运行汇总（LLM-as-judge）</h4>';
  html += '<div class="rep-mini">合并 ' + p.runs + ' 条含评审的运行：通过 ' + p.passed + ' / ' + p.judged + '，通过率 ' + repNum(p.passRate) + '（Wilson 95% CI ' + ci(p) + '），加权均分 ' + repNum(p.meanScore) + '。</div>';
  html += '<div class="rep-scroll"><table class="rep-table"><thead><tr><th>裁判模型 / 评分标准</th><th>运行数</th><th>通过</th><th>判定</th><th>通过率</th><th>95% CI (Wilson)</th><th>均分</th></tr></thead><tbody>';
  (js.groups || []).forEach(function (g) {
    html += '<tr><td>' + repEsc((g.model || g.backend || '—') + (g.rubric ? ' · ' + repShort(g.rubric, 36) : '')) + '</td>' +
      '<td class="num">' + g.runs + '</td><td class="num">' + g.passed + '</td><td class="num">' + g.judged + '</td>' +
      '<td class="num">' + repNum(g.passRate) + '</td><td class="num">' + ci(g) + '</td><td class="num">' + repNum(g.meanScore) + '</td></tr>';
  }).join('') + '</tbody></table></div>';
  html += '<div class="rep-mini" style="margin-top:6px">按每条运行上报的 passRate × judged 还原通过条数后合并；不同裁判模型/评分标准的判读口径可能不同，优先看分组行。</div>';
  box.innerHTML = html;
}
/** A/B 分面图：取第一对运行的全部指标，每个指标一个子图（A/B 均值 + 95% CI 误差棒） */
function renderRepAbChart(r) {
  var id = 'repAbChart', cap = $('repAbCap'), box = $(id);
  if (!box) return;
  var ab = (r && r.ab) || [];
  if (!ab.length) { repNoData(id, '至少需要 2 条运行且都含同一指标，才能绘制 A/B 分面图。'); if (cap) cap.innerHTML = ''; return; }
  var first = ab[0];
  var list = ab.filter(function (a) { return a.runA === first.runA && a.runB === first.runB; }).slice(0, 4);
  var n = list.length, cols = n > 1 ? 2 : 1, rows = Math.ceil(n / cols);
  var data = [];
  list.forEach(function (a, i) {
    var col = i % cols, row = Math.floor(i / cols);
    var xa = i === 0 ? 'x' : 'x' + (i + 1);
    var ya = i === 0 ? 'y' : 'y' + (i + 1);
    var ciA = a.descA && a.descA.ci95 ? Math.max(0, (a.descA.ci95[1] - a.descA.ci95[0]) / 2) : 0;
    var ciB = a.descB && a.descB.ci95 ? Math.max(0, (a.descB.ci95[1] - a.descB.ci95[0]) / 2) : 0;
    data.push({
      type: 'bar', xaxis: xa, yaxis: ya, x: ['A', 'B'], y: [a.meanA, a.meanB],
      marker: { color: [repColorAlpha('#2060cc', 0.85), repColorAlpha('#c0392b', 0.85)] },
      error_y: { type: 'data', array: [ciA, ciB], visible: true, color: RC.INK, thickness: 1.1, width: 4 },
      text: [repNum(a.meanA), repNum(a.meanB)], textposition: 'outside',
      hoverinfo: 'text', hovertext: [a.metric + ' · A(' + a.labelA + ') = ' + repNum(a.meanA), a.metric + ' · B(' + a.labelB + ') = ' + repNum(a.meanB)],
      showlegend: false
    });
  });
  var L = repLayout({ title: '', showLegend: false });
  L.height = 250 * rows + 90;
  L.margin = { l: 60, r: 20, t: 40, b: 46 };
  list.forEach(function (a, i) {
    var col = i % cols, row = Math.floor(i / cols);
    var xk = i === 0 ? 'xaxis' : 'xaxis' + (i + 1);
    var yk = i === 0 ? 'yaxis' : 'yaxis' + (i + 1);
    L[xk] = { domain: [col / cols + 0.03 / cols, (col + 1) / cols - 0.08 / cols], anchor: i === 0 ? 'y' : 'y' + (i + 1), type: 'category', showgrid: false, showline: true, linewidth: 1, linecolor: RC.INK, tickfont: { size: 11 } };
    L[yk] = { domain: [1 - (row + 1) / rows + 0.08 / rows, 1 - row / rows - 0.04 / rows], anchor: i === 0 ? 'x' : 'x' + (i + 1), title: { text: repShort(a.metric, 18), font: { size: 11 } }, showgrid: true, gridcolor: RC.GRID, zeroline: true, zerolinecolor: RC.GRID, tickfont: { size: 10 } };
  });
  repPlot(id, data, L);
  if (cap) cap.innerHTML = '<b>面板</b>：' + repEsc(list[0].labelA) + '（A，蓝）vs ' + repEsc(list[0].labelB) + '（B，红）；<b>误差棒</b>：均值 95% CI（t 分布，由原始指标观测值计算）。共 ' + rows * cols + ' 个面板，仅展示前 ' + list.length + ' 个指标。';
}
function renderRepTable() {
  if (!rep.result) return;
  rep.diffOnly = $('repDiffOnly') && $('repDiffOnly').checked;
  var r = rep.result;
  var rows = r.tableRows.filter(function (x) { return !rep.diffOnly || x.differs; });
  var html = '<thead><tr><th>字段</th>' + r.runs.map(function (x) { return '<th>' + repEsc(x.name) + '</th>'; }).join('') + '</tr></thead><tbody>';
  html += rows.map(function (row) {
    return '<tr' + (row.differs ? ' class="best"' : '') + '><td>' + repEsc(row.label) + (row.kind === 'metric' ? ' <span class="rep-mini">' + (row.source === 'auto' ? '自动' : '录入') + '</span>' : '') + '</td>' +
      row.values.map(function (v) { return '<td class="num">' + repEsc(v) + '</td>'; }).join('') + '</tr>';
  }).join('') + '</tbody>';
  $('repDiffTable').innerHTML = html;
}
var METHOD_LABELS = {
  ci: '95% 置信区间', sd: '标准差 vs 置信区间', ema: 'EMA 平滑', histogram: '直方图 bin 规则',
  test: '显著性检验与多重比较', radar: '雷达图归一化', aggregation: '分组曲线聚合'
};
function renderRepMethods(r) {
  var m = r.methods || {};
  var html = '<ul>';
  Object.keys(METHOD_LABELS).forEach(function (k) {
    if (m[k]) html += '<li><b>' + METHOD_LABELS[k] + '</b>：' + repEsc(m[k]) + '</li>';
  });
  html += '</ul><div style="margin-top:10px"><b>已知限制</b><ul>' +
    '<li>训练日志自动指标（loss / steps / runtime）不是留出集精度；精度结论必须基于录入或导入的评估指标。</li>' +
    '<li>配对 t 检验假设差值近似正态、配对相互独立；n&lt;3 时 p 值与置信区间仅作参考，界面会给出警告。</li>' +
    '<li>雷达图为归一化轮廓，多边形面积不代表综合得分；精确比较请看柱状图与汇总表。</li>' +
    '<li>不同 x 口径的曲线不能直接混读；归一化进度模式仅对齐相对训练进程，不代表相同计算量。</li>' +
    '</ul></div>';
  html += '<div style="margin-top:10px" class="rep-mini"><b>对标与口径来源</b><br>' + (m.sources || []).map(function (s) { return '· ' + repEsc(s); }).join('<br>') + '</div>';
  $('repMethods').innerHTML = html;
}

// ── 图表渲染层：Plotly.js v3.7.0（MIT / 本地 vendor / 完全离线）─────────────
// 数值全部来自后端 /api/experiment-report/analyze（experiment-stats.js 确定性统计内核），
// 本层只把结果映射为 trace / layout，不重算任何统计量、不自行推断区间。
// 实调原文依据：
//   plotly.com/javascript/error-bars           → error_y.array（对称/非对称误差棒）
//   plotly.com/javascript/continuous-error-bars → fill:'tonexty' 半透明连续置信带
//   plotly.com/javascript/histograms           → 显式 xbins；此处用共享 bin 中心的 bar
//   plotly.com/javascript/parallel-coordinates-plot → 逐轴独立 range + 交互式刷选
//   plotly.com/javascript/is-plotly-free       → MIT、无账号、可完全离线
//   clear.ml/docs/.../webapp_model_comparing   → ClearML 对比页内嵌图同样使用 Plotly
// 学术规范（Nature Formatting Guide / matplotlib / numpy）：
//   serif 字体、轴标题带量纲、柱从 0 起、误差棒是 mean 的 95% CI(t) 而非 sd、
//   所有分组共享 bin 边界、图注定义误差棒与统计量、可导出矢量 SVG。
var RC = {
  SERIF: 'Georgia, "Times New Roman", "Songti SC", serif',
  INK: '#3a4250', TICK: '#8a94a6', GRID: '#dfe3ea'
};
var REP_SPECS = {};   // id -> {data, layout, config}，供渲染校验与导出
var REP_CONFIG = {
  responsive: true, displaylogo: false,
  modeBarButtonsToRemove: ['lasso2d', 'select2d', 'toggleSpikelines', 'autoScale2d'],
  toImageButtonOptions: { format: 'svg', scale: 2, filename: 'experiment-figure' }
};

function repLayout(cfg) {
  cfg = cfg || {};
  function axis(title, extra) {
    var a = {
      title: { text: title || '', font: { size: 11.5 } },
      showline: true, linewidth: 1.1, linecolor: RC.INK,
      showgrid: true, gridcolor: RC.GRID, gridwidth: 0.8,
      zeroline: false, ticks: 'outside', tickcolor: RC.INK, ticklen: 4,
      tickfont: { size: 10 }, automargin: true
    };
    if (extra) Object.keys(extra).forEach(function (k) { a[k] = extra[k]; });
    return a;
  }
  var L = {
    font: { family: RC.SERIF, size: 12, color: RC.INK },
    paper_bgcolor: '#ffffff', plot_bgcolor: '#ffffff',
    margin: { l: 70, r: 20, t: 58, b: 66 },
    xaxis: axis(cfg.xLabel, cfg.xaxis),
    yaxis: axis(cfg.yLabel, cfg.yaxis),
    hovermode: 'closest',
    showlegend: !!cfg.showLegend,
    // 图例与标题同行、靠右对齐；不使用 title.subtitle（会与横排图例抢顶部空间）。
    // 副行信息统一写进 FIG 图注（Nature figure legend 的做法）。
    legend: { orientation: 'h', y: 1.12, x: 1, xanchor: 'right', font: { size: 10 }, bgcolor: 'rgba(255,255,255,0.92)', borderwidth: 0 },
    barmode: cfg.barmode || 'group',
    bargap: cfg.bargap == null ? 0.18 : cfg.bargap
  };
  if (cfg.title) L.title = { text: cfg.title, x: 0.01, xanchor: 'left', y: 0.985, font: { size: 13 } };
  return L;
}

/** 统一绘制入口：有库走 Plotly.react（可重复渲染不叠加），无库时明确降级说明 */
var REP_CHART_H = {
  repCurveChart: 360, repBarChart: 310, repHistChart: 310,
  repRadarChart: 400, repParallelChart: 350
};
function repPlot(id, data, layout, config) {
  if (!layout.height) layout.height = REP_CHART_H[id] || 320;
  REP_SPECS[id] = { data: data, layout: layout, config: Object.assign({}, REP_CONFIG, config || {}) };
  var el = $(id);
  if (!el) return;
  var P = (typeof window !== 'undefined') ? window.Plotly : null;
  if (P && typeof P.react === 'function') {
    try { P.react(el, data, layout, REP_SPECS[id].config); return; }
    catch (e) { el.innerHTML = '<div class="rep-empty">图表渲染失败：' + repEsc(e.message) + '</div>'; return; }
  }
  el.innerHTML = '<svg viewBox="0 0 640 78" style="display:block;width:100%;height:78px" xmlns="http://www.w3.org/2000/svg" role="img">' +
    '<text x="12" y="44" font-size="12" fill="' + RC.TICK + '">图表库未加载：请检查 tools/vendor/plotly.min.js</text></svg>';
}
function repNoData(id, msg) {
  delete REP_SPECS[id];
  var el = $(id); if (!el) return;
  var P = (typeof window !== 'undefined') ? window.Plotly : null;
  if (P && typeof P.purge === 'function') { try { P.purge(el); } catch (e) { /* ignore */ } }
  el.innerHTML = '<div class="rep-empty">' + repEsc(msg) + '</div>';
}
// 图表库以 defer 方式加载（避免 4.8MB 的 plotly 阻塞首屏）；库就绪后重绘排队中的图表
window.__plotlyReady = function () {
  if (typeof window === 'undefined' || !window.Plotly || typeof window.Plotly.react !== 'function') return;
  Object.keys(REP_SPECS).forEach(function (id) {
    var el = $(id), spec = REP_SPECS[id];
    if (!el || !spec) return;
    try { window.Plotly.react(el, spec.data, spec.layout, spec.config); } catch (e) { /* ignore */ }
  });
};
function repShort(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

// ── 图 1：叠加 loss 曲线（raw + 去偏置 EMA + 分组 mean±区间带）─────────────
function renderCurveChart(r) {
  var id = 'repCurveChart', cap = $('repCurveCap'), cs = r.curves || [];
  if (!cs.length) {
    repNoData(id, '所选运行没有 loss 曲线（外部导入的运行通常只有评估指标）。');
    cap.innerHTML = '<b>x 轴</b>：' + repEsc(r.meta.xLabel || '—') + '。曲线不可用时，其余图表仍然有效。';
    return;
  }
  var loKey = r.meta.bandType === 'sd' ? 'sdLo' : 'ciLo';
  var hiKey = r.meta.bandType === 'sd' ? 'sdHi' : 'ciHi';
  var bandName = r.meta.bandType === 'sd' ? 'mean ± 1 SD' : 'mean ± 95% CI';
  var data = [];
  // 分组区间带：Plotly 的 fill:'tonexty' 填充到上一条 trace，因此 lower / upper 必须成对相邻；
  // 只在 n≥2 的连续网格段绘制，n<2 处断开（不伪造区间、不插值外推）。
  (r.aggregates || []).forEach(function (a) {
    var segs = [], cur = [];
    a.grid.forEach(function (g) {
      if (g.n >= 2 && g[loKey] != null && g[hiKey] != null) cur.push(g);
      else { if (cur.length > 1) segs.push(cur); cur = []; }
    });
    if (cur.length > 1) segs.push(cur);
    segs.forEach(function (seg) {
      var xs = seg.map(function (g) { return g.x; });
      data.push({ type: 'scatter', mode: 'lines', x: xs, y: seg.map(function (g) { return g[loKey]; }),
        line: { width: 0 }, hoverinfo: 'skip', showlegend: false, legendgroup: a.label });
      data.push({ type: 'scatter', mode: 'lines', x: xs, y: seg.map(function (g) { return g[hiKey]; }),
        fill: 'tonexty', fillcolor: repColorAlpha(a.color, 0.13), line: { width: 0 },
        hoverinfo: 'skip', showlegend: false, legendgroup: a.label });
      data.push({ type: 'scatter', mode: 'lines', x: xs, y: seg.map(function (g) { return g.mean; }),
        line: { color: a.color, width: 1.6, dash: 'dot' }, name: repShort(a.label, 22) + ' · mean',
        legendgroup: a.label, showlegend: r.groups.length <= 6,
        hovertemplate: '%{y:.4f}<extra>' + repEsc(a.label) + ' mean</extra>' });
    });
  });
  cs.forEach(function (c) {
    var pts = c.series.points || [];
    var xs = pts.map(function (p) { return p.x; }), ys = pts.map(function (p) { return p.y; });
    data.push({ type: 'scatter', mode: 'lines', x: xs, y: ys,
      line: { color: repColorAlpha(c.color, 0.3), width: 1 }, hoverinfo: 'skip',
      showlegend: false, legendgroup: c.name });
    if (c.series.ema && r.meta.emaAlpha > 0) {
      data.push({ type: 'scatter', mode: 'lines', x: xs, y: c.series.ema,
        line: { color: c.color, width: 2 }, name: repShort(c.name, 26),
        legendgroup: c.name, showlegend: cs.length <= 8,
        customdata: ys, hovertemplate: '<b>' + repEsc(c.name) + '</b><br>EMA %{y:.4f}<br>raw %{customdata:.4f}<br>%{x}<extra></extra>' });
    }
  });
  var L = repLayout({
    title: 'Training Loss — Multi-run Comparison',
    subtitle: cs.length + ' runs · ' + r.groups.length + ' groups · EMA α=' + Number(r.meta.emaAlpha).toFixed(2),
    xLabel: r.meta.xLabel || 'Training Step', yLabel: 'Training Loss (dimensionless)',
    showLegend: true, yaxis: { rangemode: 'normal' }
  });
  repPlot(id, data, L);
  var degraded = r.curves.filter(function (c) { return c.series.degraded; });
  cap.innerHTML = '<b>样本</b>：' + cs.length + ' 条运行 / ' + r.groups.length + ' 组。<b>x 轴</b>：' + repEsc(r.meta.xLabel) + '（不同 x 口径不可混读；归一化进度只对齐相对训练进程，不代表相同计算量）。' +
    '<b>细线</b>=原始记录点，<b>粗线</b>=去偏置 EMA（α=' + Number(r.meta.emaAlpha).toFixed(2) + '）。' +
    '<b>虚线+阴影</b>=分组 ' + bandName + '，仅在网格点有 ≥2 条 run 覆盖时绘制，插值禁止外推。' +
    (degraded.length ? '<br><b>x 轴降级</b>：' + degraded.length + ' 条运行缺 step 字段，已按 Logging Point Index 绘制。' : '');
}

// ── 图 2：主指标柱状图，误差棒 = mean 的 95% CI（t 分布，后端计算）─────────
function renderBarChart(r) {
  var id = 'repBarChart', cap = $('repBarCap');
  var list = r.stats[r.meta.primary] || [];
  var cat = r.catalog.find(function (c) { return c.name === r.meta.primary; }) || {};
  if (!list.length) { repNoData(id, '无数据'); return; }
  var labels = list.map(function (g) { return repShort(String(g.label).replace(/^[^=]*=/, ''), 16); });
  var means = list.map(function (g) { return g.stats.mean == null ? null : g.stats.mean; });
  var half = list.map(function (g) { return g.stats.ci95 ? (g.stats.ci95[1] - g.stats.ci95[0]) / 2 : 0; });
  var ns = list.map(function (g) { return g.stats.n; });
  var data = [{
    type: 'bar', x: labels, y: means, width: 0.56,
    marker: { color: list.map(function (g) { return repColorAlpha(g.color, 0.8); }),
      line: { color: list.map(function (g) { return g.color; }), width: 1 } },
    error_y: { type: 'data', array: half, symmetric: true, visible: true,
      color: RC.INK, thickness: 1.3, width: 5 },
    text: means.map(function (v) { return v == null ? '' : repNum(v, 3); }),
    textposition: 'outside', textfont: { size: 10 },
    customdata: ns,
    hovertemplate: '<b>%{x}</b><br>mean %{y:.4f}<br>n %{customdata}<extra></extra>'
  }];
  var unit = cat.unit ? ' (' + cat.unit + ')' : ' (unitless)';
  var L = repLayout({
    title: 'Mean ' + r.meta.primary + ' by Group',
    subtitle: 'bars start at zero · whiskers = 95% CI of the mean (t distribution)',
    xLabel: 'Experimental Group', yLabel: r.meta.primary + unit,
    yaxis: { rangemode: 'tozero' }
  });
  L.showlegend = false;
  repPlot(id, data, L);
  cap.innerHTML = '<b>误差棒</b>是均值的 95% 置信区间（mean ± t(0.975, n−1)·s/√n），不是标准差；n&lt;2 的组不画。' +
    '柱形从 0 起画，避免截断纵轴夸大差异。指标方向：<b>' + (cat.direction === 'lower' ? '越小越好' : '越大越好') + '</b>。精确数值见上方汇总表。';
}

// ── 图 3：所有分组共享同一组 bin 边界的直方图 ─────────────────────────────
function renderHistChart(r) {
  var id = 'repHistChart', cap = $('repHistCap'), h = r.histogram;
  if (!h || !h.edges || h.edges.length < 2) { repNoData(id, '观测数不足，无法绘制直方图'); return; }
  var cat = r.catalog.find(function (c) { return c.name === r.meta.primary; }) || {};
  var nb = h.edges.length - 1, ng = h.series.length;
  var centers = [], binLabels = [];
  for (var i = 0; i < nb; i++) {
    centers.push((h.edges[i] + h.edges[i + 1]) / 2);
    binLabels.push('[' + repNum(h.edges[i], 3) + ', ' + repNum(h.edges[i + 1], 3) + ')');
  }
  var bw = h.binWidth || (h.edges[1] - h.edges[0]);
  var data = h.series.map(function (s) {
    return {
      type: 'bar', x: centers, y: s.counts, width: bw, name: repShort(s.label, 22),
      marker: { color: repColorAlpha(s.color || '#888', ng <= 4 ? 0.85 : 0.45), line: { color: '#fff', width: 0.5 } },
      customdata: binLabels,
      hovertemplate: '<b>%{data.name}</b><br>bin %{customdata}<br>count %{y}<extra></extra>'
    };
  });
  var L = repLayout({
    title: 'Distribution of ' + r.meta.primary,
    subtitle: h.totalN + ' observations · ' + ng + ' groups · shared bin edges',
    xLabel: r.meta.primary + (cat.unit ? ' (' + cat.unit + ')' : ' (unitless)'),
    yLabel: 'Count (observations)',
    barmode: ng <= 4 ? 'group' : 'overlay', bargap: 0.02,
    showLegend: ng > 1, yaxis: { rangemode: 'tozero' }
  });
  repPlot(id, data, L);
  cap.innerHTML = '<b>bin 规则</b>：' + repEsc(h.method) + '，bin width = ' + repNum(h.binWidth, 4) + '，' + nb + ' 个等宽 bin，共 ' + h.totalN + ' 个观测。' +
    '所有分组<b>共享同一组边界</b>（否则柱高不可比）；最后一个 bin 为闭区间含最大值。' +
    (ng > 4 ? '分组数 >4，采用半透明叠加。' : '');
}

// ── 图 4：归一化雷达图（统一 min-max，面积不代表综合得分）──────────────────
function renderRadarChart(r) {
  var id = 'repRadarChart', cap = $('repRadarCap'), rawBox = $('repRadarRaw'), rd = r.radar;
  if (!rd.enabled) {
    repNoData(id, rd.reason || '当前条件不适合绘制雷达图');
    cap.innerHTML = '<b>为什么禁用</b>：雷达图在指标不足 3 个或叠加组数过多时会误导判断，这是有意的约束，不是功能缺失。';
    rawBox.innerHTML = '<div class="rep-radar-help"><b>启用雷达图需要同时满足</b><ul>' +
      '<li>至少 3 个指标（当前 ' + ((r.meta && r.meta.metricNames) || []).length + ' 个）</li>' +
      '<li>分组数不超过 3（当前 ' + (r.groups || []).length + ' 组）</li>' +
      '<li>各指标在所选分组内都有观测值</li>' +
      '</ul><span>雷达图只用于看轮廓，精确比较请用 FIG 2 柱状图与概览汇总表。</span></div>';
    return;
  }
  var axes = rd.axes, groups = rd.groups;
  var theta = axes.map(function (a) { return repShort(a.name, 16) + (a.unit ? ' (' + a.unit + ')' : ''); });
  var data = groups.map(function (g) {
    var rr = g.scores.slice(), th = theta.slice();
    rr.push(rr[0]); th.push(th[0]);   // 闭合多边形
    return {
      type: 'scatterpolar', r: rr, theta: th, fill: 'toself',
      fillcolor: repColorAlpha(g.color, 0.13), line: { color: g.color, width: 2.2 },
      name: repShort(g.label, 24),
      hovertemplate: '<b>%{data.name}</b><br>%{theta}<br>normalized %{r:.3f}<extra></extra>'
    };
  });
  var L = {
    font: { family: RC.SERIF, size: 12, color: RC.INK },
    paper_bgcolor: '#ffffff',
    margin: { l: 70, r: 70, t: 64, b: 64 },
    title: { text: 'Normalized Metric Profile', x: 0.01, xanchor: 'left', y: 0.985, font: { size: 13 },
      subtitle: { text: axes.length + ' axes · ' + groups.length + ' groups · min-max normalized to [0,1]', font: { size: 10.5, color: RC.TICK } } },
    polar: {
      radialaxis: { visible: true, range: [0, 1], tickfont: { size: 9 }, gridcolor: RC.GRID, linecolor: RC.TICK, angle: 90 },
      angularaxis: { tickfont: { size: 10 }, gridcolor: RC.GRID, linecolor: RC.TICK }
    },
    showlegend: true,
    legend: { orientation: 'h', y: -0.12, x: 0.5, xanchor: 'center', font: { size: 10 } }
  };
  repPlot(id, data, L);
  cap.innerHTML = '<b>归一化口径</b>：' + repEsc(rd.convention) + ' 各轴归一化区间见下表；<b>多边形面积不代表综合得分</b>，轴序固定，最多叠加 3 组。' +
    (axes.some(function (a) { return a.degenerate; }) ? ' 存在全组取值相同的指标，统一记为中性 0.5。' : '');
  var t = '<div class="rep-scroll" style="margin-top:10px"><table class="rep-table"><thead><tr><th>指标</th><th>方向</th><th>原始值范围 (min – max)</th>' +
    groups.map(function (g) { return '<th>' + repEsc(g.label) + ' 原始均值</th>'; }).join('') + '</tr></thead><tbody>';
  t += axes.map(function (a, i) {
    return '<tr><td>' + repEsc(a.name) + (a.unit ? ' <span class="rep-mini">(' + repEsc(a.unit) + ')</span>' : '') + '</td>' +
      '<td>' + (a.direction === 'lower' ? '越小越好' : '越大越好') + '</td>' +
      '<td class="num">' + repNum(a.min, 4) + ' – ' + repNum(a.max, 4) + '</td>' +
      groups.map(function (g) { return '<td class="num">' + repNum(a.raw[i], 4) + ' <span class="rep-mini">→ ' + repNum(g.scores[i], 2) + '</span></td>'; }).join('') + '</tr>';
  }).join('') + '</tbody></table></div>';
  rawBox.innerHTML = t;
}

// ── 图 5：超参 → 指标平行坐标（逐轴独立 range、可拖拽刷选）────────────────
function renderParallelChart(r) {
  var id = 'repParallelChart', cap = $('repParallelCap'), p = r.parallel;
  if (!p || p.axes.length < 2) {
    repNoData(id, '可用数值型超参不足 2 个（或所选运行配置完全相同），无法绘制平行坐标。');
    cap.innerHTML = '平行坐标用于观察超参与结果的关系；配置完全一致时无信息量。';
    return;
  }
  var dims = p.axes.map(function (a, ai) {
    var vals = p.runs.map(function (rr) { return rr.values[ai]; });
    var finite = vals.filter(function (v) { return v != null && isFinite(v); });
    return {
      label: repShort(a.label, 18),
      values: vals.map(function (v) { return v == null || !isFinite(v) ? null : v; }),
      range: finite.length ? [Math.min.apply(null, finite), Math.max.apply(null, finite)] : [0, 1]
    };
  });
  var lastAxis = p.axes.length - 1;
  var colorVals = p.runs.map(function (rr, ri) {
    var v = p.normalized && p.normalized[ri] ? p.normalized[ri][lastAxis] : null;
    return v == null ? 0.5 : v;
  });
  var data = [{
    type: 'parcoords',
    line: { color: colorVals, cmin: 0, cmax: 1, showscale: true,
      colorscale: [[0, '#c0392b'], [0.5, '#d97706'], [1, '#0e9f6e']],
      colorbar: { title: { text: '主指标归一化' }, thickness: 10, len: 0.6 } },
    dimensions: dims, labelangle: -22
  }];
  var L = {
    font: { family: RC.SERIF, size: 12, color: RC.INK },
    paper_bgcolor: '#ffffff',
    // parcoords 的轴名默认在绘图区顶部，留足上边距避免与标题重叠（不用 subtitle）
    margin: { l: 76, r: 76, t: 96, b: 74 },
    title: { text: 'Hyperparameters → ' + r.meta.primary, x: 0.01, xanchor: 'left', y: 0.985, font: { size: 13 } }
  };
  repPlot(id, data, L);
  cap.innerHTML = '<b>样本</b>：' + p.runs.length + ' 条运行 / ' + p.axes.length + ' 个轴。<b>读法</b>：每条折线是一次运行；每个纵轴显示该轴自身的原始 [min, max]（Plotly 逐轴独立缩放），' +
    '折线颜色按主指标归一化值着色（红低→绿高）。折线交叉只说明排序变化，不代表数值差距大小；缺失值不参与该轴绘制。' +
    '可沿轴拖动做区间刷选，或拖拽轴名调整顺序。';
}

