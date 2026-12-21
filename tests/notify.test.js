/**
 * 通知中心（Webhook）回归测试：载荷格式、事件文案、URL 掩码、配置校验、真实 HTTP 发送、
 * 事件路由与投递记录、测试通知。全部用本地临时 HTTP 服务，不依赖外网。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const N = require('../routes/notify');

const settingsFile = N.SETTINGS_FILE;
let backup = null;
let hadBackup = false;
try { backup = fs.readFileSync(settingsFile, 'utf8'); hadBackup = true; } catch (e) { hadBackup = false; }

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}

function resetSettings() {
  try { fs.unlinkSync(settingsFile); } catch (e) {}
}

function startServer(handler) {
  return new Promise(function (resolve) {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', function () { resolve({ server: server, port: server.address().port }); });
  });
}

function closeServer(server) {
  return new Promise(function (resolve) { server.close(function () { resolve(); }); });
}

function readBody(req) {
  return new Promise(function (resolve) {
    let s = '';
    req.setEncoding('utf8');
    req.on('data', function (c) { s += c; });
    req.on('end', function () { resolve(s); });
  });
}

(async function main() {
  await check('事件与平台常量齐全', async function () {
    for (const id of ['job.completed', 'job.failed', 'job.stopped', 'eval.completed', 'eval.failed', 'service.failed']) {
      assert.ok(N.EVENTS.some(function (e) { return e.id === id; }), 'missing event ' + id);
    }
    assert.deepStrictEqual(N.WEBHOOK_TYPES.map(function (t) { return t.id; }), ['generic', 'feishu', 'dingtalk', 'wechat', 'slack']);
  });

  await check('formatPayload 各平台格式', async function () {
    const g = N.formatPayload('generic', 'job.completed', 'T', 'X', { a: 1 });
    assert.strictEqual(g.event, 'job.completed'); assert.strictEqual(g.title, 'T'); assert.strictEqual(g.data.a, 1); assert.ok(g.at);
    const f = N.formatPayload('feishu', 'test', 'T', 'X', {});
    assert.strictEqual(f.msg_type, 'text'); assert.ok(f.content.text.indexOf('【Model Builder】T') === 0);
    const d = N.formatPayload('dingtalk', 'test', 'T', 'X', {});
    assert.strictEqual(d.msgtype, 'text'); assert.ok(d.text.content.indexOf('X') >= 0);
    const w = N.formatPayload('wechat', 'test', 'T', 'X', {});
    assert.strictEqual(w.msgtype, 'text');
    const s = N.formatPayload('slack', 'test', 'T', 'X', {});
    assert.ok(typeof s.text === 'string' && s.text.indexOf('T') >= 0);
  });

  await check('describeEvent 各事件文案', async function () {
    const c = N.describeEvent('job.completed', { jobId: 'job-1', jobName: 'A', loss: 0.5, progress: { percent: 100 } });
    assert.ok(c.title.indexOf('训练任务完成') >= 0 && c.text.indexOf('0.5') >= 0 && c.text.indexOf('100%') >= 0);
    const f = N.describeEvent('job.failed', { jobId: 'job-1', jobName: 'A', serverLabel: 'gpu1' });
    assert.ok(f.title.indexOf('训练任务失败') >= 0 && f.text.indexOf('gpu1') >= 0);
    const st = N.describeEvent('job.stopped', { jobId: 'job-1', jobName: 'A' });
    assert.ok(st.title.indexOf('停止') >= 0);
    const ec = N.describeEvent('eval.completed', {
      jobId: 'job-1', jobName: 'A',
      evaluation: {
        engine: 'llamafactory', metrics: { taskType: 'classification', accuracy: 0.9, macroF1: 0.85, n: 20 },
        evalDataset: { name: 'dev' }, judge: { status: 'succeeded', passRate: 1 },
      },
    });
    assert.ok(ec.text.indexOf('accuracy 0.9') >= 0 && ec.text.indexOf('macro-F1 0.85') >= 0 && ec.text.indexOf('n=20') >= 0);
    assert.ok(ec.text.indexOf('评估集 dev') >= 0 && ec.text.indexOf('LLM 评审通过率 1') >= 0);
    const eq = N.describeEvent('eval.completed', {
      jobId: 'j', jobName: 'A', evaluation: { engine: 'kev', metrics: { taskType: 'qa', exactMatch: 0.4, rougeL: 0.6, n: 5 } },
    });
    assert.ok(eq.text.indexOf('exact_match 0.4') >= 0 && eq.text.indexOf('ROUGE-L 0.6') >= 0);
    const ef = N.describeEvent('eval.failed', { jobId: 'job-1', error: 'boom' });
    assert.ok(ef.text.indexOf('boom') >= 0);
    const sf = N.describeEvent('service.failed', { serviceId: 'svc-1', engine: 'vllm', error: 'CUDA OOM' });
    assert.ok(sf.title.indexOf('推理服务失败') >= 0 && sf.text.indexOf('CUDA OOM') >= 0 && sf.text.indexOf('vllm') >= 0);
  });

  await check('maskUrl 隐藏 webhook token', async function () {
    const m = N.maskUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc123def456');
    assert.ok(m.indexOf('abc123def456') < 0 && m.indexOf('open.feishu.cn') >= 0 && m.indexOf('f456') >= 0);
    assert.strictEqual(N.maskUrl('not a url'), '…');
  });

  await check('saveWebhooks 校验与合并', async function () {
    resetSettings();
    assert.throws(function () { N.saveWebhooks([{ name: 'x', url: 'ftp://a' }]); }, /http/);
    assert.throws(function () { N.saveWebhooks([{ name: 'x' }]); }, /不能为空/);
    const many = [];
    for (let i = 0; i < 21; i++) many.push({ id: 'w' + i, name: 'n', url: 'http://127.0.0.1:1/hook' });
    assert.throws(function () { N.saveWebhooks(many); }, /上限/);
    const saved = N.saveWebhooks([{ id: 'w1', name: '飞书', type: 'feishu', url: 'http://127.0.0.1:1/hook', events: ['job.completed', 'bogus'] }]);
    assert.strictEqual(saved.length, 1);
    assert.deepStrictEqual(saved[0].events, ['job.completed']);
    assert.ok(saved[0].urlMasked.indexOf('http://127.0.0.1:1') >= 0);
    assert.ok(!('url' in saved[0]), 'url 不应出现在对外视图');
    // url 留空沿用旧值
    const saved2 = N.saveWebhooks([{ id: 'w1', name: '飞书改', type: 'feishu', events: ['job.failed'] }]);
    assert.strictEqual(saved2[0].name, '飞书改');
    assert.ok(saved2[0].urlMasked.indexOf('http://127.0.0.1:1') >= 0);
    assert.deepStrictEqual(saved2[0].events, ['job.failed']);
    // 未知事件清空 → 全部事件
    const saved3 = N.saveWebhooks([{ id: 'w1', url: '', events: ['nope'] }]);
    assert.ok(saved3[0].events.length === N.EVENTS.length);
  });

  await check('Webhook 加签：钉钉 URL 签名 / 飞书请求体签名 / 密钥掩码与沿用', async function () {
    const crypto = require('node:crypto');
    const ts = 1700000000000;
    const u = N.signDingTalkUrl('https://oapi.dingtalk.com/robot/send?access_token=abc', 'SECxyz', ts);
    const pu = new URL(u);
    assert.strictEqual(pu.searchParams.get('access_token'), 'abc');
    assert.strictEqual(pu.searchParams.get('timestamp'), String(ts));
    const expectSign = crypto.createHmac('sha256', 'SECxyz').update(ts + '\n' + 'SECxyz').digest('base64');
    assert.strictEqual(pu.searchParams.get('sign'), expectSign);
    const fp = N.signFeishuPayload({ msg_type: 'text', content: { text: 'hi' } }, 'SECxyz', ts);
    const tsSec = String(Math.floor(ts / 1000));
    assert.strictEqual(fp.timestamp, tsSec);
    assert.strictEqual(fp.sign, crypto.createHmac('sha256', 'SECxyz').update(tsSec + '\n' + 'SECxyz').digest('base64'));
    assert.strictEqual(fp.msg_type, 'text');
    const pd = N.prepareSend({ type: 'dingtalk', url: 'https://oapi.dingtalk.com/robot/send?access_token=abc', secret: 'SECxyz' }, {}, ts);
    assert.ok(pd.url.indexOf('sign=') > 0);
    const pf = N.prepareSend({ type: 'feishu', url: 'https://open.feishu.cn/hook', secret: 'SECxyz' }, { msg_type: 'text' }, ts);
    assert.strictEqual(pf.url, 'https://open.feishu.cn/hook');
    assert.ok(pf.payload.sign);
    const pg = N.prepareSend({ type: 'generic', url: 'https://example.com/h', secret: 'SECxyz' }, { a: 1 }, ts);
    assert.strictEqual(pg.url, 'https://example.com/h');
    assert.deepStrictEqual(pg.payload, { a: 1 });
    resetSettings();
    const saved = N.saveWebhooks([{ id: 'w-sec', name: '钉钉', type: 'dingtalk', url: 'http://127.0.0.1:1/hook', secret: 'SECxyz' }]);
    assert.strictEqual(saved[0].hasSecret, true);
    assert.ok(!('secret' in saved[0]), 'secret 不应出现在对外视图');
    const saved2 = N.saveWebhooks([{ id: 'w-sec', name: '钉钉改', type: 'dingtalk', secret: '' }]);
    assert.strictEqual(saved2[0].hasSecret, true);
    assert.strictEqual(N.readSettings().webhooks[0].secret, 'SECxyz');
  });

  await check('真实 HTTP 发送（generic / 2xx 与 500）', async function () {
    const seen = [];
    let mode = 200;
    const srv = await startServer(async function (req, res) {
      const body = await readBody(req);
      seen.push({ url: req.url, body: JSON.parse(body), headers: req.headers });
      res.writeHead(mode, { 'Content-Type': 'application/json' });
      res.end(mode === 200 ? '{"ok":true}' : 'server error');
    });
    try {
      const r1 = await N.sendWebhook('http://127.0.0.1:' + srv.port + '/hook/x', { hello: 1 });
      assert.strictEqual(r1.ok, true); assert.strictEqual(r1.status, 200);
      assert.deepStrictEqual(seen[0].body, { hello: 1 });
      assert.ok(String(seen[0].headers['content-type']).indexOf('application/json') >= 0);
      mode = 500;
      const r2 = await N.sendWebhook('http://127.0.0.1:' + srv.port + '/hook/x', { hello: 2 });
      assert.strictEqual(r2.ok, false); assert.strictEqual(r2.status, 500);
      assert.ok(r2.error.indexOf('500') >= 0);
      const r3 = await N.sendWebhook('ftp://example.com/x', { a: 1 });
      assert.strictEqual(r3.ok, false);
    } finally { await closeServer(srv.server); }
  });

  await check('真实发送加签：钉钉 URL 带 sign，飞书请求体带 sign', async function () {
    resetSettings();
    const crypto = require('node:crypto');
    const seen = [];
    const srv = await startServer(async function (req, res) {
      const body = await readBody(req);
      seen.push({ url: req.url, body: JSON.parse(body) });
      res.writeHead(200); res.end('ok');
    });
    try {
      const base = 'http://127.0.0.1:' + srv.port;
      N.saveWebhooks([
        { id: 'd', name: 'D', type: 'dingtalk', url: base + '/ding?access_token=tok', secret: 'SEC1', events: ['job.completed'] },
        { id: 'f', name: 'F', type: 'feishu', url: base + '/fei', secret: 'SEC2', events: ['job.completed'] },
      ]);
      const results = await N.emit('job.completed', { jobId: 'j', jobName: 'T' });
      assert.strictEqual(results.length, 2);
      assert.ok(results.every(function (r) { return r.ok; }));
      const dReq = seen.find(function (s) { return s.url.indexOf('/ding') === 0; });
      const dUrl = new URL(dReq.url, 'http://127.0.0.1');
      const dTs = dUrl.searchParams.get('timestamp');
      assert.ok(dTs && dUrl.searchParams.get('sign'));
      assert.strictEqual(dUrl.searchParams.get('sign'), crypto.createHmac('sha256', 'SEC1').update(dTs + '\n' + 'SEC1').digest('base64'));
      const fReq = seen.find(function (s) { return s.url === '/fei'; });
      assert.ok(fReq.body.timestamp && fReq.body.sign);
      assert.strictEqual(fReq.body.sign, crypto.createHmac('sha256', 'SEC2').update(fReq.body.timestamp + '\n' + 'SEC2').digest('base64'));
      assert.strictEqual(fReq.body.msg_type, 'text');
    } finally { await closeServer(srv.server); }
  });

  await check('emit 仅路由到启用且订阅的 webhook，并记录投递', async function () {
    resetSettings();
    const seen = [];
    const srv = await startServer(async function (req, res) {
      const body = await readBody(req);
      seen.push(JSON.parse(body));
      res.writeHead(200); res.end('ok');
    });
    try {
      const base = 'http://127.0.0.1:' + srv.port;
      N.saveWebhooks([
        { id: 'a', name: 'A', type: 'generic', url: base + '/a', events: ['job.completed'] },
        { id: 'b', name: 'B', type: 'feishu', url: base + '/b', events: ['job.completed'], enabled: false },
        { id: 'c', name: 'C', type: 'generic', url: base + '/c', events: ['job.failed'] },
      ]);
      const results = await N.emit('job.completed', { jobId: 'job-1', jobName: 'T', loss: 0.25 });
      assert.strictEqual(results.length, 1);
      assert.strictEqual(results[0].webhookId, 'a');
      assert.strictEqual(results[0].ok, true);
      assert.strictEqual(seen.length, 1);
      assert.strictEqual(seen[0].event, 'job.completed');
      assert.ok(seen[0].text.indexOf('0.25') >= 0);
      const dels = N.listDeliveries();
      assert.ok(dels.length >= 1 && dels[0].webhookId === 'a' && dels[0].ok === true);
      // 没有订阅者时不发送
      const none = await N.emit('service.failed', { serviceId: 's' });
      assert.strictEqual(none.length, 0);
      // 失败也记录 delivery 且不抛出
      N.saveWebhooks([{ id: 'bad', name: 'Bad', url: 'http://127.0.0.1:1/hook', events: ['job.failed'] }]);
      const failed = await N.emit('job.failed', { jobId: 'job-2', jobName: 'T2' }, { timeoutMs: 800 });
      assert.strictEqual(failed.length, 1);
      assert.strictEqual(failed[0].ok, false);
      assert.ok(N.listDeliveries()[0].ok === false);
    } finally { await closeServer(srv.server); }
  });

  await check('testWebhook 发送测试通知并记录', async function () {
    resetSettings();
    const seen = [];
    const srv = await startServer(async function (req, res) {
      seen.push(JSON.parse(await readBody(req)));
      res.writeHead(200); res.end('ok');
    });
    try {
      const base = 'http://127.0.0.1:' + srv.port;
      N.saveWebhooks([{ id: 't1', name: 'T', type: 'dingtalk', url: base + '/hook', events: ['eval.failed'] }]);
      const r = await N.testWebhook('t1');
      assert.strictEqual(r.ok, true);
      assert.strictEqual(seen.length, 1);
      assert.strictEqual(seen[0].msgtype, 'text');
      assert.ok(seen[0].text.content.indexOf('测试通知') >= 0);
      const del = N.listDeliveries();
      assert.strictEqual(del[0].event, 'test');
      assert.strictEqual(del[0].webhookId, 't1');
      await assert.rejects(function () { return N.testWebhook('nope'); }, /不存在/);
    } finally { await closeServer(srv.server); }
  });

  await check('deliveries 上限 50 条', async function () {
    resetSettings();
    const srv = await startServer(function (req, res) { res.writeHead(200); res.end('ok'); });
    try {
      const base = 'http://127.0.0.1:' + srv.port;
      N.saveWebhooks([{ id: 'a', name: 'A', url: base + '/a', events: ['job.completed'] }]);
      for (let i = 0; i < 55; i++) {
        await N.emit('job.completed', { jobId: 'j' + i, jobName: 'J' + i });
      }
      const dels = N.listDeliveries();
      assert.strictEqual(dels.length, N.MAX_DELIVERIES);
      assert.strictEqual(dels[0].title, '训练任务完成：J54');
    } finally { await closeServer(srv.server); }
  });

  await check('sendWebhook 超时返回失败', async function () {
    const srv = await startServer(function (req, res) { /* 故意不响应 */ });
    try {
      const r = await N.sendWebhook('http://127.0.0.1:' + srv.port + '/slow', { a: 1 }, { timeoutMs: 300 });
      assert.strictEqual(r.ok, false);
      assert.ok(r.error && r.error.indexOf('timeout') >= 0);
    } finally { try { srv.server.closeAllConnections && srv.server.closeAllConnections(); } catch (e) {} await closeServer(srv.server); }
  });

  // 还原测试前的配置
  try {
    if (hadBackup) fs.writeFileSync(settingsFile, backup, 'utf8');
    else { try { fs.unlinkSync(settingsFile); } catch (e) {} }
  } catch (e) {}

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
