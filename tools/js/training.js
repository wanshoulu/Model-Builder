'use strict';
// ── 训练配置 ──
document.querySelectorAll('.method-card').forEach(function (card) {
  card.setAttribute('role', 'radio');
  card.setAttribute('aria-checked', card.classList.contains('selected') ? 'true' : 'false');
  card.setAttribute('tabindex', '0');
  card.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); card.click(); }
  });
  card.addEventListener('click', function () {
    state.selectedFt = card.dataset.ft;
    document.querySelectorAll('.method-card').forEach(function (c) {
      var on = c === card;
      c.classList.toggle('selected', on);
      c.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    var q = $('fieldQuantBit');
    if (q) q.style.display = state.selectedFt === 'qlora' ? '' : 'none';
    ['fieldQuantMethod', 'fieldQuantType'].forEach(function (id2) {
      var el2 = $(id2); if (el2) el2.style.display = state.selectedFt === 'qlora' ? '' : 'none';
    });
    var lr = $('fieldLoraRank');
    if (lr) lr.style.display = (state.selectedFt === 'lora' || state.selectedFt === 'qlora' || state.selectedFt === 'qat') ? '' : 'none';
    var rp = $('rlcdParams');
    if (rp) rp.classList.toggle('hidden', state.selectedFt !== 'rlcd');
    var qp = $('qatParams');
    if (qp) qp.classList.toggle('hidden', state.selectedFt !== 'qat');
    var desc = { lora: 'LoRA · 参数高效，微调首选', qlora: 'QLoRA · 量化基座，最省显存', full: '全参微调 · 需要多卡大显存', freeze: '冻结微调 · 折中方案', rlcd: 'RLCD · GRPO 校准决策强化学习（类 Jev）', qat: 'QAT · 假量化感知训练（LoRA）' }[state.selectedFt];
    var dEl = $('methodGroupDesc'); if (dEl) dEl.textContent = desc;
    updateChecks();
  });
});
// decision 数据集 → 自动暴露 RLCD 方法卡；其他类型隐藏
function syncRlcdMethodCard() {
  var ds = state.datasets.find(function (d) { return d.id === $('cfgDataset').value; });
  var card = $('methodRlcd');
  if (!card) return;
  var isDec = !!(ds && ds.kind === 'decision');
  card.style.display = isDec ? '' : 'none';
  if (!isDec && state.selectedFt === 'rlcd') {
    // 数据集切走时回落到 LoRA
    var loraCard = document.querySelector('.method-card[data-ft="lora"]');
    if (loraCard) loraCard.click();
  }
}
// QAT 方法卡：仅 sft/pretrain 文本数据集可用（多模态/偏好/决策请走各自训练方式）
function syncQatMethodCard() {
  var ds = state.datasets.find(function (d) { return d.id === $('cfgDataset').value; });
  var card = $('methodQat');
  if (!card) return;
  var isText = !!(ds && (ds.kind === 'sft' || ds.kind === 'pretrain'));
  card.style.display = isText ? '' : 'none';
  if (!isText && state.selectedFt === 'qat') {
    var loraCard = document.querySelector('.method-card[data-ft="lora"]');
    if (loraCard) loraCard.click();
  }
}
// 分组折叠
function toggleCfgGroup(head) {
  var g = head.closest('.cfg-group');
  var collapsed = g.classList.toggle('collapsed');
  head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
}
document.querySelectorAll('.cfg-group-head').forEach(function (head) {
  head.setAttribute('role', 'button');
  head.setAttribute('tabindex', '0');
  head.setAttribute('aria-expanded', 'true');
  head.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleCfgGroup(head); }
  });
});
// 模型 → 模板联动推荐（对标 LLaMA Board 模型选择自动带出配置）
var MODEL_TPL = [
  { match: /qwen3/i, tpl: 'qwen3_nothink', label: 'Qwen3 系' },
  { match: /qwen2|qwen(?![^/]*$)/i, tpl: 'qwen', label: 'Qwen2 系' },
  { match: /llama-?3/i, tpl: 'llama3', label: 'LLaMA3' },
  { match: /deepseek/i, tpl: 'deepseek3', label: 'DeepSeek' },
  { match: /glm/i, tpl: 'glm4', label: 'GLM' },
  { match: /mistral/i, tpl: 'mistral', label: 'Mistral' },
  { match: /yi/i, tpl: 'yi', label: 'Yi' },
];
function onModelChange() {
  var v = $('cfgModel').value;
  if (!v) { updateChecks(); return; }
  // 用户没手填过模板，或模板是自动推荐值时才覆盖
  if (!state.tplTouched) {
    for (var i = 0; i < MODEL_TPL.length; i++) {
      if (MODEL_TPL[i].match.test(v)) {
        $('cfgTemplate').value = MODEL_TPL[i].tpl;
        $('cfgTemplateHint').textContent = '已按模型自动推荐（' + MODEL_TPL[i].label + '）：' + MODEL_TPL[i].tpl;
        break;
      }
    }
  }
  updateChecks();
}
$('cfgTemplate') && $('cfgTemplate').addEventListener('input', function () { state.tplTouched = true; $('cfgTemplateHint').textContent = '训练与推理必须使用同一模板'; updateChecks(); });
// 阶段 → 数据集类型校验提示
function onStageChange() {
  var stage = $('cfgStage').value;
  var pref = ['dpo', 'orpo', 'simpo', 'kto', 'rm'].indexOf(stage) >= 0;
  var hint = $('cfgStageHint');
  if (hint) hint.textContent = pref ? ' 此阶段需要"偏好"类型数据集（chosen/rejected）' : '偏好类阶段需要"偏好"类型数据集';
  updateChecks();
}
function onDatasetChange() {
  var ds = state.datasets.find(function (d) { return d.id === $('cfgDataset').value; });
  syncRlcdMethodCard();
  syncQatMethodCard();
  var mmGroup = $('groupMultimodal');
  if (mmGroup) mmGroup.classList.toggle('hidden', !(ds && ds.kind === 'multimodal'));
  if (ds) {
    // 类型与训练阶段匹配校验
    var stage = $('cfgStage').value;
    var pref = ['dpo', 'orpo', 'simpo', 'kto', 'rm'].indexOf(stage) >= 0;
    var hint = $('cfgDatasetHint');
    if (hint) {
      if (pref && ds.kind !== 'preference') hint.innerHTML = '<b style="color:var(--red)"> 数据集类型不匹配</b>：当前阶段需要偏好数据集，选的是' + ({ sft: '指令微调', pretrain: '预训练', multimodal: '多模态' }[ds.kind] || ds.kind);
      else if (!pref && ds.kind === 'preference' && stage === 'sft') hint.innerHTML = '<b style="color:var(--amber)"> 该数据集是偏好类型</b>，SFT 只会用 instruction+chosen，建议改选 DPO';
      else hint.textContent = (ds.count || 0) + ' 条样本';
    }
  }
  updateChecks();
}
// 数据集类型 ↔ 训练阶段/方法 的兼容性判定（预检与提交共用，避免两处逻辑漂移）
function datasetTypeConflict(ds, stage, ft) {
  if (!ds) return '';
  var method = ft === undefined ? state.selectedFt : ft;
  if (['dpo', 'orpo', 'simpo', 'kto', 'rm'].indexOf(stage) >= 0 && ds.kind !== 'preference')
    return '阶段 ' + stage.toUpperCase() + ' 需要 preference（偏好）数据集';
  if (stage === 'pt' && ds.kind !== 'pretrain')
    return 'PT 增量预训练需要 pretrain 数据集';
  if (method === 'rlcd' && ds.kind !== 'decision')
    return 'RLCD 校准决策训练需要 decision（决策）数据集';
  if (method === 'qat' && !['sft', 'pretrain'].includes(ds.kind))
    return 'QAT 量化感知训练需要 sft 或 pretrain 文本数据集';
  return '';
}
// 提交前预检（对标 OpenAI/Together：提交按钮旁内联显示就绪状态与估算）
function updateChecks() {
  var val = function (id) { var el = $(id); return el ? String(el.value || '').trim() : ''; };
  var ok = function (id, cond) { var el = $(id); if (el) el.className = 'check-dot' + (cond ? ' ok' : ''); };
  ok('chkModel', !!val('cfgModel'));
  ok('chkTemplate', !!val('cfgTemplate'));
  ok('chkDataset', !!val('cfgDataset'));
  ok('chkServer', !!state.selectedServerId);
  // codex 审核 P0：类型不兼容时硬禁用提交（此前只弹确认可继续）
  var ds = (state.datasets || []).find(function (d) { return d.id === val('cfgDataset'); });
  var stage = val('cfgStage') || 'sft';
  var conflict = datasetTypeConflict(ds, stage);
  var typeIncompatible = !!conflict;
  // 真实提交按钮是 #btnSubmit、容器是 .submit-bar。此前把两者写成了不存在的 id/class，
  // 导致硬禁用从未生效，且创建提示条时对 null 取 parentNode 抛异常，连带步数估算一起中断。
  var submitBar = document.querySelector('.submit-bar');
  var submitBtn = document.getElementById('btnSubmit') || (submitBar ? submitBar.querySelector('.btn-primary') : null);
  if (submitBtn) {
    var blocked = typeIncompatible || !val('cfgModel') || !val('cfgDataset') || !state.selectedServerId;
    submitBtn.disabled = blocked;
    submitBtn.title = typeIncompatible ? conflict + '，无法提交' : '';
    submitBtn.style.opacity = blocked ? '0.5' : '';
  }
  // 兼容性提示条：插在提交栏上方；容器缺失时降级到向导主体，全程不抛异常
  var hintEl = document.getElementById('cfgCompatHint');
  if (!hintEl) {
    hintEl = document.createElement('div');
    hintEl.id = 'cfgCompatHint';
    hintEl.style.cssText = 'margin:8px 0;padding:8px 12px;border-radius:8px;font-size:12.5px;display:none';
    var anchor = submitBar || document.getElementById('wizardConfig');
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(hintEl, anchor);
  }
  if (typeIncompatible) {
    hintEl.style.display = 'block';
    hintEl.style.background = 'var(--red-soft)';
    hintEl.style.border = '1px solid var(--red-line)';
    hintEl.style.color = 'var(--red)';
    hintEl.textContent = conflict + '（当前数据集：' + (ds ? ds.kind : '?') + '）。请更换数据集或阶段，提交已禁用。';
  } else {
    hintEl.style.display = 'none';
  }
  updateEstimate();
}
function updateEstimate() {
  // 步数 = ceil(样本数 × epochs / (batch × accum))；小模型本机实测约 1.3 samples/s 换算
  var ds = state.datasets.find(function (d) { return d.id === $('cfgDataset').value; });
  var el = $('estimateItem'), tx = $('estimateText');
  if (!el || !tx) return;
  if (!ds || !ds.count) { el.style.display = 'none'; return; }
  var epochs = parseFloat($('cfgEpochs').value) || 3;
  var batch = parseInt($('cfgBatch').value, 10) || 1;
  var accum = parseInt($('cfgAccum').value, 10) || 8;
  var effBatch = batch * accum;
  var steps = Math.ceil(ds.count * epochs / effBatch);
  // 每步耗时 ≈ effBatch / 1.3 秒（0.6B 本机 A1000 实测吞吐）
  var secs = Math.round(steps * effBatch / 1.3);
  var timeTxt = secs > 3600 ? (secs / 3600).toFixed(1) + ' 小时' : secs > 90 ? Math.round(secs / 60) + ' 分钟' : secs + ' 秒';
  el.style.display = '';
  tx.textContent = '估算：' + steps + ' 步 ≈ ' + timeTxt + '（' + ds.count + ' 样本 × ' + epochs + ' 轮）';
}
['cfgModel', 'cfgDataset'].forEach(function (id) { var el = $(id); if (el) el.addEventListener('change', updateChecks); });
function collectConfig() {
  var stage = $('cfgStage').value;
  var ds = state.datasets.find(function (d) { return d.id === $('cfgDataset').value; });
  var cfg = {
    engine: ($('cfgEngine') && $('cfgEngine').value) || 'llamafactory',
    stage: stage === 'rm' ? 'rm' : stage,
    finetuningType: state.selectedFt === 'qat' ? 'lora' : state.selectedFt,
    trainMethod: state.selectedFt === 'rlcd' ? 'rlcd' : (state.selectedFt === 'qat' ? 'qat' : undefined),
    qatBits: parseInt(($('cfgQatBits') || {}).value, 10) || 8,
    qatGroupSize: parseInt(($('cfgQatGroupSize') || {}).value, 10) || 64,
    rlcdReward: $('cfgRlcdReward') ? $('cfgRlcdReward').value : 'rlcr',
    rlcdSteps: parseInt($('cfgRlcdSteps').value, 10) || 100,
    rlcdGroupSize: parseInt($('cfgRlcdGroupSize').value, 10) || 8,
    rlcdLr: parseFloat($('cfgRlcdLr').value) || 1e-5,
    modelName: $('cfgModel').value.trim(),
    template: $('cfgTemplate').value.trim(),
    datasetId: $('cfgDataset').value,
    dataset: ds ? ds.name.replace(/\s+/g, '_') : '',
    loraRank: parseInt($('cfgLoraRank').value, 10) || 8,
    quantizationBit: parseInt($('cfgQuantBit').value, 10) || 4,
    learningRate: $('cfgLr').value.trim() || undefined,
    epochs: parseFloat($('cfgEpochs').value) || 3,
    batchSize: parseInt($('cfgBatch').value, 10) || 1,
    gradAccum: parseInt($('cfgAccum').value, 10) || 8,
    cutoffLen: parseInt($('cfgCutoff').value, 10) || 2048,
    valSize: $('cfgValSize').value.trim() ? parseFloat($('cfgValSize').value) : undefined,
    evalStrategy: $('cfgEval').checked ? 'steps' : undefined,
    logEvery: parseInt(($('cfgLogEvery') || {}).value, 10) || 2,
    serverId: state.selectedServerId,
    priority: parseInt(($('cfgPriority') || {}).value, 10) || 0,
    maxRuntimeMin: parseFloat(($('cfgMaxRuntime') || {}).value) || 0,
    maxRetries: parseInt(($('cfgMaxRetries') || {}).value, 10) || 0,
    gpuIds: (($('cfgGpuIds') || {}).value || '').trim(),
  };
  if (state.selectedFt === 'qlora') {
    cfg.quantizationMethod = ($('cfgQuantMethod') || {}).value || 'bnb';
    cfg.quantizationType = ($('cfgQuantType') || {}).value || 'nf4';
  }
  if (ds && ds.kind === 'multimodal') {
    var mmNum = function (id) { var el = $(id); if (!el || !String(el.value || '').trim()) return undefined; var n = parseInt(el.value, 10); return Number.isFinite(n) ? n : undefined; };
    cfg.mediaDir = (($('cfgMediaDir') || {}).value || '').trim() || undefined;
    cfg.imageMaxPixels = mmNum('cfgImageMaxPixels');
    cfg.videoMaxPixels = mmNum('cfgVideoMaxPixels');
    cfg.audioSamplingRate = mmNum('cfgAudioSamplingRate');
    cfg.useAudioInVideo = !!($('cfgUseAudioInVideo') || {}).checked;
    cfg.freezeVisionTower = !!($('cfgFreezeVision') || {}).checked;
    cfg.freezeMultiModalProjector = !!($('cfgFreezeProjector') || {}).checked;
  }
  if ($('cfgAutoEval') && $('cfgAutoEval').checked) {
    cfg.evalConfig = {
      autoEval: true,
      evalDatasetId: ($('cfgEvalDataset') && $('cfgEvalDataset').value) || cfg.datasetId,
      engine: ($('cfgEvalEngine') && $('cfgEvalEngine').value) || 'auto',
      maxSamples: parseInt(($('cfgEvalMaxSamples') || {}).value, 10) || 200
    };
  }
  if (stage === 'simpo') { cfg.stage = 'dpo'; cfg.prefLoss = 'simpo'; }
  return cfg;
}
async function previewYaml() {
  try {
    var data = await api('/config/preview', 'POST', collectConfig());
    $('yamlPreview').classList.remove('hidden');
    $('yamlPreview').textContent = data.yaml;
  } catch (e) { toast(e.message, 'err'); }
}
async function submitJob() {
  if (!state.selectedServerId) { toast('请先在"训练服务器"里选择服务器', 'err'); closeWizard(); switchView('server'); return; }
  if (!$('cfgDataset').value) { toast('请先创建并选择数据集', 'err'); closeWizard(); switchView('dataset'); return; }
  if (!$('cfgModel').value.trim()) { toast('请填写基座模型', 'err'); return; }
  var engineSel = ($('cfgEngine') && $('cfgEngine').value) || 'llamafactory';
  if (engineSel === 'llamafactory' && !$('cfgTemplate').value.trim()) { toast('请填写对话模板', 'err'); return; }
  var cfg = collectConfig();
  var ds = state.datasets.find(function (d) { return d.id === cfg.datasetId; });
  // 与预检共用同一判定：即使按钮禁用被绕过（控制台直接调用、旧缓存页面），也不允许提交不兼容组合
  var conflict = datasetTypeConflict(ds, cfg.stage, cfg.finetuningType);
  if (conflict) { toast(' ' + conflict + '（当前数据集：' + (ds ? ds.kind : '?') + '），提交已阻止', 'err'); return; }
  if (engineSel === 'unsloth' && (cfg.stage !== 'sft' || !ds || ds.kind !== 'sft')) {
    toast('Unsloth 引擎仅支持 sft 阶段 + sft 文本数据集', 'err'); return;
  }
  if (engineSel === 'axolotl' && ['sft', 'dpo', 'kto', 'orpo'].indexOf(cfg.stage) < 0) {
    toast('Axolotl 引擎仅支持 SFT / DPO / KTO / ORPO 阶段', 'err'); return;
  }
  var srvName = (function () { var s = state.servers.find(function (x) { return x.id === state.selectedServerId; }); return s ? (s.name || s.host) : '?'; })();
  var evalDsName = cfg.evalConfig
    ? ((state.datasets.find(function (d) { return d.id === cfg.evalConfig.evalDatasetId; }) || {}).name || cfg.evalConfig.evalDatasetId)
    : '';
  var submitMsg = '确认提交训练任务？\n\n服务器：' + srvName +
    '\n模型：' + cfg.modelName + '\n方法：' + cfg.finetuningType.toUpperCase() + ' · ' + cfg.stage.toUpperCase() +
    '\n数据集：' + (ds ? ds.name : '?') + '（' + (ds ? ds.count : '?') + ' 条）' +
    (cfg.evalConfig ? '\n训练后评估：' + evalDsName + '（最多 ' + cfg.evalConfig.maxSamples + ' 条）' : '');
  if (!confirm(submitMsg)) return;
  $('btnSubmit').disabled = true;
  $('btnSubmit').textContent = '提交中…';
  try {
    var submitRes = await api('/jobs', 'POST', cfg);
    toast(submitRes && submitRes.queued ? '服务器忙，任务已加入队列（排队中）' : '训练任务已提交 ', 'ok');
    closeWizard();
    switchView('home');
    await loadJobs(true);
  } catch (e) {
    toast('提交失败：' + e.message, 'err');
  } finally {
    $('btnSubmit').disabled = false;
    $('btnSubmit').textContent = ' 提交训练任务';
  }
}
function onEngineChange() {
  var hint = $('cfgEngineHint');
  if (!hint) return;
  var v = ($('cfgEngine') && $('cfgEngine').value) || 'llamafactory';
  hint.textContent = v === 'unsloth'
    ? 'Unsloth：仅 SFT + sft 文本数据集，生成自包含训练脚本（需服务器 python 环境已安装 unsloth/trl）'
    : v === 'axolotl'
      ? 'Axolotl：支持 SFT / DPO / KTO / ORPO，生成 axolotl YAML（需服务器 python 环境已安装 axolotl）'
      : '默认引擎支持全部阶段与导出/评估；外部引擎生成对应框架的脚本/配置，产物同样保存到 saves/<任务>';
}
