/* 界面国际化（中/英）：无依赖，浏览器全局 window.MBI18n，Node 环境可 require。
 * 用法：<script src="/tools/i18n.js"></script>，页面加载后由主脚本调用 MBI18n.init()；
 * 顶栏语言切换调用 MBI18n.setLang('en'|'zh')；文本节点通过「中文原文 → 英文」词典自动替换，
 * 动态渲染由 MutationObserver 兜底；切回中文时恢复原文（node.__i18nOrig）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MBI18n = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var STORAGE_KEY = 'mb_lang';
  var EN = {
    '工作台': 'Workspace',
    '任务首页': 'Task Home',
    '训练服务器': 'Training Servers',
    '数据集': 'Datasets',
    '模型': 'Models',
    '实验报告': 'Experiment Reports',
    '模型训练工作台': 'Model Builder Console',
    '工作台导航': 'Workspace navigation',
    '工作台视图': 'Workspace views',
    '返回 AI Harbor': 'Back to AI Harbor',
    '任务': 'Tasks',
    '训练任务': 'Training Tasks',
    '新建训练任务': 'New Training Task',
    '编排微调任务、监控训练进度与日志 · 引擎 LLaMA-Factory': 'Orchestrate fine-tuning jobs, monitor progress and logs · Engine LLaMA-Factory',
    '全部任务': 'All Tasks',
    '训练中': 'Running',
    '已完成': 'Completed',
    '失败': 'Failed',
    '排队中': 'Queued',
    '已停止': 'Stopped',
    '已暂停': 'Paused',
    '当前训练服务器': 'Current Server',
    '搜索任务名 / 模型 / 服务器…': 'Search task / model / server…',
    '全部状态': 'All Statuses',
    '搜索任务': 'Search tasks',
    '按状态筛选任务': 'Filter tasks by status',
    '刷新': 'Refresh',
    '停止': 'Stop',
    '删除': 'Delete',
    '详情': 'Details',
    '日志': 'Logs',
    '评估': 'Evaluation',
    '配置': 'Config',
    '已完成任务': 'Completed Tasks',
    '新建训练': 'New Training',
    '服务器': 'Server',
    '新增服务器': 'Add Server',
    '保存': 'Save',
    '取消': 'Cancel',
    '关闭': 'Close',
    '确认': 'Confirm',
    '导入': 'Import',
    '导出': 'Export',
    '查看': 'View',
    '预览': 'Preview',
    '下载': 'Download',
    '上传': 'Upload',
    '复制': 'Copy',
    '编辑': 'Edit',
    '重命名': 'Rename',
    '克隆': 'Clone',
    '续训': 'Resume',
    '训练': 'Train',
    '开始训练': 'Start Training',
    '提交': 'Submit',
    '通知': 'Notifications',
    '审计': 'Audit',
    '令牌': 'Tokens',
    '用户': 'Users',
    '两步验证': 'Two-Factor Auth',
    '退出': 'Logout',
    '退出登录': 'Sign out',
    'API': 'API',
    'API 文档（OpenAPI 规格）': 'API Docs (OpenAPI)',
    '通知设置（Webhook 推送）': 'Notification settings (Webhooks)',
    '操作审计日志': 'Audit log',
    '个人 API 令牌': 'Personal API tokens',
    '多用户账号管理': 'User management',
    '两步验证（TOTP 动态验证码）': 'Two-factor auth (TOTP)',
    '远端 GPU 执行': 'Remote GPU Execution',
    '语言': 'Language',
    '中文': '中文',
    '英文': 'English',
    '生成中…': 'Generating…',
    '加载中…': 'Loading…',
    '保存中…': 'Saving…',
    '提交中…': 'Submitting…',
    '暂无数据': 'No data',
    '暂无任务': 'No tasks yet',
    '暂无模型': 'No models yet',
    '暂无服务': 'No services yet',
    '状态': 'Status',
    '名称': 'Name',
    '操作': 'Actions',
    '创建时间': 'Created',
    '更新时间': 'Updated',
    '模型名称': 'Model',
    '数据集名称': 'Dataset',
    '训练进度': 'Progress',
    '损失曲线': 'Loss Curve',
    '基础信息': 'Overview',
    '概览': 'Overview',
    '配置 YAML': 'YAML Config',
    '模型文件': 'Model Files',
    '评估指标': 'Metrics',
    '对话测试': 'Test Chat',
    '模型导出': 'Export Model',
    '导出模型': 'Export Model',
    '开始评估': 'Run Evaluation',
    '重新评估': 'Re-evaluate',
    '推理服务': 'Inference Services',
    '超参扫描': 'Sweeps',
    '数据质检': 'Quality Check',
    '数据合成': 'Data Synthesis',
    '上传数据集': 'Upload Dataset',
    '数据集预览': 'Dataset Preview',
    '人工审核': 'Human Review',
    '版本': 'Versions',
    '版本快照': 'Snapshots',
    'PII 脱敏': 'PII Redaction',
    '偏好标注': 'Preference Labels',
    '跨数据集去重': 'Cross-dataset Dedup',
    '开始质检': 'Run Quality Check',
    '开始合成': 'Start Synthesis',
    '全部通过': 'All passed',
    '通过': 'Approve',
    '拒绝': 'Reject',
    '撤回': 'Withdraw',
    '待审核': 'Pending',
    '已通过': 'Approved',
    '已拒绝': 'Rejected',
    '运行中': 'Running',
    '启动': 'Start',
    '重启': 'Restart',
    '停止服务': 'Stop Service',
    '编辑服务器': 'Edit Server',
    '删除服务器': 'Delete Server',
    '本机（Windows）': 'Local (Windows)',
    '远程 Linux（SSH）': 'Remote Linux (SSH)',
    '远程 Windows（SSH）': 'Remote Windows (SSH)',
    '请选择': 'Please select',
    '请输入': 'Please enter',
    '确定': 'OK',
    '是': 'Yes',
    '否': 'No',
    '登录工作台': 'Sign in',
    '使用管理员账号进入模型训练控制台': 'Enter the training console with your account',
    '用户名': 'Username',
    '密码': 'Password',
    '请输入用户名': 'Enter username',
    '请输入密码': 'Enter password',
    '登录': 'Sign in',
    '两步验证码': 'Two-factor code',
    '6 位动态验证码，或一次性备份码': '6-digit code or one-time backup code',
    '验证中…': 'Verifying…',
    '登录成功，正在跳转…': 'Signed in, redirecting…',
    '请输入用户名和密码': 'Please enter username and password'
  };
  var lang = 'zh';

  function getLang() {
    try {
      if (typeof localStorage !== 'undefined') {
        var stored = localStorage.getItem(STORAGE_KEY);
        if (stored === 'en' || stored === 'zh') lang = stored;
      }
    } catch (e) { /* 隐私模式等 */ }
    return lang;
  }
  function setLang(next) {
    lang = next === 'en' ? 'en' : 'zh';
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, lang); } catch (e) {}
    try { if (typeof document !== 'undefined' && document.documentElement) document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN'; } catch (e) {}
    if (typeof apply === 'function' && typeof document !== 'undefined' && document.body) apply(document.body);
    return lang;
  }
  function t(key, vars) {
    var s = getLang() === 'en' && Object.prototype.hasOwnProperty.call(EN, key) ? EN[key] : key;
    if (vars) s = s.replace(/\{(\w+)\}/g, function (m, k) { return vars[k] == null ? '' : String(vars[k]); });
    return s;
  }
  function tr(text) {
    if (getLang() !== 'en') return text;
    var s = String(text);
    if (Object.prototype.hasOwnProperty.call(EN, s)) return EN[s];
    var m = /^(\s*)(.*?)(\s*)$/.exec(s);
    if (m && Object.prototype.hasOwnProperty.call(EN, m[2])) return m[1] + EN[m[2]] + m[3];
    return s;
  }
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEXTAREA: 1, CODE: 1 };
  var ATTRS = ['placeholder', 'title', 'aria-label'];
  function applyTextNode(node) {
    if (!node || node.nodeType !== 3) return;
    var p = node.parentNode;
    if (p && SKIP_TAGS[String(p.tagName || '').toUpperCase()]) return;
    if (node.__i18nOrig == null) node.__i18nOrig = node.nodeValue;
    var orig = node.__i18nOrig;
    if (getLang() !== 'en') {
      if (node.nodeValue !== orig) node.nodeValue = orig;
      return;
    }
    var next = tr(orig);
    if (next !== node.nodeValue) node.nodeValue = next;
  }
  function applyElement(el) {
    for (var i = 0; i < ATTRS.length; i++) {
      var name = ATTRS[i];
      if (el.hasAttribute && el.hasAttribute(name)) {
        var cur = el.getAttribute(name);
        if (cur == null) continue;
        if (el.__i18nAttrs == null) el.__i18nAttrs = {};
        if (el.__i18nAttrs[name] == null) el.__i18nAttrs[name] = cur;
        var orig = el.__i18nAttrs[name];
        var next = getLang() === 'en' ? tr(orig) : orig;
        if (cur !== next) el.setAttribute(name, next);
      }
    }
    if (el.childNodes) for (var j = 0; j < el.childNodes.length; j++) {
      var ch = el.childNodes[j];
      if (ch.nodeType === 3) applyTextNode(ch);
      else if (ch.nodeType === 1) applyElement(ch);
    }
  }
  function apply(root) {
    if (!root) return;
    if (root.nodeType === 3) applyTextNode(root);
    else if (root.nodeType === 1) applyElement(root);
  }
  var pending = null;
  var scheduled = false;
  function flush() {
    scheduled = false;
    if (!pending || getLang() !== 'en') { pending = null; return; }
    var list = pending; pending = null;
    for (var i = 0; i < list.length; i++) {
      var n = list[i];
      if (n.nodeType === 3) applyTextNode(n);
      else if (n.nodeType === 1) applyElement(n);
    }
  }
  function observe() {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined' || !document.body) return;
    try {
      var mo = new MutationObserver(function (muts) {
        if (getLang() !== 'en') return;
        if (!pending) pending = [];
        for (var i = 0; i < muts.length; i++) {
          var m = muts[i];
          if (m.type === 'childList') {
            for (var j = 0; j < m.addedNodes.length; j++) {
              var n = m.addedNodes[j];
              if (n.nodeType === 3 || n.nodeType === 1) pending.push(n);
            }
          } else if (m.type === 'characterData' && m.target) {
            pending.push(m.target);
          }
        }
        if (!scheduled && pending.length) { scheduled = true; setTimeout(flush, 0); }
      });
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (e) { /* 观察器不可用时退化为只在切换时翻译 */ }
  }
  function init() {
    getLang();
    try { if (typeof document !== 'undefined' && document.documentElement) document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN'; } catch (e) {}
    if (typeof document !== 'undefined' && document.body) apply(document.body);
    observe();
    return lang;
  }
  return { EN: EN, getLang: getLang, setLang: setLang, t: t, tr: tr, apply: apply, init: init };
});
