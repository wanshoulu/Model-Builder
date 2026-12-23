'use strict';

/**
 * OpenAPI 3.0 规格生成（零依赖、纯离线）。
 *
 * 目标：为平台对外 HTTP 接口提供机器可读的契约文档，供 API 文档页（tools/api-docs.html）、
 * 脚本生成与联调使用。规格以「标签 → 端点表」的形式手工维护，与 routes/* 中的实际路由
 * 处理器保持同步；tests/openapi.test.js 会校验结构完整性并核对核心端点存在。
 *
 * 端点：GET /api/openapi.json（需鉴权，返回本规格 JSON）
 */

const TAG_DESC = {
  '认证': '登录、两步验证与注销',
  '账户与安全': '当前账号、2FA、用户管理、个人令牌与审计',
  '训练任务': '训练任务创建、查询、控制、评估与标准基准',
  '训练服务器': '本机 / SSH 训练服务器配置与连通性测试',
  '数据集': '数据集导入、版本、质检、审核标注与偏好标注',
  '模型产物': '导出模型注册表、对话、文件、日志与下载',
  '推理服务': 'vLLM / llama.cpp / 外部推理服务的生命周期与 OpenAI 兼容对话',
  '扫参与基准': '超参搜索（grid/random）与队列控制',
  '通知设置': 'Webhook / SMTP 通知通道配置与测试',
  '数据集工具': '布局嗅探、格式转换、质检漏斗、合成与模板库',
  '实验报告': '指标记录、对比分析、报告快照与导出',
  '系统': '平台元信息（OpenAPI 规格）',
};

const R = []; // { tag, method, path, summary, desc, body, query, noAuth, sse }

function add(tag, method, path, summary, extra) {
  extra = extra || {};
  R.push({
    tag: tag, method: method.toUpperCase(), path: path, summary: summary,
    desc: extra.desc || '', body: extra.body || '', query: extra.query || '',
    noAuth: !!extra.noAuth, sse: !!extra.sse,
  });
}

// ---------- 认证（无需鉴权）----------
add('认证', 'POST', '/api/auth/login', '账号密码登录', {
  noAuth: true, body: '{ username, password }。管理员账号来自 MT_USERNAME/MT_PASSWORD，其余来自用户管理；启用两步验证时返回 { ok, need2fa, username, challenge }',
  desc: '成功后下发 HttpOnly 会话 cookie（mt_token 或 mt_user）；同一 IP 5 分钟内失败 10 次返回 429',
});
add('认证', 'POST', '/api/auth/login-2fa', '两步验证登录', {
  noAuth: true, body: '{ challenge, code }（TOTP 6 位码或备份码）',
  desc: '校验登录第一步返回的挑战令牌（5 分钟有效、一次性）与验证码，成功后下发会话 cookie',
});
add('认证', 'POST', '/api/auth/logout', '退出登录', { noAuth: true, desc: '清除 mt_token 与 mt_user cookie' });

// ---------- 系统 ----------
add('系统', 'GET', '/api/openapi.json', '获取本 OpenAPI 规格', { desc: '返回 OpenAPI 3.0.3 JSON（需要登录会话、主令牌或个人令牌）' });

// ---------- 账户与安全 ----------
add('账户与安全', 'GET', '/api/model-training/me', '当前登录身份', { desc: '返回 { ok, actor, role, annotator, envAdmin }' });
add('账户与安全', 'GET', '/api/model-training/2fa', '两步验证状态', { desc: '返回是否启用、备份码剩余数量' });
add('账户与安全', 'POST', '/api/model-training/2fa/setup', '开始配置两步验证', { desc: '生成 TOTP 密钥与 otpauth URI（未启用前不生效）' });
add('账户与安全', 'POST', '/api/model-training/2fa/enable', '启用两步验证', { body: '{ code }' });
add('账户与安全', 'POST', '/api/model-training/2fa/disable', '关闭两步验证', { body: '{ code }' });
add('账户与安全', 'GET', '/api/model-training/users', '用户列表', { desc: '仅管理员' });
add('账户与安全', 'POST', '/api/model-training/users', '创建用户', { body: '{ name, password, role, annotator?, quota? }；role 为 admin/member/viewer' });
add('账户与安全', 'POST', '/api/model-training/users/update', '更新用户', { body: '{ name, password?, role?, annotator?, quota? }' });
add('账户与安全', 'POST', '/api/model-training/users/delete', '删除用户', { body: '{ name }' });
add('账户与安全', 'GET', '/api/model-training/tokens', '个人 API 令牌列表', { desc: '不含明文与哈希，含角色/有效期/是否过期' });
add('账户与安全', 'POST', '/api/model-training/tokens', '创建个人 API 令牌', { body: '{ name, role, expiresInDays? }；明文仅在创建响应中返回一次' });
add('账户与安全', 'POST', '/api/model-training/tokens/delete', '吊销个人 API 令牌', { body: '{ id }' });
add('账户与安全', 'GET', '/api/model-training/audit', '查询审计日志', { query: 'limit, offset, event, actor, q' });
add('账户与安全', 'GET', '/api/model-training/audit/export', '导出审计日志', { query: 'format=csv|json' });

// ---------- 通知设置 ----------
add('通知设置', 'GET', '/api/model-training/settings/notifications', '读取通知设置', { desc: 'Webhook 列表（密钥脱敏）与 SMTP 邮件配置' });
add('通知设置', 'POST', '/api/model-training/settings/notifications', '保存通知设置', { body: '{ webhooks?, email? }' });
add('通知设置', 'POST', '/api/model-training/settings/notifications/test', '发送测试通知', { body: '{ channel?, webhookId?, to? }' });

// ---------- 训练服务器 ----------
add('训练服务器', 'GET', '/api/model-training/servers', '服务器配置列表', { desc: '返回训练服务器列表（含本机与 SSH 远端配置）' });
add('训练服务器', 'POST', '/api/model-training/servers', '保存服务器配置', { body: '{ id?, name, local?, host, username, remoteWorkdir, cliPath?, pythonBin?, rlcdRoot?, extraEnv? }' });
add('训练服务器', 'POST', '/api/model-training/servers/delete', '删除服务器配置', { body: '{ id }' });
add('训练服务器', 'POST', '/api/model-training/servers/test', '测试服务器连通性', { body: '{ server } 或已保存服务器字段' });

// ---------- 训练任务 ----------
add('训练任务', 'GET', '/api/model-training/jobs', '任务列表', { query: 'status, q, limit, offset', desc: '刷新运行中任务状态、推进队列，返回分页列表 { ok, jobs, total, hasMore }' });
add('训练任务', 'POST', '/api/model-training/jobs', '创建训练任务', {
  body: '{ serverId, datasetId, stage, finetuningType, modelName, template, epochs, learningRate, batchSize, loraRank, loraAlpha, gpuIds?, priority?, maxRuntimeMin?, maxRetries?, extraEnv? }',
  desc: '同服务器 GPU 集合冲突的任务进入排队（queued）并返回 { ok, job, queued }',
});
add('训练任务', 'GET', '/api/model-training/jobs/{id}', '任务详情', { desc: '刷新状态后返回完整任务（config/yaml/evaluation/gpuHistory 等）' });
add('训练任务', 'DELETE', '/api/model-training/jobs/{id}', '删除任务', { desc: '运行中会先停止；并联动删除排队重试任务' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/stop', '停止任务', { desc: '运行中终止进程树；排队中取消排队' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/delete', '删除任务（POST）', { body: '{}' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/refresh', '刷新任务状态', { body: '{}' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/log', '读取任务日志', { body: '{ lines?, skip? }' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/artifacts', '任务产物列表', { body: '{}' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/rename', '重命名任务', { body: '{ name }' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/clone', '克隆任务', { body: '{ name? }' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/resume', '从检查点续训', { body: '{ checkpoint? }' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/chat', '与任务模型对话', { body: '{ prompt }' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/export', '生成合并导出命令与 YAML', { body: '{ exportName? }' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/export-run', '执行模型导出', { body: '{ format: safetensors|gguf, quantization?, exportName? }' });
add('训练任务', 'GET', '/api/model-training/jobs/{id}/stream', '任务日志 SSE 流', { sse: true, query: 'token（SSE 无法自定义头时用查询参数）' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/evaluate', '提交模型评估', { body: '{ engine, tasks?, evalDataset?, ... }' });
add('训练任务', 'GET', '/api/model-training/jobs/{id}/evaluate', '评估状态', { desc: '读取任务当前评估与历史评估' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/evaluate/cancel', '取消评估', { body: '{}' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/evaluate/judge', '重跑 LLM 评审', { body: '{ judge }' });
add('训练任务', 'GET', '/api/model-training/jobs/{id}/benchmarks', '标准基准列表', { desc: '含内置任务定义（mmlu/ceval/gsm8k 等）与历史运行' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/benchmarks', '运行标准基准', { body: '{ tasks, limit?, batchSize?, device?, numFewshot?, timeoutMin? }' });
add('训练任务', 'POST', '/api/model-training/jobs/{id}/benchmarks/{bid}/delete', '删除标准基准记录', { body: '{}' });
add('训练任务', 'GET', '/api/model-training/eval/tasks', '评估任务列表');
add('训练任务', 'POST', '/api/model-training/eval/tasks/{id}/cancel', '取消评估任务', { body: '{}' });
add('训练任务', 'POST', '/api/model-training/config/preview', '预览训练 YAML 与模型信息', { body: '{ serverId, datasetId, ...训练配置 }' });
add('训练任务', 'POST', '/api/model-training/cleanup-orphans', '清理孤儿文件', { body: '{}' });

// ---------- 模型产物 ----------
add('模型产物', 'GET', '/api/model-training/models', '模型列表', { desc: '含训练状态、评估、漂移（数据集是否变更）标记' });
add('模型产物', 'GET', '/api/model-training/models/{id}', '模型详情');
add('模型产物', 'DELETE', '/api/model-training/models/{id}', '删除模型产物');
add('模型产物', 'GET', '/api/model-training/models/{id}/training', '训练过程说明', { desc: '返回分步训练说明、决策（approved/unjustified/pending_approval/rejected）与告警' });
add('模型产物', 'POST', '/api/model-training/models/{id}/chat', '与导出模型对话', { body: '{ prompt }' });
add('模型产物', 'POST', '/api/model-training/models/{id}/refresh', '刷新模型状态', { body: '{}' });
add('模型产物', 'GET', '/api/model-training/models/{id}/files', '模型文件列表');
add('模型产物', 'GET', '/api/model-training/models/{id}/log', '模型导出日志');
add('模型产物', 'GET', '/api/model-training/models/{id}/download', '下载模型产物（tar.gz）');

// ---------- 推理服务 ----------
add('推理服务', 'GET', '/api/model-training/services', '推理服务列表');
add('推理服务', 'POST', '/api/model-training/services', '创建推理服务', { body: '{ name, engine: vllm|llamacpp|external, modelId, port, gpuIds?, tensorParallelSize?, gpuLayers?, ... }' });
add('推理服务', 'GET', '/api/model-training/services/{id}', '推理服务详情', { desc: '含状态、健康检查、GPU 快照' });
add('推理服务', 'DELETE', '/api/model-training/services/{id}', '删除推理服务');
add('推理服务', 'POST', '/api/model-training/services/{id}/start', '启动推理服务', { body: '{}' });
add('推理服务', 'POST', '/api/model-training/services/{id}/stop', '停止推理服务', { body: '{}' });
add('推理服务', 'POST', '/api/model-training/services/{id}/refresh', '刷新推理服务状态', { body: '{}' });
add('推理服务', 'POST', '/api/model-training/services/{id}/log', '读取服务日志', { body: '{ lines?, skip? }' });
add('推理服务', 'POST', '/api/model-training/services/{id}/chat', 'OpenAI 兼容对话', { body: '{ messages | prompt, temperature?, maxTokens? }' });
add('推理服务', 'POST', '/api/model-training/services/{id}/token', '查看服务端点令牌', { body: '{}' });
add('推理服务', 'GET', '/api/model-training/services/{id}/stream', '服务日志 SSE 流', { sse: true, query: 'token（SSE 无法自定义头时用查询参数）' });

// ---------- 扫参与基准 ----------
add('扫参与基准', 'GET', '/api/model-training/sweeps', '扫参任务列表', { desc: '含 run 列表、状态、最佳 run' });
add('扫参与基准', 'POST', '/api/model-training/sweeps', '创建扫参任务', { body: '{ name, serverId, datasetId, baseConfig, strategy: grid|random, space, maxRuns?... }' });
add('扫参与基准', 'GET', '/api/model-training/sweeps/{id}', '扫参任务详情');
add('扫参与基准', 'DELETE', '/api/model-training/sweeps/{id}', '删除扫参任务');
add('扫参与基准', 'POST', '/api/model-training/sweeps/{id}/launch', '启动扫参任务', { body: '{}' });
add('扫参与基准', 'POST', '/api/model-training/sweeps/{id}/pause', '暂停扫参任务', { body: '{}' });
add('扫参与基准', 'POST', '/api/model-training/sweeps/{id}/resume', '恢复扫参任务', { body: '{}' });
add('扫参与基准', 'POST', '/api/model-training/sweeps/{id}/cancel', '取消扫参任务', { body: '{}' });

// ---------- 数据集 ----------
add('数据集', 'GET', '/api/model-training/datasets', '数据集列表', { query: 'id?（审核/偏好标注查询）', desc: '标注员令牌仅返回分派给自己的标注数据（脱敏字段）' });
add('数据集', 'POST', '/api/model-training/datasets', '创建数据集', { body: '{ name, kind, formatting, samples, source?, provenance? }' });
add('数据集', 'POST', '/api/model-training/datasets/delete', '删除数据集', { body: '{ id }' });
add('数据集', 'POST', '/api/model-training/datasets/preview', '预览数据集样本', { body: '{ id, limit? }' });
add('数据集', 'POST', '/api/model-training/datasets/pii', 'PII 检测与脱敏副本', { body: '{ id, mode: detect|redact }' });
add('数据集', 'GET', '/api/model-training/datasets/versions', '数据集版本列表', { query: 'id' });
add('数据集', 'POST', '/api/model-training/datasets/versions/snapshot', '创建版本快照', { body: '{ id, note? }' });
add('数据集', 'GET', '/api/model-training/datasets/versions/diff', '版本差异', { query: 'id, from, to' });
add('数据集', 'POST', '/api/model-training/datasets/versions/restore', '恢复到历史版本', { body: '{ id, version }' });

// ---------- 审核与标注 ----------
add('数据集', 'GET', '/api/model-training/datasets/review', '待审核样本队列', { query: 'id, status?, annotator?' });
add('数据集', 'POST', '/api/model-training/datasets/review/decide', '审核单条样本', { body: '{ id, index, decision: approved|rejected, note?, annotator? }' });
add('数据集', 'POST', '/api/model-training/datasets/review/decide-many', '批量审核', { body: '{ id, indexes, decision, annotator? }' });
add('数据集', 'POST', '/api/model-training/datasets/review/assign', '分派标注员', { body: '{ id, annotators, mode }' });
add('数据集', 'POST', '/api/model-training/datasets/review/unassign', '取消分派', { body: '{ id, annotator? }' });
add('数据集', 'GET', '/api/model-training/datasets/review/progress', '标注进度', { query: 'id' });
add('数据集', 'GET', '/api/model-training/datasets/review/kappa', '二分类一致性 κ', { query: 'id' });
add('数据集', 'GET', '/api/model-training/datasets/review/kappa-multi', '多分类一致性 κ', { query: 'id' });
add('数据集', 'POST', '/api/model-training/datasets/review/labels', '设置标签集', { body: '{ id, labels }' });
add('数据集', 'POST', '/api/model-training/datasets/review/rating', '提交样本评分', { body: '{ id, index, rating }' });
add('数据集', 'GET', '/api/model-training/datasets/review/arbitration', '多数票仲裁列表', { query: 'id' });
add('数据集', 'POST', '/api/model-training/datasets/review/arbitration/apply', '应用仲裁结果', { body: '{ id, scope? }' });
add('数据集', 'GET', '/api/model-training/datasets/review/conflicts', '审核争议队列', { query: 'id' });
add('数据集', 'POST', '/api/model-training/datasets/review/resolve', '人工裁决争议', { body: '{ id, index, decision, note? }' });
add('数据集', 'POST', '/api/model-training/datasets/review/export', '导出已审核数据集', { body: '{ id, name? }' });
add('数据集', 'GET', '/api/model-training/datasets/preference', '偏好标注对列表', { query: 'id' });
add('数据集', 'POST', '/api/model-training/datasets/preference/decide', '提交偏好标注', { body: '{ id, index, winner, annotator? }' });
add('数据集', 'POST', '/api/model-training/datasets/preference/export', '导出偏好数据', { body: '{ id, name? }' });
add('数据集', 'GET', '/api/model-training/datasets/preference/kappa', '偏好一致性 κ', { query: 'id, weighted?（linear|quadratic）' });
add('数据集', 'GET', '/api/model-training/datasets/preference/conflicts', '偏好争议队列', { query: 'id' });
add('数据集', 'POST', '/api/model-training/datasets/preference/resolve', '人工裁决偏好争议', { body: '{ id, index, winner, note? }' });
add('数据集', 'POST', '/api/model-training/datasets/preference/merge', '合并偏好标注', { body: '{ id, name? }' });

// ---------- 数据集工具 ----------
add('数据集工具', 'POST', '/api/dataset-tools/read-doc', '读取文档文件', { body: '{ path }' });
add('数据集工具', 'POST', '/api/dataset-tools/upload', '上传文件', { body: 'multipart/form-data（file）或 JSON 内容' });
add('数据集工具', 'POST', '/api/dataset-tools/import-path', '导入服务器路径文件', { body: '{ path }（受 DATASET_IMPORT_ROOTS 沙箱限制）' });
add('数据集工具', 'GET', '/api/dataset-tools/layouts', '可用数据布局列表');
add('数据集工具', 'GET', '/api/dataset-tools/engines', '可用合成后端引擎列表');
add('数据集工具', 'POST', '/api/dataset-tools/analyze', '分析数据布局与质检', { body: '{ fileId | path | text, layout?, qualityParams? }' });
add('数据集工具', 'POST', '/api/dataset-tools/convert', '转换数据格式', { body: '{ text | fileId, from, to }' });
add('数据集工具', 'POST', '/api/dataset-tools/synthesize', '合成训练数据', { body: '{ engine, model, mode, seedText, count, templateId?, ... }' });
add('数据集工具', 'POST', '/api/dataset-tools/cross-dedup', '跨数据集去重', { body: '{ datasets: [{ name, samples }], strategy?: drop|merge, threshold? }' });
add('数据集工具', 'GET', '/api/dataset-tools/templates', '合成模板列表');
add('数据集工具', 'POST', '/api/dataset-tools/templates', '保存合成模板', { body: '{ name, description?, modes?, systemPrompt, userPrompt }' });
add('数据集工具', 'GET', '/api/dataset-tools/templates/shared', '共享模板库列表');
add('数据集工具', 'POST', '/api/dataset-tools/templates/share', '发布模板到共享库', { body: '{ templateId | name, ... }' });
add('数据集工具', 'POST', '/api/dataset-tools/templates/import-shared', '从共享库导入模板', { body: '{ id, name? }' });
add('数据集工具', 'POST', '/api/dataset-tools/templates/delete', '删除模板', { body: '{ id }' });
add('数据集工具', 'GET', '/api/dataset-tools/templates/export', '导出模板', { query: 'id（省略则导出全部）' });
add('数据集工具', 'POST', '/api/dataset-tools/templates/import', '导入模板', { body: '{ text | payload }' });
add('数据集工具', 'GET', '/api/dataset-tools/templates/history', '模板版本历史', { query: 'id' });
add('数据集工具', 'POST', '/api/dataset-tools/templates/rollback', '回滚模板版本', { body: '{ id, version }' });
add('数据集工具', 'GET', '/api/dataset-tools/synth-tasks', '合成任务列表');
add('数据集工具', 'POST', '/api/dataset-tools/synth-tasks', '创建合成任务', { body: '{ engine, model, mode, count, ... }' });
add('数据集工具', 'GET', '/api/dataset-tools/synth-tasks/{id}', '合成任务详情');
add('数据集工具', 'DELETE', '/api/dataset-tools/synth-tasks/{id}', '删除合成任务');
add('数据集工具', 'POST', '/api/dataset-tools/synth-tasks/{id}/stop', '停止合成任务', { body: '{}' });

// ---------- 实验报告 ----------
add('实验报告', 'GET', '/api/experiment-report/runs', '实验 run 列表', { desc: '本机任务与外部导入 run、指标目录' });
add('实验报告', 'GET', '/api/experiment-report/metrics', '指标记录', { desc: '返回 entries、externalRuns 与可选 run 列表' });
add('实验报告', 'POST', '/api/experiment-report/metrics', '新增指标记录', { body: '{ runId, name, value, unit?, task?, seed?, n?, direction?, source?, note? } 或 { entries: [...] }' });
add('实验报告', 'POST', '/api/experiment-report/metrics/delete', '删除指标记录', { body: '{ id | ids }' });
add('实验报告', 'POST', '/api/experiment-report/metrics/import', '批量导入指标（CSV / JSON / lm-eval 结果）', { body: '{ text, run? }' });
add('实验报告', 'POST', '/api/experiment-report/analyze', '生成对比分析', { body: '{ runs[], metrics[]?, options? }' });
add('实验报告', 'GET', '/api/experiment-report/reports', '已保存报告列表');
add('实验报告', 'POST', '/api/experiment-report/reports', '保存报告快照', { body: '{ name, payload | runs, ... }' });
add('实验报告', 'GET', '/api/experiment-report/reports/{id}', '读取报告');
add('实验报告', 'POST', '/api/experiment-report/reports/delete', '删除报告', { body: '{ id }' });
add('实验报告', 'POST', '/api/experiment-report/export', '导出报告（CSV / Markdown）', { body: '{ format: csv|markdown, ... }' });

function opId(method, path) {
  return method.toLowerCase() + path.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    .replace(/_([a-z])/g, function (_, c) { return c.toUpperCase(); });
}

function bodySchema(hint) {
  return { type: 'object', additionalProperties: true, description: hint || 'JSON 请求体' };
}

function buildSpec() {
  const paths = {};
  const tags = Object.keys(TAG_DESC).map(function (t) { return { name: t, description: TAG_DESC[t] }; });
  for (const r of R) {
    if (!paths[r.path]) paths[r.path] = {};
    const params = [];
    const m = r.path.match(/\{[^}]+\}/g) || [];
    for (const raw of m) {
      params.push({ name: raw.slice(1, -1), in: 'path', required: true, schema: { type: 'string' }, description: '资源 ID' });
    }
    if (r.query) {
      params.push({ name: 'query', in: 'query', required: false, schema: { type: 'string' }, description: r.query });
    }
    const operation = {
      operationId: opId(r.method, r.path),
      tags: [r.tag],
      summary: r.summary,
      description: r.desc || r.summary,
      parameters: params,
      responses: {
        '200': {
          description: '成功',
          content: r.sse
            ? { 'text/event-stream': { schema: { type: 'string', description: 'Server-Sent Events 流（data: <JSON>）' } } }
            : { 'application/json': { schema: { type: 'object', additionalProperties: true, description: '响应 JSON（包含 ok 字段）' } } },
        },
        '400': { description: '请求参数错误', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        '401': { description: '未授权：访问令牌缺失或无效', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        '403': { description: '无权限（角色/CSRF/标注员范围）', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        '404': { description: '资源不存在', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        '500': { description: '服务器内部错误', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      },
    };
    if (r.method !== 'GET' && r.method !== 'HEAD') {
      operation.requestBody = {
        required: false,
        content: { 'application/json': { schema: bodySchema(r.body) } },
      };
    }
    if (r.noAuth) operation.security = [];
    paths[r.path][r.method.toLowerCase()] = operation;
  }
  return {
    openapi: '3.0.3',
    info: {
      title: 'Model Builder API',
      version: '1.0.0',
      description: 'Model Builder 模型训练全流程工作台 HTTP API 规格。鉴权方式：登录 cookie（mt_token / mt_user）、主访问令牌（X-Auth-Token、Authorization: Bearer 或 ?token=）或个人 API 令牌（mb_ 前缀）；角色 admin/member/viewer 与标注员范围限制见服务端网关。',
    },
    servers: [{ url: '/', description: '当前站点（相对路径）' }],
    tags: tags,
    security: [{ cookieAuth: [] }, { bearerAuth: [] }, { tokenHeader: [] }],
    paths: paths,
    components: {
      securitySchemes: {
        cookieAuth: { type: 'apiKey', in: 'cookie', name: 'mt_token', description: '管理员/主令牌登录后下发的 HttpOnly cookie（或 mt_user 多用户会话）' },
        bearerAuth: { type: 'http', scheme: 'bearer', description: 'Authorization: Bearer <主令牌或个人 mb_ 令牌>' },
        tokenHeader: { type: 'apiKey', in: 'header', name: 'X-Auth-Token', description: '主访问令牌或个人 mb_ 令牌' },
      },
      schemas: {
        Error: {
          type: 'object',
          properties: { ok: { type: 'boolean', example: false }, error: { type: 'string', example: '未授权：访问令牌缺失或无效' } },
          required: ['ok', 'error'],
        },
      },
    },
  };
}

function handleOpenApiRequest(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json;charset=utf-8', Allow: 'GET, HEAD' });
    res.end(JSON.stringify({ ok: false, error: '仅支持 GET 请求' }));
    return true;
  }
  const spec = buildSpec();
  const body = JSON.stringify(spec, null, 2);
  res.writeHead(200, {
    'Content-Type': 'application/json;charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
  return true;
}

module.exports = { buildSpec, handleOpenApiRequest, ROUTES_COUNT: R.length, TAG_DESC };
