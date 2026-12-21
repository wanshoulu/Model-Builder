/**
 * 通知中心（Webhook 推送）：训练 / 评估 / 推理服务状态事件的出站通知。
 *
 * 配置存 data/model-training/settings.json（经 json-store 原子写）：
 *   { webhooks: [{ id, name, type, url, events, enabled }], deliveries: [...] }
 *
 * type: generic（通用 JSON）、feishu（飞书自定义机器人）、dingtalk（钉钉）、
 *       wechat（企业微信）、slack（Slack Incoming Webhook）。
 * 推送采用 fire-and-forget：失败只记 deliveries，不影响主流程。
 */
'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const path = require('node:path');
const STORE = require('./json-store');

const SETTINGS_FILE = path.join(__dirname, '..', 'data', 'model-training', 'settings.json');
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_SMTP_TIMEOUT_MS = 8000;
const MAX_DELIVERIES = 50;

const EVENTS = [
  { id: 'job.completed', label: '训练任务完成' },
  { id: 'job.failed', label: '训练任务失败' },
  { id: 'job.stopped', label: '训练任务已停止' },
  { id: 'eval.completed', label: '评估完成' },
  { id: 'eval.failed', label: '评估失败' },
  { id: 'service.failed', label: '推理服务失败' },
];
const EVENT_IDS = EVENTS.map(function (e) { return e.id; });
const WEBHOOK_TYPES = [
  { id: 'generic', label: '通用 JSON' },
  { id: 'feishu', label: '飞书机器人' },
  { id: 'dingtalk', label: '钉钉机器人' },
  { id: 'wechat', label: '企业微信机器人' },
  { id: 'slack', label: 'Slack' },
];
const TYPE_IDS = WEBHOOK_TYPES.map(function (t) { return t.id; });

function readSettings() {
  const raw = STORE.readJson(SETTINGS_FILE, {});
  const s = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  return {
    webhooks: Array.isArray(s.webhooks) ? s.webhooks : [],
    deliveries: Array.isArray(s.deliveries) ? s.deliveries : [],
    email: (s.email && typeof s.email === 'object' && !Array.isArray(s.email)) ? s.email : null,
  };
}

/** 掩码展示：保留协议+主机+末 4 位，隐藏 webhook token */
function maskUrl(url) {
  const s = String(url || '');
  try {
    const u = new URL(s);
    const tail = u.pathname.replace(/\/+$/, '').slice(-4);
    return u.protocol + '//' + u.host + '/…' + tail;
  } catch (e) {
    return s.length > 10 ? s.slice(0, 6) + '…' + s.slice(-4) : '…';
  }
}

function normalizeWebhook(w, prev) {
  const o = w && typeof w === 'object' ? w : {};
  const url = String(o.url == null ? '' : o.url).trim();
  const existing = prev || {};
  if (url && !/^https?:\/\/[^\s]+$/i.test(url)) throw new Error('webhook 地址必须是 http(s) URL');
  if (!url && !existing.url) throw new Error('webhook 地址不能为空');
  const type = TYPE_IDS.indexOf(o.type) >= 0 ? o.type : 'generic';
  let events = Array.isArray(o.events) ? o.events.filter(function (e) { return EVENT_IDS.indexOf(e) >= 0; }) : null;
  if (!events || !events.length) events = EVENT_IDS.slice();
  const secretIn = o.secret == null ? '' : String(o.secret).trim();
  if (secretIn && secretIn.length > 200) throw new Error('加签密钥过长（最多 200 字符）');
  return {
    id: (o.id && /^[A-Za-z0-9._-]{1,64}$/.test(String(o.id))) ? String(o.id) : (existing.id || 'wh-' + crypto.randomBytes(4).toString('hex')),
    name: String(o.name == null ? (existing.name || '') : o.name).trim().slice(0, 60) || '未命名 webhook',
    type: type,
    url: url || existing.url,
    secret: secretIn || existing.secret || '',
    events: events,
    enabled: o.enabled === undefined ? true : !!o.enabled,
    createdAt: existing.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
}

/** 保存 webhook 列表（url 留空时沿用同 id 旧值，便于前端只显示掩码） */
function saveWebhooks(input) {
  const cur = readSettings();
  const list = Array.isArray(input) ? input : [];
  if (list.length > 20) throw new Error('webhook 数量上限 20 条');
  const prevById = {};
  cur.webhooks.forEach(function (w) { if (w && w.id) prevById[w.id] = w; });
  const next = list.map(function (w) {
    return normalizeWebhook(w, w && w.id ? prevById[w.id] : null);
  });
  const settings = { webhooks: next, deliveries: cur.deliveries, email: cur.email };
  STORE.writeJsonSync(SETTINGS_FILE, settings);
  return settleWebhooks(next);
}

/** 对外（API/前端）视图：url 掩码 */
function settleWebhooks(list) {
  return list.map(function (w) {
    return {
      id: w.id, name: w.name, type: w.type, urlMasked: maskUrl(w.url),
      hasSecret: !!w.secret,
      events: w.events, enabled: w.enabled, createdAt: w.createdAt, updatedAt: w.updatedAt,
    };
  });
}

function listWebhooks() { return settleWebhooks(readSettings().webhooks); }
function listDeliveries() { return readSettings().deliveries.slice(0, MAX_DELIVERIES); }

/** 邮件通道配置归一化：SMTP 主机/端口/加密/账号/收件人/事件 */
function normalizeEmail(input, prev) {
  const o = input && typeof input === 'object' ? input : {};
  const existing = prev || {};
  const enabled = o.enabled === undefined ? !!existing.enabled : !!o.enabled;
  const host = String(o.host == null ? (existing.host || '') : o.host).trim().slice(0, 200);
  const port = Math.max(1, Math.min(parseInt(o.port, 10) || parseInt(existing.port, 10) || 0, 65535));
  const secure = o.secure === undefined
    ? (existing.secure !== undefined ? !!existing.secure : port === 465)
    : !!o.secure;
  const user = String(o.user == null ? (existing.user || '') : o.user).trim().slice(0, 200);
  const passIn = o.pass == null ? '' : String(o.pass);
  if (passIn.length > 500) throw new Error('邮箱密码过长（最多 500 字符）');
  const pass = passIn || existing.pass || '';
  const from = String(o.from == null ? (existing.from || '') : o.from).trim().slice(0, 200) || user || 'model-builder@localhost';
  let toRaw = o.to == null ? existing.to : o.to;
  if (Array.isArray(toRaw)) toRaw = toRaw.join(',');
  const to = String(toRaw || '').split(/[,;\s]+/).map(function (s) { return s.trim(); })
    .filter(function (s) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s); }).slice(0, 20);
  let events = Array.isArray(o.events) ? o.events.filter(function (e) { return EVENT_IDS.indexOf(e) >= 0; }) : null;
  if (!events || !events.length) events = (existing.events && existing.events.length) ? existing.events : EVENT_IDS.slice();
  const finalPort = port || (secure ? 465 : 25);
  if (enabled || host) {
    if (!host) throw new Error('SMTP 主机不能为空');
    if (/\s/.test(host)) throw new Error('SMTP 主机格式非法');
    if (!to.length) throw new Error('收件人不能为空（需为合法邮箱地址）');
  }
  return { enabled: enabled, host: host, port: finalPort, secure: secure, user: user, pass: pass, from: from, to: to, events: events };
}

/** 对外视图：密码只返回是否已配置 */
function settleEmail(e) {
  if (!e) return null;
  return {
    enabled: !!e.enabled, host: e.host || '', port: e.port || 0, secure: !!e.secure,
    user: e.user || '', hasPassword: !!e.pass, from: e.from || '',
    to: Array.isArray(e.to) ? e.to.slice() : [], events: Array.isArray(e.events) ? e.events.slice() : [],
  };
}

function listEmail() { return settleEmail(readSettings().email); }

function saveEmail(input) {
  const cur = readSettings();
  const email = normalizeEmail(input, cur.email);
  STORE.writeJsonSync(SETTINGS_FILE, { webhooks: cur.webhooks, deliveries: cur.deliveries, email: email });
  return settleEmail(email);
}

function fmtNum(v, digits) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  return n.toFixed(digits == null ? 4 : digits).replace(/\.?0+$/, '');
}

/** 事件 → 通知标题与正文（向发送内容提供可读摘要） */
function describeEvent(event, data) {
  const d = data || {};
  const name = d.jobName || d.name || d.jobId || d.id || '';
  if (event === 'job.completed') {
    let text = '任务 ' + (d.jobId || '') + (d.datasetName ? ' · 数据集 ' + d.datasetName : '') + ' 已完成';
    if (d.loss != null) text += '；最终 loss ' + fmtNum(d.loss);
    if (d.progress && d.progress.percent != null) text += '；进度 ' + d.progress.percent + '%';
    return { title: '训练任务完成：' + name, text: text };
  }
  if (event === 'job.failed') {
    return { title: '训练任务失败：' + name, text: '任务 ' + (d.jobId || '') + ' 训练失败' + (d.serverLabel ? '（服务器 ' + d.serverLabel + '）' : '') + '，请查看日志排查。' };
  }
  if (event === 'job.stopped') {
    return { title: '训练任务已停止：' + name, text: '任务 ' + (d.jobId || '') + ' 已被停止。' };
  }
  if (event === 'eval.completed') {
    const ev = d.evaluation || {};
    const m = ev.metrics || {};
    let text = '任务 ' + (d.jobId || '') + ' 评估完成';
    if (ev.engine) text += '（' + ev.engine + '）';
    if (m.taskType === 'classification') {
      if (m.accuracy != null) text += '；accuracy ' + fmtNum(m.accuracy);
      if (m.macroF1 != null) text += '；macro-F1 ' + fmtNum(m.macroF1);
    } else {
      if (m.exactMatch != null) text += '；exact_match ' + fmtNum(m.exactMatch);
      if (m.rougeL != null) text += '；ROUGE-L ' + fmtNum(m.rougeL);
    }
    if (m.n != null) text += '；n=' + m.n;
    if (ev.evalDataset && ev.evalDataset.name) text += '；评估集 ' + ev.evalDataset.name;
    if (ev.judge && ev.judge.status === 'succeeded' && ev.judge.passRate != null) {
      text += '；LLM 评审通过率 ' + fmtNum(ev.judge.passRate);
    }
    return { title: '评估完成：' + name, text: text };
  }
  if (event === 'eval.failed') {
    return { title: '评估失败：' + name, text: '任务 ' + (d.jobId || '') + ' 评估失败：' + String(d.error || '未知错误').slice(0, 300) };
  }
  if (event === 'service.failed') {
    return { title: '推理服务失败：' + name, text: '服务 ' + (d.serviceId || '') + (d.engine ? '（' + d.engine + '）' : '') + ' 运行失败：' + String(d.error || '未知错误').slice(0, 300) };
  }
  return { title: '通知：' + (event || '事件'), text: '收到事件 ' + (event || '') + '：' + JSON.stringify(d).slice(0, 300) };
}

/** 按平台格式组装请求体 */
function formatPayload(type, event, title, text, data) {
  const content = '【Model Builder】' + title + '\n' + text;
  if (type === 'feishu') return { msg_type: 'text', content: { text: content } };
  if (type === 'dingtalk' || type === 'wechat') return { msgtype: 'text', text: { content: content } };
  if (type === 'slack') return { text: content };
  return { event: event, title: title, text: text, data: data || {}, at: new Date().toISOString() };
}

/** 钉钉加签：URL 追加 timestamp（毫秒）与 sign=Base64(HMAC-SHA256(secret, timestamp+"\n"+secret)) */
function signDingTalkUrl(url, secret, timestamp) {
  const ts = String(timestamp == null ? Date.now() : timestamp);
  const sign = crypto.createHmac('sha256', String(secret)).update(ts + '\n' + String(secret), 'utf8').digest('base64');
  const u = new URL(url);
  u.searchParams.set('timestamp', ts);
  u.searchParams.set('sign', sign);
  return u.toString();
}

/** 飞书加签：请求体追加 timestamp（秒）与 sign=Base64(HMAC-SHA256(secret, timestamp+"\n"+secret)) */
function signFeishuPayload(payload, secret, timestamp) {
  const ts = String(Math.floor((timestamp == null ? Date.now() : Number(timestamp)) / 1000));
  const sign = crypto.createHmac('sha256', String(secret)).update(ts + '\n' + String(secret), 'utf8').digest('base64');
  return Object.assign({}, payload, { timestamp: ts, sign: sign });
}

/** 按 webhook 配置对请求做签名（钉钉签名进 URL，飞书签名进请求体） */
function prepareSend(w, payload, timestamp) {
  let url = w.url, body = payload;
  if (w.secret) {
    if (w.type === 'dingtalk') url = signDingTalkUrl(w.url, w.secret, timestamp);
    else if (w.type === 'feishu') body = signFeishuPayload(payload, w.secret, timestamp);
  }
  return { url: url, payload: body };
}

/** 发送一次 HTTP POST（JSON），不抛错，返回 { ok, status, error } */
function sendWebhook(url, payload, opts) {
  const o = opts || {};
  const timeoutMs = Number(o.timeoutMs) || DEFAULT_TIMEOUT_MS;
  return new Promise(function (resolve) {
    let target;
    try { target = new URL(url); } catch (e) { return resolve({ ok: false, status: 0, error: 'URL 非法' }); }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      return resolve({ ok: false, status: 0, error: '仅支持 http/https' });
    }
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const lib = target.protocol === 'https:' ? https : http;
    let settled = false;
    function done(r) { if (settled) return; settled = true; resolve(r); }
    let req;
    try {
      req = lib.request({
        protocol: target.protocol, hostname: target.hostname, port: target.port || undefined,
        path: target.pathname + target.search, method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length },
        timeout: timeoutMs,
      }, function (res) {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', function (c) { if (text.length < 2000) text += c; });
        res.on('end', function () {
          const ok = res.statusCode >= 200 && res.statusCode < 300;
          done({ ok: ok, status: res.statusCode || 0, error: ok ? null : ('HTTP ' + res.statusCode + ' ' + text.slice(0, 200)).trim() });
        });
      });
    } catch (e) {
      return done({ ok: false, status: 0, error: String((e && e.message) || e) });
    }
    req.on('timeout', function () { req.destroy(new Error('timeout ' + timeoutMs + 'ms')); });
    req.on('error', function (e) { done({ ok: false, status: 0, error: String((e && e.message) || e) }); });
    req.end(body);
  });
}

/**
 * 最小 SMTP 客户端（net/tls，无外部依赖）：
 * 支持直连 TLS（secure=true，如 465）与明文 / STARTTLS 升级（如 25 / 587），
 * 支持 AUTH LOGIN（有 user 时）、多收件人、UTF-8 主题与正文（base64 编码）。
 */
function smtpConnect(opts) {
  const host = opts.host, port = opts.port, secure = !!opts.secure;
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_SMTP_TIMEOUT_MS;
  return new Promise(function (resolve, reject) {
    let socket = null, buf = '', lines = [], queue = [], waiter = null, failed = null, settled = false;

    function fail(err) {
      if (!failed) failed = err instanceof Error ? err : new Error(String(err));
      if (waiter) { const w = waiter; waiter = null; w.reject(failed); }
      if (!settled) { settled = true; reject(failed); }
    }
    function flush() {
      while (true) {
        const i = buf.indexOf('\n');
        if (i < 0) break;
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        lines.push(line);
        const m = line.match(/^(\d{3})([ -])/);
        if (m && m[2] === ' ') {
          const resp = { code: parseInt(m[1], 10), text: lines.join('\n') };
          lines = [];
          if (waiter) { const w = waiter; waiter = null; w.resolve(resp); }
          else queue.push(resp);
        }
      }
    }
    function onData(c) { buf += c.toString('utf8'); flush(); }
    function onError(e) { fail(e); }
    function onTimeout() { fail(new Error('SMTP 超时（' + timeoutMs + 'ms）')); }
    function onClose() { if (!failed) fail(new Error('SMTP 连接已关闭')); }
    function bind(sock) {
      socket = sock;
      sock.setTimeout(timeoutMs);
      sock.on('data', onData);
      sock.on('error', onError);
      sock.on('timeout', onTimeout);
      sock.on('close', onClose);
    }
    function unbind(sock) {
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      sock.removeListener('timeout', onTimeout);
      sock.removeListener('close', onClose);
    }
    function connected() {
      if (settled) return;
      settled = true;
      resolve({
        readResponse: function () {
          if (queue.length) return Promise.resolve(queue.shift());
          if (failed) return Promise.reject(failed);
          return new Promise(function (res, rej) { waiter = { resolve: res, reject: rej }; });
        },
        send: function (line) {
          if (failed) return Promise.reject(failed);
          return new Promise(function (res, rej) {
            try {
              socket.write(line + '\r\n', function (err) { if (err) rej(err); else res(); });
            } catch (e) { rej(e); }
          });
        },
        cmd: async function (line) {
          await this.send(line);
          return this.readResponse();
        },
        upgradeTls: function () {
          return new Promise(function (res, rej) {
            const old = socket;
            unbind(old);
            const t = tls.connect({ socket: old, servername: host }, function () { bind(t); res(); });
            t.once('error', function (e) { rej(e); });
          });
        },
        close: function () { try { socket.end(); } catch (e) { /* ignore */ } },
        destroy: function () { try { socket.destroy(); } catch (e) { /* ignore */ } },
      });
    }
    let sock;
    if (secure) sock = tls.connect({ host: host, port: port, servername: host }, connected);
    else sock = net.connect({ host: host, port: port }, connected);
    bind(sock);
  });
}

/** 发送一封纯文本邮件；不抛错，返回 { ok, status, error } */
async function sendMail(cfg, subject, text, opts) {
  const o = opts || {};
  const timeoutMs = Number(o.timeoutMs) || DEFAULT_SMTP_TIMEOUT_MS;
  const port = cfg.port || (cfg.secure ? 465 : 25);
  let client = null;
  try {
    client = await smtpConnect({ host: cfg.host, port: port, secure: !!cfg.secure, timeoutMs: timeoutMs });
    const greet = await client.readResponse();
    if (greet.code !== 220) throw new Error('SMTP 握手失败：' + greet.code);
    let ehlo = await client.cmd('EHLO model-builder');
    if (ehlo.code !== 250) throw new Error('SMTP EHLO 失败：' + ehlo.code);
    if (!cfg.secure && /STARTTLS/i.test(ehlo.text)) {
      const r = await client.cmd('STARTTLS');
      if (r.code !== 220) throw new Error('SMTP STARTTLS 失败：' + r.code);
      await client.upgradeTls();
      ehlo = await client.cmd('EHLO model-builder');
      if (ehlo.code !== 250) throw new Error('SMTP EHLO 失败：' + ehlo.code);
    }
    if (cfg.user) {
      const a1 = await client.cmd('AUTH LOGIN');
      if (a1.code !== 334) throw new Error('SMTP AUTH LOGIN 失败：' + a1.code);
      const a2 = await client.cmd(Buffer.from(String(cfg.user), 'utf8').toString('base64'));
      if (a2.code !== 334) throw new Error('SMTP 用户名认证失败：' + a2.code);
      const a3 = await client.cmd(Buffer.from(String(cfg.pass || ''), 'utf8').toString('base64'));
      if (a3.code !== 235) throw new Error('SMTP 认证失败：' + a3.code);
    }
    const from = cfg.from || cfg.user || 'model-builder@localhost';
    const mf = await client.cmd('MAIL FROM:<' + from + '>');
    if (mf.code !== 250) throw new Error('SMTP MAIL FROM 失败：' + mf.code);
    for (const to of (cfg.to || [])) {
      const rc = await client.cmd('RCPT TO:<' + to + '>');
      if (rc.code !== 250 && rc.code !== 251) throw new Error('SMTP RCPT TO 失败：' + rc.code);
    }
    const dataResp = await client.cmd('DATA');
    if (dataResp.code !== 354) throw new Error('SMTP DATA 失败：' + dataResp.code);
    const b64 = Buffer.from(String(text || ''), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
    const message = [
      'From: <' + from + '>',
      'To: ' + (cfg.to || []).join(', '),
      'Subject: =?UTF-8?B?' + Buffer.from(String(subject || ''), 'utf8').toString('base64') + '?=',
      'Date: ' + new Date().toUTCString(),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      b64,
      '',
    ].join('\r\n');
    await client.send(message + '.');
    const done = await client.readResponse();
    if (done.code !== 250) throw new Error('SMTP 发送失败：' + done.code);
    await client.cmd('QUIT').catch(function () {});
    client.close();
    return { ok: true, status: done.code, error: null };
  } catch (e) {
    if (client) { try { client.destroy(); } catch (err) { /* ignore */ } }
    return { ok: false, status: 0, error: String((e && e.message) || e).slice(0, 300) };
  }
}

function recordDeliveries(items) {
  if (!items || !items.length) return;
  try {
    STORE.updateJsonSync(SETTINGS_FILE, { webhooks: [], deliveries: [] }, function (cur) {
      const s = (cur && typeof cur === 'object' && !Array.isArray(cur)) ? cur : {};
      const deliveries = Array.isArray(s.deliveries) ? s.deliveries.slice() : [];
      items.forEach(function (it) { deliveries.unshift(it); });
      if (deliveries.length > MAX_DELIVERIES) deliveries.length = MAX_DELIVERIES;
      return { webhooks: Array.isArray(s.webhooks) ? s.webhooks : [], deliveries: deliveries, email: s.email };
    });
  } catch (e) { /* 记录失败不影响发送 */ }
}

/**
 * 广播事件到所有启用且订阅该事件的 webhook。返回每条发送结果数组。
 * 调用方可 fire-and-forget（不 await）；内部已捕获所有错误。
 */
async function emit(event, data, opts) {
  const o = opts || {};
  const settings = readSettings();
  const targets = settings.webhooks.filter(function (w) {
    return w && w.enabled !== false && Array.isArray(w.events) && w.events.indexOf(event) >= 0;
  });
  const emailCfg = settings.email;
  const emailOn = !!(emailCfg && emailCfg.enabled && emailCfg.host && Array.isArray(emailCfg.to) && emailCfg.to.length &&
    Array.isArray(emailCfg.events) && emailCfg.events.indexOf(event) >= 0);
  if (!targets.length && !emailOn) return [];
  const d = describeEvent(event, data);
  const results = await Promise.all(targets.map(async function (w) {
    const payload = formatPayload(w.type, event, d.title, d.text, data);
    const prep = prepareSend(w, payload);
    const r = await sendWebhook(prep.url, prep.payload, o);
    return {
      id: 'dl-' + crypto.randomBytes(4).toString('hex'),
      at: Date.now(), event: event, webhookId: w.id, webhookName: w.name,
      type: w.type, ok: !!r.ok, status: r.status || 0, error: r.error ? String(r.error).slice(0, 300) : null,
      title: d.title,
    };
  }));
  if (emailOn) {
    const r = await sendMail(emailCfg, '【Model Builder】' + d.title, d.title + '\n' + d.text, o);
    results.push({
      id: 'dl-' + crypto.randomBytes(4).toString('hex'), at: Date.now(), event: event,
      webhookId: 'email', webhookName: '邮件通知', type: 'email', ok: !!r.ok,
      status: r.status || 0, error: r.error ? String(r.error).slice(0, 300) : null, title: d.title,
    });
  }
  recordDeliveries(results);
  return results;
}

/** 发送一条测试通知到指定 webhook（不要求订阅事件） */
async function testWebhook(id, opts) {
  const settings = readSettings();
  const w = settings.webhooks.find(function (x) { return x && x.id === id; });
  if (!w) throw new Error('webhook 不存在');
  const title = '测试通知';
  const text = '这是一条来自 Model Builder 的测试通知（配置已生效）。';
  const payload = formatPayload(w.type, 'test', title, text, { test: true });
  const prep = prepareSend(w, payload);
  const r = await sendWebhook(prep.url, prep.payload, opts);
  recordDeliveries([{
    id: 'dl-' + crypto.randomBytes(4).toString('hex'), at: Date.now(), event: 'test',
    webhookId: w.id, webhookName: w.name, type: w.type, ok: !!r.ok,
    status: r.status || 0, error: r.error ? String(r.error).slice(0, 300) : null, title: title,
  }]);
  return r;
}

/** 发送一封测试邮件（使用已保存的邮件配置，不要求订阅事件） */
async function testEmail(opts) {
  const email = readSettings().email;
  if (!email || !email.host || !Array.isArray(email.to) || !email.to.length) {
    throw new Error('邮件通知尚未配置（需要 SMTP 主机与收件人）');
  }
  const title = '测试通知';
  const text = '这是一条来自 Model Builder 的测试邮件（配置已生效）。';
  const r = await sendMail(email, '【Model Builder】' + title, title + '\n' + text, opts);
  recordDeliveries([{
    id: 'dl-' + crypto.randomBytes(4).toString('hex'), at: Date.now(), event: 'test',
    webhookId: 'email', webhookName: '邮件通知', type: 'email', ok: !!r.ok,
    status: r.status || 0, error: r.error ? String(r.error).slice(0, 300) : null, title: title,
  }]);
  return r;
}

module.exports = {
  SETTINGS_FILE, DEFAULT_TIMEOUT_MS, MAX_DELIVERIES,
  EVENTS, WEBHOOK_TYPES, maskUrl, readSettings, saveWebhooks, listWebhooks, listDeliveries,
  describeEvent, formatPayload, sendWebhook, emit, testWebhook,
  signDingTalkUrl, signFeishuPayload, prepareSend,
  normalizeEmail, settleEmail, listEmail, saveEmail, sendMail, smtpConnect, testEmail,
};
