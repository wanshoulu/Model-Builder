/**
 * 合成模板测试：
 *  1) 模块：内置模板列表、saveTemplate 白名单（apiKey 等敏感字段不落盘）、
 *     applyTemplate（模板只补默认值，显式参数优先、缺失模板 fail-closed）、
 *     更新/删除/内置模板保护/非法模式校验、持久化；
 *  2) 真实 server.js：GET/POST /api/dataset-tools/templates、删除内置 400、
 *     缺失名称 400、synthesize 引用不存在模板 fail-closed。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const TPL = require('../routes/synth-templates');

const repoRoot = path.join(__dirname, '..');
const TPL_FILE = path.join(repoRoot, 'data', 'model-training', 'synth-templates.json');
const tplBackup = fs.existsSync(TPL_FILE) ? fs.readFileSync(TPL_FILE, 'utf8') : null;

function cleanup() {
  try {
    if (tplBackup != null) fs.writeFileSync(TPL_FILE, tplBackup);
    else if (fs.existsSync(TPL_FILE)) fs.unlinkSync(TPL_FILE);
  } catch (e) {}
}

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function request(port, method, p, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const data = opts.body ? JSON.stringify(opts.body) : null;
    const headers = Object.assign({}, opts.headers || {});
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      let buf = ''; res.on('data', c => buf += c); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async function main() {
  console.log('\n=== 模块测试 ===');
  await check('内置模板存在且字段完整', async function () {
    const list = TPL.listTemplates();
    const builtins = list.filter(t => t.builtin);
    assert.ok(builtins.length >= 3, '内置模板不足');
    for (const t of builtins) { assert.ok(t.id && t.name && t.mode && t.targetKind); }
    assert.ok(list.some(t => t.id === 'tpl-builtin-customer-qa'));
  });

  let customId = '';
  await check('saveTemplate：创建自定义模板、敏感字段白名单、持久化', async function () {
    assert.throws(function () { TPL.saveTemplate({ name: '' }); }, /名称必填/);
    assert.throws(function () { TPL.saveTemplate({ name: 'x', mode: 'bogus' }); }, /未知合成模式/);
    const t = TPL.saveTemplate({
      name: '医疗问答模板', description: '测试', mode: 'persona', domain: '医院导诊',
      targetKind: 'sft', count: 40, minScore: 0.7, semanticThreshold: 0.8, llmJudge: true,
      embeddingDedup: true, embeddingBackend: 'remote', embeddingThreshold: 0.85,
      apiKey: 'sk-secret-should-not-save', baseUrl: 'http://evil', judgeApiKey: 'sk-judge',
    });
    customId = t.id;
    assert.ok(/^tpl-/.test(customId));
    assert.strictEqual(t.count, 40);
    assert.strictEqual(t.llmJudge, true);
    assert.strictEqual(t.embeddingDedup, true);
    assert.strictEqual(t.embeddingThreshold, 0.85);
    assert.strictEqual(t.apiKey, undefined);
    assert.strictEqual(t.baseUrl, undefined);
    assert.strictEqual(t.judgeApiKey, undefined);
    const raw = fs.readFileSync(TPL_FILE, 'utf8');
    assert.ok(!/sk-secret|judgeApiKey|"apiKey"|"baseUrl"/.test(raw), raw.slice(0, 300));
    assert.ok(TPL.listTemplates().some(x => x.id === customId));
    assert.strictEqual(TPL.getTemplate(customId).name, '医疗问答模板');
  });

  await check('applyTemplate：模板补默认值，显式参数优先', async function () {
    const p = TPL.applyTemplate(customId, { domain: '我的领域', count: 5, templateId: customId });
    assert.strictEqual(p.domain, '我的领域');    // 显式优先
    assert.strictEqual(p.count, 5);
    assert.strictEqual(p.mode, 'persona');       // 模板补齐
    assert.strictEqual(p.targetKind, 'sft');
    assert.strictEqual(p.minScore, 0.7);
    assert.strictEqual(p.templateName, '医疗问答模板');
    // 无模板参数原样返回
    const q = TPL.applyTemplate(undefined, { mode: 'doc', domain: 'x' });
    assert.strictEqual(q.mode, 'doc');
    // 不存在模板 → 抛错（fail-closed）
    assert.throws(function () { TPL.applyTemplate('tpl-nope', {}); }, /模板不存在/);
  });

  await check('更新/删除/内置模板保护', async function () {
    const up = TPL.saveTemplate({ id: customId, name: '医疗问答模板 v2', mode: 'doc', count: 30 });
    assert.strictEqual(up.name, '医疗问答模板 v2');
    assert.strictEqual(TPL.getTemplate(customId).mode, 'doc');
    assert.strictEqual(TPL.getTemplate(customId).count, 30);
    assert.throws(function () { TPL.saveTemplate({ id: 'tpl-builtin-customer-qa', name: 'hack' }); }, /内置模板不可修改/);
    assert.throws(function () { TPL.deleteTemplate('tpl-builtin-customer-qa'); }, /内置模板不可删除/);
    assert.throws(function () { TPL.deleteTemplate('tpl-nope'); }, /模板不存在/);
    TPL.deleteTemplate(customId);
    assert.strictEqual(TPL.getTemplate(customId), null);
  });

  await check('版本化：更新递增 version 并保留 history；rollback 回到旧版本', async function () {
    const t1 = TPL.saveTemplate({ name: '版本模板', mode: 'persona', domain: 'v1', count: 10 });
    assert.strictEqual(t1.version, 1);
    const t2 = TPL.saveTemplate({ id: t1.id, name: '版本模板', mode: 'doc', domain: 'v2', count: 20 });
    assert.strictEqual(t2.version, 2);
    assert.strictEqual(t2.history.length, 1);
    assert.strictEqual(t2.history[0].version, 1);
    assert.strictEqual(t2.history[0].mode, 'persona');
    const h = TPL.templateHistory(t1.id);
    assert.strictEqual(h.current.version, 2);
    assert.strictEqual(h.current.mode, 'doc');
    assert.strictEqual(h.history.length, 1);
    assert.strictEqual(h.history[0].version, 1);
    const rb = TPL.rollbackTemplate(t1.id, 1);
    assert.strictEqual(rb.version, 3);
    assert.strictEqual(rb.mode, 'persona');
    assert.strictEqual(rb.count, 10);
    assert.strictEqual(rb.history.length, 2);
    assert.throws(function () { TPL.rollbackTemplate(t1.id, 99); }, /历史版本不存在/);
    assert.throws(function () { TPL.templateHistory('tpl-nope'); }, /模板不存在/);
    TPL.deleteTemplate(t1.id);
  });

  await check('导入/导出：format、白名单、同名跳过/覆盖、内置名跳过', async function () {
    const a = TPL.saveTemplate({ name: '导出模板A', mode: 'doc', domain: 'd', count: 15 });
    const exp = TPL.exportTemplates();
    assert.strictEqual(exp.format, 'model-builder-synth-templates');
    assert.strictEqual(exp.version, 1);
    assert.ok(Array.isArray(exp.templates));
    const found = exp.templates.find(t => t.name === '导出模板A');
    assert.ok(found);
    assert.strictEqual(found.builtin, false);
    assert.strictEqual(found.id, a.id);
    const expAll = TPL.exportTemplates({ includeBuiltin: true });
    assert.ok(expAll.templates.some(t => t.builtin));
    const res1 = TPL.importTemplates({ templates: [
      { name: '导入模板B', mode: 'persona', domain: 'x', count: 12, apiKey: 'sk-bad' },
      { name: '导出模板A', mode: 'doc', domain: 'new', count: 99 },
      { name: '客服问答·标准 SFT', mode: 'persona' },
      { name: '', mode: 'doc' },
    ] });
    assert.strictEqual(res1.created, 1);
    assert.strictEqual(res1.updated, 0);
    assert.strictEqual(res1.skipped, 3);
    assert.ok(res1.errors.length >= 1);
    const imported = TPL.listTemplates().find(t => t.name === '导入模板B');
    assert.ok(imported && /^tpl-/.test(imported.id) && imported.id !== a.id);
    assert.strictEqual(imported.apiKey, undefined);
    assert.strictEqual(TPL.getTemplate(a.id).count, 15);
    const res2 = TPL.importTemplates({ templates: [
      { name: '导出模板A', mode: 'persona', domain: 'new', count: 99 },
    ] }, { overwrite: true });
    assert.strictEqual(res2.updated, 1);
    const ov = TPL.getTemplate(a.id);
    assert.strictEqual(ov.mode, 'persona');
    assert.strictEqual(ov.count, 99);
    assert.strictEqual(ov.version, 2);
    assert.strictEqual(ov.history.length, 1);
    assert.throws(function () { TPL.importTemplates({ nope: true }); }, /导入格式无效/);
    assert.throws(function () { TPL.importTemplates({ templates: [] }); }, /导入内容为空/);
    TPL.deleteTemplate(a.id);
    TPL.deleteTemplate(imported.id);
  });

  await check('共享模板库：发布/取消共享、标签过滤、搜索、导入复制、权限校验', async function () {
    const t = TPL.saveTemplate({ name: '团队共享模板', mode: 'doc', domain: '共享', count: 12, tags: ['客服', '#金融', '客服'] }, { actor: 'alice', role: 'member' });
    assert.deepStrictEqual(t.tags, ['客服', '金融']);
    assert.strictEqual(t.shared, false);
    assert.strictEqual(t.owner, 'alice');
    // 未共享不进入共享库，也不能被导入
    assert.ok(!TPL.listShared().some(x => x.id === t.id));
    assert.throws(function () { TPL.importShared(t.id, { actor: 'bob' }); }, /未共享/);
    // 非创建者不能发布 / 修改 / 删除 / 回滚
    assert.throws(function () { TPL.setShared(t.id, true, { actor: 'other', role: 'member' }); }, /只有创建者/);
    assert.throws(function () { TPL.saveTemplate({ id: t.id, name: '改别人的', mode: 'doc' }, { actor: 'other', role: 'member' }); }, /只有创建者/);
    assert.throws(function () { TPL.deleteTemplate(t.id, { actor: 'other', role: 'member' }); }, /只有创建者/);
    // 发布到共享库（创建者本人）
    const sh = TPL.setShared(t.id, true, { actor: 'alice', role: 'member' });
    assert.strictEqual(sh.shared, true);
    assert.ok(TPL.listShared().some(x => x.id === t.id && x.from === 'team' && x.owner === 'alice'));
    assert.ok(TPL.listShared({ tag: '客服' }).some(x => x.id === t.id));
    assert.ok(!TPL.listShared({ tag: '不存在' }).some(x => x.id === t.id));
    assert.ok(TPL.listShared({ q: '共享' }).some(x => x.id === t.id));
    assert.ok(TPL.listShared().some(x => x.builtin && x.from === 'builtin'));
    // 使用计数
    TPL.recordUse(t.id); TPL.recordUse(t.id);
    assert.strictEqual(TPL.getTemplate(t.id).uses, 2);
    assert.ok(TPL.listShared().find(x => x.id === t.id).uses === 2);
    // 导入共享 → 复制一份（名称冲突自动加后缀），归属导入者且不自动共享
    const a = TPL.importShared(t.id, { actor: 'bob' });
    assert.ok(a.id !== t.id);
    assert.strictEqual(a.name, '团队共享模板（共享副本）');
    assert.strictEqual(a.shared, false);
    assert.strictEqual(a.sourceId, t.id);
    assert.strictEqual(a.owner, 'bob');
    assert.deepStrictEqual(a.tags, ['客服', '金融']);
    const b = TPL.importShared(t.id, { actor: 'bob' });
    assert.strictEqual(b.name, '团队共享模板（共享副本2）');
    // 非创建者修改共享副本应被拒绝（副本 owner=bob）
    assert.throws(function () { TPL.saveTemplate({ id: a.id, name: '改bob的', mode: 'doc' }, { actor: 'alice', role: 'member' }); }, /只有创建者/);
    // 管理员可代为取消共享
    TPL.setShared(t.id, false, { actor: 'admin', role: 'admin' });
    assert.ok(!TPL.listShared().some(x => x.id === t.id));
    // 内置模板已共享，无需发布
    assert.throws(function () { TPL.setShared('tpl-builtin-customer-qa', true); }, /内置模板/);
    // 共享不泄露敏感字段：共享库条目不含 apiKey/baseUrl/judgeApiKey
    const raw = JSON.stringify(TPL.listShared());
    assert.ok(!/apiKey|baseUrl|judgeApiKey/.test(raw));
    TPL.deleteTemplate(t.id);
    TPL.deleteTemplate(a.id);
    TPL.deleteTemplate(b.id);
  });

  console.log('\n=== 真实服务测试 ===');
  const TOKEN = 'tpl-token-' + Math.floor(Math.random() * 1e9);
  const port = 5400 + Math.floor(Math.random() * 300);
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'tpladmin', MT_PASSWORD: 'tpl-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let childErr = '';
  child.stdout.on('data', function () {});
  child.stderr.on('data', function (c) { childErr += c.toString(); });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(150);
  }
  try {
    if (!up) throw new Error('server did not start: ' + childErr.slice(0, 300));
    const H = { Authorization: 'Bearer ' + TOKEN };
    const api = function (method, p, body) { return request(port, method, p, { headers: H, body }); };

    await check('未鉴权 GET templates → 401', async function () {
      const r = await request(port, 'GET', '/api/dataset-tools/templates');
      assert.strictEqual(r.status, 401);
    });

    await check('GET templates 返回内置；POST 创建 → GET 可见 → POST delete 删除', async function () {
      let r = await api('GET', '/api/dataset-tools/templates');
      assert.strictEqual(r.status, 200, r.body);
      let j = JSON.parse(r.body);
      assert.ok(j.ok && j.templates.length >= 3);
      assert.ok(j.templates.some(t => t.builtin));
      r = await api('POST', '/api/dataset-tools/templates', {
        name: 'API 测试模板', mode: 'persona', domain: '电商客服', count: 25,
        llmJudge: true, embeddingDedup: true, embeddingThreshold: 0.88, apiKey: 'sk-never',
      });
      assert.strictEqual(r.status, 200, r.body);
      const created = JSON.parse(r.body).template;
      assert.ok(created.id && created.name === 'API 测试模板');
      assert.strictEqual(created.apiKey, undefined);
      r = await api('GET', '/api/dataset-tools/templates');
      j = JSON.parse(r.body);
      assert.ok(j.templates.some(t => t.id === created.id));
      r = await api('POST', '/api/dataset-tools/templates/delete', { id: created.id });
      assert.strictEqual(r.status, 200, r.body);
      r = await api('GET', '/api/dataset-tools/templates');
      assert.ok(!JSON.parse(r.body).templates.some(t => t.id === created.id));
    });

    await check('校验：无名称 400、删内置 400', async function () {
      let r = await api('POST', '/api/dataset-tools/templates', { mode: 'persona' });
      assert.strictEqual(r.status, 400);
      r = await api('POST', '/api/dataset-tools/templates/delete', { id: 'tpl-builtin-customer-qa' });
      assert.strictEqual(r.status, 400);
    });

    await check('synthesize 引用不存在模板 → fail-closed（500 且提示模板不存在）', async function () {
      const r = await api('POST', '/api/dataset-tools/synthesize', {
        templateId: 'tpl-missing', mode: 'persona', domain: 'x', count: 1,
      });
      assert.strictEqual(r.status, 500, r.body);
      assert.ok(/模板不存在/.test(r.body), r.body);
    });

    await check('真实服务：模板导出 / 导入 / 历史 / 回滚', async function () {
      let r = await api('POST', '/api/dataset-tools/templates', { name: '服务模板X', mode: 'doc', domain: 'd', count: 10 });
      assert.strictEqual(r.status, 200, r.body);
      const tid = JSON.parse(r.body).template.id;
      r = await api('POST', '/api/dataset-tools/templates', { id: tid, name: '服务模板X', mode: 'persona', domain: 'd2', count: 20 });
      assert.strictEqual(r.status, 200, r.body);
      assert.strictEqual(JSON.parse(r.body).template.version, 2);
      r = await api('GET', '/api/dataset-tools/templates/export');
      assert.strictEqual(r.status, 200, r.body);
      const exp = JSON.parse(r.body).export;
      assert.strictEqual(exp.format, 'model-builder-synth-templates');
      assert.ok(exp.templates.some(t => t.id === tid));
      r = await api('POST', '/api/dataset-tools/templates/import', { export: { templates: [
        { name: '导入服务模板Y', mode: 'doc', domain: 'y', count: 5 },
      ] } });
      assert.strictEqual(r.status, 200, r.body);
      assert.strictEqual(JSON.parse(r.body).result.created, 1);
      const yid = TPL.listTemplates().find(t => t.name === '导入服务模板Y').id;
      r = await api('GET', '/api/dataset-tools/templates/history?id=' + tid);
      assert.strictEqual(r.status, 200, r.body);
      assert.strictEqual(JSON.parse(r.body).template.history.length, 1);
      r = await api('POST', '/api/dataset-tools/templates/rollback', { id: tid, version: 1 });
      assert.strictEqual(r.status, 200, r.body);
      assert.strictEqual(JSON.parse(r.body).template.mode, 'doc');
      r = await api('POST', '/api/dataset-tools/templates/rollback', { id: tid, version: 99 });
      assert.strictEqual(r.status, 400);
      r = await api('GET', '/api/dataset-tools/templates/history?id=tpl-nope');
      assert.strictEqual(r.status, 400);
      r = await request(port, 'GET', '/api/dataset-tools/templates/export');
      assert.strictEqual(r.status, 401);
      await api('POST', '/api/dataset-tools/templates/delete', { id: tid });
      await api('POST', '/api/dataset-tools/templates/delete', { id: yid });
    });

    await check('真实服务：共享模板 发布 / 查询 / 导入复制 / 取消共享 / 内置保护', async function () {
      let r = await api('POST', '/api/dataset-tools/templates', { name: '服务共享模板', mode: 'doc', domain: 's', count: 8, tags: ['服务', '共享'] });
      assert.strictEqual(r.status, 200, r.body);
      const created = JSON.parse(r.body).template;
      assert.strictEqual(created.owner, 'tpladmin');
      assert.deepStrictEqual(created.tags, ['服务', '共享']);
      assert.strictEqual(created.shared, false);
      r = await api('POST', '/api/dataset-tools/templates/share', { id: created.id, shared: true });
      assert.strictEqual(r.status, 200, r.body);
      assert.strictEqual(JSON.parse(r.body).template.shared, true);
      r = await api('GET', '/api/dataset-tools/templates/shared?q=' + encodeURIComponent('服务共享'));
      assert.strictEqual(r.status, 200, r.body);
      const list = JSON.parse(r.body).templates || JSON.parse(r.body).list || [];
      assert.ok(list.some(t => t.id === created.id && t.from === 'team'));
      r = await api('GET', '/api/dataset-tools/templates/shared?tag=' + encodeURIComponent('服务'));
      assert.ok((JSON.parse(r.body).templates || JSON.parse(r.body).list || []).some(t => t.id === created.id));
      r = await api('POST', '/api/dataset-tools/templates/import-shared', { id: created.id });
      assert.strictEqual(r.status, 200, r.body);
      const copy = JSON.parse(r.body).template;
      assert.ok(copy.id !== created.id && copy.shared === false);
      assert.strictEqual(copy.sourceId, created.id);
      r = await api('POST', '/api/dataset-tools/templates/share', { id: created.id, shared: false });
      assert.strictEqual(r.status, 200, r.body);
      r = await api('GET', '/api/dataset-tools/templates/shared');
      assert.ok(!(JSON.parse(r.body).templates || JSON.parse(r.body).list || []).some(t => t.id === created.id));
      r = await api('POST', '/api/dataset-tools/templates/share', { id: 'tpl-builtin-customer-qa', shared: true });
      assert.strictEqual(r.status, 400, r.body);
      await api('POST', '/api/dataset-tools/templates/delete', { id: created.id });
      await api('POST', '/api/dataset-tools/templates/delete', { id: copy.id });
    });
  } finally {
    try { child.kill(); } catch (e) {}
    await sleep(200);
    cleanup();
  }
  console.log('\n=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
  process.exit(failed ? 1 : 0);
})();
