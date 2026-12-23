'use strict';
// ── 数据集预览（只读：分页 / 搜索 / 字段统计 / 来源血缘）──
var dspState = { id: null, offset: 0, limit: 10, q: '', view: 'table', data: null, expanded: -1, loading: false };
function dspVal(v, max) {
  var s = (v == null) ? '' : (typeof v === 'string' ? v : JSON.stringify(v));
  max = max || 220;
  return s.length > max ? s.slice(0, max) + '…' : s;
}
function dspTime(ts) {
  if (!ts) return '—';
  try { return new Date(Number(ts)).toLocaleString('zh-CN', { hour12: false }); } catch (e) { return String(ts); }
}
function dspBytes(n) {
  n = Number(n) || 0;
  return n > 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : Math.ceil(n / 1024) + ' KB';
}
function dspSourceName(s) {
  return { manual: '手动新建', import: '导入转换', synthesis: '自动合成', open_source: '开源导入', unknown: '未知' }[s] || s || '未知';
}
async function previewDs(id) {
  dspState = { id: id, offset: 0, limit: 10, q: '', view: 'table', data: null, expanded: -1, loading: false };
  $('dspSearch').value = '';
  $('dspLimit').value = '10';
  $('dspTabTable').classList.add('on'); $('dspTabJson').classList.remove('on');
  $('dspTitle').textContent = '数据集预览';
  $('dspSub').textContent = '加载中…';
  $('dspStats').innerHTML = ''; $('dspFields').innerHTML = '';
  $('dspSamples').innerHTML = '<div class="dsp-empty">加载中…</div>';
  $('dspPager').innerHTML = ''; $('dspProv').innerHTML = '';
  $('dspWarn').classList.add('hidden');
  openModal('dsPreviewModal');
  await dspLoad();
}
async function dspLoad() {
  if (dspState.loading) return;
  dspState.loading = true;
  $('dspSub').textContent = '加载中…';
  try {
    var data = await api('/datasets/preview', 'POST', {
      id: dspState.id, offset: dspState.offset, limit: dspState.limit,
      q: dspState.q || undefined,
    });
    dspState.data = data;
    dspState.expanded = -1;
    dspRender();
  } catch (e) {
    $('dspSub').textContent = '加载失败';
    $('dspSamples').innerHTML = '<div class="dsp-empty">预览失败：' + esc(e.message) + '</div>';
    toast(e.message, 'err');
  } finally { dspState.loading = false; }
}
function dspRender() {
  var d = dspState.data, ds = d.dataset || {};
  var kindName = { sft: '指令微调', preference: '偏好对齐', pretrain: '预训练', multimodal: '多模态对话', decision: '决策(类Jev)' }[ds.kind] || ds.kind;
  $('dspTitle').textContent = ds.name || '数据集预览';
  $('dspSub').textContent = kindName + ' · ' + (ds.formatting || 'alpaca') + ' · ' + esc(String(ds.fileName || '')) + ' · 创建于 ' + dspTime(ds.createdAt);
  if (d.warnings && d.warnings.length) {
    $('dspWarn').innerHTML = ' ' + d.warnings.map(function (w) { return esc(w); }).join('<br> ');
    $('dspWarn').classList.remove('hidden');
  } else $('dspWarn').classList.add('hidden');
  var avg = d.scores && d.scores.length ? (d.scores.reduce(function (a, b) { return a + b; }, 0) / d.scores.length) : null;
  $('dspStats').innerHTML = [
    ['实际样本', d.total], ['字段数', (d.fields || []).length],
    ['文件大小', dspBytes(d.bytes)], ['本页质量分', avg == null ? '—' : avg.toFixed(2)],
    ['格式', esc(String(ds.formatting || 'alpaca'))], ['来源', esc(dspSourceName(d.provenance && d.provenance.source))],
  ].map(function (x) { return '<div class="dsp-stat"><div class="n">' + x[1] + '</div><div class="l">' + x[0] + '</div></div>'; }).join('');
  $('dspFieldHint').textContent = '基于前 ' + d.scanned + ' 条抽样';
  $('dspFields').innerHTML = (d.fields || []).length
    ? '<table class="dsp-fields"><tr><th>字段</th><th>类型</th><th>覆盖率</th><th>空值</th><th>缺失</th><th>最长</th><th>不同值</th><th>示例</th></tr>' +
      d.fields.map(function (f) {
        return '<tr><td><b>' + esc(f.name) + '</b></td><td>' + esc((f.types || []).join('/')) + '</td>' +
          '<td>' + (f.coverage * 100).toFixed(0) + '%</td><td>' + f.empty + '</td><td>' + (f.missing || 0) + '</td><td>' + f.maxLength + '</td>' +
          '<td>' + f.distinct + (f.distinctCapped ? '+' : '') + '</td>' +
          '<td class="ex" title="' + esc(dspVal(f.example, 400)) + '">' + esc(dspVal(f.example, 70)) + '</td></tr>';
      }).join('') + '</table>'
    : '<div class="hint">没有可统计的字段（样本可能不是对象）</div>';
  dspRenderSamples();
  dspRenderPager();
  $('dspProv').innerHTML = dspRenderProv(d.provenance);
}
function dspRenderSamples() {
  var d = dspState.data, rows = d.samples || [];
  if (!rows.length) {
    $('dspSamples').innerHTML = '<div class="dsp-empty">' + (dspState.q ? '没有匹配的样本' : '该数据集没有样本') + '</div>';
    return;
  }
  if (dspState.view === 'json') {
    $('dspSamples').innerHTML = '<pre class="dsp-json">' + esc(JSON.stringify(rows, null, 2)) + '</pre>';
    return;
  }
  // 表格列：常见字段优先，其余按覆盖率，最多 5 列
  var preferred = ['instruction', 'input', 'output', 'messages', 'images', 'videos', 'audios', 'chosen', 'rejected', 'text', 'state', 'questions'];
  var names = (d.fields || []).map(function (f) { return f.name; });
  var cols = preferred.filter(function (k) { return names.indexOf(k) >= 0; });
  names.filter(function (k) { return cols.indexOf(k) < 0; }).forEach(function (k) { if (cols.length < 5) cols.push(k); });
  if (!cols.length) cols = Object.keys(rows[0] || {}).slice(0, 5);
  var html = '<div class="dsp-table-wrap"><table class="dsp-table"><thead><tr><th>#</th>' +
    cols.map(function (c) { return '<th>' + esc(c) + '</th>'; }).join('') + '<th>质量分</th></tr></thead><tbody>';
  rows.forEach(function (s, i) {
    var score = (d.scores || [])[i];
    var color = score == null ? 'var(--text3)' : (score >= 0.8 ? 'var(--green)' : (score >= 0.5 ? 'var(--amber)' : 'var(--red)'));
    html += '<tr onclick="dspToggle(' + i + ')"><td>' + (d.offset + i + 1) + '</td>' +
      cols.map(function (c) {
        var raw = dspVal(s && s[c], 400);
        return '<td title="' + esc(raw) + '">' + esc(dspVal(s && s[c], 180)) + '</td>';
      }).join('') +
      '<td class="q" style="color:' + color + '">' + (score == null ? '—' : score.toFixed(2)) + '</td></tr>';
    if (dspState.expanded === i) {
      html += '<tr onclick="dspToggle(' + i + ')"><td colspan="' + (cols.length + 2) + '">' +
        '<div class="dsp-cell-full">' + esc(JSON.stringify(s, null, 2)) + '</div>' +
        '<div style="padding:6px 10px"><button class="btn btn-ghost btn-sm" onclick="event.stopPropagation();dspCopy(' + i + ')">复制这条 JSON</button></div>' +
        '</td></tr>';
    }
  });
  $('dspSamples').innerHTML = html + '</tbody></table></div>';
}
function dspRenderPager() {
  var d = dspState.data;
  var total = d.matchTotal == null ? d.total : d.matchTotal;
  var from = total ? d.offset + 1 : 0, to = Math.min(d.offset + d.limit, total);
  var pages = Math.max(1, Math.ceil(total / d.limit));
  var cur = Math.floor(d.offset / d.limit) + 1;
  var btn = function (label, off, disabled, title) {
    return '<button class="btn btn-ghost btn-sm" ' + (disabled ? 'disabled' : '') +
      ' onclick="dspGo(' + off + ')" title="' + (title || '') + '">' + label + '</button>';
  };
  $('dspPager').innerHTML =
    '<span>' + (d.matchTotal == null ? '' : '匹配 ' + d.matchTotal + ' / 共 ' + d.total + ' 条 · ') +
      '显示 ' + from + '–' + to + ' 条 / 共 ' + total + ' 条 · 第 ' + cur + '/' + pages + ' 页</span>' +
    '<span class="spacer"></span>' +
    btn('« 首页', 0, d.offset === 0) +
    btn('‹ 上一页', Math.max(0, d.offset - d.limit), d.offset === 0) +
    btn('下一页 ›', d.offset + d.limit, !d.hasMore) +
    btn('末页 »', (pages - 1) * d.limit, !d.hasMore) +
    '<input type="number" min="1" max="' + pages + '" value="' + cur + '" onkeydown="if(event.key===\'Enter\')dspJump(this.value)" title="输入页码回车">';
}
function dspRenderProv(p) {
  if (!p) return '该数据集尚未记录来源（刷新数据集列表会为历史数据自动补齐推断来源）';
  var rows = [];
  rows.push(['来源', esc(dspSourceName(p.source)) + (p.inferred ? ' <span class="hint">（推断，非生成时记录）</span>' : '')]);
  if (p.sourceLayout) rows.push(['源布局', esc(p.sourceLayout) + (p.sourceLayoutConfidence ? '（置信度 ' + Math.round(p.sourceLayoutConfidence * 100) + '%）' : '')]);
  if (p.targetKind) rows.push(['目标类型', esc(p.targetKind)]);
  if (p.mode) rows.push(['合成模式', esc(p.mode)]);
  if (p.domain) rows.push(['领域', esc(p.domain)]);
  if (p.engine) rows.push(['生成引擎', esc(p.engine)]);
  if (p.backend || p.model) rows.push(['后端 / 模型', esc((p.backend || '—') + ' / ' + (p.model || '默认'))]);
  if (p.taskId) rows.push(['合成任务', esc(p.taskId)]);
  if (p.funnel) {
    var f = p.funnel;
    rows.push(['质检漏斗', esc(String(f.total) + ' → ' + String(f.passed) + ' 条（通过率 ' + (Number(f.passRate) * 100).toFixed(1) + '%' +
      (f.quality ? '，启发式均分 ' + f.quality.average : '') +
      (f.llmJudge && f.llmJudge.enabled ? '，LLM 裁判 ' + f.llmJudge.judged + ' 条' : '') + '）')]);
  }
  if (p.rules) rows.push(['质检规则', esc('质量分下限 ' + (p.rules.minScore || 0) + ' · 目标语言 ' + (p.rules.targetLang || '不检查') + ' · LLM 裁判 ' + (p.rules.llmJudge ? '开启' : '关闭'))]);
  if (p.realCount) rows.push(['混入真实数据', esc(String(p.realCount)) + ' 条']);
  if (p.mixWarning) rows.push(['坍缩告警', esc(p.mixWarning)]);
  var t = p.importedAt || p.synthesizedAt || p.registeredAt;
  if (t) rows.push(['记录时间', dspTime(t)]);
  if (p.note) rows.push(['备注', esc(p.note)]);
  return rows.map(function (r) { return '<div><b>' + esc(r[0]) + '：</b>' + r[1] + '</div>'; }).join('');
}
function dspToggle(i) { dspState.expanded = dspState.expanded === i ? -1 : i; dspRenderSamples(); }
function dspGo(offset) {
  var max = dspState.data ? (dspState.data.matchTotal == null ? dspState.data.total : dspState.data.matchTotal) : 0;
  dspState.offset = Math.max(0, Math.min(Number(offset) || 0, Math.max(0, max - 1)));
  dspLoad();
}
function dspJump(page) {
  var n = Math.max(1, parseInt(page, 10) || 1);
  dspGo((n - 1) * dspState.limit);
}
function dspSetLimit(v) { dspState.limit = Math.max(1, Math.min(parseInt(v, 10) || 10, 200)); dspState.offset = 0; dspLoad(); }
function dspSetView(v) {
  dspState.view = v;
  $('dspTabTable').classList.toggle('on', v === 'table');
  $('dspTabJson').classList.toggle('on', v === 'json');
  dspRenderSamples();
}
function dspApplySearch() { dspState.q = $('dspSearch').value.trim(); dspState.offset = 0; dspLoad(); }
function dspClearSearch() { $('dspSearch').value = ''; dspState.q = ''; dspState.offset = 0; dspLoad(); }
function dspCopy(i) {
  var s = (dspState.data.samples || [])[i];
  var text = JSON.stringify(s, null, 2);
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { toast('已复制', 'ok'); });
  else toast('当前环境不支持剪贴板，请用 JSON 视图查看', 'err');
}
function dspDownload() {
  var rows = (dspState.data && dspState.data.samples) || [];
  var blob = new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' });
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (dspState.data.dataset.name || 'dataset') + '-page-' + (dspState.offset + 1) + '.json';
  a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
}
document.addEventListener('keydown', function (e) {
  var openMasks = Array.prototype.slice.call(document.querySelectorAll('.modal-mask.open'));
  if (openMasks.length) {
    var top = openMasks[openMasks.length - 1];
    if (e.key === 'Escape') { e.preventDefault(); closeModal(top.id); return; }
    if (e.key === 'Tab') {
      var f = Array.prototype.filter.call(
        top.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'),
        function (el) { return el.getClientRects().length > 0 || el === document.activeElement; });
      if (f.length) {
        var first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }
    if (top.id === 'dsPreviewModal') {
      var tg = ((e.target && e.target.tagName) || '').toLowerCase();
      if (tg !== 'input' && tg !== 'textarea' && tg !== 'select') {
        if (e.key === 'ArrowLeft') dspGo(dspState.offset - dspState.limit);
        if (e.key === 'ArrowRight') dspGo(dspState.offset + dspState.limit);
      }
    }
    return;
  }
  var pv = $('dsPreviewModal');
  if (!pv || !pv.classList.contains('open')) return;
});
