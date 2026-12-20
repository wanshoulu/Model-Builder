# 模型产物闭环（导出执行 + 模型注册表 + 在线试用）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把训练任务的「导出合并」从“生成命令让用户手工跑”升级为平台内闭环：一键启动远端导出、模型注册表与血缘、文件清单、导出后测试对话、删除与日志查看。

**Architecture:** 新增 `routes/model-registry.js` 负责模型记录读写（`data/model-training/models.json`，经 `json-store` 原子写）、导出 YAML/脚本生成、导出状态对账与文件/对话/日志/删除操作；全部远端副作用通过注入的 io（exec/write/startDetached/stopDetached）完成，便于无 SSH 单测。`routes/model-training.js` 新增 `POST /jobs/:id/export-run` 与 `/api/model-training/models` 系列路由，并复用既有 `sshExec/sshWriteFile/wq/shq/resolvePyBin/windowsDetachedStart/buildKillTreeCommand`。前端在 `tools/model-training.html` 增加「模型」视图（沿用 Ink & Indigo Console 令牌与 `.srv-item` 卡片语言）、任务卡片「导出模型」按钮与对话弹窗复用。

**Tech Stack:** Node 24（无新增依赖，仅 `node:fs/path/crypto` + 现有 `json-store`）；原生 JS 单页；LLaMA-Factory `export` CLI 远端执行；测试用自写 `check()` 计数风格。

**Spec:** `docs/feature-gap-analysis.md`（P0-1 模型产物最后一公里）

## Global Constraints

- 不新增 npm 依赖；不引入外部字体/图标库/emoji 图标。
- 所有动态值拼 HTML 必须 `esc()`；新样式先加 `--token`（见 `docs/ui-style-guide.md`）。
- 远端路径一律经 `wq()`，命令参数经 `shq()`；id 必须过 `isSafeId`/SAFE_ID 校验。
- 导出仅支持 LLaMA-Factory 对话类任务（`job.trainMode` 为 `kev`/`rlcd` 时返回 400 合法错误）；导出时任务必须 `status === 'completed'`。
- 导出目录固定 `exports/<jobId>`；导出进程日志 `logs/<jobId>-exp.log`、退出码 `logs/<jobId>-exp.exit`。

## Review Focus

- 同一任务重复导出/导出中再次点击：应得到 409 明确中文提示而非重复起进程。
- 远端导出进程退出码非 0 或目录缺失：注册表必须落到 `failed` 并带可读错误（含日志尾部）。
- 导出目录缺失时仍可删除记录/重试，不留下孤儿记录死锁。
- 导出模型对话只接受 `completed` 模型；prompt 含引号/换行/反引号不得破坏生成的 Python 脚本。
- Windows SSH 服务器（`windowsShell`）与本地 Windows（Git Bash）下启动/探测命令都要可用；列表接口只对 ≤5 个 exporting 记录做远端对账。

---

### Task 1: 模型注册表与导出执行模块 `routes/model-registry.js`

**Files:**
- Create: `routes/model-registry.js`
- Test: `tests/model-registry.test.js`

**Interfaces:**
- Consumes: `./json-store`（`readJson`/`updateJsonSync`）
- Produces:
  - `listModels(modelsFile): Model[]`（按 `createdAt` 倒序）
  - `getModel(modelsFile, id): Model|null`
  - `isSafeModelId(id): boolean`
  - `buildExportYaml(job): string`
  - `buildChatScript(model, prompt): string`
  - `newModelRecord(job, server): Model`
  - `async startExport({ job, server, io, modelsFile }): Model`（存在 exporting/completed 记录时抛带 `statusCode` 的错误）
  - `async refreshModel({ model, server, io, modelsFile }): Model`
  - `async chatWithModel({ model, io, prompt }): { output: string }`
  - `async listModelFiles({ model, io }): { files: [{name,size}], totalSize: number }`
  - `async readModelLog({ model, io }): string`
  - `async deleteModel({ model, io, modelsFile }): void`
  - io 形状：`{ server, workdir, exec(cmd, timeoutMs), write(path, content), startDetached(runId, cliLine), stopDetached(runId), wq(p), shq(s), pyBin }`
  - Model: `{ id, jobId, jobName, name, serverId, serverLabel, baseModel, template, finetuningType, stage, datasetId, datasetName, exportFormat:'merged', exportDir:'exports/<jobId>', exportId:'<jobId>-exp', status:'exporting'|'completed'|'failed', error, exitCode, createdAt, startedAt, finishedAt, fileCount, sizeBytes, provenance:{seed,loraRank,learningRate,epochs,evaluation:{engine,metrics,evalDataset,finishedAt}|null} }`

- [ ] Step 1: 写失败测试（fake io 记录命令、按 `EXIT=`/`RUNNING`/`__FILES__`/`tail` 返回）覆盖上述行为
- [ ] Step 2: 运行 `node tests/model-registry.test.js` 确认失败（模块不存在）
- [ ] Step 3: 实现模块
- [ ] Step 4: 运行 `node tests/model-registry.test.js` 通过
- [ ] Step 5: Commit（与 Task 2 一起提交）

### Task 2: 路由接入 `routes/model-training.js`

**Files:**
- Modify: `routes/model-training.js`（顶部 require/path 常量；`jobMatch` 正则加 `export-run`；`action === 'export-run'`；`/models` 路由块；`modelIo(server)` 辅助）
- Test: `tests/model-registry.test.js`（含路由/正则测试可用导出常量）

**Interfaces:**
- Consumes: Task 1 全部函数
- Produces:
  - `POST /api/model-training/jobs/:id/export-run` → `{ok, model}`
  - `GET /api/model-training/models` → `{ok, models}`
  - `GET /api/model-training/models/:id` → `{ok, model}`
  - `POST /api/model-training/models/:id/chat` `{prompt}` → `{ok, output}`
  - `POST /api/model-training/models/:id/files` → `{ok, files, totalSize}`
  - `GET /api/model-training/models/:id/log` → `{ok, log}`
  - `DELETE /api/model-training/models/:id` → `{ok}`

- [ ] Step 1: 测试新增（路由正则接受 export-run；kev/rlcd/未完成任务返回 400 由共享校验函数测试）
- [ ] Step 2: 实现上方路由与 `modelIo`
- [ ] Step 3: `node --check routes/model-training.js && node tests/model-registry.test.js`
- [ ] Step 4: 全量 `npm test` 通过

### Task 3: 前端「模型」视图与交互 `tools/model-training.html`

**Files:**
- Modify: `tools/model-training.html`（nav、`view-models`、`chatModal` 标题、`modelLogModal`、JS：VIEWS/VIEW_TITLES/state.models/loadModels/renderModels/exportJob/openModelChat/openModelFiles/openModelLog/deleteModel/loadModels 轮询、init 加载）
- Modify: `docs/ui-style-guide.md`（视图清单补充「模型」）
- Test: `tests/experiment-report-ui.test.js` 等既有 DOM 静态断言 + 内联脚本 `node --check` + CDP 检查

**Interfaces:**
- Consumes: Task 2 HTTP 接口
- Produces: `switchView('models')`；任务卡片「导出模型」按钮；模型卡片操作按钮

- [ ] Step 1: 改 HTML/CSS/JS
- [ ] Step 2: 抽出内联脚本 `node --check`
- [ ] Step 3: 本机起服务用 Edge CDP 检查 1440/375 无溢出、无 emoji 图标、无未标注控件；截图目视
- [ ] Step 4: 全量 `npm test` 通过

### Task 4: 部署与冒烟

- [ ] Step 1: 本地 `git add/commit/push`（origin）
- [ ] Step 2: 同步文件到 `ubuntu@192.144.137.185:/home/ubuntu/model-builder`，重启 `model-builder.service`
- [ ] Step 3: 服务器本机 HTTP 冒烟：登录后 `GET /api/model-training/models` 返回 `{ok:true,models:[]}`；页面 200
- [ ] Step 4: 清理临时文件（`.tmp*`），更新记忆/汇报
