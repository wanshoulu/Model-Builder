'use strict';
// ── 数据集自动合成（模块B）──
function openSynthModal() {
  onSynModeChange();
  onSynBackendChange();
  $('synReport').classList.add('hidden');
  openModal('synthModal');
  loadSynTemplates();
  if ($('synHistory').open) loadSynthHistory();
}
function synQualityParams() {
  var jt = parseFloat($('synJudgeThreshold').value);
  return {
    minScore: parseFloat($('synMinScore').value) || 0,
    llmJudge: $('synJudge').checked,
    judgeBackend: $('synBackend').value,
    judgeModel: $('synJudgeModel').value.trim() || undefined,
    judgeBaseUrl: $('synBaseUrl') ? $('synBaseUrl').value.trim() : undefined,
    judgeLimit: parseInt($('synJudgeLimit').value, 10) || 20,
    judgeThreshold: Number.isFinite(jt) ? jt : 0.5,
    embeddingDedup: $('synEmbedFilter') ? $('synEmbedFilter').checked : false,
    embeddingBackend: $('synEmbedBackend') ? $('synEmbedBackend').value : 'cloud',
    embeddingThreshold: parseFloat($('synEmbedThreshold') && $('synEmbedThreshold').value) || 0.9,
    embeddingMaxSamples: parseInt($('synEmbedMax') && $('synEmbedMax').value, 10) || undefined,
    embeddingModel: ($('synEmbedModel') && $('synEmbedModel').value.trim()) || undefined,
    embeddingBaseUrl: ($('synEmbedBaseUrl') && $('synEmbedBaseUrl').value.trim()) || undefined,
    embeddingApiKey: ($('synEmbedKey') && $('synEmbedKey').value.trim()) || undefined,
    embeddingPythonBin: ($('synEmbedPython') && $('synEmbedPython').value.trim()) || undefined,
  };
}
// ── 合成模板（可复用配方：内置只读 + 自定义持久化）──
var synTemplates = [];
var sharedTemplates = [];
async function loadSynTemplates() {
  try {
    var data = await api2('/api/dataset-tools/templates');
    synTemplates = data.templates || [];
    var sel = $('synTemplate');
    if (!sel) return;
    var cur = sel.value;
    sel.innerHTML = '<option value="">不使用模板</option>' + synTemplates.map(function (t) {
      return '<option value="' + esc(t.id) + '">' + esc(t.name) + (t.builtin ? '（内置）' : '') + '</option>';
    }).join('');
    sel.value = (cur && synTemplates.some(function (t) { return t.id === cur; })) ? cur : '';
    updateSynTplDel();
  } catch (e) { /* 模板列表失败不影响合成 */ }
  await loadSharedTemplates();
}
async function loadSharedTemplates() {
  try {
    var data = await api2('/api/dataset-tools/templates/shared');
    sharedTemplates = data.templates || [];
  } catch (e) { sharedTemplates = []; }
  renderSharedTemplates();
}
function renderSharedTemplates() {
  var box = $('synSharedBox'); if (!box) return;
  var q = (($('synSharedQ') && $('synSharedQ').value) || '').trim().toLowerCase();
  var list = sharedTemplates.filter(function (t) {
    if (!q) return true;
    return (String(t.name || '') + ' ' + String(t.description || '') + ' ' + (t.tags || []).join(' ') + ' ' + String(t.owner || '')).toLowerCase().indexOf(q) >= 0;
  });
  box.style.display = 'block';
  if (!list.length) {
    box.innerHTML = '<div>共享模板库暂无匹配模板。把自定义模板「发布共享」后，其他成员可在此套用或导入。</div>';
    return;
  }
  box.innerHTML = '<div style="margin-bottom:4px">团队共享模板（' + list.length + '）— 套用=直接填入当前参数，导入=复制到自己的模板库</div>' + list.map(function (t) {
    var tags = (t.tags || []).map(function (x) { return '#' + esc(x); }).join(' ');
    return '<div style="display:flex;align-items:center;gap:8px;margin-top:4px;flex-wrap:wrap">' +
      '<span>[' + (t.from === 'builtin' ? '内置' : '团队') + '] ' + esc(t.name) + (t.owner ? ' · ' + esc(t.owner) : '') + ' · 使用 ' + (Number(t.uses) || 0) + ' 次 ' + tags + '</span>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-shared-apply="' + esc(t.id) + '">套用</button>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-shared-import="' + esc(t.id) + '">导入</button></div>';
  }).join('');
  box.onclick = function (ev) {
    var b = ev.target && ev.target.closest ? ev.target.closest('button') : null;
    if (!b) return;
    var a = b.getAttribute('data-shared-apply'); if (a) { applySharedTemplate(a); return; }
    var i = b.getAttribute('data-shared-import'); if (i) importSharedTemplate(i);
  };
}
function applySharedTemplate(id) {
  var t = sharedTemplates.find(function (x) { return x.id === id; });
  if (!t) return;
  applyTemplateObject(t);
  toast('已套用共享模板：' + t.name, 'ok');
}
async function importSharedTemplate(id) {
  try {
    var data = await api2('/api/dataset-tools/templates/import-shared', 'POST', { id: id });
    toast('已导入到我的模板库：' + data.template.name, 'ok');
    await loadSynTemplates();
    if ($('synTemplate')) { $('synTemplate').value = data.template.id; updateSynTplDel(); }
  } catch (e) { toast('导入共享模板失败：' + e.message, 'err'); }
}
async function toggleShareTemplate() {
  var id = $('synTemplate') ? $('synTemplate').value : '';
  var t = synTemplates.find(function (x) { return x.id === id; });
  if (!t || t.builtin) return;
  try {
    var data = await api2('/api/dataset-tools/templates/share', 'POST', { id: id, shared: !t.shared });
    toast(data.template.shared ? '已发布到团队共享模板库' : '已取消共享', 'ok');
    await loadSynTemplates();
    if ($('synTemplate')) { $('synTemplate').value = id; updateSynTplDel(); }
  } catch (e) { toast('共享设置失败：' + e.message, 'err'); }
}
function updateSynTplDel() {
  var btn = $('synTplDelBtn'); if (!btn) return;
  var t = synTemplates.find(function (x) { return x.id === ($('synTemplate') ? $('synTemplate').value : ''); });
  btn.disabled = !t || !!t.builtin;
  var hb = $('synTplHistBtn'); if (hb) hb.disabled = !t || !!t.builtin;
  var sb = $('synTplShareBtn');
  if (sb) { sb.disabled = !t || !!t.builtin; sb.textContent = (t && t.shared) ? '取消共享' : '发布共享'; }
}
function applySynTemplate() {
  var t = synTemplates.find(function (x) { return x.id === ($('synTemplate') ? $('synTemplate').value : ''); });
  updateSynTplDel();
  applyTemplateObject(t);
}
function applyTemplateObject(t) {
  var hint = $('synTplHint');
  if (!t) { if (hint) hint.textContent = '模板只作为默认值填入，之后可手工修改；模板不保存 API Key / 地址等敏感参数。'; return; }
  if (t.mode !== undefined) $('synMode').value = t.mode;
  if (t.domain !== undefined) $('synDomain').value = t.domain || '';
  if (t.count !== undefined) $('synCount').value = t.count;
  if (t.lang !== undefined) $('synLang').value = t.lang || '';
  if (t.minScore !== undefined) $('synMinScore').value = t.minScore;
  if (t.llmJudge !== undefined) $('synJudge').checked = !!t.llmJudge;
  if (t.judgeThreshold !== undefined) $('synJudgeThreshold').value = t.judgeThreshold;
  if (t.embeddingDedup !== undefined) { $('synEmbedFilter').checked = !!t.embeddingDedup; }
  if (t.embeddingThreshold !== undefined) $('synEmbedThreshold').value = t.embeddingThreshold;
  if (t.embeddingBackend !== undefined) $('synEmbedBackend').value = t.embeddingBackend;
  if (t.embeddingModel !== undefined) $('synEmbedModel').value = t.embeddingModel || '';
  onSynModeChange();
  if (hint) hint.textContent = '已套用模板：' + t.name + (t.description ? ' — ' + t.description : '');
}
function collectSynTemplate() {
  var mode = $('synMode').value;
  return {
    name: '', mode: mode, domain: $('synDomain').value.trim(),
    targetKind: (mode === 'decision' || mode === 'rule-map') ? 'decision' : (mode === 'preference' ? 'preference' : 'sft'),
    lang: $('synLang').value || '',
    count: parseInt($('synCount').value, 10) || 20,
    minScore: parseFloat($('synMinScore').value) || 0,
    llmJudge: $('synJudge').checked,
    judgeThreshold: parseFloat($('synJudgeThreshold').value) || 0.5,
    embeddingDedup: $('synEmbedFilter') ? $('synEmbedFilter').checked : false,
    embeddingBackend: $('synEmbedBackend') ? $('synEmbedBackend').value : 'cloud',
    embeddingThreshold: parseFloat($('synEmbedThreshold') && $('synEmbedThreshold').value) || 0.9,
    embeddingModel: ($('synEmbedModel') && $('synEmbedModel').value.trim()) || undefined,
  };
}
async function saveAsSynTemplate() {
  var name = prompt('模板名称：', '我的合成模板');
  if (!name || !name.trim()) return;
  try {
    var data = await api2('/api/dataset-tools/templates', 'POST', Object.assign(collectSynTemplate(), { name: name.trim() }));
    toast('已保存模板：' + data.template.name, 'ok');
    await loadSynTemplates();
    if ($('synTemplate')) { $('synTemplate').value = data.template.id; updateSynTplDel(); }
  } catch (e) { toast('保存模板失败：' + e.message, 'err'); }
}
async function deleteSynTemplate() {
  var id = $('synTemplate') ? $('synTemplate').value : '';
  if (!id) return;
  if (!confirm('确定删除所选自定义模板？')) return;
  try {
    await api2('/api/dataset-tools/templates/delete', 'POST', { id: id });
    toast('模板已删除', 'ok');
    await loadSynTemplates();
    if ($('synTemplate')) $('synTemplate').value = '';
    updateSynTplDel();
  } catch (e) { toast('删除模板失败：' + e.message, 'err'); }
}
async function exportSynTemplates() {
  try {
    var data = await api2('/api/dataset-tools/templates/export');
    downloadText('synth-templates-' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify(data.export, null, 2), 'application/json');
    toast('已导出 ' + ((data.export && data.export.templates) || []).length + ' 个自定义模板', 'ok');
  } catch (e) { toast('导出模板失败：' + e.message, 'err'); }
}
async function importSynTemplatesFile(input) {
  var f = input.files && input.files[0];
  if (!f) return;
  try {
    var text = await f.text();
    var payload = JSON.parse(text);
    var overwrite = confirm('导入模板：确定覆盖同名自定义模板？（取消则同名跳过）');
    var data = await api2('/api/dataset-tools/templates/import', 'POST', { export: payload, overwrite: overwrite });
    var r = data.result || {};
    toast('导入完成：新增 ' + (r.created || 0) + '，覆盖 ' + (r.updated || 0) + '，跳过 ' + (r.skipped || 0), 'ok');
    if (r.errors && r.errors.length) toast('部分条目被跳过：' + r.errors[0], 'err');
    await loadSynTemplates();
  } catch (e) { toast('导入模板失败：' + e.message, 'err'); }
  finally { input.value = ''; }
}
async function showSynTplHistory() {
  var id = $('synTemplate') ? $('synTemplate').value : '';
  var box = $('synTplHistory');
  if (!id || !box) return;
  try {
    var data = await api2('/api/dataset-tools/templates/history?id=' + encodeURIComponent(id));
    var t = data.template || {};
    if (t.builtin) { box.style.display = 'block'; box.textContent = '内置模板没有版本历史。'; return; }
    var hist = t.history || [];
    box.style.display = 'block';
    box.innerHTML = '<div>当前 v' + (t.current && t.current.version || 1) + '（' + esc((t.current && t.current.name) || '') + '）</div>' + (hist.length ? hist.map(function (h) {
      return '<div style="display:flex;align-items:center;gap:8px;margin-top:4px"><span>v' + h.version + ' · ' + esc(h.name) + ' · ' + esc(h.mode || '') + '</span><button class="btn btn-ghost btn-sm" type="button" onclick="rollbackSynTpl(' + h.version + ')">回滚</button></div>';
    }).join('') : '<div>暂无历史版本（修改模板后会保留最近 10 个版本）。</div>');
  } catch (e) { box.style.display = 'block'; box.textContent = '历史加载失败：' + e.message; }
}
async function rollbackSynTpl(version) {
  var id = $('synTemplate') ? $('synTemplate').value : '';
  if (!id) return;
  if (!confirm('回滚到 v' + version + '？（会生成一个新版本）')) return;
  try {
    await api2('/api/dataset-tools/templates/rollback', 'POST', { id: id, version: version });
    toast('已回滚到 v' + version, 'ok');
    await loadSynTemplates();
    await showSynTplHistory();
  } catch (e) { toast('回滚失败：' + e.message, 'err'); }
}
// 历史任务（落盘持久化）：可重新载入已完成样本并注册
async function loadSynthHistory() {
  var box = $('synHistoryList');
  box.innerHTML = '<div class="hint">加载中…</div>';
  try {
    var data = await api2('/api/dataset-tools/synth-tasks?limit=20');
    var tasks = data.tasks || [];
    if (!tasks.length) { box.innerHTML = '<div class="hint">暂无历史任务</div>'; return; }
    var statusName = { completed: '已完成', stopped: '已停止', failed: '失败', interrupted: '重启中断', running: '运行中', pending: '排队中' };
    box.innerHTML = '<table class="dsp-fields"><tr><th>任务</th><th>状态</th><th>模式 / 领域</th><th>进度</th><th>通过率</th><th>时间</th><th></th></tr>' +
      tasks.map(function (t) {
        return '<tr><td><span style="font-family:var(--mono);font-size:11px">' + esc(t.id) + '</span></td>' +
          '<td>' + esc(statusName[t.status] || t.status) + '</td>' +
          '<td>' + esc((t.mode || '—') + ' / ' + (t.domain || '—')).slice(0, 40) + '</td>' +
          '<td>' + t.done + '/' + t.total + '（' + (t.count || 0) + ' 条产物）</td>' +
          '<td>' + (t.passRate == null ? '—' : (t.passRate * 100).toFixed(0) + '%') + '</td>' +
          '<td>' + dspTime(t.startedAt) + '</td>' +
          '<td><button class="btn btn-ghost btn-sm" ' + (t.hasSamples ? '' : 'disabled') + ' onclick="openSynthTask(\'' + esc(t.id) + '\')">载入</button></td></tr>';
      }).join('') + '</table>';
  } catch (e) { box.innerHTML = '<div class="hint" style="color:var(--red)">' + esc(e.message) + '</div>'; }
}
async function openSynthTask(id) {
  try {
    var data = await api2('/api/dataset-tools/synth-tasks/' + id);
    var t = data.task;
    renderSynthResult(t, t.mode || $('synMode').value, true);
    if (t.partialNote) toast(t.partialNote, 'err');
  } catch (e) { toast(e.message, 'err'); }
}
function onSynModeChange() {
  var mode = $('synMode').value;
  $('synDocField').classList.toggle('hidden', mode !== 'doc');
  $('synOptionsField').classList.toggle('hidden', mode !== 'decision');
  var needSeeds = (mode === 'evol' || mode === 'label-variant' || mode === 'rule-map');
  var seedEl = $('synSeedsField'); if (seedEl) seedEl.classList.toggle('hidden', !needSeeds);
  $('synSchemaField').classList.toggle('hidden', mode !== 'decision');
}
var synDocLoaded = null;  // 路径加载的文档全文
async function onSynBackendChange() {
  var be = $('synBackend').value;
  $('synBaseUrlField').classList.toggle('hidden', be !== 'remote');
  var hint = $('synBackendHint');
  if (be === 'cloud') {
    // 查询云引擎可用性（密钥状态）
    try {
      var data = await api2('/api/dataset-tools/engines');
      var cloud = (data.engines || []).find(e => e.id === 'cloud');
      hint.innerHTML = cloud && cloud.available
        ? '<span style="color:var(--green)"> 平台密钥已配置</span>（模型留空自动选）'
        : '<span style="color:var(--amber)"> 密钥未配置：设置环境变量 QWEN_KEY（或 DEEPSEEK_KEY/GLM_KEY）后重启服务</span>';
    } catch (e) { hint.textContent = ''; }
  } else {
    hint.innerHTML = '模型名填 API 的 model 参数（llamafactory/vllm 部署）';
  }
}
async function loadSynDoc() {
  var p = $('synDocPath').value.trim();
  if (!p) { toast('请填写文档路径', 'err'); return; }
  $('synDocInfo').textContent = '读取中…';
  try {
    var data = await api2('/api/dataset-tools/read-doc', 'POST', { path: p });
    synDocLoaded = data.text;
    $('synDocText').value = data.text.slice(0, 5000) + (data.text.length > 5000 ? '\n…（共 ' + data.text.length + ' 字符，已截断显示，合成用全文）' : '');
    $('synDocInfo').innerHTML = '<span style="color:var(--green)"> 已读取 ' + data.text.length + ' 字符（' + data.files + ' 个文件：' + esc(data.names.slice(0, 3).join(', ')) + (data.files > 3 ? '…' : '') + '）</span>';
  } catch (e) {
    synDocLoaded = null;
    $('synDocInfo').innerHTML = '<span style="color:var(--red)"> ' + esc(e.message) + '</span>';
  }
}
async function runSynth() {
  var domain = $('synDomain').value.trim();
  if (!domain) { toast('领域描述必填', 'err'); return; }
  var mode = $('synMode').value;
  var body = {
    mode: mode, domain: domain,
    count: parseInt($('synCount').value, 10) || 20,
    targetKind: (mode === 'decision' || mode === 'rule-map') ? 'decision' : (mode === 'preference' ? 'preference' : 'sft'),
    backend: $('synBackend') ? $('synBackend').value : 'cloud',
    baseUrl: $('synBaseUrl') ? $('synBaseUrl').value.trim() : undefined,
    model: $('synModel').value.trim() || undefined,  // 云API留空自动选；自建API传给后端
    lang: $('synLang').value || undefined,
    templateId: ($('synTemplate') && $('synTemplate').value) || undefined,
  };
  Object.assign(body, synQualityParams());
  if (mode === 'doc') {
    var docText = synDocLoaded || $('synDocText').value.trim();
    if (!docText) { toast('doc 模式需要文档（路径读取或直接粘贴）', 'err'); return; }
    body.docText = docText;
    body.chunkChars = 1500;
    body.nPerChunk = 1;
  }
  if (mode === 'evol') {
    try { body.seeds = $('synSeeds').value.split('\n').filter(l => l.trim()).map(l => JSON.parse(l)); }
    catch (e) { toast('种子 JSON 解析失败：' + e.message, 'err'); return; }
    if (!body.seeds.length) { toast('evol 模式需要种子样本', 'err'); return; }
  }
  if (mode === 'decision') {
    body.options = $('synOptions').value.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    // 种子可选：粘贴 JSONL（{query,label} 或 {instruction,output}），有种子则 few-shot 驱动
    var seedStr = ($('synSeeds') && $('synSeeds').value || '').trim();
    if (seedStr) {
      try { body.seeds = seedStr.split('\n').filter(l => l.trim()).map(l => JSON.parse(l)); }
      catch (e) { toast('种子 JSON 解析失败：' + e.message, 'err'); return; }
    }
    if (!body.options.length && !(body.seeds && body.seeds.length)) { toast('decision 模式需要意图/选项体系或种子', 'err'); return; }
    var schemaStr = $('synSchema').value.trim();
    if (schemaStr) {
      try { body.questionSchema = JSON.parse(schemaStr); }
      catch (e) { toast('问题 Schema JSON 解析失败：' + e.message, 'err'); return; }
    }
  }
  if (mode === 'label-variant' || mode === 'rule-map') {
    var seedStr2 = ($('synSeeds') && $('synSeeds').value || '').trim();
    if (!seedStr2) { toast(mode === 'label-variant' ? '按标签扩写需要种子（JSONL：{query,output}）' : '规则映射需要种子（JSONL：{query,label}）', 'err'); return; }
    try { body.seeds = seedStr2.split('\n').filter(l => l.trim()).map(l => JSON.parse(l)); }
    catch (e) { toast('种子 JSON 解析失败：' + e.message, 'err'); return; }
    if (mode === 'rule-map') {
      var ruleStr = ($('synSchema') && $('synSchema').value || '').trim();
      if (!ruleStr) { toast('规则映射需要 rules JSON（questionSchema + domainKeywords）', 'err'); return; }
      try { body.rules = JSON.parse(ruleStr); }
      catch (e) { toast('rules JSON 解析失败：' + e.message, 'err'); return; }
      body.options = (body.rules.domains || []);
    }
  }
  $('synRunBtn').disabled = true;
  $('synReport').classList.remove('hidden');
  // 分流：≤30条同步（秒~分钟级）；>30条走后台任务（进度轮询+可停止）
  if (body.count > 30) {
    $('synRunBtn').textContent = '提交任务中…';
    $('synReport').innerHTML = '<div class="note">提交后台任务（大批量不阻塞页面）…</div>';
    try {
      var sub = await api2('/api/dataset-tools/synth-tasks', 'POST', body);
      pollSynthTask(sub.task.id, mode);
    } catch (e) {
      $('synReport').innerHTML = '<div class="note note-err">提交失败：' + esc(e.message) + '</div>';
      $('synRunBtn').disabled = false; $('synRunBtn').textContent = '开始合成';
    }
    return;  // 后续由 pollSynthTask 处理
  }
  $('synRunBtn').textContent = '合成中（每条约1-2分钟，请耐心）…';
  $('synReport').innerHTML = '<div class="note">生成引擎调用中…大模型逐条生成，' + body.count + ' 条预计 ' + Math.ceil(body.count * 1.5) + ' 分钟</div>';
  try {
    // 合成耗时长——用原生 http 避免 undici 300s 头超时
    var data = await apiLong('/api/dataset-tools/synthesize', body);
    renderSynthResult(data, mode, false);
  } catch (e) {
    $('synReport').innerHTML = '<div class="note note-err">合成失败：' + esc(e.message) + '<br>请确认生成后端 API 可用（llamafactory-cli api 或 vllm serve）</div>';
  } finally { $('synRunBtn').disabled = false; $('synRunBtn').textContent = '开始合成'; }
}
// 合成任务轮询（任务模式：进度 + 停止 + 完成注册）
async function pollSynthTask(taskId, mode) {
  var timer = setInterval(async function () {
    try {
      var data = await api2('/api/dataset-tools/synth-tasks/' + taskId);
      var t = data.task;
      var pct = t.total ? Math.round(t.done / t.total * 100) : 0;
      if (t.status === 'running') {
        $('synReport').innerHTML =
          '<div class="note">合成中：<b>' + t.done + '</b> / ' + t.total + ' 条（' + pct + '%）' +
          '<div class="progress-bar" style="margin-top:8px;height:8px;border-radius:4px;background:var(--border);overflow:hidden"><div style="height:100%;width:' + pct + '%;background:linear-gradient(90deg,var(--blue),var(--violet));transition:width .3s"></div></div></div>' +
          '<div class="actions"><button class="btn btn-danger btn-sm" onclick="stopSynthTask(\'' + taskId + '\',\'' + mode + '\')">停止</button><span class="hint" style="align-self:center">停止后已完成部分可注册</span></div>';
      } else if (t.status === 'completed' || t.status === 'stopped' || t.status === 'interrupted') {
        clearInterval(timer);
        renderSynthResult(t, mode, true);
      } else {  // failed
        clearInterval(timer);
        $('synReport').innerHTML = '<div class="note note-err">任务失败：' + esc((t.errors || [])[0] || '未知错误') + '</div>';
        $('synRunBtn').disabled = false; $('synRunBtn').textContent = '开始合成';
      }
    } catch (e) { /* 单次轮询失败忽略 */ }
  }, 3000);
}
async function stopSynthTask(taskId, mode) {
  try {
    await api2('/api/dataset-tools/synth-tasks/' + taskId + '/stop', 'POST');
    toast('停止指令已发送', 'ok');
  } catch (e) { toast(e.message, 'err'); }
}
// 渲染合成结果（同步与任务模式共用；isTask=任务模式允许部分结果）
var synLastResult = null;
// 语义去重阈值建议（来自后端 dataset-tools 的 suggestedThreshold）
function thresholdHintHtml(f) {
  if (!f || !Array.isArray(f.stages)) return '';
  var st = f.stages.filter(function (s) { return s && s.stage === 'semantic_dedup' && s.suggestedThreshold; })[0];
  if (!st) return '';
  var used = st.reason && (st.reason.match(/≥\s*([0-9.]+)/) || [])[1];
  return '<br><span class="hint">语义去重阈值建议：' + st.suggestedThreshold + (used ? '（本次实际 ' + used + '）' : '') + '</span>';
}
function renderSynthResult(data, mode, isTask) {
  synLastResult = Object.assign({ mode: mode }, data);
  var f = data.funnel || { total: 0, passed: 0, stages: [] };
  var samples = data.samples || [];
  var title = { stopped: '已停止（部分结果）', interrupted: '服务重启中断（部分结果）', failed: '任务失败' }[data.status] || '合成完成';
  var html = '<div class="note note-ok">' +
    '<b>' + title + '</b>：原始 ' + (data.rawCount !== undefined ? data.rawCount : f.total) + ' 条 → 漏斗通过 <b>' + (f.passed || samples.length) + '</b> 条<br>' +
    f.stages.filter(s => s.removed > 0).map(s => '· ' + esc(s.stage) + ' 拦 ' + s.removed).join('<br>') +
    thresholdHintHtml(f) +
    '</div>';
    if (f.quality) html += '<div class="hint">质量评分（⑥）：均值 ' + f.quality.average + ' · 中位 ' + f.quality.median + ' · 阈值 ' + f.quality.threshold + '</div>';
    if (f.llmJudge) html += '<div class="hint">LLM 裁判（⑦）：判定 ' + f.llmJudge.judgedOk + '/' + f.llmJudge.judged + ' 条 · 均分 ' + (f.llmJudge.average == null ? '—' : f.llmJudge.average) + ' · 失败 ' + f.llmJudge.failed + ' · 未覆盖 ' + f.llmJudge.unjudged + '</div>';
    if (f.embeddingDedup) html += '<div class="hint">Embedding 去重（⑥b）：' + (f.embeddingDedup.failed
      ? '失败（样本已保留）'
      : '向量化 ' + f.embeddingDedup.embedded + ' 条 · 去重 ' + f.embeddingDedup.removed + ' 条 · 阈值 ' + f.embeddingDedup.threshold + ' · ' + esc(f.embeddingDedup.backend || '')) + '</div>';
  if (data.partialNote) html += '<div class="note note-warn">' + esc(data.partialNote) + '</div>';
  if (data.mixWarning) html += '<div class="note note-warn">' + esc(data.mixWarning) + '</div>';
  if (samples.length) {
    html += '<div class="hint">前 3 条预览：<br>' + samples.slice(0, 3).map(function (s, i) {
      return esc((i + 1) + '. ' + dspVal(s.instruction || s.state || JSON.stringify(s), 110));
    }).join('<br>') + '</div>' +
      '<div class="actions"><button class="btn btn-primary btn-sm" onclick="registerSynth()">注册为数据集（' + samples.length + '条）</button></div>';
  }
  $('synReport').innerHTML = html;
  if (data.errors && data.errors.length) toast((data.errors || []).length + ' 条生成失败（已跳过）', 'err');
  $('synRunBtn').disabled = false; $('synRunBtn').textContent = '开始合成';
  if ($('synHistory').open) loadSynthHistory();
}
async function registerSynth() {
  var data = synLastResult;
  if (!data || !(data.samples || []).length) { toast('没有可注册的样本', 'err'); return; }
  var mode = data.mode || $('synMode').value;
  var domain = $('synDomain').value || data.domain || '';
  var name = prompt('数据集名称：', '合成-' + domain.slice(0, 12));
  if (!name) return;
  // 结构化血缘：来源 / 引擎 / 模式 / 任务 / 质检漏斗 / 规则，全部写进 meta
  var provenance = {
    schemaVersion: 1, source: 'synthesis',
    mode: mode, domain: domain,
    engine: data.engine || '', backend: data.backend || $('synBackend').value,
    model: data.model || $('synModel').value.trim() || '',
    taskId: data.id || null,
    synthesizedAt: data.finishedAt || Date.now(),
    funnel: data.funnel || null,
    rules: {
      minScore: parseFloat($('synMinScore').value) || 0,
      llmJudge: $('synJudge').checked,
      judgeThreshold: parseFloat($('synJudgeThreshold').value) || 0.5,
      judgeBackend: $('synBackend').value,
      embeddingDedup: $('synEmbedFilter') ? $('synEmbedFilter').checked : false,
      embeddingBackend: $('synEmbedBackend') ? $('synEmbedBackend').value : 'cloud',
      embeddingThreshold: parseFloat($('synEmbedThreshold') && $('synEmbedThreshold').value) || 0.9,
      templateId: ($('synTemplate') && $('synTemplate').value) || null,
    },
    mixWarning: data.mixWarning || null,
    note: data.partialNote || null,
  };
  try {
    await api('/datasets', 'POST', {
      name: name, kind: mode === 'decision' ? 'decision' : (mode === 'preference' ? 'preference' : 'sft'),
      description: '自动合成（' + mode + ' · ' + domain + '）',
      samples: data.samples,
      provenance: provenance,
    });
    toast('已注册：' + name, 'ok');
    closeModal('synthModal');
    await loadDatasets();
  } catch (e) { toast(e.message, 'err'); }
}
// dataset-tools API（与主 API 不同的前缀）
async function api2(path, method, body) {
  var r = await fetch(path, {
    method: method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  var d = await r.json();
  if (!d.ok) throw new Error(d.error || ('HTTP ' + r.status));
  return d;
}
// 长请求版（原生 http，无 undici headersTimeout 限制）
function apiLong(path, body) {
  return new Promise(function (resolve, reject) {
    var req = new XMLHttpRequest();
    req.open('POST', path, true);
    req.setRequestHeader('Content-Type', 'application/json');
    req.timeout = 1800000;
    req.onload = function () {
      try {
        var d = JSON.parse(req.responseText);
        d.ok ? resolve(d) : reject(new Error(d.error || ('HTTP ' + req.status)));
      } catch (e) { reject(new Error('响应解析失败: ' + req.responseText.slice(0, 100))); }
    };
    req.onerror = function () { reject(new Error('网络错误')); };
    req.ontimeout = function () { reject(new Error('请求超时（30分钟）')); };
    req.send(JSON.stringify(body));
  });
}

function openDsModal() {
  state.editingDsId = null;
  state.samples = [];
  $('dsModalTitle').textContent = '新建数据集';
  $('dsName').value = ''; $('dsDesc').value = ''; $('dsKind').value = 'sft';
  $('jsonEditor').value = '';
  $('jsonEditorWrap').classList.add('hidden');
  $('sampleTableWrap').classList.remove('hidden');
  $('decisionHintField').classList.add('hidden');
  var vr = $('dsValReport'); if (vr) vr.classList.add('hidden');
  renderSampleTable();
  addSample();
  openModal('dsModal');
}
function dsColumns() {
  var kind = $('dsKind').value;
  if (kind === 'preference') return [
    { key: 'instruction', label: '指令 instruction', wide: true },
    { key: 'chosen', label: '更好的回答 chosen' },
    { key: 'rejected', label: '较差的回答 rejected' },
  ];
  if (kind === 'pretrain') return [
    { key: 'text', label: '文本语料 text', wide: true },
  ];
  if (kind === 'decision') return null;  // decision 走专用编辑器
  return [
    { key: 'instruction', label: '指令 instruction', wide: true },
    { key: 'input', label: '补充输入 input（可选）' },
    { key: 'output', label: '期望回答 output' },
  ];
}
/** 类型切换：decision 显示专用编辑器与提示，隐藏表格 */
function onDsKindChange() {
  var isDec = $('dsKind').value === 'decision';
  $('decisionHintField').classList.toggle('hidden', !isDec);
  $('sampleTableWrap').classList.toggle('hidden', isDec);
  document.querySelector('#dsModal .actions').previousElementSibling; // no-op
  // JSON 编辑器对 decision 仍可用（推荐入口）
  state.samples = [];
  if (isDec) {
    $('sampleCount').textContent = '0';
    $('sampleTableWrap').innerHTML = '';
    // JSON 编辑器预填一条 decision 样例模板
    if ($('jsonEditorWrap').classList.contains('hidden')) {
      $('jsonEditor').value = JSON.stringify([{
        state: '客户说：我被扣了两次款，要求退款。',
        questions: {
          intent: { type: 'choice', instructions: '客户想要什么？', criteria: { refund: '要求退款', track: '查询进度', other: '其他' }, label: 'refund' },
          is_angry: { type: 'noul', instructions: '客户情绪是否愤怒？', label: false },
          urgency: { type: 'score', instructions: '紧急程度如何？', criteria: ['不急', '一般', '紧急'], label: 1 },
        },
      }], null, 2);
    }
  } else {
    renderSampleTable();
  }
}
function renderSampleTable() {
  if ($('dsKind').value === 'decision') return;
  var cols = dsColumns();
  var html = '<table class="sample-table"><tr>' +
    '<th style="width:30px">#</th>' +
    cols.map(function (c) { return '<th>' + c.label + '</th>'; }).join('') +
    '<th style="width:40px"></th></tr>';
  state.samples.forEach(function (s, i) {
    html += '<tr><td>' + (i + 1) + '</td>' +
      cols.map(function (c) {
        return '<td><textarea data-row="' + i + '" data-key="' + c.key + '">' + esc(s[c.key] || '') + '</textarea></td>';
      }).join('') +
      '<td><button class="btn btn-danger btn-sm" onclick="delSample(' + i + ')">×</button></td></tr>';
  });
  html += '</table>';
  $('sampleTableWrap').innerHTML = html;
  $('sampleCount').textContent = state.samples.length;
  // 编辑事件
  document.querySelectorAll('#sampleTableWrap textarea').forEach(function (ta) {
    ta.addEventListener('input', function () {
      state.samples[+ta.dataset.row][ta.dataset.key] = ta.value;
    });
  });
}
function addSample() {
  state.samples.push({});
  renderSampleTable();
  var tas = document.querySelectorAll('#sampleTableWrap textarea');
  if (tas.length) tas[tas.length - tas.length / dsColumns().length].focus();
}
function delSample(i) {
  state.samples.splice(i, 1);
  renderSampleTable();
}
function toggleJsonEditor() {
  var jsonWrap = $('jsonEditorWrap');
  var tblWrap = $('sampleTableWrap');
  var isDec = $('dsKind').value === 'decision';
  if (jsonWrap.classList.contains('hidden')) {
    // 表格 → JSON（decision 类型：表格本来就隐藏，JSON 是主编辑入口，直接切换显示）
    if (!isDec) {
      $('jsonEditor').value = JSON.stringify(state.samples.filter(function (s) { return Object.keys(s).length; }), null, 2);
    }
    jsonWrap.classList.remove('hidden');
    tblWrap.classList.add('hidden');
  } else if (isDec) {
    // decision：JSON → 校验后收起（没有表格视图，只收起）
    try {
      var arr = JSON.parse($('jsonEditor').value || '[]');
      if (!Array.isArray(arr)) throw new Error('顶层必须是 JSON 数组');
      state.samples = arr;
      $('sampleCount').textContent = arr.length;
      jsonWrap.classList.add('hidden');
    } catch (e) {
      alert('JSON 格式错误：' + e.message);
    }
  } else {
    try {
      var arr = JSON.parse($('jsonEditor').value || '[]');
      if (!Array.isArray(arr)) throw new Error('顶层必须是 JSON 数组');
      state.samples = arr;
      jsonWrap.classList.add('hidden');
      tblWrap.classList.remove('hidden');
      renderSampleTable();
    } catch (e) {
      alert('JSON 格式错误：' + e.message);
    }
  }
}
/** 数据集校验（对标 OpenAI 上传校验：保存前做结构/内容检查，内联报告） */
function validateSamples(samples, kind) {
  var errs = [], warns = [], stats = [];
  var required = kind === 'preference' ? ['instruction', 'chosen', 'rejected']
    : kind === 'pretrain' ? ['text']
    : ['instruction', 'output'];
  var emptyCnt = 0, dupKeys = {}, dupCnt = 0, longCnt = 0;
  for (var i = 0; i < samples.length; i++) {
    var s = samples[i];
    var missing = required.filter(function (k) { return !s[k] || !String(s[k]).trim(); });
    if (missing.length) errs.push('第 ' + (i + 1) + ' 条缺少必填字段：' + missing.join(', '));
    if (!Object.keys(s).length || missing.length === required.length) emptyCnt++;
    var fk = (s.instruction || s.text || '') + '|' + (s.output || s.chosen || '');
    if (dupKeys[fk]) dupCnt++; else dupKeys[fk] = 1;
    var totalLen = Object.keys(s).reduce(function (a, k) { return a + String(s[k] || '').length; }, 0);
    if (totalLen > 4000) { longCnt++; if (longCnt <= 3) warns.push('第 ' + (i + 1) + ' 条文本很长（' + totalLen + ' 字符），建议确认 cutoff_len 够用'); }
  }
  if (samples.length < 10) warns.push('样本只有 ' + samples.length + ' 条——太少难以产生效果，建议 50+ 条');
  if (emptyCnt) errs.push(emptyCnt + ' 条完全为空');
  if (dupCnt) warns.push(dupCnt + ' 条疑似重复（相同指令+回答）');
  var avgLen = samples.length ? Math.round(samples.reduce(function (a, s) { return a + Object.keys(s).reduce(function (x, k) { return x + String(s[k] || '').length; }, 0); }, 0) / samples.length) : 0;
  stats.push(samples.length + ' 条样本');
  stats.push('平均 ' + avgLen + ' 字符/条');
  return { errs: errs, warns: warns, stats: stats };
}
function showValReport(result) {
  var el = $('dsValReport');
  if (!el) return false;
  if (result.errs.length) {
    el.className = 'val-report err';
    el.innerHTML = '<div class="v-title"> 无法保存——请修正以下问题</div><ul>' + result.errs.slice(0, 8).map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul>' + (result.errs.length > 8 ? '<div style="margin-top:4px">…共 ' + result.errs.length + ' 个错误</div>' : '');
    el.classList.remove('hidden');
    return false;
  }
  var wHtml = result.warns.length ? '<ul>' + result.warns.map(function (w) { return '<li>' + esc(w) + '</li>'; }).join('') + '</ul>' : '';
  el.className = 'val-report ' + (result.warns.length ? 'warn' : 'ok');
  el.innerHTML = '<div class="v-title">' + (result.warns.length ? ' 可以保存，但有建议' : ' 校验通过') + '（' + result.stats.join(' · ') + '）</div>' + wHtml;
  el.classList.remove('hidden');
  return true;
}
/** decision 数据集前端软校验（完整校验在后端） */
function validateDecisionFront(samples) {
  var errs = [], warns = [];
  for (var i = 0; i < samples.length; i++) {
    var s = samples[i];
    if (!s || !s.state) errs.push('第 ' + (i + 1) + ' 条缺少 state');
    if (!s || !s.questions || !Object.keys(s.questions || {}).length) errs.push('第 ' + (i + 1) + ' 条缺少 questions');
  }
  if (samples.length < 50) warns.push('样本 ' + samples.length + ' 条——kev 微调建议 500+ 条效果更好（官方示例 1050 条提升 5.9pp）');
  var qCnt = 0; samples.forEach(function (s) { qCnt += Object.keys((s && s.questions) || {}).length; });
  return { errs: errs, warns: warns, stats: [samples.length + ' 条', qCnt + ' 个问题'] };
}
async function saveDs() {
  var name = $('dsName').value.trim();
  if (!name) { toast('数据集名称必填', 'err'); return; }
  var isDec = $('dsKind').value === 'decision';
  var samples = $('jsonEditorWrap').classList.contains('hidden')
    ? state.samples.filter(function (s) { return Object.keys(s).length; })
    : (function () { try { return JSON.parse($('jsonEditor').value || '[]'); } catch (e) { alert('JSON 格式错误：' + e.message); return null; } })();
  if (!samples) return;
  if (!samples.length) { toast('至少需要一条样本', 'err'); return; }
  // 校验：decision 走专用校验；其余走通用校验。硬错误阻止保存；警告需二次确认
  var val = isDec ? validateDecisionFront(samples) : validateSamples(samples, $('dsKind').value);
  if (!showValReport(val)) return;
  if (val.warns.length && !confirm('校验有警告：\n\n' + val.warns.join('\n') + '\n\n仍要保存吗？')) return;
  try {
    await api('/datasets', 'POST', {
      name: name,
      kind: $('dsKind').value,
      formatting: 'alpaca',
      description: $('dsDesc').value.trim(),
      samples: samples,
    });
    closeModal('dsModal');
    toast('数据集已保存', 'ok');
    await loadDatasets();
  } catch (e) { toast(e.message, 'err'); }
}
async function delDs(id) {
  if (!confirm('确认删除该数据集？')) return;
  await api('/datasets/delete', 'POST', { id: id });
  if (state.selectedDatasetId === id) state.selectedDatasetId = null;
  await loadDatasets();
  toast('已删除');
}
