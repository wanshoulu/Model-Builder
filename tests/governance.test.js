/**
 * 数据治理 v1 测试：PII 检测/脱敏模块；审计 CSV 导出；真实服务器上
 * 数据集内容指纹（sha256）、PII 扫描接口、脱敏副本生成与血缘字段、审计导出接口。
 * 测试只创建并清理自己的临时数据集，不触碰仓库既有数据集。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const PII = require('../routes/pii');
const AUDIT = require('../routes/audit');

const repoRoot = path.join(__dirname, '..');
const DATA_DIR = path.join(repoRoot, 'data', 'model-training');
const DS_DIR = path.join(DATA_DIR, 'datasets');
const preExisting = new Set(fs.existsSync(DS_DIR) ? fs.readdirSync(DS_DIR) : []);

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}

function request(port, method, p, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    const data = opts.body ? JSON.stringify(opts.body) : null;
    const headers = Object.assign({}, opts.headers || {});
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port: port, method: method, path: p, headers: headers }, function (res) {
      let buf = '';
      res.on('data', function (c) { buf += c; });
      res.on('end', function () { resolve({ status: res.statusCode, headers: res.headers, body: buf }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

(async function main() {
  console.log('=== 1. PII 检测与脱敏模块 ===');
  await check('detectText 识别邮箱/手机号/身份证/银行卡/IP', async function () {
    const c = PII.detectText('邮箱 a.b@example.com，手机 13800138000，身份证 11010519491231002X，卡 6222021234567890123，IP 192.168.1.10');
    assert.strictEqual(c.email, 1);
    assert.strictEqual(c.phone, 1);
    assert.strictEqual(c.idcard, 1);
    assert.strictEqual(c.bankcard, 1);
    assert.strictEqual(c.ip, 1);
  });
  await check('redactText 替换为占位符且幂等', async function () {
    const out = PII.redactText('联系 a@b.com 或 13912345678');
    assert.ok(out.indexOf('a@b.com') === -1 && out.indexOf('13912345678') === -1);
    assert.ok(out.indexOf('[邮箱]') >= 0 && out.indexOf('[手机号]') >= 0);
    assert.strictEqual(PII.redactText(out), out);
  });
  await check('scanSamples 统计命中样本与预览（已脱敏）', async function () {
    const scan = PII.scanSamples([{ instruction: '发邮件到 x@y.com', input: '', output: 'ok' }, { instruction: '普通文本', input: '无敏感信息', output: 'end' }]);
    assert.strictEqual(scan.total, 2);
    assert.strictEqual(scan.flagged, 1);
    assert.strictEqual(scan.counts.email, 1);
    assert.ok(scan.previews.length === 1 && scan.previews[0].text.indexOf('x@y.com') === -1);
  });
  await check('redactSamples 递归处理嵌套字段', async function () {
    const out = PII.redactSamples([{ messages: [{ role: 'user', content: 'call 13700001111' }], meta: { ip: '10.0.0.1' } }]);
    assert.ok(JSON.stringify(out).indexOf('13700001111') === -1);
    assert.ok(JSON.stringify(out).indexOf('[手机号]') >= 0 && JSON.stringify(out).indexOf('[IP]') >= 0);
  });

  console.log('=== 2. 审计 CSV 导出 ===');
  await check('toCsv 输出 BOM + 表头并转义逗号引号', async function () {
    const csv = AUDIT.toCsv([{ at: 1700000000000, event: 'api.write', actor: 'admin', ip: '1.2.3.4', method: 'POST', path: '/api/x, "y"', status: 200, detail: 'line1\nline2' }]);
    assert.ok(csv.charCodeAt(0) === 0xFEFF);
    const lines = csv.slice(1).split('\r\n');
    assert.strictEqual(lines[0], 'time,event,actor,ip,method,path,status,detail');
    assert.ok(lines[1].indexOf('"/api/x, ""y"""') >= 0);
  });

  console.log('=== 3. 真实服务：数据集指纹 / PII / 审计导出 ===');
  const port = 3600 + Math.floor(Math.random() * 300);
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: 'gov-test-token-1234567890', MT_USERNAME: 'govadmin', MT_PASSWORD: 'gov-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  let up = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(100);
  }
  if (!up) { child.kill(); throw new Error('server did not start'); }
  let cookie = '';
  let dsId = '';
  let redactId = '';
  try {
    const login = await request(port, 'POST', '/api/auth/login', { body: { username: 'govadmin', password: 'gov-pass-1234567890' } });
    const m = /mt_token=([^;]+)/.exec(String(login.headers['set-cookie'] || ''));
    if (!m) throw new Error('login failed: ' + login.status + ' ' + login.body.slice(0, 120));
    cookie = 'mt_token=' + m[1];
    const H = { Cookie: cookie };

    await check('创建数据集后列表带内容指纹 sha256', async function () {
      const r = await request(port, 'POST', '/api/model-training/datasets', {
        headers: H,
        body: { name: 'pii-test', kind: 'sft', formatting: 'alpaca', samples: [
          { instruction: '联系我', input: 'a@b.com 13800138000', output: 'ok' },
          { instruction: '普通样本', input: '', output: 'fine' },
        ] },
      });
      assert.strictEqual(r.status, 200);
      const j = JSON.parse(r.body);
      assert.ok(j.ok);
      dsId = j.dataset.id;
      const list = JSON.parse((await request(port, 'GET', '/api/model-training/datasets', { headers: H })).body);
      const ds = (list.datasets || []).find(function (d) { return d.id === dsId; });
      assert.ok(ds, 'created dataset missing from list');
      const fileHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(DS_DIR, ds.fileName))).digest('hex');
      assert.strictEqual(ds.sha256, fileHash);
    });

    await check('PII 扫描返回可疑样本计数与已脱敏预览', async function () {
      const r = await request(port, 'POST', '/api/model-training/datasets/pii', { headers: H, body: { id: dsId } });
      assert.strictEqual(r.status, 200);
      const j = JSON.parse(r.body);
      assert.ok(j.ok);
      assert.strictEqual(j.scan.flagged, 1);
      assert.strictEqual(j.scan.counts.email, 1);
      assert.strictEqual(j.scan.counts.phone, 1);
      assert.ok(j.sha256 && j.sha256.length === 64);
      assert.ok(j.scan.previews.length === 1 && j.scan.previews[0].text.indexOf('a@b.com') === -1);
    });

    await check('PII 脱敏生成副本并写入血缘与内容指纹', async function () {
      const r = await request(port, 'POST', '/api/model-training/datasets/pii', { headers: H, body: { id: dsId, redact: true } });
      assert.strictEqual(r.status, 200);
      const j = JSON.parse(r.body);
      assert.ok(j.ok && j.redactedDataset && j.redactedDataset.id);
      redactId = j.redactedDataset.id;
      const meta = JSON.parse(fs.readFileSync(path.join(DS_DIR, redactId + '.meta.json'), 'utf8'));
      const raw = fs.readFileSync(path.join(DS_DIR, meta.fileName), 'utf8');
      assert.ok(raw.indexOf('a@b.com') === -1 && raw.indexOf('13800138000') === -1);
      assert.ok(raw.indexOf('[邮箱]') >= 0 && raw.indexOf('[手机号]') >= 0);
      assert.strictEqual(meta.provenance.piiRedactedFrom, dsId);
      assert.ok(meta.provenance.piiRedactedFromSha256 && meta.provenance.piiRedactedFromSha256.length === 64);
      assert.ok(j.redactedDataset.sha256 && j.redactedDataset.sha256.length === 64);
      const list = JSON.parse((await request(port, 'GET', '/api/model-training/datasets', { headers: H })).body);
      const copy = (list.datasets || []).find(function (d) { return d.id === redactId; });
      assert.ok(copy && copy.sha256 && copy.provenance.piiRedactedFrom === dsId);
    });

    await check('审计导出 CSV 返回附件头与记录', async function () {
      const r = await request(port, 'GET', '/api/model-training/audit/export?format=csv&limit=50', { headers: H });
      assert.strictEqual(r.status, 200);
      assert.ok(String(r.headers['content-type']).indexOf('text/csv') >= 0);
      assert.ok(String(r.headers['content-disposition']).indexOf('attachment') >= 0);
      assert.ok(r.body.indexOf('time,event,actor,ip,method,path,status,detail') >= 0);
      assert.ok(r.body.indexOf('auth.login_ok') >= 0);
    });

    await check('审计导出 JSON 返回结构', async function () {
      const r = await request(port, 'GET', '/api/model-training/audit/export?format=json&limit=20', { headers: H });
      assert.strictEqual(r.status, 200);
      const j = JSON.parse(r.body);
      assert.ok(j.ok && Array.isArray(j.entries) && j.exportedAt);
    });

    await check('审计导出需鉴权', async function () {
      const r = await request(port, 'GET', '/api/model-training/audit/export?format=csv');
      assert.strictEqual(r.status, 401);
    });
  } finally {
    try {
      if (dsId) await request(port, 'POST', '/api/model-training/datasets/delete', { headers: { Cookie: cookie }, body: { id: dsId } });
      if (redactId) await request(port, 'POST', '/api/model-training/datasets/delete', { headers: { Cookie: cookie }, body: { id: redactId } });
    } catch (e) {}
    child.kill();
    // 清理测试期间新建但未删干净的文件，不触碰原有文件
    try {
      for (const f of fs.readdirSync(DS_DIR)) {
        if (!preExisting.has(f)) { try { fs.unlinkSync(path.join(DS_DIR, f)); } catch (e) {} }
      }
    } catch (e) {}
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });
