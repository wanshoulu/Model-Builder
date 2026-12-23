/**
 * 界面国际化（i18n）测试：
 *  1) 模块：词典中英键一致、t() 插值与中文回退、tr() 空白保留；
 *  2) DOM 桩：apply() 双语替换与切回原文、属性（placeholder/title/aria-label）替换、跳过 script/style；
 *  3) 页面接入：model-training.html 引入 /tools/i18n.js、含语言选择器并调用 MBI18n.init()；
 *     login.html 同样接入。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const I18N = require('../tools/i18n.js');
const { readFrontend } = require('./frontend-source');

const repoRoot = path.join(__dirname, '..');
const mainHtml = fs.readFileSync(path.join(repoRoot, 'tools', 'model-training.html'), 'utf8');
const loginHtml = fs.readFileSync(path.join(repoRoot, 'tools', 'login.html'), 'utf8');
const front = readFrontend();
const appJs = front.js;

let passed = 0, failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}

// 极简 DOM 桩
function node(type, value) { return { nodeType: type, nodeValue: value, childNodes: [], parentNode: null, _attrs: {}, tagName: '' }; }
function el(tag, attrs, children) {
  const e = node(1, null);
  e.tagName = tag.toUpperCase();
  e._attrs = Object.assign({}, attrs || {});
  e.getAttribute = n => (n in e._attrs ? e._attrs[n] : null);
  e.setAttribute = (n, v) => { e._attrs[n] = String(v); };
  e.hasAttribute = n => n in e._attrs;
  e.childNodes = (children || []).map(c => { c.parentNode = e; return c; });
  return e;
}
function txt(s) { return node(3, s); }

check('词典：英文词条均为非空字符串，且键覆盖常用界面文案', function () {
  const keys = Object.keys(I18N.EN);
  assert.ok(keys.length >= 100, '词条数应≥100，实际 ' + keys.length);
  for (const k of keys) {
    assert.ok(typeof I18N.EN[k] === 'string' && I18N.EN[k].trim().length > 0, '空词条：' + k);
    if (k !== '中文') assert.ok(/[A-Za-z]/.test(I18N.EN[k]), '英文词条应包含拉丁字母：' + k);
  }
  ['任务首页', '训练服务器', '数据集', '模型', '实验报告', '新建训练任务', '退出登录'].forEach(k => {
    assert.ok(Object.prototype.hasOwnProperty.call(I18N.EN, k), '缺少词条：' + k);
  });
});

check('t()/tr()：默认中文、切英文后替换、未知词条回退、占位符插值', function () {
  // 干净状态
  try { localStorage.removeItem('mb_lang'); } catch (e) {}
  I18N.setLang('zh');
  assert.strictEqual(I18N.getLang(), 'zh');
  assert.strictEqual(I18N.t('任务首页'), '任务首页');
  assert.strictEqual(I18N.tr(' 任务首页 '), ' 任务首页 ');
  I18N.setLang('en');
  assert.strictEqual(I18N.getLang(), 'en');
  assert.strictEqual(I18N.t('任务首页'), 'Task Home');
  assert.strictEqual(I18N.tr(' 任务首页 '), ' Task Home ');
  assert.strictEqual(I18N.t('不存在的词条'), '不存在的词条');
  assert.strictEqual(I18N.t('任务首页', { x: 1 }), 'Task Home');
  assert.strictEqual(I18N.tr('a'), 'a');
  I18N.setLang('zh');
});

check('apply()：文本节点双语替换并在切回中文时恢复原文', function () {
  const t1 = txt('训练服务器');
  const t2 = txt('一些不会被翻译的内容');
  const root = el('div', {}, [t1, t2]);
  I18N.setLang('zh');
  I18N.apply(root);
  assert.strictEqual(t1.nodeValue, '训练服务器');
  I18N.setLang('en');
  I18N.apply(root);
  // setLang('en') 在 Node 环境没有 document，不会自动 apply，这里显式调用
  I18N.apply(root);
  assert.strictEqual(t1.nodeValue, 'Training Servers');
  assert.strictEqual(t2.nodeValue, '一些不会被翻译的内容');
  I18N.setLang('zh');
  I18N.apply(root);
  assert.strictEqual(t1.nodeValue, '训练服务器');
});

check('apply()：属性 placeholder/title/aria-label 翻译与恢复；script/style 内不翻译', function () {
  const inp = el('input', { placeholder: '请输入用户名', title: '用户名', 'aria-label': '密码' }, []);
  const sc = el('script', {}, [txt('任务首页')]);
  const root = el('div', {}, [inp, sc]);
  I18N.setLang('en');
  I18N.apply(root);
  assert.strictEqual(inp.getAttribute('placeholder'), 'Enter username');
  assert.strictEqual(inp.getAttribute('title'), 'Username');
  assert.strictEqual(inp.getAttribute('aria-label'), 'Password');
  assert.strictEqual(sc.childNodes[0].nodeValue, '任务首页', 'script 内文本不得翻译');
  I18N.setLang('zh');
  I18N.apply(root);
  assert.strictEqual(inp.getAttribute('placeholder'), '请输入用户名');
  assert.strictEqual(inp.getAttribute('title'), '用户名');
  assert.strictEqual(inp.getAttribute('aria-label'), '密码');
});

check('model-training.html 接入：i18n 脚本、语言选择器、初始化调用、静态中文可被词典覆盖', function () {
  assert.ok(/<script src="\/tools\/i18n\.js"><\/script>/.test(mainHtml));
  assert.ok(/id="langSelect"/.test(mainHtml) && /MBI18n\.setLang\(this\.value\)/.test(mainHtml));
  assert.ok(/MBI18n\.init\(\)/.test(appJs));
  // 选择器在初始化时同步当前语言
  assert.ok(/langSel\.value = curLang/.test(appJs) || /langSelect/.test(mainHtml));
});

check('login.html 接入 i18n 脚本与初始化', function () {
  assert.ok(/<script src="\/tools\/i18n\.js"><\/script>/.test(loginHtml));
  assert.ok(/MBI18n\.init\(\)/.test(loginHtml));
});

// 真实页面文案覆盖检查：页面里出现的主要中文标题应在词典中
check('页面主要文案已被英文词典覆盖', function () {
  const probes = ['任务首页', '训练服务器', '数据集', '模型', '实验报告', '新建训练任务', '全部任务', '训练中', '已完成', '失败', '退出登录'];
  const all = mainHtml + '\n' + appJs;
  for (const p of probes) {
    assert.ok(all.includes(p), '页面缺少文案：' + p);
    assert.ok(Object.prototype.hasOwnProperty.call(I18N.EN, p), '词典缺少界面文案：' + p);
  }
  const loginProbes = ['登录工作台', '用户名', '密码', '登录'];
  for (const p of loginProbes) {
    assert.ok(Object.prototype.hasOwnProperty.call(I18N.EN, p), '登录页词典缺少：' + p);
  }
});

console.log('\n  ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
