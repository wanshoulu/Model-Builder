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
  } finally {
    try { child.kill(); } catch (e) {}
    await sleep(200);
    cleanup();
  }
  console.log('\n=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
  process.exit(failed ? 1 : 0);
})();
