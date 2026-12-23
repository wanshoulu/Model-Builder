# Model-Builder 功能差距调研

> 调研日期：2026-12-20
> 方法：只读检查本仓库代码（路由、前端、README、测试），并对照 LLaMA-Factory、Unsloth Studio、Axolotl、Weights & Biases、MLflow 3、Argilla、lm-evaluation-harness、AutoTrain 的公开文档。对标产品的功能描述来自其官方文档/博客，未做同环境实测。
> 本轮不改代码。

## 1. 我们的定位与已有能力

工具定位：面向个人与小团队的本地大模型训练全流程工作台（造数据 → 训练 → 自动评估 → 实验报告），单进程 Node + 单页前端，两个 npm 依赖。

已验证的现有能力：

- **数据**：8 种布局互转（fail-closed）；7 段质检漏斗（空值/归一/精确去重/语义去重（3-gram Jaccard）/长度/语言/评测集泄漏隔离）+ 可选 LLM 裁判；7 种合成模式 + 云端/OpenAI 兼容多后端，合成产物强制过质检，合成占比 >75% 会警告。
- **训练编排**：LLaMA-Factory（SFT/DPO/ORPO/KTO/SimPO/RM，LoRA/QLoRA/全参/冻结）、kev、RLCD-GRPO；本机 / Linux SSH / Windows SSH；进程树击杀、断点续训、克隆、同服务器 running 并发锁、配置预览。
- **评估**：三引擎（kev / LLaMA-Factory / import 导入）；accuracy/macro-F1/weighted-F1、EM/token-F1/ROUGE-L、ECE/Brier/NLL；评估集 SHA-256 指纹、泄漏检测、逐样本留痕、Wilson 与 record-level bootstrap 双置信区间；训练完成自动评估闭环。
- **报告**：多任务聚合、t/Welch 检验（种子对齐时配对，否则降级并警告）、Plotly 本地离线图表（分组曲线/直方图/雷达/平行坐标）、CSV/JSON 导入指标、CSV/Markdown 导出、AI 叙述（数字白名单 + 回锚）。
- **工程**：单进程 Node、离线可用的单页前端、190 项本机测试（干净 clone 173 项）。

**相对业界的独特优势**：评估严谨性（双置信区间、评估集指纹、泄漏检测、自动评估闭环）与数据质量闭环（质检漏斗 + 合成护栏）。多数开源训练前端不把这些做成内置能力。

## 2. 主要差距（按领域）

| 领域 | 我们现状 | 业界标杆 | 差距 | 优先级 |
|---|---|---|---|---|
| 模型导出与发布 | 导出接口只生成 YAML + 返回命令，不执行；测试对话是一次性单轮脚本，不是推理服务 | Unsloth Studio：训练→运行→导出 safetensors/GGUF/LoRA 并接 llama.cpp/vLLM/Ollama/LM Studio；LLaMA-Factory WebUI 内置 Chat/Export；MLflow Model Registry 版本、alias、lineage | 无导出执行、无合并/量化/GGUF 产物、无模型版本注册表/血缘、无 OpenAI 兼容推理服务与聊天 playground | P0 |
| 评估与基准 | 通用指标 + CI/指纹/泄漏检测，仅 3 引擎；无标准基准套件、无自定义评分器、无 LLM judge 评估、无 A/B 对比 | lm-evaluation-harness 60+ benchmark、自定义 YAML/Jinja、多后端；LLaMA-Factory Evaluation&Prediction；MLflow 3 `@scorer` + GenAI tracing | 缺标准 benchmark 与可插拔评分器；评估结果没有跨 run 的显著性对比视图；无 tracing | P0 |
| 实验追踪与可观测性 | lossHistory/最终指标、日志分页轮询、报告页图表 | W&B runs/sweeps/artifacts/reports；MLflow tracing；Unsloth 训练历史可重访再导出 | 无 GPU/系统指标时序（GPU 利用率/显存/温度/功耗）、无实时日志推送（SSE/WebSocket）、无任务通知、无 run 标签与检索、无成本估算 | P0/P1 |
| 超参搜索与调度 | 单任务提交；同服务器 running 锁；无队列 | W&B sweeps：网格/随机/贝叶斯，多 agent 并行 | 无 sweep/多 run 并发、无任务队列/优先级/失败重试、无多 GPU 分配 | P1 |
| 训练方法覆盖 | 通过 LLaMA-Factory 覆盖 SFT/DPO/ORPO/KTO/SimPO/RM 与 LoRA/QLoRA/全参/冻结；kev；RLCD-GRPO | LLaMA-Factory 100+ 模型、全方法矩阵；Axolotl 多模态（VLM/音频）、QAT、GRPO/RM/PRM；Unsloth | 无 VLM/音频多模态，无 QAT/量化感知，无通用 PPO/GRPO，无 DoRA/LoRA+/PiSSA 等高级适配器，无 embedding/reranker 训练 | P2（跟随上游） |
| 数据治理与人工反馈 | 8 布局互转、7 段质检、7 合成模式、泄漏检测 | Argilla 人工标注/反馈 UI（Hub 数据集、问题定义、实时配置）；业界数据版本/血缘 | 无数据集版本/快照/血缘；无标注审核与偏好收集 UI；语义去重仅 n-gram 近似；无 PII 检测/脱敏；无多模态数据 | P1 |
| 协作与安全 | 单账号账密、HttpOnly cookie（180 天全局 token）、登录限速、CORS 同源、凭据 AES-256-GCM + TOFU 指纹、导入路径沙箱 | 企业平台普遍多用户/RBAC/审计/API key/SSO | 无多用户/RBAC、无审计日志、无个人 API token、无 CSRF token、无 2FA/SSO、无 HTTPS 终止（需反代） | P1 |
| 工程与扩展 | 单进程 2 依赖、无构建、190 项测试、离线前端 | 插件化/模块化/API 文档/CI 交付 | 前端单个 4600+ 行 HTML；无 OpenAPI/接口版本化；无引擎适配器 SPI；无 i18n；无 Dockerfile/CI 交付物 | P2 |

## 3. 优先级路线图

### P0（1–2 个迭代，投入产出最高）

1. **模型产物「最后一公里」**：执行导出（LoRA 合并为 safetensors，可选 GGUF/量化）；产物写入模型注册表（版本、base model、数据集/评估集指纹、指标、配置）；支持下载/删除；增加 vLLM 或 llama.cpp 的 OpenAI 兼容服务启动与简单 playground。对标 Unsloth Studio 的「训练→导出→运行」与 LLaMA-Factory 的 Export/Chat。
2. **评估升级**：接入 lm-evaluation-harness 或内置常用标准基准子集（MMLU/C-Eval/GSM8K 等，按需）；增加自定义评分器与 LLM judge（复用合成模块已有 OpenAI 兼容后端）；在报告里增加两 run 的 A/B 差值与显著性（复用现有 t/Welch 统计），把评估优势做成显性产品能力。
3. **可观测性**：采集 GPU 指标（util/mem/temp/power）与 loss/lr 时序统一入 run；SSE 实时日志/进度替代轮询；任务完成/失败/评估结束推送 webhook（可接飞书/钉钉/邮件）。

### P1

4. **Sweep 超参搜索**：基于现有 YAML 配置的参数空间（lr、rank、batch、steps 等），先做网格/随机，后续贝叶斯；把同服务器并发锁扩展成队列，结果自动进报告。
5. **数据治理**：数据集版本快照与血缘（内容 SHA-256 关联 job）；可选 embedding 相似去重；PII 检测/脱敏；轻量人工审核/偏好标注队列（不必一步上 Argilla）。
6. **协作与安全**：多用户 + 角色（管理员/成员/只读）+ 审计日志（登录、提交、删除、导出）+ 个人 API token；补齐 CSRF 防护；提供 nginx/Caddy HTTPS 反向代理与数据备份模板。

### P2

7. **多模态与量化训练**：VLM/音频数据布局与引擎透传（Axolotl/LLaMA-Factory）；QAT；继续扩展训练引擎适配器（Unsloth/Axolotl）。
8. **调度与规模**：多 GPU 分配、任务队列/优先级、失败重试与超时策略。（任务队列/优先级/超时/失败自动重试已实现，见 v1.17；多 GPU 分配已实现，见 v1.19）
9. **工程化**：前端组件化拆分、OpenAPI 文档、CI、i18n、插件/适配器接口。（OpenAPI/CI/Dockerfile 见 v1.20；前端组件化拆分、i18n、SSO 见 v1.21）

## 4. 结论与建议

- 不要正面追赶 LLaMA-Factory / Unsloth / Axolotl 的模型方法数量与聊天前端——那部分社区已经很大且迭代快。维持「薄编排 + 重评估/数据质量」的定位，把训练执行层当作适配器。
- 真正的差异化是**可审计的实验结论**：评估集指纹、泄漏检测、双置信区间、统计检验、数字白名单 AI 叙述。应把这一优势产品化（标准基准 + LLM judge + A/B 显著性 + 报告导出），而不是分散去做聊天服务。
- 当前最大、最直接的差距是**模型产物闭环**（导出执行、产物管理、推理/部署）和**可观测性**（GPU 指标、实时日志、通知）；其次才是 sweep、数据血缘与协作安全。
- 建议下一步先落地 P0-1（导出/注册/推理）与 P0-2（标准基准 + LLM judge + A/B 对比），这两项能立刻把「训练→评估→结论」链路补完整，工作量可控且与现有架构契合。

## 5. 参考来源

- LLaMA-Factory：https://github.com/hiyouga/LLaMA-Factory ；WebUI（Training/Evaluation&Prediction/Chat/Export）：https://llamafactory.readthedocs.io/en/latest/getting_started/webui.html
- Unsloth Studio（训练/运行/导出/聊天对比）：https://unsloth.ai/docs/new/studio
- Axolotl（多模态、QAT、GRPO/RM/PRM 等）：https://docs.axolotl.ai
- MLflow 3（tracing、@scorer、Model Registry/alias）：https://mlflow.org/blog/mlflow-3-launch
- Argilla（人工反馈/标注 UI）：https://huggingface.co/blog/argilla-ui-hub
- lm-evaluation-harness（60+ benchmark、YAML+Jinja、多后端）：https://lm-evaluation-harness.readthedocs.io
- AutoTrain（SFT/DPO/ORPO/reward，CSV/JSONL）：https://huggingface.co/docs/autotrain/en/tasks/llm_finetuning
- Weights & Biases（runs / sweeps / artifacts / reports）：官方产品文档

## 6. 已落地进展（2026-12-21）

### P0-1 模型产物闭环（已完成 v1）

- **导出执行**：`POST /api/model-training/jobs/:id/export-run` 在训练服务器上生成合并导出 YAML 并以后台进程执行（`LLaMA-Factory export`），日志/退出码沿用训练任务的 `logs/`、`run/` 约定；进度通过 `GET /api/model-training/models/:id/refresh` 对账（文件落盘/进程状态）。
- **模型注册表**：`data/model-training/models.json`，字段含 `baseModel`、`stage`、`finetuningType`、`provenance`（种子、LoRA rank、学习率、轮数、数据集/评估集指纹与评估指标）、`exportDir`、`fileCount`、`sizeBytes`。
- **模型视图**：「模型」页签展示导出卡片、血缘参数、评估摘要；支持测试对话（远端加载模型）、文件清单（`/files`）、导出日志（`/log`）、删除（联动清理远端导出目录）、失败重试。
- **产物下载**：`GET /api/model-training/models/:id/download` 将导出目录打包为 `tar.gz` 流式下载（本地经 Git Bash `tar -czf -`，远端经 SSH exec 输出到响应流；先校验目录存在，完成态才允许下载），模型卡片提供「下载」按钮。
- **量化导出**：`POST /jobs/:id/export-run` 与 `/export` 支持 `quantizationBit`（0/4/8）、`quantizationDataset`（默认 `data/c4_demo.jsonl`）、`quantizationNsamples`（1–4096，默认 128）、`quantizationMaxlen`（64–8192，默认 1024）；`routes/model-registry.js` 新增 `normalizeQuantization`，`buildExportYaml(job, quantization)` 追加 `export_quantization_bit/dataset/nsamples/maxlen`；模型记录写入 `exportFormat: quantized-4|quantized-8` 与 `quantization`。前端「导出模型」改为弹窗（不量化 / 4-bit / 8-bit + 校准参数），模型卡片显示导出方式与校准数据集提示。测试：`tests/model-registry.test.js` 增至 30 项。
- 测试：`tests/model-registry.test.js`（fake io，无 SSH 依赖）；本机全量 218 项、服务器 201 项通过。

### P0-2 推理服务化（已完成 v1）

- **服务注册表**：`routes/model-serving.js` + `data/model-training/services.json`（`json-store` 原子写）。
- **三种引擎**：`vllm`（`vllm serve`，支持 `--gpu-memory-utilization`、`--tensor-parallel-size`、`--max-model-len`、`--trust-remote-code`、额外参数）、`llamacpp`（`llama-server -m`、`--ctx-size`、`-ngl`、额外参数）、`external`（登记外部 OpenAI 兼容端点与 API Key，Key 仅存平台数据目录且接口返回脱敏 `hasApiKey`）。
- **生命周期**：`POST /api/model-training/services` 创建并后台启动（远端 `nohup bash -c ...`，沿用 `logs/<runId>.log`、`logs/<runId>.exit`、`run/<runId>.pid`）；`GET /services` 对账（≤5 条进行中）—— `/v1/models` 健康探测 + pid + 退出码判定 `starting/running/failed/stopped`；`POST /services/:id/{refresh,stop,start,chat}`、`GET /services/:id/log`、`DELETE /services/:id`（先停进程树再清理远端日志）。
- **进程树**：Linux 远端新增 `buildKillTreeUnixCommand`（`pgrep -P` 递归 `TERM`，兜底 `KILL`），避免 vLLM/llama-server 子进程成为孤儿；Windows 远端仍走原 PowerShell 击杀，本地 Windows 有 `killTreeWindows` 兜底。
- **Playground 与接入**：服务卡片「复制端点」给出 `http://<host>:<port>/v1`，平台内「对话」走 `POST /services/:id/chat` 代理到 `127.0.0.1:<port>/v1/chat/completions`（payload 写入 `jobs/<runId>.chat.json`，`curl` 调用后清理），外部端点从平台直连 `/chat/completions` 并带 `Bearer` Key。
- **前端**：「模型」页新增「推理服务」面板、新建服务弹窗（按引擎切换字段）、服务卡片（状态/引擎/服务器/端口/端点/错误）、对话弹窗、日志弹窗；模型卡片增加「部署服务」入口。
- **端点令牌**：本地引擎（vLLM / llama.cpp）创建时自动生成 48 位访问令牌，以 `--api-key` 传入引擎，平台健康探测与对话代理自动携带 `Authorization: Bearer <token>`；服务卡片提供「Token」按钮（`GET /api/model-training/services/:id/token`，需会话鉴权）复制令牌。`GET /services` 序列化仍隐藏 `apiKey`，只返回 `hasApiKey`。外部端点的 API Key 仅保存在平台 `data/model-training/services.json`，接口不回传明文。
- **安全边界**：vLLM / llama-server 仍监听 `0.0.0.0`，已有 `--api-key` 鉴权，但公网暴露仍建议在安全组/反代层限制来源。
- **冲突与配额**：`createService` / `restartService` 前检查同服务器 active（starting/running）服务端口冲突返回 409；同一服务器上运行中 vLLM 服务的 `gpuMemoryUtilization` 之和超过 1 返回 409（「显存配额超限」）。停止态不计入。
- **GPU 指标**：状态探测命令尾部追加一次 `nvidia-smi --query-gpu=index,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits`，`refreshService` 将结果快照写入服务记录 `gpus`（含时间戳 `gpuAt`），服务卡片显示利用率/显存/温度/功耗；属于每次刷新快照，不是时序库。
- **日志**：服务日志弹窗每 5 秒自动轮询刷新（保持滚动贴底），非 SSE 长连接。
- **训练服务器弹窗**：补齐 `cliPath`（LLaMA-Factory CLI 路径）、`rlcdRoot`（RLCD 脚本根目录）、`windowsShell`（Windows 远端走 PowerShell 委派），并修复编辑本机服务器时缺 `local:true` 的问题。
- **测试**：`tests/model-serving.test.js` 39 项（新增第 9 节 9 项：令牌/冲突/配额/GPU 指标）；本机全量 257 passed, 0 failed（14 套件）。
- 剩余未做：GGUF 导出（llama.cpp 转换）、GPU/loss 时序可视化图表。

### P0-3 评估升级（已完成 v1）

- **LLM-as-judge**：新增 `routes/llm-judge.js`，复用合成模块现有 OpenAI 兼容后端（Qwen/DeepSeek/Kimi/GLM 等）；支持自定义评分标准（rubric）、每批采样上限（`maxSamples`，默认 100）、批量请求（`batchSize`）、0-1 / 0-10 分制归一化，输出通过率（Wilson 95% CI）+ 均分（t 95% CI）+ 逐样本分数/理由留痕 + 失败样本 ID 与 warning；单批失败不阻断整批。
- **自定义确定性评分器**：新增 `routes/custom-scorers.js`，支持 `contains / not_contains / equals / regex / json / length` 六类规则，前端每行「名称:正则表达式」快速录入；只统计有标准答案的行，输出通过率（Wilson CI）与逐样本结果。
- **评估编排**：`POST /api/model-training/jobs/:id/evaluate` 支持可选 `judge`（`{enabled,rubric,maxSamples,batchSize,passThreshold,backend,model}`）与 `customScorersText`；LLM judge 或评分器失败只追加 warning、不覆盖主指标与评估落盘；新增 `POST /api/model-training/jobs/:id/evaluate/judge`（仅重跑 LLM 评审并替换 `evaluation.judge`，不动主指标/评分器/评估集指纹）。
- **A/B 对比**：实验报告 `analyze()` 新增 `ab`（任意两条运行 × 每个已选指标，逐指标给出均值、差值、相对差、配对 t 检验或 Welch 检验、Bonferroni 校正 α 与显著性结论），Markdown/CSV 导出与报告页面（`renderRepAb`）均包含 A/B 段。
- **标准基准导入**：`parseImport` 识别 lm-evaluation-harness `results` JSON（跳过 `stderr/alias` 指标，按任务/指标命名，未给运行名时回退 `config.model` 或 `lm-eval`），导入弹窗新增可选运行名输入框。
- **前端「评估」页**：新增「评估增强（可选）」区（勾选启用 LLM 评审、评分标准、抽样上限、自定义评分器文本域），评估结果展示 judge 通过率/均分/裁判模型/留痕摘要与 custom 评分器逐项通过率，带「仅重跑 LLM 评审」按钮。
- **测试**：新增 `tests/eval-upgrade.test.js` 23 项；本机全量 280 passed, 0 failed（15 套件）。
- 剩余未做：内置 MMLU/C-Eval/GSM8K 等标准基准执行（需 GPU 训练机与 lm-eval 环境，目前只支持结果导入）；A/B 分面图；judge 评审结果跨 run 汇总视图。

### P0-4 可观测性（已完成 v1）

- **Webhook 通知**：新增 `routes/notify.js`（`data/model-training/settings.json` 原子写），支持飞书 / 钉钉 / 企业微信 / Slack 自定义机器人与通用 JSON 载荷；订阅事件：`job.completed / job.failed / job.stopped / eval.completed / eval.failed / service.failed`。接口：`GET/POST /api/model-training/settings/notifications`、`POST /api/model-training/settings/notifications/test`；Webhook 地址对外仅返回掩码（末 4 位），更新时留空沿用旧值。投递采用 fire-and-forget，失败只记入最近 50 条投递记录，不影响主流程。训练状态跃迁（`refreshJobStatus`）、评估完成/失败（`model-evaluation.run`）、推理服务失败（`model-serving.refreshService`）处触发。
- **SSE 实时日志**：`GET /api/model-training/jobs/:id/stream` 与 `GET /api/model-training/services/:id/stream`（`text/event-stream`，2 秒对账一次，仅在内容变化时推送 `event: job|service`，无变化发注释心跳；终态自动关闭）。任务日志页签与服务日志弹窗优先走 `EventSource`，不可用时回退到手动/5 秒轮询刷新。
- **GPU 指标时序入 run**：`refreshJobStatus` 对账日志命令追加一次 `nvidia-smi`（`GPUSAMPLE:` 前缀），解析为 `{index, utilizationPct, memoryUsedMiB, memoryTotalMiB, temperatureC, powerW}`，写入 `job.gpuHistory`（最多 300 个时间点）；任务详情「概览」展示最新 GPU 采样（利用率/显存/温度/功耗）。
- **前端**：顶栏新增「通知」入口与通知设置弹窗（Webhook 列表、类型/地址/事件订阅/启用开关、保存、测试、删除、最近投递记录）。
- **Webhook 签名**：`routes/notify.js` 支持钉钉 / 飞书加签密钥（`secret` 字段，对外仅返回 `hasSecret`，更新时留空沿用旧值）：钉钉在请求 URL 追加 `timestamp`（毫秒）与 `sign=Base64(HMAC-SHA256(secret, timestamp+"\n"+secret))`；飞书在请求体追加 `timestamp`（秒）与同样的 `sign`；`emit` 与测试通知均走 `prepareSend`。前端通知弹窗每个 Webhook 增加加签密钥输入（password，已配置时显示「留空保持不变」）。
- **测试**：新增 `tests/notify.test.js` 12 项（载荷格式、事件文案、URL 掩码、配置校验与合并、本地真实 HTTP 发送/500/超时、事件路由与投递记录上限、测试通知、钉钉/飞书加签）；本机全量 290 passed, 0 failed（16 套件）。
- 剩余未做：GPU/loss 时序可视化图表（仅最新采样展示）、SSE 鉴权不可用时降级轮询的自动切换检测（当前按浏览器 EventSource 能力判断）。

### P1 协作与安全（已完成 v1：审计 + CSRF）

- **审计日志**：新增 `routes/audit.js`（`data/model-training/audit.json`，原子写，最多保留 2000 条）。记录登录成功/失败/被限流（actor、IP、状态）与所有鉴权后的写 API 调用（方法、路径、状态码、中文动作说明，如创建训练任务 / 停止训练任务 / 执行模型导出 / 提交模型评估 / 创建或停止推理服务 / 删除模型产物 / 保存通知设置 / 保存训练服务器配置）；审计写入失败不影响主流程，响应发出后异步落盘。
- **审计查询**：`GET /api/model-training/audit?event=&q=&limit=`（需登录），顶栏「审计」入口打开弹窗，可按事件类型筛选、关键词搜索最近 200 条记录。
- **CSRF 同源防护**：使用 cookie 鉴权的写请求（POST/PUT/DELETE/PATCH，非 GET/HEAD/OPTIONS）如携带 `Origin` 且其 host 与 `Host` 不一致则返回 403「跨站请求被拒绝（CSRF 防护）」；携带 `Authorization: Bearer` 或 `X-Auth-Token` 的脚本调用不受影响；无 `Origin` 的非浏览器客户端照常放行。
- **测试**：新增 `tests/audit.test.js` 10 项（审计模块倒序/事件过滤/关键词搜索/limit；拉起真实 server.js 验证登录审计、跨站 Origin 403、同源放行、Bearer 不受影响、写 API 审计入账与查询、审计接口需鉴权）；本机全量 300 passed, 0 failed（17 套件）。
- 剩余未做：2FA/SSO、按用户配额（多用户账号见 v1.12）。

### P1 数据治理（已完成 v1：内容指纹、PII 扫描/脱敏）
- **数据集内容指纹**：`routes/model-training.js` 新增 `datasetContentHash(fileName)`（数据文件内容 SHA-256）。新建数据集时写入 `sha256` 与 `sizeBytes`；`listDatasets()` 对历史 `.meta.json` 自愈补 `sha256`；训练任务对象新增 `datasetSha256`（RLCD / kev / LLaMA-Factory 三个分支），与模型注册表、评估报告的评估集指纹共同构成数据血缘。
- **PII 检测与脱敏**：新增 `routes/pii.js`（无依赖正则）：邮箱、身份证号、银行卡号、手机号、IP 地址；按优先级逐类遮蔽统计避免身份证前缀被重复计入银行卡。`POST /api/model-training/datasets/pii`：`{id}` 扫描返回命中样本数、分类计数与已脱敏预览（最多 5 条，不泄露原文）；`{id, redact:true}` 递归脱敏并另存为新数据集副本，副本 `provenance` 记录 `piiRedactedFrom` 与 `piiRedactedFromSha256`。
- **前端**：数据集卡片显示内容指纹前缀与「PII 扫描」按钮；新增 `#piiModal` 展示扫描结果与「脱敏并另存为副本」；「审计」弹窗新增导出 CSV / JSON 链接（`GET /api/model-training/audit/export?format=csv|json&limit=`，带 BOM 与正确的 CSV 转义，`Content-Disposition: attachment`）。
- **测试**：新增 `tests/governance.test.js` 11 项（PII 模块检测/脱敏/幂等/递归、审计 CSV 格式、真实服务数据集 sha256、PII 扫描与脱敏副本血缘、审计导出需鉴权）；本机全量见下方。
- 剩余未做：无（数据集版本快照/回滚与 diff、embedding 语义去重、人工审核/偏好标注队列、合成模板均已实现，见下文）。

### P1 协作与安全（补充 v1：个人 API 令牌 + 角色）
- **个人令牌**：新增 `routes/tokens.js`（`data/model-training/tokens.json`，原子写，最多 200 个）。明文 `mb_<48hex>` 只在创建时返回一次，落盘只存 SHA-256 与 10 位前缀；`verifyToken` 校验并节流更新 `lastUsedAt`；支持吊销与有效期（`createToken(name, role, expiresInDays)`，1–3650 天，0/缺省永不过期，过期后 `verifyToken` 返回 null，`publicRecord` 暴露 `expiresAt/expired`）。角色 `admin`（全部）/ `member`（可读写训练、数据、评估，不能改 `servers`/`settings`/`tokens`）/ `viewer`（只读）。
- **鉴权网关**：`server.js` 先校验平台主令牌（`.env` 的 `MT_TOKEN`/`MT_PASSWORD` 登录 cookie，视为 admin），否则尝试个人令牌；通过后设置 `req.authActor`/`req.authRole`。非 admin 角色做写方法约束与路径约束（`viewer` 写操作 403，`member` 改 `servers`/`settings` 与令牌管理 403，令牌管理仅 admin）。写操作审计 `actor` 记录为 `token:<名称>`。
- **接口**：`GET /api/model-training/tokens`、`POST /api/model-training/tokens`（`{name,role,expiresInDays?}`，返回一次性明文与 `expiresAt`）、`POST /api/model-training/tokens/delete`（`{id}`，仅 admin 角色可调用）。
- **前端**：顶栏「令牌」入口（新增 `i-key` 图标）打开 `#tokensModal`：生成（名称+角色+有效期：永不过期/7/30/90/365 天）、一次性明文展示与复制、列表（名称/角色/前缀/创建/最近使用/有效期含已过期标记）与吊销。
- **部署模板**：新增 `docs/deploy-templates.md`（nginx / Caddy HTTPS 反代、systemd 备份与恢复命令）。
- **测试**：新增 `tests/tokens.test.js` 10 项（模块创建/校验/吊销；真实服务下 viewer/member/admin 令牌权限边界、吊销后 401、审计记录 `token:ci`、主令牌不受限）；本机全量见下方。
- 剩余未做：2FA/SSO、按用户配额。

### P1 超参扫描（已完成 v1：Sweep）
- **模块**：新增 `routes/sweep.js`（无新依赖，`data/model-training/sweeps/<id>.json`）。参数空间用文本声明：每行 `key=v1,v2,...` 或 `key=min:max:steps`（支持 `#` 注释），可扫描 `learningRate / epochs / loraRank / batchSize / gradAccum / cutoffLen / weightDecay / warmupRatio / loraDropout / loraAlpha / rlcdSteps / rlcdLr / rlcdGroupSize`，范围与主任务后端硬校验一致（最多 8 维、每维最多 16 值、单次最多 24 run）。
- **展开算法**：`grid` 笛卡尔积（超过上限时等距抽样，覆盖两端），`random` 用 mulberry32 按 seed 确定性去重抽样；基础配置走白名单（`BASE_FIELDS`），避免任意字段进入子任务。
- **调度**：`routes/model-training.js` 把原 `POST /jobs` 提交逻辑抽为 `submitTrainingJob()`；`tickSweeps()` 在 `GET /jobs`、`GET /sweeps`、取消/启动/继续接口时触发（带防重入锁），按「同一服务器同时只跑一个训练任务」的既有 GPU 并发锁依次提交 pending run（先落 run=running 再提交，409 回 pending）；任务 `refreshJobStatus` 对账后 `syncWithJobs` 把 job 状态映射回 run，全部终态时 sweep 置 completed。**暂停/续跑**：`pauseSweep` 置 `paused`（保留运行中的子任务，不再自动启动 pending run；暂停期间即使子任务全部结束也保持 paused），`resumeSweep` 按剩余状态恢复为 queued/running 或 completed；`bestRun(sweep, jobs)` 按任务类型选主指标（classification→accuracy，generation→exactMatch）计算最优 run 并随 `summarize(sweep, jobs)` 返回 `bestRun`。
- **接口**：`GET/POST /api/model-training/sweeps`、`GET /sweeps/:id`、`POST /sweeps/:id/cancel`（取消并杀掉当前运行中的子任务）、`POST /sweeps/:id/pause`、`POST /sweeps/:id/resume`、`POST /sweeps/:id/delete`、`POST /sweeps/:id/launch`。
- **前端**：`view-models` 新增「超参扫描 Sweep」面板（`#sweepList`、`#sweepModal`）：名称、服务器/数据集下拉、基座模型、模板、阶段/训练方法、参数空间 textarea（占位示例含注释与 `min:max:steps`）、grid/random、maxRuns/seed；卡片显示状态、进度 `done/total`、每个 run 的参数/状态/查看任务跳转/错误摘要，支持暂停/继续/开始下一次/取消/删除；最优 run 带「最优」标签并在进度行显示指标值；有进行中扫描时 5 秒轮询。
- **测试**：新增 `tests/sweep.test.js` 22 项（模块解析/校验/展开/落盘/同步/取消/暂停续跑/最优 run/删除 + 真实服务未鉴权 401、400 校验、创建本地服务器与数据集后自动提交 grid 两个 run、轮询至全部失败 completed、暂停后不启动下一 run、继续后恢复调度、cancel 后不再启动、delete 后 404）。
- 剩余未做：贝叶斯/进化等更高级搜索策略、多 agent 并行、按指标最优值自动早停/剪枝。

### P1 数据治理（补充 v1：数据集版本快照 / 对比 / 恢复）
- **模块**：新增 `routes/dataset-versions.js`（`data/model-training/dataset-versions/<id>.json`，原子写）：`parseSamples`（JSON 数组 / `{samples}` / JSONL）、`syncDataset`（按内容 SHA-256 去重，内容变更自动生成新版本并回写 meta 的 `latestVersion`/`versionCount`）、`createSnapshot`、`diffVersions`（O(n) 多重集统计新增/删除、同位置变更、字段增删，带预览上限）、`restoreVersion`（写回旧内容并追加线性新版本，不丢历史）、`removeVersions`。
- **接口**：`GET /api/model-training/datasets/versions?id=`、`POST /datasets/versions/snapshot`（`{id,note}`）、`GET /datasets/versions/diff?id=&from=&to=`、`POST /datasets/versions/restore`（`{id,version}`）；数据集列表时自动对账，删除数据集时联动清理版本目录。
- **前端**：数据集卡片新增「版本」按钮（显示最新版本号标签）打开 `#versionsModal`：打快照、版本历史列表（倒序、当前版本标记、恢复按钮）、任意两版本对比（新增/删除/变更/字段增删与样本预览）。
- **测试**：新增 `tests/dataset-versions.test.js` 11 项（模块解析/对账去重/自动版本/diff/线性恢复/错误处理 + 真实服务未鉴权 401、自动 v1/v2、diff、restore 生成同指纹新版本）；本机全量 351 passed, 0 failed（21 套件）；浏览器冒烟（打开版本弹窗/打快照/对比 v1→v2/恢复 v1/375px 无横向溢出）通过。
- 剩余未做：无（embedding 语义去重、人工审核/偏好标注队列、合成模板均已实现，见下文）。

### P1 数据治理（补充 v1：人工审核 / 偏好标注队列）
- **模块**：新增 `routes/dataset-review.js`（`data/model-training/reviews/<id>.json`，原子写）：样本按内容 SHA-256（前 16 位）寻址，与位置无关；决策 `approved` / `rejected` / `pending`（撤回）带备注（≤200 字）；提供 `listReview`（状态过滤 / 关键词搜索 / 分页 / 计数）、`decide`、`decideMany`、`approvedSamples`、`rejectedSamples`、`removeReviews`；非法 id / 越界索引 / 非法状态抛 400。
- **接口**：`GET /api/model-training/datasets/review?id=&filter=&offset=&limit=&q=`（返回数据集摘要 + 计数 + 当前页样本及状态）、`POST /datasets/review/decide`（`{id,index,status,note}`）、`POST /datasets/review/decide-many`（`{id,indices,status,note}`）、`POST /datasets/review/export`（`{id,status:'approved'|'rejected'}`，把通过/拒绝样本导出为新数据集：名称加 `_approved`/`_rejected` 后缀、`provenance.reviewedFrom` 记录来源审计血缘、decision 类型走既有校验）；删除数据集时联动清理审核记录。
- **前端**：数据集卡片新增「审核」按钮打开 `#reviewModal`：状态过滤下拉（全部/待审核/已通过/已拒绝）、样本搜索（防抖）、计数条（共/待审/通过/拒绝）、样本卡片（原文 JSON、状态标签、备注输入、通过/拒绝/撤回）、本页全部通过/全部拒绝、导出通过样本/导出拒绝样本、分页（上一页/下一页）；有记录时状态实时刷新。
- **测试**：新增 `tests/dataset-review.test.js` 11 项（模块：sampleKey 稳定性、decide 与撤回持久化、decideMany 忽略越界、listReview 过滤/搜索/分页、approved/rejected 顺序、错误 400、removeReviews；真实服务：未鉴权 401、审核计数与过滤、decide-many 批量通过、export 生成 `_approved` 新数据集且带血缘与自动 v1、无通过样本 export 400、删除数据集联动清理审核记录）；本机全量 362 passed, 0 failed（22 套件）；浏览器冒烟（打开审核弹窗/通过/拒绝/过滤/搜索/批量通过/导出新数据集/Esc 关闭/375px 无横向溢出/无 JS 错误）通过。
- 剩余未做：无（分派/进度/仲裁/一致性见下文 v1.1–v1.4）。

### P1 数据治理（补充 v1.1：多标注员一致性 + 偏好比较对标注）
- **模块**：`routes/dataset-review.js` 扩展（无新依赖）：`cleanAnnotator`（默认「默认」，最长 40 字）、`listAnnotators`、`latestMark`、`applyDecision`；审核记录增加 `marks[annotator][sampleKey]`（按标注员分桶，顶层 `items` 保留最近一次判定以兼容既有计数/过滤/导出）；`decide` / `decideMany` 增加 `annotator` 参数；`listReview` 支持 `annotator` 过滤并返回 `annotators`；新增 `kappa(id, samples, {a,b})`（共同判定的 approved/rejected 样本上计算 po/pe/Cohen's κ，返回 interpretation：poor/slight/fair/moderate/substantial/almost perfect，不足两位标注员或没有共同判定时 `kappa=null` 并给出 note，同一人报 400）；新增偏好标注：`CHOICES=['A','B','tie']`、`prefCounts`、`listPreference`、`decidePreference`、`prefSides`（兼容 `chosen/rejected` 与 `response_a/response_b` 两种布局）、`isPreferenceSample`、`preferenceSamples(id, samples, {includeTie})`（choice A 保留、B 交换、tie 默认跳过、缺字段跳过）。
- **接口**：`GET /datasets/review` 新增 `annotator` 查询参数；新增 `GET /api/model-training/datasets/review/kappa?id=&a=&b=`；新增 `GET /api/model-training/datasets/preference?id=&filter=&offset=&limit=&q=`、`POST /datasets/preference/decide`（`{id,index,choice,note,annotator}`）、`POST /datasets/preference/export`（`{id,includeTie}`，生成 kind=`preference` 新数据集，名称加 `_preference` 后缀，带 `provenance.preferenceFrom` 血缘；无已标注样本时 400）。
- **前端**：审核弹窗新增标注员输入（localStorage 记住）、`标注员一致性 κ` 按钮与结果显示；偏好数据集卡片新增「偏好标注」按钮打开 `#prefModal`：A/B 两栏回答并排展示、问题摘要、备注输入、A 更好 / B 更好 / 平局 / 撤回、状态过滤与搜索、计数条、分页、导出偏好数据集（可选是否保留平局）。
- **测试**：`tests/dataset-review.test.js` 增至 15 项（多标注员分桶与按标注员过滤、撤回后回填最近判定、Cohen κ 数值/解释/同人 400/不足两位标注员、偏好 decide/list/export 交换与 tie 处理、真实服务 kappa 与偏好导出、无标注导出 400）；本机全量 383 passed, 0 failed（24 套件）；浏览器冒烟（审核弹窗标注员输入、甲乙判定后 κ 显示 `κ=0.00（轻微）· n=1`、偏好标注 A 计数 1、导出生成 `_preference` 数据集、375px 无横向溢出、无 JS 错误）通过。
- 剩余未做：按标注员权限隔离、κ 多分类版本（加权已支持，多数票/争议队列/偏好合并见下文 v1.2–v1.4）。

### P1 数据治理（补充 v1：Embedding 语义去重）
- **模块**：新增 `routes/embedding-dedup.js`（无新依赖）：`createEmbedder` / `embedderFromParams`（仅显式开启 `embeddingDedup` 时生效）、`embeddingDedupAsync`（贪心保留先出现样本，余弦相似度 ≥ 阈值判重，`maxSamples` 上限截断尾部原样保留并记 `skipped`，失败 fail-open 样本全保留并记 `failed` + 脱敏错误）、`qualityFunnelAsync` 集成（stage `embedding_dedup`）。后端：`cloud`（API_ROUTES 中 `qwen3.7-text-embedding-flash`/`text-embedding-v4`，batch 10）与 `remote`（OpenAI 兼容 `POST <baseUrl>/embeddings`，可用自建 embedding 服务）。
- **接口**：`POST /api/dataset-tools/analyze`、`POST /api/dataset-tools/convert`、`POST /api/dataset-tools/synthesize`、`POST /api/dataset-tools/synth-tasks` 接受 `embeddingDedup/embeddingBackend/embeddingModel/embeddingBaseUrl/embeddingApiKey/embeddingThreshold/embeddingMaxSamples`；返回 `funnel.embeddingDedup` 摘要；转换 provenance 与合成 task.rules 记录 embedding 配置（密钥不落盘）。
- **前端**：导入弹窗与合成弹窗的「高级选项」增加「Embedding 语义去重」勾选、后端（cloud/remote）、阈值、模型、Base URL、Key、最大样本数；报告与合成结果展示 embedding 去重统计（embedded/removed/skipped/failed）。
- **测试**：新增 `tests/embedding-dedup.test.js` 9 项（余弦/归一化、阈值与保留先出现者、maxSamples 截断、fail-open 脱敏、embedderFromParams、qualityFunnelAsync 集成；真实服务未鉴权 401、analyze 远端假 embedding 服务去重、非法地址 fail-open）；本机全量 379 passed, 0 failed（24 套件）；浏览器冒烟（导入弹窗新增字段存在、375px 无横向溢出、无 JS 错误）通过。
- 剩余未做：本地 embedding 模型（需 Python 运行时）、跨数据集去重。

### P1 数据合成（补充 v1：合成模板）
- **模块**：新增 `routes/synth-templates.js`（`data/model-training/synth-templates.json`，原子写，最多 100 个）：内置 3 个模板（客服问答·标准 SFT / 文档问答·RAG SFT / 偏好对·A/B 对比），自定义模板字段白名单（敏感字段 apiKey/baseUrl/judgeApiKey 不落盘），内置模板不可修改/删除，`applyTemplate` 只补缺省值（显式参数优先），引用不存在的模板 fail-closed。
- **接口**：`GET /api/dataset-tools/templates`、`POST /api/dataset-tools/templates`（新建/更新）、`POST /api/dataset-tools/templates/delete`；`synthesize` 与 `synth-tasks` 支持 `templateId`，返回与任务记录中带 `templateId/templateName`。
- **前端**：合成弹窗新增模板下拉（内置 + 自定义）、应用模板自动回填 mode/domain/count 等字段、另存为模板（prompt 输入名称）、删除自定义模板；套用后显示模板提示。
- **测试**：新增 `tests/synth-templates.test.js` 8 项（内置模板、save 白名单/持久化、apply 显式优先/缺失抛错、更新删除保护；真实服务未鉴权 401、GET/POST/delete 模板、无名称/删内置 400、synthesize 引用缺失模板 fail-closed 500）；本机全量 379 passed, 0 failed（24 套件）；浏览器冒烟（模板下拉 4 项、套用 doc 模板字段联动、保存自定义模板、删除自定义模板、375px 无溢出、无 JS 错误）通过。
- 剩余未做：团队共享模板库（导入导出与版本化已支持，见下文 v1.1）。

### P1 数据治理（补充 v1.2：多数票仲裁 + 标注进度）
- **模块**：`routes/dataset-review.js` 新增 `votes(rec,key)`（从 `marks` 汇总每位标注员的最新判定）、`arbitrationOf(rec,sample,minVotes)`（`minVotes` 默认 2，按票数给出 `approved/rejected/conflict/pending`）、`arbitration(id,samples,{minVotes})`（返回 `summary` 计数与需处理的 `items`）、`applyArbitration(id,samples,{minVotes})`（把多数票结果写入顶层 `items`，`by='仲裁'`、`note='多数票仲裁 a:b（minVotes=N）'`，幂等；争议/待补票项保持最近判定不变）、`progress(id,samples)`（按标注员统计 `reviewed/approved/rejected/pending/percent`，返回 `total` 与 `annotators`）。
- **接口**：新增 `GET /api/model-training/datasets/review/arbitration?id=&minVotes=`、`POST /api/model-training/datasets/review/arbitration/apply`（`{id,minVotes}`）、`GET /api/model-training/datasets/review/progress?id=`（均需登录鉴权）。
- **前端**：审核弹窗新增 `minVotes` 输入框（默认 2）、`多数票仲裁` / `应用多数票` / `标注进度` 三个按钮、`#reviewArbSummary` 汇总行与 `#reviewArbBox` 争议/待补票样本列表（显示各标注员投票）；新增 `.tag-red` 标签样式；打开审核弹窗时重置仲裁区显示。
- **测试**：`tests/dataset-review.test.js` 增至 17 项（新增模块测试：多数票统计、apply 写入与幂等、争议/待补票保持、进度百分比；新增真实服务测试：仲裁接口、apply、progress、未鉴权 401）。
- 剩余未做：按标注员权限隔离、κ 多分类版本（分派、争议队列、偏好合并与加权 κ 见下文 v1.3/v1.4）。

### P1 数据合成（补充 v1.1：模板导入/导出 + 版本化）
- **模块**：`routes/synth-templates.js` 扩展：`saveTemplate` 更新时保留历史快照（`history` 最多 10 条）并递增 `version`；新增 `exportTemplates({includeBuiltin})`（输出 `{format:'model-builder-synth-templates', version:1, exportedAt, templates:[...]}`，默认仅自定义模板，`includeBuiltin` 时含内置）、`importTemplates(data,{overwrite})`（接受数组或 `{templates}`；忽略导入 id 重新分配；同名自定义默认跳过、`overwrite=true` 覆盖并递增版本；内置模板同名跳过；非法项记入 `errors` 并计数 `skipped`；返回 `{created,updated,skipped,errors,total}`）、`templateHistory(id)`（当前快照 + 倒序历史，内置模板 history 为空）、`rollbackTemplate(id,version)`（恢复历史快照并生成新版本，同时把当前版本压入 history）。
- **接口**：`routes/dataset-tools-router.js` 新增 `GET /api/dataset-tools/templates/export?includeBuiltin=1`、`POST /api/dataset-tools/templates/import`（`{export:<payload>, overwrite}` 或直接 `{templates:[...]}`）、`GET /api/dataset-tools/templates/history?id=`、`POST /api/dataset-tools/templates/rollback`（`{id,version}`）；错误返回 400。
- **前端**：合成弹窗模板行新增「导出」「导入」「版本历史」按钮（导入用隐藏 file input 选择 JSON，确认后覆盖/跳过）；模板历史区显示当前版本与历史版本列表及回滚按钮。
- **测试**：`tests/synth-templates.test.js` 增至 11 项（新增模块测试：版本递增与 history、rollback 生成新版本、非法历史版本 400、导出 format/字段白名单、导入新建/跳过/覆盖/内置名跳过/非法项错误；新增真实服务测试：导出、导入、历史、回滚、未鉴权 401）；本机全量 388 passed, 0 failed（24 套件）；浏览器冒烟（审核弹窗多数票仲裁 3 条→多数通过 1/争议 1/待补票 1、应用仲裁、进度「甲 3/3（100%）· 乙 2/3（67%）」；模板 v2→历史显示 v1→回滚后 v3 且历史含 v2/v1、导出 1 个模板、导入 1 个模板可见；375px 页面宽度 375 无横向滚动；无 JS 错误；清理测试数据）通过。
- 剩余未做：团队共享模板库。

### P1 数据治理（补充 v1.3：标注分派 + 争议裁决 + 偏好多人一致性 / 合并）
- **模块**：`routes/dataset-review.js` 扩展：
  - `parseAnnotators`（数组或逗号/分号/换行分隔，去重清洗，跳过空值，最多 20 人）、`assignReview(id, samples, {annotators, mode, indices})`（`all` 每人全部分配；`round-robin` 轮流分配；`indices` 可指定样本子集；返回 `{id, mode, added, total, annotators:[{annotator, assigned}]}`）、`unassignReview(id, {annotator})`（清单人分派或全部）。
  - `listReview` 新增 `filter='assigned'`（按 `annotator` 过滤已分派样本）；`progress` 每行新增 `assigned / assignedReviewed / assignedPercent`。
  - `conflicts(id, samples, {minVotes})`：返回争议（平票）与待补票（票数不足）样本队列，人工已裁决样本不再出现并计入 `summary.resolved`；`resolveConflict(id, samples, index, status, note, annotator)`：写入 `resolutions[key]`（优先于票数），`status=approved|rejected|pending`（pending 撤销裁决回到票数判定），同步更新 `items[key]`。
  - `prefKappa(id, samples, {a, b, weighted})`：偏好三分类（A/B/tie）Cohen κ，`weighted` 支持 `none` / `linear` / `quadratic`，返回 `kappa/po/pe/counts/weighted/n/a/b`。
  - `mergePreferences(entries, {includeTie})`：按合并后样本内容指纹去重，返回 `{samples, stats:{datasets, exported, duplicates, skipped:{tie,pending,invalid}}}`。
- **接口**：新增 `POST /datasets/review/assign`、`POST /datasets/review/unassign`、`GET /datasets/review/conflicts?id=&minVotes=`、`POST /datasets/review/resolve`、`GET /datasets/preference/kappa?id=&a=&b=&weighted=`、`POST /datasets/preference/merge`（均需登录鉴权）；`GET /datasets/review` 支持 `filter=assigned`。
- **前端**：审核弹窗新增标注员分派输入 + 模式选择（all/round-robin）+「分派」「清空分派」按钮、`minVotes`、争议队列按钮与人工裁决按钮；进度展示含分派量；偏好弹窗新增标注员输入（localStorage 记住）、κ 计算（含加权选择）与跨数据集合并区（勾选偏好数据集、合并名称、是否保留平局）。
- **测试**：`tests/dataset-review.test.js` 增至 22 项（新增模块测试：分派 all/round-robin/assigned 过滤/进度分派量、空标注员 400、争议队列与人工裁决/撤销/幂等、偏好多人 κ 与加权、跨数据集偏好合并去重与 includeTie；新增真实服务测试：assign/unassign/conflicts/resolve、preference kappa/merge、未鉴权 401）；本机全量 393 passed, 0 failed（24 套件）；浏览器 CDP 冒烟通过（审核弹窗分派、争议 1/待补票 3、裁决后已裁决 1、偏好 κ=1.00、合并 1 条、375px 无横向溢出、无 JS 错误；测试数据已清理）。
- 剩余未做：按标注员权限隔离（当前分派仅为软分配）、κ 多分类版本。

### P1 数据治理（补充 v1.4：偏好标注冲突仲裁队列）
- **模块**：`routes/dataset-review.js` 扩展：
  - 审核记录新增 `prefResolutions`（`{key:{choice,note,at,by}}`），人工裁决优先于票数；`decidePreference` 在存在裁决时保留裁决，只更新各标注员 `prefMarks`，待标注员撤回后仍回退到裁决。
  - `prefVotes(rec, key)`：汇总某偏好样本各标注员的 A/B/tie 票数与标注员明细（`{A,B,tie,total,annotators:[{who,choice,note,at}]}`）。
  - `prefArbitrationOf(rec, sample)`：裁决优先 → 否则按 `minVotes`（默认 2，范围 1–9）判定：票数不足为 `pending`，最高票唯一为 `A/B/tie`，最高票并列（或并列中含 tie）为 `conflict`。
  - `prefConflicts(id, samples, {minVotes})`：返回 `{id, minVotes, summary:{total,conflict,pending,resolved,decided}, items:[{index,key,sample,result,A,B,tie,total,votes}]}`。
  - `resolvePreferenceConflict(id, samples, index, choice, note, annotator)`：`choice=A|B|tie|pending`，写入 `prefResolutions[key]` 并同步 `prefs[key]`（带 `resolved:true`）；`pending` 撤销裁决并回退到最新 `prefMark` 或删除；非法索引/选择抛 400。
- **接口**：新增 `GET /api/model-training/datasets/preference/conflicts?id=&minVotes=`、`POST /api/model-training/datasets/preference/resolve`（`{id,index,choice,note,annotator}`），均需登录鉴权；导出与合并尊重人工裁决。
- **前端**：偏好标注弹窗新增最少票数选择（1/2/3）+「冲突队列」按钮 + 摘要（冲突/待补票/已裁决/已定/总数）+ 冲突样本列表（票数明细与「裁定 A / 裁定 B / 裁定平局」按钮），裁决后刷新列表与队列。
- **测试**：`tests/dataset-review.test.js` 增至 23 项（新增模块测试：冲突/待补票/已定统计、裁决写入、标注员再标不覆盖裁决、撤销裁决回退、导出尊重裁决、非法索引/选择/数据集 id 400；真实服务测试：偏好冲突队列、人工裁决、已裁决计数、列表展示裁决结果、未鉴权 401）；本机全量 394 passed, 0 failed（24 套件）。
- 剩余未做：按标注员权限隔离（当前分派仅为软分配）、κ 多分类版本。

### P0-4 可观测性（补充：SMTP 邮件通知通道）
- **模块**：`routes/notify.js` 引入 `node:net` / `node:tls`，无新依赖实现最小 SMTP 客户端：
  - `smtpConnect({host,port,secure,timeoutMs})`：直连 TLS（465）或明文 / STARTTLS 升级（25/587），多行响应解析，AUTH LOGIN，超时与连接错误统一拒绝。
  - `sendMail(cfg, subject, text, {timeoutMs})`：EHLO → STARTTLS（服务端支持时自动升级）→ AUTH LOGIN → MAIL FROM → RCPT TO → DATA（UTF-8 base64，主题 RFC 2047 编码）→ QUIT；返回 `{ok,status,error}`，不抛错。
  - `normalizeEmail(input, prev)`：`enabled / host / port / secure / user / pass / from / to / events`；`to` 支持逗号分隔或数组，最多 20 个合法邮箱；密码留空沿用旧值，最长 500；启用或有 host 时校验主机与收件人。`settleEmail` 对外只返回 `hasPassword`。
  - `saveEmail / listEmail` 持久化到 `data/model-training/settings.json`（与 webhooks 同文件，写盘保留彼此字段）；`emit` 按事件订阅发送邮件（结果记入最近 50 条投递，`type:'email'`）；`testEmail` 使用已保存配置发送测试邮件。
- **接口**：`GET /api/model-training/settings/notifications` 返回 `email`；`POST /api/model-training/settings/notifications` 支持 `email` 字段（未传 `webhooks` 时保留原 webhook 列表）；`POST /settings/notifications/test` 支持 `{channel:'email'}`。
- **前端**：通知弹窗新增「邮件通知（SMTP）」区（启用开关、主机、端口、直连 TLS、用户名、密码/授权码（已配置显示「留空保持不变」）、发件人、收件人、事件订阅、发送测试邮件）。
- **测试**：`tests/notify.test.js` 增至 14 项（新增模块测试：邮件配置归一化与校验、密码留空沿用与掩码；真实 SMTP 会话测试（内存假 SMTP 服务器：EHLO → AUTH LOGIN → MAIL FROM → RCPT TO → DATA → QUIT 全流程与内容断言）、邮件事件路由与 testEmail、SMTP 失败不抛出且不影响其他通道）；本机全量 404 passed, 0 failed（24 套件）；服务器全量 387 passed, 0 failed。
- 剩余未做：无（SMTP 邮件通道已实现）。

### P1 数据治理（补充 v1.5：去重策略 merge / 合并报告）
- **模块**：`routes/dataset-tools.js` 的 `qualityFunnel` 新增 `opts.dedupStrategy`（`drop` 默认 / `merge`）：
  - 精确去重（规范化后哈希）与 3-gram 语义去重改为记录每个保留样本的重复组；`merge` 策略保留首条样本，报告新增 `dedupStrategy`、`mergedCount`（被合并重复样本总数）、`merged`（`{stage, keptIndex, count, sourceIndexes}`，最多 500 组、每组最多 100 个下标，超出置 `mergedTruncated`），阶段条目带 `strategy:'merge'` 与 `merged` 计数；`drop` 行为与报告输出保持兼容（`mergedCount=0`、`merged=[]`）。
  - `routes/dataset-tools-router.js`：`buildFunnelOptions` 传递 `dedupStrategy`（仅 `merge` 生效，其余按 `drop`）；`summarizeFunnel` 返回 `dedupStrategy / mergedCount / merged / mergedTruncated`；`/convert` 血缘 `rules.dedupStrategy` 记录策略。
  - `routes/model-training.js`：`compactFunnel` 保留 `dedupStrategy / mergedCount`，`normalizeProvenance` 白名单新增 `dedupStrategy`。
- **前端**：导入弹窗新增「去重策略」下拉（删除重复样本 / 合并重复样本），`impQualityParams()` 随 analyze / convert 一并提交；质检报告展示合并条数。
- **测试**：`tests/synth-capabilities.test.js` 增至 11 项（新增 4 项：drop 默认、merge 精确去重合并组与下标、merge 语义去重合并组、无重复）；新增 `tests/dedup-merge.test.js` 6 项（模块 3 项 + 真实服务 3 项：analyze merge/drop 报告、convert 血缘 rules 与 funnel.mergedCount）；本机全量 412 passed, 0 failed（25 套件）。
- 剩余未做：按标注员权限隔离、κ 多分类版本（跨数据集去重见 v1.7）。

### 工程化（补充：训练服务器自定义环境变量 extraEnv + 本地端到端验证）
- **背景**：本地环境同时存在 LLaMA-Factory 0.9.5（要求 transformers<=5.6.0）与 kev（要求 transformers>=5.17）的版本冲突；平台需允许在不改全局 venv 的前提下为 LLaMA-Factory 命令注入环境变量。
- **服务器配置**：`servers.json` 新增可选字段 `extraEnv`（每行 `KEY=VALUE`，仅对 LLaMA-Factory 命令生效，不污染 kev/RLCD 命令）。`routes/model-training.js` 新增 `lfEnvPrefix(server)` 解析并生成 `KEY=VALUE ` 前缀，始终前置 `PYTHONIOENCODING=utf-8`（修复 Windows 上 Python 管道输出按本地代码页编码导致的对话/日志乱码）。
- **校验**：`validateServerFields` 校验 `extraEnv`：≤2000 字符、每行须含 `=`、变量名 `^[A-Za-z_][A-Za-z0-9_]*$`、值 `^[A-Za-z0-9_./:@,+=-]*$`。
- **应用位置**：评估（`evalEnv`）、训练（`lfEnv`）、服务器探测（llamafactory --help）、任务对话（chatCmd）、导出命令（export）、断点续训（resume）、克隆重跑（clone）以及 `buildModelIo` 的 `envPrefix`（模型导出/模型对话）。
- **前端**：服务器弹窗新增「附加环境变量」多行输入框（`srvEnv`），支持新建回填与编辑回填。
- **模型对话修复**：`routes/model-registry.js` 的 `buildChatScript` 对已合并导出模型使用 `finetuning_type: "full"`（LLaMA-Factory 0.9.5 仅接受 `lora/oft/freeze/full`，原 `"none"` 触发 AssertionError）。
- **测试**：`tests/security-hardening.test.js` 增至 25 项（extraEnv 校验 3 项 + lfEnvPrefix 断言更新）；`tests/model-registry.test.js` 对话脚本断言更新为 `finetuning_type=full`；本机全量 415 passed, 0 failed（25 套件）。
- **本地端到端验证**（本机 RTX A1000 6GB + Qwen3-0.6B + bank-qa-demo-sft）：服务器探测通过 → 平台新建 LoRA 训练任务 completed（483 行日志，约 65s）→ 任务对话无 Traceback → 导出合并模型 completed（7 文件，1.2GB）→ 导出模型对话无 Traceback、中文正常。

### 工程化（补充：跨实例历史快照任务的只读降级）
- **背景**：线上 Linux 实例（无 GPU）同步了本机 Windows 实例的 `jobs/` 与 `models.json` 用于查看历史；这些记录的 `serverId`（`srv-mw9kgshe2l5d`）在线上 `servers.json` 中不存在，用户点开任务详情触发 `POST /jobs/:id/refresh` 返回 400（`server config missing`）。
- **前端**（`tools/model-training.html`）：
  - `state.serversLoaded` 标记服务器列表是否已加载；新增 `jobServerMissing(j)` / `modelServerMissing(m)`（仅当 serversLoaded 且 serverId 非空且不在已配置服务器中时判定为「外部快照」）。
  - 任务卡片：外部快照显示「外部快照」标签，隐藏停止/续训/测试对话/导出模型/克隆按钮（保留详情/删除）；`toggleDetail` 不再对外部快照自动发 refresh。
  - 详情：顶部 `#detail-ext-<id>` 说明条（可查看详情/Loss/评估/配置/YAML，刷新/日志/对话/续训/导出/克隆需到原实例）；日志页签不请求后端；Checkpoint 页签隐藏测试/续训按钮；评估页签不显示发起评估工具条。
  - 模型卡片：外部快照显示标签，隐藏测试对话/部署服务/文件清单/下载/刷新状态/重试导出/导出日志（保留删除）。
- **后端**（`routes/model-training.js`）：新增 `missingServerError(serverId)`，任务 refresh/stop/chat/export/export-run/log/artifacts/resume/clone 与模型 refresh/chat/files/log/download 在找不到所属服务器时返回可操作中文错误（含 serverId，提示可能是其他实例同步的历史快照、请到原实例操作）。
- **测试**：新增 `tests/external-snapshot.test.js` 10 项（两个判断函数的边界、前端降级规则存在性、后端错误文案与路由使用）；本机全量 425 passed, 0 failed（26 套件）。

### 安全（补充：静态文件暴露收敛 + HTTP 健壮性 + 响应头）
- **背景**：审计发现 `serveStatic` 把任意路径映射到仓库根目录，已认证用户（含 viewer 令牌）可读取 `/data/model-training/auth.json`（含主令牌）、`servers.json`（服务器凭据）、`tokens.json` 与后端源码；畸形 Host 或非法 URL 会使 `new URL()` 抛未捕获异常导致进程退出。
- **修复**（`server.js`）：新增 `resolveStaticFile(pathname)`，仅允许 `tools/` 目录内文件（`/` → `tools/model-training.html`），拒绝 `..`、以 `.` 开头的路径段、空字节与解析后越界；`PUBLIC_STATIC` 白名单收紧为登录页与 Plotly 脚本/许可三个文件；静态响应统一加 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`；入口对 `new URL()` 做 try/catch，异常返回 `400 Bad Request`。
- **Cookie**：新增 `cookieSecureSuffix(req)`（`req.socket.encrypted` 或 `MT_TRUST_PROXY=1` 且 `x-forwarded-proto` 首值为 https 时加 `Secure`），应用到登录 Set-Cookie 与 `?token=` 下发 cookie。
- **测试**：新增 `tests/static-exposure.test.js` 10 项与 `tests/http-robustness.test.js` 4 项；本机全量 439 passed, 0 failed（28 套件）。

### P1 数据治理（补充 v1.6：语义去重阈值自动推荐）
- **后端**（`routes/dataset-tools.js` 质量漏斗 ④）：记录每条样本与已保留样本的最佳相似度，按候选阈值 [0.6,0.7,0.75,0.8,0.85,0.9,0.92,0.95,0.98] 统计分布（`similarityCounts`），取分布骤降处作为 `suggestedThreshold`（无近似重复时回落 0.85）；仅作建议，不改变本次实际阈值；`drop()` 返回阶段对象以便附加字段。
- **前端**（`tools/model-training.html`）：新增 `thresholdHintHtml(f)`，在导入质检报告与合成结果中显示「语义去重阈值建议：0.90（本次实际 0.85）」。
- **测试**：新增 `tests/dedup-threshold.test.js` 4 项（无重复默认 0.85、高相似簇建议 ≥0.9 边界、合并策略同样输出、阈值 1.01 关闭去重时仍给建议）；本机全量 443 passed, 0 failed（29 套件）。

### P1 数据治理（补充 v1.7：跨数据集去重）
- **模块**：新增 `routes/cross-dataset-dedup.js`：
  - `scan(datasets, {threshold, maxPairs})`：按传入顺序把靠前数据集视为保留方，只在「跨数据集」之间比较（同一数据集内部重复仍由导入质检漏斗负责）；精确重复按规范化 JSON（小写 + 空白折叠），近似重复按 3-gram Jaccard ≥ threshold（默认 0.85，钳制到 [0,1]），用精确 map + gram 倒排索引预筛（单样本最多 4000 个候选）。返回 `threshold / datasetCount / totalSamples / duplicateSamples / pairCount / pairs / truncated / byDataset / marks`，`marks[i]` 与数据集样本对齐。
  - `applyMarks(datasets, marks)`：纯函数，按标记计算每个数据集保留样本与 `before/after/removed`。
- **路由**（`routes/dataset-tools-router.js`）：`POST /api/dataset-tools/cross-dedup`，请求 `{datasetIds:[...], threshold, apply|mode:'apply'}`；校验至少两个数据集、ID 合法（`^[A-Za-z0-9_.-]+$` 且不含 `..`）、每个数据集不超过 20 万样本；`report` 模式只读返回报告与样本对预览（最多 300 对）；`apply` 模式只清理被标记样本：JSONL 重写 JSONL、其余写 JSON，更新 meta（`count / sizeBytes / sha256 / updatedAt`，`provenance.crossDedup = {at, removed, before, after, datasetIds, threshold, keptByOrder}`），数据集版本在下次同步时自动生成新快照。
- **前端**（`tools/model-training.html`）：数据集视图工具栏新增「跨数据集去重」按钮；弹窗 `crossDedupModal` 列出数据集（勾选生成优先级，可 ↑/↓ 调序）、阈值输入、扫描/清理按钮；报告显示比较数据集数/样本数/重复条数/样本对表格（保留方与重复方名称、序号、预览、相似度、精确/近似），清理前 `confirm` 确认，完成后刷新数据集列表。
- **测试**：新增 `tests/cross-dataset-dedup.test.js` 11 项（模块 6 项：跨数据集精确重复、近似阈值命中/拒绝、同数据集内部不标记、三数据集每样本只记一次、applyMarks 计数、阈值钳制与默认值；真实服务 5 项：report 只读、apply 清理 + 血缘 + 自动版本、至少两个数据集/非法 ID/不存在数据集三类 400）；本机全量 454 passed, 0 failed（30 套件）；Edge CDP 冒烟通过（弹窗打开、勾选优先级、扫描报告 1 对重复、清理后数据集 B 变为 1 条、375px 无横向溢出、0 异常）。
- 剩余未做：无（按标注员权限隔离见 v1.8，κ 多分类版本见 v1.9）。

### P1 数据治理（补充 v1.8：按标注员权限隔离）
- **背景**：v1.3 的标注分派只是软分配，任何成员都能查看全部样本并对任意样本做判定；需要把分派变成硬约束。
- **令牌**（`routes/tokens.js`）：`createToken(name, role, expiresInDays, annotator)` 新增可选 `annotator` 绑定（`cleanAnnotator` 清洗、最长 40 字；标注员令牌不能为 viewer）；`verifyToken` 返回 `{ id, name, role, annotator }`；`publicRecord` 暴露 `annotator`。
- **服务端鉴权**（`server.js`）：鉴权通过后设置 `req.annotatorScope = tk.annotator || ''`；标注员令牌在 `/api/` 下仅放行 `GET /api/model-training/datasets`、`GET /api/model-training/me`、`GET /api/model-training/datasets/review`、`GET /api/model-training/datasets/preference`，以及 `POST` 的 `datasets/review/decide`、`review/decide-many`、`preference/decide`，其余返回 403。
- **审核模块**（`routes/dataset-review.js`）：`listReview` / `listPreference` 支持 `opts.scopeAnnotator`（强制只看分派给自己的样本、计数按范围统计、忽略 query 的 annotator 参数）；`decide` / `decideMany` / `decidePreference` 在 scoped 下校验样本已分派，未分派返回 403（批量中含未分派样本整体拒绝）；新增 `isAssigned`、`scopedCounts`、`scopedPrefCounts`。
- **路由**（`routes/model-training.js`）：tokens 创建路由传 `annotator`；审核/偏好路由传 `scopeAnnotator`；新增 `GET /api/model-training/me` 返回 `{ ok, actor, role, annotator }`。
- **前端**（`tools/model-training.html`）：新增 `body.annotator-scope .admin-only{display:none!important}`；审核/偏好弹窗的管理控件（导出、κ、仲裁、进度、分派、冲突队列、偏好冲突/合并）包裹 `.admin-only`；`state.annotatorScope` 由 `loadMe()` 在 `init()` 时加载，标注员范围下切到数据集视图、隐藏管理控件、锁定标注员输入框（`reviewAnnotator()/prefAnnotator()` 直接返回 scope）；令牌弹窗新增「绑定标注员」输入与列表列。
- **测试**：新增 `tests/annotator-scope.test.js` 13 项（模块 5 + 令牌 1 + 真实服务 7：范围列表/计数/忽略参数、未分派 403、批量拒绝、偏好范围隔离、未绑定令牌不受影响等）；本机全量 467 passed, 0 failed（31 套件）；Edge CDP 冒烟（标注员令牌登录、管理控件隐藏、`review` 只列分派样本 2 条 idx [0,2]、`preference` 同、无 JS 错误）通过。
- 剩余未做：GPU/loss 时序可视化图表（已见 v1.10）、多用户账号/2FA/SSO、按用户配额。

### P1 数据治理（补充 v1.9：κ 多分类版本 / 多分类评级）
- **背景**：原审核一致性 κ 只支持通过/拒绝二分类，偏好 κ 只支持 A/B/tie 三分类；对于「差/中/好」或 1–5 级等有序多分类评级缺少标注与一致性度量能力。
- **审核模块**（`routes/dataset-review.js`）：审核记录新增 `ratings[annotator][sampleKey] = { value, note, at }` 与 `labels` 标签集（默认 `['1','2','3','4','5']`，2–12 个不重复非空标签、每个 ≤ 20 字）；新增 `normalizeLabels`、`setLabels`（改标签集时清理不再属于标签集的旧评级）、`setRating`（值必须属于标签集，空值=撤回；scoped 标注员只能评已分派样本，未分派 403）、`multiKappa(id, samples, {a,b,weighted})`（K×K 混淆矩阵 + none/linear/quadratic 加权 Cohen κ，返回 `{a,b,n,categories,po,pe,kappa,weighted,counts,interpretation,note}`）；`listReview` 的每项回显 `rating/ratingNote` 并返回 `labels`。
- **路由**（`routes/model-training.js`）：新增 `POST /api/model-training/datasets/review/labels`、`POST /api/model-training/datasets/review/rating`（传 `scopeAnnotator`）、`GET /api/model-training/datasets/review/kappa-multi?id=&a=&b=&weighted=`；`server.js` 标注员令牌白名单新增 `POST /api/model-training/datasets/review/rating`。
- **前端**（`tools/model-training.html`）：审核弹窗新增 admin-only 行（评级标签输入 +「设置标签集」+ 加权方式下拉 +「多分类 κ」与结果）；每条样本新增评级下拉（选项来自 `review.labels`，变更即 `reviewRate` 调用 rating 接口）；`openReviewDs` 清空标签/κ 结果。
- **测试**：`tests/dataset-review.test.js` 增至 25 项（新增模块测试：默认/自定义标签校验、评级值校验、撤回、list 回显、multiKappa 未加权 κ=0.2 与线性/二次加权更高、同人 400、不足两人 insufficient、scoped 未分派 403、改标签集清理旧评级；真实服务：labels/rating/kappa-multi 接口与未鉴权 401）；`tests/annotator-scope.test.js` 增至 14 项（标注员评级已分派成功/未分派 403，标签集与 κ 接口 403）。
- 剩余未做：多用户账号/2FA/SSO、按用户配额。

### P0 可观测性（补充 v1.10：GPU 时序可视化图表）
- **背景**：`job.gpuHistory` 自 P0-4 起已持续采集（每次对账采样 nvidia-smi，保留最近 300 个点），但任务详情只在「概览」展示最新一条采样，缺少时序图表。
- **前端**（`tools/model-training.html`）：`renderDetail` 的 tabs 新增 `['gpu', 'GPU 趋势']`（位于 Loss 曲线之后）；新增 `detailTab === 'gpu'` 分支渲染 `<div class="loss-chart" id="gpuChart-<id>"></div>` 与采样说明（点数、最新采样时间）；新增 `drawGpuChart(container, gpuHist)` 学术风格内联 SVG（760×320）：标题 GPU Utilization & Memory Timeline、副标题样本数/GPU 数，左轴 GPU 利用率 0–100%（5 档），右轴自适应显存 MiB 刻度，横轴为采样时间；每卡实线=利用率、虚线=显存占用；≤80 个采样点时绘制圆点并带 `<title>` hover（时间/util/mem）；右上角 legend；无数据或字段缺失时给出提示文案。
- **验证**：内联脚本 `node --check` 通过；`tests/experiment-report-ui.test.js` 17 passed（vm 执行 HTML 内联脚本不回归）；Edge CDP 冒烟（2 卡 × 20 点）：4 条 path、tabs 含「GPU 趋势」、详情分支成功渲染 SVG、默认视口与 375px 无横向溢出、`PAGE_ERRORS []`。
- 剩余未做：多用户账号/2FA/SSO、按用户配额。

### P1 数据治理（补充 v1.11：本地 embedding 模型）
- **背景**：embedding 语义去重此前只有 `cloud`（外部 API）与 `remote`（OpenAI 兼容服务）两种后端，离线或受限网络环境无法使用。
- **模块**（`routes/embedding-dedup.js`）：`normalizeConfig` 支持 `backend: 'local'`，默认 `pythonBin` 为 `MT_EMBED_PYTHON` 或平台 python/python3、`device: 'cpu'`、`pooling: 'auto'`、`script: tools/local-embed.py`、`timeoutMs: 300000`；`embedLocal` 通过 spawn Python 子进程（stdin JSON `{model,texts,batchSize,pooling,device}` → stdout JSON `{vectors,dim,...}`）取向量，校验条数与维度、输出上限 64MB、失败脱敏（`sk-`/`Bearer` 密钥）并 fail-open；`embedderFromParams` 透传 `embeddingPythonBin/embeddingDevice/embeddingPooling`；cloud/remote 行为不变。
- **Python 脚本**（`tools/local-embed.py`，无新依赖）：优先使用 `sentence_transformers`，未安装时回退 `transformers + torch` 手写池化（bge 系列默认 cls，其余 mean，L2 归一化，max_length 512）；缺依赖或模型加载失败写 stderr 并以非 0 退出。
- **路由**：`dataset-tools-router.js`、`dataset-synthesis.js`、`synth-templates.js` 的 embeddingBackend 白名单加入 `local`。
- **前端**（`tools/model-training.html`）：导入与合成弹窗的 Embedding 后端下拉新增「本地模型（Python · transformers）」，新增 Python 路径输入框（`impEmbedPython`/`synEmbedPython`），参数收集新增 `embeddingPythonBin`。
- **验证**：本机 `D:/llm-training/models/bge-small-zh-v1.5` + venv python 经 `/api/dataset-tools/analyze` 实测：3 条样本 → 512 维向量，阈值 0.6 去掉 1 条相似样本（余弦 0.6514），耗时约 10.9s（首次含模型加载约 50s）；`tests/embedding-dedup.test.js` 增至 12 项（local 参数透传、假 Python 脚本子进程向量化/去重/失败脱敏、缺 model 报错、真实服务 local 后端 fail-open）；本机全量 473 passed, 0 failed（31 套件）。
- 剩余未做：2FA/SSO、按用户配额。

### P1 协作与安全（补充 v1.12：多用户账号）

- **背景**：此前只有一个 `.env` 管理员账号（`MT_USERNAME/MT_PASSWORD`）和 API 令牌，没有可独立登录的用户账号；多人协作只能共用主口令。
- **模块**（`routes/users.js`，无新依赖）：
  - `data/model-training/users.json` 保存用户记录 `{name, role, annotator, salt, hash, createdAt, updatedAt}`；密码用 `crypto.scryptSync(password, 16 字节随机盐, 64)` 存为十六进制哈希，`authenticate` 用 `timingSafeEqual` 比较（用户不存在也跑一次 scrypt 降低时序差异）；`listUsers`/`publicRecord` 不返回 `salt/hash`。
  - `createUser(name, password, role, annotator)`：用户名 2–32 位 `[A-Za-z0-9_.-]`、大小写不敏感查重、密码 ≥ 8 位、角色 `admin/member/viewer`、上限 200 人；绑定标注员（≤40 字）不能配 `viewer`。
  - `updateUser(name, patch)`：改角色/改密码（重置盐）/改标注员（传空串清除）；`deleteUser(name)`；均即时落盘。
  - `signSession(secret, name)` / `verifySession(secret, raw)`：`mt_user` cookie = `base64url({u,exp}) + '.' + HMAC-SHA256(authToken, payload)`，有效期 180 天；每次请求重新查用户表，改角色/删用户**立即生效**（无需重新登录/重启）。
- **接入**（`server.js`）：`checkCredentials` 改为先比 `.env` 管理员再查用户表，返回 `{actor, role, annotator, envAdmin}`；登录成功时 `.env` 管理员写 `mt_token` cookie，普通用户写 `mt_user` cookie，响应 `{ok, username, role}`；新增 `POST /api/auth/logout` 同时清除两个 cookie；`isCookieAuth` 匹配 `mt_token`/`mt_user`；鉴权网关在固定令牌之后解析 `mt_user` 会话并设置 `req.authRole` / `req.annotatorScope`；角色约束沿用令牌规则（viewer 只读、member 禁改服务器/设置/令牌/用户、仅 admin 可访问 `/api/model-training/users*`），标注员账号自动进入既有标注员范围白名单。
- **路由**（`routes/model-training.js`）：`GET /api/model-training/users`、`POST /api/model-training/users`（创建）、`POST /api/model-training/users/update`、`POST /api/model-training/users/delete`；`GET /api/model-training/me` 返回 `{ok, role, actor, annotator, envAdmin}`。
- **前端**（`tools/model-training.html`）：body 增加 `role-admin/role-member/role-viewer` 类与 `.admin-only` 规则（非管理员隐藏用户/令牌/设置等入口）；顶栏新增 admin-only「用户」按钮与「退出」按钮；新增 `#usersModal`（新建：用户名/密码/角色/绑定标注员；编辑：点击列表行自动回填角色与标注员、密码留空不变、留空标注员即清除；列表与删除）；退出调用 `POST /api/auth/logout` 后跳转登录页。
- **测试**（`tests/users.test.js`，新增）：模块 4 项（创建校验/重名/密码强度/角色/标注员、authenticate、updateUser、签名会话篡改·过期·删除失效）+ 真实服务 10 项（创建与列表校验、`.env` 管理员 `mt_token`、普通用户 `mt_user`、member 角色边界、viewer 只读、改角色立即生效、绑定标注员账号进入隔离范围、删除用户后会话 401、logout 清 cookie 与跨站写 CSRF 拒绝、未鉴权 401）；本机全量 **487 passed, 0 failed（32 套件）**；Edge CDP 冒烟：弹窗打开/创建 uibob（member·alice）/回填编辑为 viewer 并清空标注员/删除、375px 无横向溢出、无 JS 错误。
- 剩余未做：2FA/SSO。

### P1 协作与安全（补充 v1.13：按用户配额）

- **背景**：多用户账号（v1.12）已支持独立登录与角色，但单个用户可无限创建训练任务、数据集、并发任务，缺少按用户资源上限；本轮补齐配额。
- **数据模型**（`routes/users.js`）：用户记录增加 `quota: { maxJobs, maxDatasets, maxRunning }`（`0 = 不限`，非法/负数归 0，上限 100000）；`cleanQuota` 归一化，`publicRecord`/`listUsers`/`getUser` 返回 `quota`（不泄漏哈希）；`createUser(name, password, role, annotator, quota)` 与 `updateUser(name, { quota })`（或直接 `maxJobs/maxDatasets/maxRunning`）写入；导出 `DEFAULT_QUOTA / getUser / cleanQuota`。
- **判定**（`routes/model-training.js`）：`quotaError(actor, kind)`——`kind='job'` 统计 `createdBy === actor` 的任务，`maxJobs > 0 && 总数 >= maxJobs` 返回 429「任务配额已用尽（n/max）」；`maxRunning > 0` 且运行中数量达到上限返回 429「并发任务配额已用尽」；`kind='dataset'` 统计 `createdBy === actor` 的数据集，`maxDatasets > 0 && 总数 >= maxDatasets` 返回 429「数据集配额已用尽」；`.env` 管理员与个人令牌（`token:<name>`）不在用户表、不受配额限制；`quotaError` 同时导出供回归测试直接调用。
- **创建点落 `createdBy` 并校验配额**：`submitTrainingJob`（4 个 job 对象：RLCD/kev/LF 成功/LF 失败留档；配额检查在 server/dataset 校验之后、GPU 并发锁之前）；`POST /jobs` 透传 `actorOf(req)`；`tickSweeps` 提交子任务与 `POST /sweeps` 透传 `sweep.createdBy`（`routes/sweep.js createSweep` 记录 `createdBy`）；`clone` 两个分支（kev/LF）校验配额并写 `createdBy`（`resume` 为原地续训，不新增）；`POST /datasets`、PII 脱敏副本、偏好导出、偏好合并、审核导出 5 个数据集创建点；`routes/dataset-tools-router.js` 导入/转换注册路径（`datasetQuotaError(actor)` 读 `datasets/*.meta.json` 统计 `createdBy`，并在 `registerDataset` 传入 `createdBy`）。
- **路由**（`routes/model-training.js`）：`POST /users` 与 `POST /users/update` 透传 `quota`；用户列表返回 `quota`。
- **前端**（`tools/model-training.html`）：用户弹窗新建与编辑各新增 3 个配额输入（任务上限/数据集上限/并发上限，`0=不限`），`readQuotaInputs('userNew'|'userEdit')` 收集；`renderUsers` 新增「配额（任务/数据集/并发）」列（全 0 显示「不限」）；`fillUserEdit` 回填配额。
- **测试**（`tests/users.test.js` 扩至 17 项）：模块新增 2 项（`cleanQuota` 归一化与 create/update 写入读取；`quotaError` 的 maxJobs/maxRunning 拦截与 unregistered actor 放行）；真实服务新增 1 项（`quotauser` 配额 maxDatasets=1 → 第 2 个数据集 429 → 管理员调高配额后恢复 → 清理）；本机全量 **490 passed, 0 failed（32 套件）**。
- 剩余未做：2FA/SSO、团队共享模板库。

### P1 协作与安全（补充 v1.15：团队共享模板库）

- **背景**：合成模板此前仅支持个人/全局自定义与文件导入导出，团队成员之间无法发现、复用他人的模板配方；本轮补齐团队共享模板库。
- **数据模型**（`routes/synth-templates.js`）：自定义模板新增 `owner`（创建者，取 `req.authActor`）、`shared`（是否发布到共享库）、`tags`（标签数组，`cleanTags` 归一化：去 `#`、去重、≤10 个、单个 ≤24 字）、`uses`（使用次数）；`importShared` 复制的模板带 `sourceId/sourceName/sourceOwner` 回溯来源；`stripTemplate`/`listTemplates` 补齐这些字段默认值。
- **权限**：修改/删除/回滚/发布共享仅创建者或管理员可执行（`saveTemplate(id, ..., {actor, role})`、`deleteTemplate`、`rollbackTemplate`、`setShared` 校验 `owner === actor || role === 'admin'`）；内置模板不可发布/修改/删除。`importTemplates` 保留原 owner，新建条目 owner 为导入者。
- **共享与复用**：`listShared({q, tag})` 返回内置模板 + 已共享自定义模板（按使用次数降序，支持关键词/标签过滤，不返回敏感字段）；`setShared(id, shared, opts)` 发布/取消共享；`importShared(id, opts)` 从共享库复制到调用者自己的模板库（同名自动加「（共享副本）」后缀），归属导入者、默认不共享；`recordUse(id)` 在合成成功（同步 synthesize / 异步 synth-tasks）时递增使用次数。
- **路由**（`routes/dataset-tools-router.js`）：`GET /api/dataset-tools/templates/shared?q=&tag=`、`POST /api/dataset-tools/templates/share {id, shared}`、`POST /api/dataset-tools/templates/import-shared {id, name?}`；原有 templates 增删改/回滚/导入路由透传 `req.authActor`/`req.authRole` 做归属校验；synthesize 成功后调用 `recordUse`。
- **前端**（`tools/model-training.html`）：合成弹窗模板行新增共享库搜索框 `#synSharedQ`、「发布共享/取消共享」按钮 `#synTplShareBtn`、「刷新共享库」按钮与共享列表 `#synSharedBox`（展示来源/作者/使用次数/标签，每项「套用」直接填参或「导入」复制到我的模板库）；`applyTemplateObject()` 复用套用逻辑；模板列表加载时同步加载共享库。
- **测试**（`tests/synth-templates.test.js` 扩至 13 项）：模块新增 1 项（共享发布/取消共享、标签过滤、搜索、使用计数、导入复制加后缀、非创建者与管理员权限、内置保护、共享库不含 apiKey/baseUrl）；真实服务新增 1 项（发布→共享查询/标签过滤→导入复制→取消共享→内置 400→清理）；本机全量 **492 passed, 0 failed（32 套件）**。
- 剩余未做：2FA/SSO。

### P1 协作与安全（补充 v1.16：两步验证 TOTP + 一次性备份码）
- **背景**：多用户账号（v1.12）只有密码登录；泄漏密码即可直接进入工作台。本轮为用户账号增加 TOTP 两步验证（Google Authenticator / Microsoft Authenticator 等），纯 Node 无新依赖。
- **模块**（`routes/twofactor.js`，纯 Node）：Base32 编解码、`generateSecret()`（20 字节随机 → 32 字符 Base32）、`hotp`/`totp`（HMAC-SHA1，6 位，30 秒步长，RFC 6238）、`verifyTotp`（±1 步窗口，`timingSafeEqual`）、`otpauthUri()`（`otpauth://totp/Model%20Builder:name?secret=...&issuer=...`）、`generateBackupCodes(8)`（8 个一次性 8 位十六进制码，仅存 SHA-256 哈希）、`matchBackup`。
- **用户记录**（`routes/users.js`）：记录新增 `twoFactorEnabled` / `totpSecret` / `totpPending` / `backupHashes` / `backupPending`；`publicRecord` 仅暴露 `twoFactor` 布尔；`twoFactorStatus` / `needsTwoFactor` / `beginTwoFactor`（生成挂起密钥与备份码）/ `enableTwoFactor`（验证码确认后才启用）/ `disableTwoFactor`（密码 + 验证码/备份码）/ `verifyTwoFactor`（TOTP 或一次性备份码，用后即焚）/ `signChallenge`（5 分钟短期令牌 `p:'2fa'`）/ `verifyChallenge`；`verifySession` 拒绝带 `p` 的挑战令牌。
- **登录流程**（`server.js`）：`POST /api/auth/login` 对已启用两步验证的用户返回 `{ok:true, need2fa:true, username, challenge}` 且**不下发会话 cookie**；新增 `POST /api/auth/login-2fa {challenge, code}`（挑战一次性、5 分钟有效、失败计入限流、校验通过后下发 `mt_user` cookie），审计记录 `auth.login_2fa` 与带「两步验证登录成功」的 `auth.login_ok`；标注员令牌白名单放行 `GET /api/model-training/2fa` 与 `POST /api/model-training/2fa/(setup|enable|disable)`。
- **路由**（`routes/model-training.js`）：`GET /api/model-training/2fa`（当前账号状态；`.env` 管理员/API 令牌返回 `supported:false` 与说明）、`POST /api/model-training/2fa/setup`、`POST /api/model-training/2fa/enable {code}`、`POST /api/model-training/2fa/disable {password, code}`；`GET /me` 新增 `twoFactor`。
- **前端**（`tools/login.html`）：支持 `need2fa` 分支（显示「两步验证码」输入框，提交走到 `/api/auth/login-2fa`，失败/过期处理与按钮文案切换）。
- **前端**（`tools/model-training.html`）：顶栏新增 `#btn2fa`「两步验证」按钮（仅用户账号显示，`/me.twoFactor !== null`）；新增 `#twofaModal`（开始设置 → 密钥/otpauth/备份码 → 6 位确认码启用；已启用 → 密码+验证码关闭）；JS：`openTwofaModal` / `loadTwofa` / `renderTwofa` / `startTwofaSetup` / `enableTwofa` / `disableTwofa` / `copyTwofaSecret`。
- **测试**（`tests/twofactor.test.js`，新增 9 项）：模块 5 项（Base32 往返 + RFC 6238 向量 94287082、±1 窗口与错误码、otpauth URI 与备份码、用户记录 setup→enable→verify→disable、挑战令牌与会话令牌互不冒用）；真实服务 4 项（/2fa 自助设置与启用、第一步 need2fa 无 cookie / 错误码 401 / 正确码发 mt_user cookie / 挑战一次性、备份码一次性与挑战令牌不能当 cookie、annotator 账号可访问 /2fa 与关闭后恢复普通登录）；本机全量 **501 passed, 0 failed（33 套件）**。
- 剩余未做：SSO（需外部 IdP 配置，暂缓）；其余 P2 项（标准基准执行等）见前文。

### P2 调度与规模（补充 v1.17：任务队列 / 优先级 / 超时 / 失败自动重试）
- **背景**：原实现同一服务器已有 running 任务时 `POST /jobs` 直接返回 409，用户只能手动等待或稍后重试；缺少排队、优先级、运行超时与失败自动重试。
- **队列参数**（`routes/model-training.js`）：`validateQueueOpts(p)` 校验 `priority`（-100~100 整数，越大越先启动）、`maxRuntimeMin`（0~10080 分钟，0=不限）、`maxRetries`（0~10 整数）；`parseQueueOpts(p)` 归一化默认 `{priority:0,maxRuntimeMin:0,maxRetries:0}`；非法参数返回 400。
- **排队与调度**：
  - `submitTrainingJob`：服务器忙时普通提交不再 409，而是落库 `status:'queued'` 任务（保留完整 config/evalConfig/createdBy/queuedAt）并返回 `{ok:true, job, queued:true}`；`__queued` / `__noQueue`（队列回放与 sweep 子任务）维持 409 语义。
  - `pickNextQueued(jobs, serverId)`：按 `priority` 降序、`queuedAt` 升序取队首；`drainJobQueue(serverId)` 在服务器空闲时用 `__queued:true,__queuedId` 回放提交，成功 running 即停，409 保持排队，其他失败标记 failed 继续下一条；`drainAllQueues()` 遍历所有服务器；模块级 15s 定时器兜底推进队列。
  - 触发点：`refreshJobStatus` 终态跃迁后、`GET /jobs`（刷新 + `tickSweeps` + `drainAllQueues`）、`stop`（含取消排队任务）、`delete`、任务终态后均触发调度。
  - `stripInternal(p)` 去除 `__` 前缀内部字段；`attachQueueMeta` 在 RLCD/kev/LF 各分支写入 `priority/maxRuntimeMin/maxRetries/retries/retryOf/startedAt` 并保留原 `createdAt/queuedAt`。
- **超时**：`refreshJobStatus` 对 running 任务检查 `Date.now() - (startedAt||createdAt) > maxRuntimeMin*60000`，超时执行 `buildKillTreeCommand`（本地再调 `killTreeWindows`）杀进程树，标记 `status:'failed'`、`timedOut:true`、`error:'运行超时（超过 N 分钟），已自动终止'`。
- **失败自动重试**：`queueRetryIfNeeded(job)` 仅处理 `status==='failed'` 且非 sweep 任务（`job.sweepId`/`config.sweepId` 跳过），`retries >= maxRetries` 返回 null；否则新建 queued 重试任务（新 id、`name` 追加「（重试 N）」、`retryOf = job.retryOf || job.id`、`retries+1`、继承 priority/maxRuntimeMin/maxRetries/evalConfig/createdBy、`config.outputDir` 更新为新任务目录）。删除任务时联动删除其 `retryOf === jobId && status==='queued'` 的重试子任务。
- **前端**（`tools/model-training.html`）：CSS 新增 `.job-status.queued`；状态筛选新增「排队中」；表单新增「分组 5：队列与容错（可选）」（优先级 `#cfgPriority`、运行超时 `#cfgMaxRuntime`、失败重试 `#cfgMaxRetries`）；`collectConfig` 收集三字段；`submitJob` 对 `queued:true` 提示「服务器忙，任务已加入队列（排队中）」；`statusText` 加 `queued:'排队中'`；任务卡片新增重试/优先级/超时徽标与排队中元信息，停止按钮覆盖 queued（文案「取消排队」）；详情概览新增队列优先级/运行超时/重试次数/重试自/入队时间。
- **测试**（`tests/job-queue.test.js`，新增 10 项）：模块 3 项（参数边界校验、归一化默认值、`queueRetryIfNeeded` 非失败/无 maxRetries/达上限/扫描任务返回 null）+ 真实服务 7 项（本地假 CLI 脚本：忙时提交 queued 不并发且高优先级先启动、排队任务可取消且不再调度、运行超时自动终止 failed+timedOut、失败自动重试入队并重试成功、创建服务器/数据集与参数非法 400）；`tests/external-snapshot.test.js` 停止按钮断言同步覆盖 queued。本机全量 **511 passed, 0 failed（34 套件）**。
- 剩余未做：多 GPU 分配；标准基准执行（lm-eval MMLU/C-Eval/GSM8K）；VLM/音频多模态与 QAT；前端组件化拆分/OpenAPI/CI/i18n；SSO。

### P2 评估与基准（补充 v1.18：标准基准执行 lm-evaluation-harness）
- **背景**：此前 lm-eval 只支持结果导入（`experiment-report` 的 `parseImport`），平台不能直接运行 MMLU / C-Eval / GSM8K 等标准基准。
- **模块**（`routes/benchmarks.js`，纯函数）：`BUILTIN`（mmlu/ceval/gsm8k 及惯用主指标）、`parseTasks`（数组或逗号/空白分隔，任务名仅允许字母数字 `_ . -`，去重、最多 10 个）、`normalizeOpts`（默认 `{tasks:['mmlu'],limit:200,batchSize:8,device:'auto',numFewshot:null,timeoutMin:0}`；limit 0=全量上限 50000、batch 1-128、device auto/cuda/cpu、fewshot 0-10、timeout 1-1440 分钟）、`primaryMetric`、`parseResultsJson`（解析 lm-eval `results` JSON：跳过 `alias`，拆分 `acc,none` 与 `acc_stderr,none`，输出 `{results:[{task,metrics,stderr,primary,nShot}],raw,configs}`）、`importText`（生成可喂给实验报告导入接口的 JSON）。
- **执行**（`routes/model-training.js`）：`benchmarkActive` Map；`saveBenchmarkEntry(jobId, entry)` 写回 `job.benchmarks`（最多 20 条，不覆盖其他字段）；`buildBenchmarkCommand(server, job, opts, outDir)` 生成 `cd <workdir> && mkdir -p <outDir> && <lfEnvPrefix><pythonBin> -m lm_eval --model hf --model_args pretrained=<modelName>,peft=saves/<jobId>,trust_remote_code=True --tasks <...> --batch_size N --output_path <outDir>/results.json [--limit N] [--num_fewshot N] [--device X]`（full/freeze 用 `pretrained=saves/<jobId>` 不带 peft；复用 `resolvePyBin`/`lfEnvPrefix`/`toBashPath`/`shq`/`wq`，支持 Windows 路径与 extraEnv）；`runBenchmarkTask` 经 `evalSh` 执行（默认超时 5-240 分钟按 limit 估算或 timeoutMin），读取 `results.json`（缺失时回退 `results*.json`），解析后写回；失败记录 `status:'failed'` 与 `error`。
- **路由**：`GET /api/model-training/jobs/:id/benchmarks`（返回 `{ok,benchmarks,builtin}`；对残留 `running` 且无活动任务的条目懒标记 `failed` + `'服务重启中断'`）；`POST /api/model-training/jobs/:id/benchmarks`（校验 opts、`canEvaluate(job)`、kev/rlcd 任务拒绝（提示使用 kev.benchmark）、server 缺失 400、同 job 已有运行中基准返回已有任务 + note、否则创建 entry `id=newId('bench')`、`outDir=evals/bench-<jobId>-<benchId>` 并后台执行）；`POST /api/model-training/jobs/:id/benchmarks/:bid/delete`（运行中 400）。
- **前端**（`tools/model-training.html`）：评估 tab 的 `renderEvalTab` 并行读取 `/evaluate` 与 `/benchmarks`，新增「标准基准（lm-eval：MMLU / C-Eval / GSM8K 等）」区块：`benchListHtml` 渲染历史基准（任务、状态徽标、limit/batch/device/fewshot/开始时间、逐任务主指标 ± stderr 与其余指标、few-shot 数、失败原因、运行中刷新按钮、完成项「导入实验报告」/「删除」）；工具栏 `#benchTasks-#benchLimit-#benchBatch-#benchDevice-#benchFew-#benchTimeout` 与「运行基准」；JS：`runBenchmark`（POST 后 `renderDetail` + `pollBenchmark` 3 秒轮询直至无 running）、`pollBenchmark`、`deleteBenchmark`、`importBenchToReport`（POST `/api/experiment-report/metrics/import` 导入 `rawResults/configs` 并 `loadReportData`）；外部快照任务仅展示历史基准列表（不显示运行工具栏）。
- **测试**（`tests/benchmarks.test.js`，新增 14 项）：模块 4 项（parseTasks、normalizeOpts、parseResultsJson、importText）+ buildBenchmarkCommand 2 项（LoRA/peft+extraEnv+limit/device/fewshot+Windows 路径；full 无 peft、auto 不传 --device、limit=0 不传 --limit）+ 真实服务 8 项（假训练 CLI + 假 python 脚本：训练完成→基准 succeeded 且指标/stderr/raw 写入 job.benchmarks；参数非法 400/任务不存在 404；运行中重复 POST 返回已有任务；结果文件缺失→failed 且报「未找到 lm-eval 结果文件」；删除 200 且 GET 不含；GET 懒清理 running→failed 服务重启中断；kev/rlcd 任务拒绝 400）。本机全量 **525 passed, 0 failed（35 套件）**。
- 剩余未做：多 GPU 分配（已见 v1.19）；VLM/音频多模态与 QAT；前端组件化拆分/OpenAPI/CI/i18n；SSO。

### P2 调度与规模（补充 v1.19：多 GPU 分配 / 按 GPU 集合并发）
- **背景**：此前同一服务器同一时间只允许一个训练任务（409 进入排队），多卡机器上单卡任务无法并行，GPU 资源利用率低。
- **GPU 分配**（`routes/model-training.js`）：任务配置新增可选 `gpuIds`（逗号分隔 GPU 编号，如 `0` 或 `0,1`）。新增 `normalizeGpuIds`（去重升序）、`validateGpuIds`（仅非负整数、0~15、最多 16 张，非法 400）、`gpuEnvPrefix`（生成 `CUDA_VISIBLE_DEVICES=0,1 `）、`gpuSetsConflict`（任一未指定=视为占用全部 GPU→冲突）、`jobGpuIds`、`gpuConflictJob(serverId, gpuIds, excludeJobId)`。
- **并发与调度**：`submitTrainingJob` 的并发锁改为按 GPU 集合判定——GPU 集合不相交的任务可并发运行，冲突则进入排队（`status:'queued'`）；`pickNextQueued` 在排队任务中按优先级选第一个与运行中任务不冲突的；`drainJobQueue` 启动一个可并发任务后继续尝试启动剩余 GPU 上的排队任务（409 的记入 `blocked` 保持排队）。`lfEnvPrefix(server, gpuIds)` 为 LLaMA-Factory 命令注入 `CUDA_VISIBLE_DEVICES`；RLCD/kev 启动命令同样注入 `gpuEnv`；续训/克隆（resume 排除自身）与评估/基准/对话/导出命令传递任务的 `gpuIds`。
- **竞态修复**：`refreshJobStatus` 跳过 `queued` 任务（排队任务尚未启动，无 pid/日志可对账），并在保存前重新读取最新任务——若对账期间状态已被其他请求改变（如排队任务刚被 drain 启动）则不覆盖，修复同一排队任务被重复启动的问题。
- **前端**（`tools/model-training.html`）：训练表单分组 5 新增「GPU 编号」输入框 `#cfgGpuIds`（留空 = 不限制，占用全部 GPU），提示同服务器 GPU 集合不相交可并发；`collectConfig` 收集 `gpuIds`；任务卡片与详情概览显示 GPU 编号；队列说明文案更新为按 GPU 集合调度。
- **测试**（`tests/multi-gpu.test.js`，新增 7 项）：模块 4 项（`validateGpuIds` 合法/非法、`normalizeGpuIds` 去重排序、`gpuSetsConflict` 不相交可并发/任一为空冲突、`pickNextQueued` 选不冲突且优先级最高）+ 真实服务 3 项（本地假 CLI 记录 `CUDA_VISIBLE_DEVICES` 与参数：GPU 0 与 GPU 1 两个任务并发运行，GPU 0 与未指定 GPU 的任务排队并随后依次启动且每个任务只启动一次、非法 gpuIds 400）。`tests/security-hardening.test.js` 的 `lfEnvPrefix` 提取适配新签名并新增 gpuIds 断言。本机全量 **532 passed, 0 failed（36 套件）**。
- 剩余未做：VLM/音频多模态与 QAT；前端组件化拆分/OpenAPI/CI/i18n；SSO。

### P2 工程化（补充 v1.20：OpenAPI 文档 + 离线 API 文档页 + CI + Dockerfile）
- **OpenAPI 规格**（`routes/openapi.js`，纯函数）：零依赖 OpenAPI 3.0.3 生成器。`add(tag, method, path, summary, extra)` 登记 100+ 端点；`buildSpec()` 生成 info/tags/paths（path 参数、`operationId` 唯一、security、统一 `Error` 响应引用）/components（`cookieAuth`、`bearerAuth`、`tokenHeader` 三种 securitySchemes 与 `Error` schema）；`handleOpenApiRequest(req,res)` 仅允许 GET/HEAD（否则 405）。导出 `{ buildSpec, handleOpenApiRequest, ROUTES_COUNT, TAG_DESC }`。
- **路由**（`server.js`）：`/api/openapi.json` 在鉴权网关之后分发到 `OPENAPI.handleOpenApiRequest`；未登录返回 401，主令牌/个人令牌/Cookie 会话均可访问。
- **API 文档页**（`tools/api-docs.html`）：离线单页，fetch 规格并按标签分组渲染，支持搜索、method 徽标、参数/请求体/响应展开；401 提示登录；与工作台共用设计令牌。工作台顶栏新增「API」入口链接（`/tools/api-docs.html`）。
- **CI**（`.github/workflows/ci.yml`）：push main / pull_request / workflow_dispatch；ubuntu-latest + Node 24，`npm ci --ignore-scripts` 后运行 `node tests/run-all.js`。
- **容器化**（`Dockerfile`、`.dockerignore`）：FROM node:24-bookworm-slim，`npm ci --omit=dev --ignore-scripts`，复制 server.js/routes/tools/training/config；HOST=0.0.0.0 PORT=3011；数据卷 `/app/data`；HEALTHCHECK 探测 `/`；`.dockerignore` 排除 .git/node_modules/data/.env 等。
- **测试**（`tests/openapi.test.js`，新增 12 项）：模块 6 项（规格结构/端点数量与 operationId 唯一/摘要标签响应齐全/路径参数与 $ref 可解析/核心端点收录/JSON 可序列化）+ 真实服务 6 项（未鉴权 401、主令牌 200 且与模块一致、POST 405、登录后文档页需登录、页面含 API 入口、文档页脚本可编译）。本机全量 **544 passed, 0 failed（37 套件）**。
- 剩余未做：VLM/音频多模态与 QAT；前端组件化拆分与 i18n；SSO。

### P2 工程化与协作（补充 v1.21：前端组件化拆分 + i18n + SSO）
- **前端组件化拆分**（`tools/model-training.html` → `tools/css/app.css` + `tools/js/*.js`）：1690 行内联样式拆为 `tools/css/app.css`（约 619 行，保留全部语义 token 与设计系统）；约 5500 行内联脚本按视图拆为 20 个原生模块：`core`（`api()`、`esc()`、`toast`、`openModal` 等基础工具）、`views`、`servers`、`datasets`、`synthesis`、`dataset-preview`、`training`、`jobs`、`job-detail`、`charts`、`models`、`serving`、`report`、`notify`、`governance`、`review`、`tokens`、`twofactor`、`a11y`、`boot`（各自带 `'use strict'`，全局函数约定保持不变，零构建零依赖）；HTML 仅保留结构、inline SVG sprite 与 `<script src="/tools/js/...">` 顺序引用。
- **测试基础设施**：新增 `tests/frontend-source.js`，`readFrontend(opts)` 读取 `tools/model-training.html` 并把外链脚本按顺序拼接为 `js` 字段（默认跳过 vendor/plotly 与 i18n 词典），供外部快照/UI 契约测试继续按“源码整体”断言；`tests/external-snapshot.test.js`、`tests/experiment-report-ui.test.js`、`tests/i18n.test.js` 改为通过它读取。
- **i18n**（`tools/i18n.js`，浏览器全局 `window.MBI18n` + Node `module.exports`）：无依赖中英词典，中文原文 → 英文翻译；`init()` 扫描文本节点与 `placeholder`/`title`/`aria-label` 等属性、`MutationObserver` 监听动态内容、切回中文时用 `node.__i18nOrig` 恢复原文；`setLang('zh'|'en')` 持久化到 `localStorage`；`t(zh, ...args)` 供脚本内取词；语言切换按钮位于顶栏（`#langToggle`），`boot.js` 负责初始化；测试 `tests/i18n.test.js` 7 项。
- **SSO / OIDC**（`routes/sso.js`，无第三方依赖）：`config(env)` 读取 `SSO_ENABLED`/`SSO_AUTHORIZE_URL`/`SSO_TOKEN_URL`/`SSO_USERINFO_URL`/`SSO_CLIENT_ID`/`SSO_CLIENT_SECRET`，可选 `SSO_REDIRECT_URI`/`SSO_SCOPES`/`SSO_BUTTON_LABEL`/`SSO_DEFAULT_ROLE`/`SSO_ALLOWED_DOMAINS`/`SSO_AUTO_CREATE`；`/api/auth/sso/login?next=` 生成 `state`（10 分钟 `STATE_TTL_MS`，最多 500 个）跳转 IdP；`/api/auth/sso/callback?code&state` 用 code 换 token、取 userinfo（`sub`/`email`/`name`），按 `SSO_DEFAULT_ROLE`、`SSO_ALLOWED_DOMAINS`、`SSO_AUTO_CREATE` 映射/创建用户，签发与账密登录相同的 `mt_user` HttpOnly 会话 cookie 并写审计；`/api/auth/sso/status` 返回是否启用与按钮文案，登录页据此显示「使用 SSO 登录」按钮；`server.js` 在鉴权网关前分发 `/api/auth/sso/*`、`GET /api/auth/sso/login` 写审计；`routes/users.js` 导出 `findUser` 等供 SSO 复用；测试 `tests/sso.test.js` 13 项。
- **测试**：`node tests/run-all.js` 全量 **564 passed, 0 failed（39 套件）**；涉及套件（外部快照 10、实验报告 UI 17、i18n 7、SSO 13、用户 17）均通过；HTML 内联脚本语法检查通过。
- 剩余未做：无（VLM/音频多模态与 QAT 见 v1.22）。

### P2 多模态与量化（补充 v1.22：VLM/音频/视频多模态 + QAT 量化感知训练）
- **多模态数据布局**（`routes/dataset-tools.js`）：新增布局 `multimodal_sharegpt`（`messages/conversations` + `images/videos/audios`），`sniffLayout` 识别媒体列并优先于普通 sharegpt/openai_messages；`normalize` 归一化角色并保留媒体数组；新增 `validateMultimodalSample`（必须有 `messages` 且含 user/assistant，内容非空，媒体列须为非空字符串数组），`convertTo('multimodal')` 校验转换结果；`qualityFunnel` 的长度/语言/结构/语义去重/质量评分全部基于 `messages` 文本与媒体指纹（`fpText` 拼接 `messagesText + 媒体路径`）；导出 `MEDIA_KEYS`、`hasMedia`、`messagesText`、`validateMultimodalSample`、`normRole`。
- **数据集注册**（`routes/model-training.js`、`routes/dataset-tools-router.js`）：`POST /datasets` 接受 `kind:'multimodal'`，逐条校验 `DT.validateMultimodalSample`（非法返回 400「第 N 条多模态样本非法：原因」），默认 `formatting='sharegpt'`；`datasetInfoEntry` 对多模态输出 `formatting: 'sharegpt'` 与 `columns:{messages,images,videos,audios}`（LLaMA-Factory 的 `tags` 映射 role/content）。
- **训练参数透传**：`buildYaml` 新增 `media_dir`、`image_max_pixels`、`video_max_pixels`、`audio_sampling_rate`、`use_audio_in_video`、`freeze_vision_tower`、`freeze_multi_modal_projector`；`submitTrainingJob` 校验多模态数据集（sft/pretrain 也允许 multimodal）、`mediaDir` 禁止 `..`、像素/采样率范围；QLoRA 的 `quantization_method` 默认改为合法枚举值 `bnb`（原 `bitsandbytes` 不在 LLaMA-Factory 0.9.5 枚举内），支持 `quantization_type`（nf4/fp4）与多种 method 透传。
- **QAT 量化感知训练**（`training/qat_train.py` + `routes/model-training.js` + 前端）：
  - `training/qat_train.py`：纯 PyTorch + PEFT 的假量化训练脚本（不依赖 LLaMA-Factory 0.9.5 没有的 QAT 能力）：`FakeQuantSTE`（8-bit 按输出通道对称、4-bit 按输入通道分组对称，STE 梯度恒等）、`QatLinear`（继承 `nn.Linear` 便于 LoRA 包装）、`quantize_named_linears` 递归替换除 lm_head 外所有线性层、`resolve_lora_targets`（`all` 收集叶子 Linear 名）、`load_samples` 支持 json/jsonl 与 messages/conversations/alpaca/text，`apply_chat_template(add_generation_prompt=True)` 构造 prompt、response 部分计算 loss（prompt 置 -100）、bf16 优先 + 梯度累积 + 余弦退火 + 梯度裁剪；按 `loggingSteps` 打印 LLaMA-Factory 风格的 `{'loss':..., 'epoch':...}` 与 `NN%| n/N`、保存 `checkpoint-<step>` 与最终 `adapter_model.safetensors`/`qat_meta.json`，输出 `QAT_DONE {...}`。
  - 后端：`buildQatTrainCommand(server, jobId, cfg, ds, qatRel)` 拼装训练参数（bits 4/8、group-size、epochs/batch/lr/lora 等，可选 max-steps/warmup-steps）；`submitTrainingJob` 新增 `trainMethod:'qat'` 分支（校验基座模型、数据集须为 sft/pretrain、qatBits 4/8、qatGroupSize ∈[8,1024] 等 → 400「QAT 配置校验失败」；上传 `qat/<jobId>.py` 与数据文件；Linux nohup / Windows `windowsDetachedStart` 启动；任务记录 `trainMode:'qat'`、yaml 含 QAT 命令）；QAT 任务完成后可走模型导出（`jobs.js` 导出按钮条件放宽为 `trainMode` 非 kev/rlcd）。
  - 前端：训练方法卡新增「QAT 量化感知」（`#methodQat`/`#qatParams`：`#cfgQatBits` 8/4 bit、`#cfgQatGroupSize` 默认 64），仅 sft/pretrain 数据集显示；`syncQatMethodCard` 自动显隐；`collectConfig` 提交 `trainMethod:'qat'`、`qatBits`、`qatGroupSize`；多模态数据集选中时显示 `#groupMultimodal`（媒体目录、图片/视频最大像素、音频采样率、音视频同用、冻结视觉塔/投影层）；QLoRA 方法卡显示量化方法/量化类型字段；`dataset-preview` 支持 multimodal 列预览；数据集类型标签新增「多模态」样式。
- **本地实测**：本机 `D:\llm-training\venv`（PyTorch 2.9.1+cu128 / transformers 5.17 / peft 0.18）对 `Qwen3-0.6B` + 银行 QA 数据集跑 `qat_train.py --bits 8 --max-steps 2 --device cuda` 成功：替换 196 个假量化线性层、LoRA 可训练参数 5,046,272、loss 3.2604→3.2716、输出 `adapter_model.safetensors` + `qat_meta.json`；STE 梯度数学验证通过（int4/int8 均为恒等）。
- **测试**（`tests/multimodal.test.js` 17 项 + `tests/qat.test.js` 9 项）：多模态模块 12 项（嗅探/归一化/校验/转换/质检漏斗 5 阶段/合并策略/评分）+ 真实服务 4 项（数据集注册合法/非法 400、`/config/preview` 多模态参数与 QLoRA 量化参数）+ QAT 模块 2 项（命令参数拼装）+ 真实服务 7 项（校验 400×3、提交 QAT 任务 trainMode/yaml/脚本上传、假 python 运行完成、清理）；同步更新 `tests/external-snapshot.test.js` 导出按钮断言。本机全量 **590 passed, 0 failed（41 套件）**。

### P2 训练生态（补充 v1.23：Unsloth / Axolotl 训练引擎适配器 SPI + 未匹配 API 路径 404）
- **引擎适配器 SPI**（`routes/engine-adapters.js`，纯函数、无第三方依赖）：统一接口 `{ id, label, kind, description, capabilities, validate(cfg, ds), buildFiles(ctx), buildCommand(ctx), detectModule }`；内置 `llamafactory`（默认，内置行为不变）与两个外部引擎 `unsloth`（仅 sft 文本、lora/qlora）、`axolotl`（sft/dpo/kto/orpo、lora/qlora/preference 数据集）。
  - **Unsloth**：`buildUnslothScript()` 生成自包含 Python 训练脚本（FastLanguageModel + SFTTrainer，兼容新旧 trl；messages/conversations 走 apply_chat_template，alpaca/text 兜底；qlora 时 `--load-4bit`）；`buildUnslothCommand(ctx)` 输出 `python jobs/<jobId>.unsloth.py --model ... --dataset data/<file> --output saves/<jobId> ...`。
  - **Axolotl**：`buildAxolotlYaml(cfg, ds, jobId)` 生成 YAML（base_model/adapter lora|qlora/load_in_4bit/datasets[type: alpaca|sharegpt|chat_template, rl: dpo|kto|orpo]/output_dir saves/<jobId>/...）；`buildAxolotlCommand` 输出 `python -m axolotl.cli.train jobs/<jobId>.axolotl.yml`。
  - **探测**：`buildDetectCommand(engineId, pyBin, shqFn)` 输出 `python -c 'import <module>...'` 并打印 `__ENGINE_OK__` / 失败回退 `__NO_ENGINE__`。
- **后端接线**（`routes/model-training.js`）：`submitTrainingJob` 识别 `engine`（空→llamafactory，未知→400），RLCD/QAT/decision 任务仅内置引擎；外部引擎走 `validateEngineConfig` → 上传脚本/YAML 与数据集 → `buildEngineCommand` 启动（Linux nohup / Windows windowsDetachedStart 同内置分支）→ 任务记录 `trainMode:'engine'`、`engine`，产物写 `saves/<jobId>`（adapter_model.safetensors，刷新/导出/对话逻辑无需改动）。新增 `GET /api/model-training/engines`（3 引擎 + 默认）与 `GET /api/model-training/engines/detect?engine=&serverId=`（400 校验/探测结果 `{available, output}`）。
- **前端**：训练表单新增 `#cfgEngine` 引擎选择（llamafactory/unsloth/axolotl）与 `#cfgEngineHint` 提示；`collectConfig` 提交 `engine`；`submitJob` 按引擎做阶段/数据集校验；`onEngineChange()` 更新提示。
- **修复**：`server.js` 的路由 `guard()` 增加 `return false` 兜底返回 404 JSON（此前未匹配的 `/api/model-training/*` 等路径会挂起请求直到客户端超时）；`tests/external-snapshot.test.js` 的 `refreshModel` 源码断言放宽为 `const|let`。
- **测试**（`tests/engine-adapters.test.js`，13 项）：模块 5 项（引擎列表/校验/Unsloth 脚本可编译与命令/Axolotl YAML 分支/探测命令）+ 真实服务 8 项（引擎列表、创建服务器与数据集、探测可用/不可用/400、提交 Unsloth 任务完成、提交 Axolotl 任务完成、非法引擎/阶段 400、未匹配路径 404、前端静态接线）。
