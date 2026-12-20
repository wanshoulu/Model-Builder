# Model-Builder 前端统一设计规范（v2「Ink & Indigo Console」）

适用范围：`tools/model-training.html`（主工作台）与 `tools/login.html`（登录页）。
两者共用同一套设计令牌与组件语言，新增界面或改动现有界面时以此文档为准。

## 1. 设计原则

1. **工具型界面，克制优先**：整体为「深色导航侧栏 + 浅色工作区」：深色侧栏（`--side-bg` `#0c1222`，宽 228px）承载品牌、视图导航与环境脚注；工作区为中浅灰底（`--bg` `#f4f5f7`）+ 白色卡片（`--card`），只用一种主强调色（靛蓝 `--blue` `#4f46e5`）。状态语义色仅用于状态本身（成功绿 / 警告琥珀 / 错误红 / 合成紫）。
2. **一个组件只有一种写法**：样式集中在 `<style>` 中的类，不新增内联颜色/渐变；需要状态色时用语义类（`.note-err`、`.tag-green`、`.btn-danger` 等）。
3. **图标统一**：全部使用内联 SVG sprite（`<svg class="ic"><use href="#i-xxx"/></svg>`），禁止 emoji 充当图标、禁止引入外部图标库/字体（离线可用）。
4. **可键盘操作、可读屏**：所有可点击元素必须是原生 `button`/`a` 或有 `role`+`tabindex`+键处理；弹窗带 `role="dialog" aria-modal="true"` 与标题 id；Esc 关闭、Tab 循环、关闭后焦点归位。
5. **信息层级靠留白、边框与字号**，不靠彩色渐变或粗重阴影。

## 2. 设计令牌（`:root` 变量）

| 类别 | 变量 | 值 | 用途 |
|---|---|---|---|
| 背景 | `--bg` | `#f4f5f7` | 工作区底色 |
| | `--card` | `#ffffff` | 卡片/弹窗/输入框底 |
| | `--soft` | `#f6f7f9` | 次级底（表头、分组头、灰底块） |
| | `--hover` | `#f8fafc` | 悬浮行 |
| 侧栏 | `--side-bg` / `--side-line` / `--side-hover` / `--side-active` / `--side-w` | `#0c1222` / `rgba(148,163,184,.14)` / `rgba(148,163,184,.08)` / `rgba(99,102,241,.16)` / `228px` | 深色导航侧栏 |
| 边框 | `--border` | `#e4e7ec` | 常规边框 |
| | `--border2` | `#cfd5df` | 输入框/按钮描边、虚线框 |
| 文字 | `--ink` | `#0f172a` | 主文字（`#e2e8f0` 用于深色侧栏） |
| | `--text2` | `#475467` | 次级文字 |
| | `--text3` | `#667085` | 提示、元信息 |
| 主色 | `--blue` / `--blue2` | `#4f46e5` / `#4338ca` | 主按钮、链接、选中态（靛蓝） |
| | `--blue-soft` / `--blue-line` | `#eef2ff` / `#c7d2fe` | 选中背景 / 描边 |
| 语义 | `--green` `--green-soft` `--green-line` | `#047857` `#ecfdf5` `#a7f3d0` | 成功、完成、已通过 |
| | `--amber` `--amber-soft` `--amber-line` `--amber-ink` | `#b45309` `#fffbeb` `#fde68a` `#92400e` | 警告、提示 |
| | `--red` `--red-soft` `--red-line` `--red-ink` | `#dc2626` `#fef2f2` `#fecaca` `#991b1b` | 错误、危险操作 |
| | `--violet` `--violet-soft` `--violet-ink` | `#6d28d9` `#f5f3ff` `#4c1d95` | 合成/偏好等非告警分类标签 |
| 圆角 | `--radius-sm` / `--radius` / `--radius-md` / `--radius-lg` | `6 / 8 / 10 / 12px` | 小标签 / 控件 / 卡片 / 弹窗 |
| 阴影 | `--shadow-sm` `--shadow-md` `--shadow-lg` | — | 轻浮层 / 卡片 / 弹窗（主按钮带淡靛蓝投影） |
| 焦点 | `--focus-ring` | `0 0 0 3px rgba(79,70,229,.22)` | `:focus-visible` 统一焦点环 |
| 字体 | `--font-ui` | PingFang SC / Microsoft YaHei / Segoe UI | 界面文字 |
| | `--mono` | Consolas / Menlo / monospace | 代码、JSON、YAML |
| 尺寸 | `--control-h` | `34px` | 按钮/输入框统一高度（弹窗与表单内一致） |

> 规则：新增颜色先加令牌，不在规则里写裸 `#xxxxxx`；图表画布的少量固定色（loss 曲线等）除外。

## 3. 排版与间距

- 页面主标题用 `.page-head` 内 `.page-title` 21px / 700（旧版 15px 已废弃）；卡片标题 13.5–14px / 700；正文 13px；辅助与表格 11.5–12.5px。**最小字号 11px**，不再使用 10px / 10.5px。
- 间距使用 4 的倍数：4 / 8 / 12 / 16 / 20 / 24。卡片（`.panel`）内边距 20px 22px，弹窗 20px，页面主体 `.wrap` 最大宽 1280px、左右 32px（≤640px 时 16px）。
- 行高正文 1.5，提示 1.5–1.7。
- 数字/指标用 `font-variant-numeric: tabular-nums`，避免跳动。
- 指标条（`.stat-strip` + `.stat-cell`）：label 在上、数字在下（`.stat-num` 22px / 700），分段呈现，不用独立彩色卡片（旧版 `.stat-card` / `.hero` 已移除）。
- 顶栏（`.topbar`）52px 高，显示面包屑 `工作台 / #topViewTitle` 与环境徽标（`.env-chip`）；视图标题由 `switchView` 同步写入 `#topViewTitle` 与 `document.title`。

## 4. 组件规范与类名

### 4.1 按钮 `.btn`
- 变体：`.btn-primary`（主操作，每屏一主）、`.btn-ghost`（次操作/描边）、`.btn-danger`（删除/停止）。
- 尺寸：默认 34px（`--control-h`）；`.btn-sm` 28px。图标写在文字前：`<svg class="ic ic-sm">…</svg>文字`，按钮内 `display:inline-flex; gap:6px`。主按钮 `.btn-primary` 带靛蓝投影，悬浮加深为 `--blue2`。
- 禁用：`disabled` 置灰且不响应；异步操作可设 `aria-busy="true"`（内置 spinner）并改文案为「提交中…」。
- 纯图标按钮必须带 `aria-label` 与 `title`。

### 4.2 表单 `.field`
- 结构：`<div class="field"><label for="x">标签</label><input id="x"><div class="hint">说明</div></div>`；必填用 `<span class="req">*</span>`。内联脚本的 `labelizeFields()` 会在启动时为 `.field` 内未关联的 `<label>` 自动补 `for`（单控件）或 `aria-label`（多控件按 `title`/序号区分）。
- 输入框高度 34px、圆角 8px、边框 `--border2`，聚焦显示 `--focus-ring`；错误用 `.hint` 文案 + `aria-invalid="true"`。
- `.hint` 可独立使用（弹窗说明、区块副标题），字号 11.5px 颜色 `--text3`。
- 分组标题用 `.cfg-group` / `.cfg-group-head`（可折叠，`aria-expanded`，支持 Enter/Space）；分组编号用 `.cfg-group-num`。

### 4.3 标签与徽章
- `.tag` 中性标签（6px 圆角、11px）；语义变体 `.tag-blue` `.tag-green` `.tag-violet` `.tag-neutral`。
- `.kind-tag` 用于数据集类型（`.sft` `.preference` `.pretrain` `.decision`）。
- `.job-status` 用于任务状态（`.running` `.completed` `.failed` `.stopped` `.pending`），文本即状态名，不加 emoji。
- `.badge` 用于方法卡内的小徽章。

### 4.4 提示块 `.note`
| 类 | 语义 |
|---|---|
| `.note` | 默认灰底说明 |
| `.note-info` | 蓝色左边框：进行中/信息 |
| `.note-ok` | 绿色描边底：成功结果 |
| `.note-warn` | 琥珀描边底：警告（仍可继续） |
| `.note-alert` | 琥珀左边框：口径提示等轻告警 |
| `.note-err` | 红色描边底：失败/错误 |
| `.note-danger` | 红色左边框：数据泄漏等严重提示 |

错误文案不带 emoji，颜色与语义类表达严重性。

### 4.5 弹窗 `.modal-mask` / `.modal`
- 结构：`<div class="modal-mask" id="xModal" role="dialog" aria-modal="true" aria-labelledby="xTitle"><div class="modal"><div class="modal-title" id="xTitle">标题<button class="modal-close" aria-label="关闭"><svg class="ic"><use href="#i-x"/></svg></button></div>…</div></div>`。
- 打开/关闭统一走 `openModal(id)` / `closeModal(id)`（自动记录并恢复焦点、自动聚焦第一个可操作控件）。
- Esc 关闭最上层弹窗，Tab 在弹窗内循环；`aria-label` 或 `aria-labelledby` 必填。
- 底部操作区 `.actions`：右侧主按钮 + 取消；`.actions .right` 靠右。

### 4.6 空状态 `.empty`
结构：`<div class="empty">` + 图标 `ic('inbox','e-icon')` + 说明文字（可含 `<br>`）。禁止用 emoji 作空状态图标。

### 4.7 表格
- 列表类用 `.dsp-table`（粘性表头、行悬浮 `--hover`）；数字列右对齐；长文本换行不撑破。
- 数据集编辑表格 `.sample-table`，JSON 编辑器用 `--mono` 12px。
- 模型视图（`#view-models`）用 `.model-item` 卡片（复用 `.s-icon`/`.s-main`/`.s-title`/`.s-meta`/`.s-ops` 语义），状态用 `.s-status`（`ok`/`warn`/`bad`/`unknown`），血缘参数与推理服务端点用 `.model-prov`，失败原因用 `.note.note-err`；导出/服务日志弹窗内用 `<pre class="log-box">`，文件清单弹窗内用 `.dsp-table`。
- 模型视图包含两个面板：「模型登记」（`#modelList`）与「推理服务」（`#svcList`，与模型卡片同一 `.model-item` 骨架）。推理服务卡片展示引擎、服务器、端口、端点地址（`.model-prov` 内 `端点 http://host:port/v1`）、状态与错误；运行中的操作为「对话（主）/停止/日志/复制端点/删除」，启动中为「刷新状态/停止/日志/复制端点/删除」，停止或失败为「启动（主）/日志/复制端点/删除」。新建服务弹窗 `#svcModal` 按引擎切换字段组（vLLM / llama.cpp / 外部端点），对话弹窗 `#svcChatModal` 与日志弹窗 `#svcLogModal` 复用 `.chat-box` / `.log-box`。

### 4.8 提示条 Toast
`toast(msg, 'ok'|'err')` 生成 `.toast-item`，`#toast` 容器 `role="status" aria-live="polite"`；失败文案可直接传中文短句，不加符号。

### 4.9 视图导航（左侧栏）
`.view-tab` 带 `role="tab"`、`aria-selected`、`aria-controls`、roving `tabindex`；容器 `role="tablist"`；支持左右方向键切换；对应面板 `role="tabpanel"`。
左侧栏顶部为品牌块 `.side-brand`（方形渐变标记 + 「模型训练工作台 / Model Builder Console」），视图导航为纵向列表（激活项左侧竖条 + `.side-active` 底），底部 `.side-foot` 显示引擎与返回 AI Harbor 链接。≤900px 时侧栏折叠为横向顶栏，`.view-nav` 横向滚动。

### 4.10 工作台布局骨架
```
div.shell
├─ aside.sidebar（.side-brand / .side-label / .view-nav / .side-foot）
└─ div.main
   ├─ header.topbar（面包屑 + .env-chip）
   └─ div.wrap（.page-head → 各视图内容）
```
- 各视图首行统一用 `.page-head`（`.page-title` + `.page-sub` + `.page-actions`）。
- 响应式断点：1240px（指标条收窄）、1120px、900px（侧栏转横向顶栏）、640px（手机）。

## 5. 图标系统

- 定义：页面 `<body>` 顶部的隐藏 `<svg class="ic-sprite"><defs><symbol id="i-xxx" viewBox="0 0 24 24">…</symbol></defs></svg>`。
- 使用：`<svg class="ic"><use href="#i-xxx"/></svg>`；尺寸 `.ic` 14px、`.ic-sm` 12px（随按钮/文字）。图标不设置 `stroke` 属性，由 CSS `stroke: currentColor` 继承文字色。
- JS 中通过 `ic('name'[, extraClass])` 生成同样标记（定义在脚本顶部、`esc()` 之前）。
- 已定义图标：`search, plus, refresh, laptop, server, import, download, sparkles, folder, file, check, x, alert, cloud, terminal, plug, play, message, package, cpu, settings, clock, repeat, trend, ruler, save, chart, history, flask, edit, copy, inbox, arrow-right, external, stop, trash`。
- 新增图标：在 sprite 中按 `i-名称` 追加 `<symbol>`，使用 24×24 线性图标、圆角端点（`stroke-linecap="round" stroke-linejoin="round"`），并同步更新本清单。

## 6. 交互与可访问性清单

- [ ] 可点击元素是 `button`/`a`，或带 `role` + `tabindex="0"` + Enter/Space 处理。
- [ ] 所有弹窗：`role="dialog" aria-modal="true"` + 标题关联 + Esc 关闭 + 焦点循环 + 焦点归还。
- [ ] 图标按钮有 `aria-label`；装饰性 SVG 有 `aria-hidden="true"`。
- [ ] 表单控件有可关联的 `label`（或 `aria-label`）；搜索框 `type="search"`。
- [ ] 动态反馈区域（toast、表单消息）为 `role="status"` 或 `role="alert"`。
- [ ] 交互控件有可见 `:focus-visible` 焦点环；不只用颜色区分状态（同时有文本）。
- [ ] 375px 宽度下无横向溢出；`prefers-reduced-motion` 下关闭动画。

## 7. 代码约定（model-training.html 内联脚本）

- 全局小工具：`$`、`esc`、`ic`、`toast`、`openModal`、`closeModal`、`api`。
- 拼接 HTML 时必须对动态值用 `esc()`；不要拼接裸 `#hex` 颜色，改用语义类或 `var(--token)`。
- 动态按钮文案更新（`textContent`）时只写纯文本（图标在静态 HTML 中或通过重建 `innerHTML` 添加）。
- 内联 `style` 仅用于布局微调（间距、宽度）或动态数值（进度条宽度），不用于颜色主题。

## 8. 登录页（tools/login.html）

- 同一套令牌（`:root` 复制值保持一致，改令牌时两处同步）。
- ≥860px 为左右分栏：左侧深色品牌面板（点阵底纹 + 径向渐变光晕、方形渐变品牌标记、大标题「把模型训练，变成一条可观测的流水线。」、三条带线性 SVG 图标的能力点、底部产品脚注）；右侧为浅灰底上的白色登录卡（最大 380px，`--shadow-md`）；≤860px 隐藏左侧文案，仅保留品牌行，卡片去阴影。
- 表单字段均带 `label for`；错误提示使用 `.msg.err` 红底描边并 `role="status" aria-live="polite"`；按钮内置 `.spinner`，`aria-busy` 控制显隐。
- 提交按钮带 spinner（`aria-busy`），失败后恢复焦点到密码框。
- `?next=` 仅允许站内绝对路径 `/...`。

## 9. 改动后验证

1. `node --check` 抽出内联脚本做语法检查。
2. `npm test`（项目测试套件全量通过）。
3. 用 Edge headless（CDP，`http://127.0.0.1:<port>/json/new`）在 1440px 与 375px 下检查：无横向溢出；无 <11px 的文字；所有可见输入/选择框有标签；可点击控件高度 ≥24px；无 emoji 图标。登录页 1440/375 与主工作台均应通过。
4. 截图人工目视检查布局（`msedge --headless=new --screenshot=... --window-size=...`）。
