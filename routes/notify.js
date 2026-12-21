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
const crypto = require('node:crypto');
const path = require('node:path');
const STORE = require('./json-store');

const SETTINGS_FILE = path.join(__dirname, '..', 'data', 'model-training', 'settings.json');
const DEFAULT_TIMEOUT_MS = 5000;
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
  const settings = { webhooks: next, deliveries: cur.deliveries };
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

function recordDeliveries(items) {
  if (!items || !items.length) return;
  try {
    STORE.updateJsonSync(SETTINGS_FILE, { webhooks: [], deliveries: [] }, function (cur) {
      const s = (cur && typeof cur === 'object' && !Array.isArray(cur)) ? cur : {};
      const deliveries = Array.isArray(s.deliveries) ? s.deliveries.slice() : [];
      items.forEach(function (it) { deliveries.unshift(it); });
      if (deliveries.length > MAX_DELIVERIES) deliveries.length = MAX_DELIVERIES;
      return { webhooks: Array.isArray(s.webhooks) ? s.webhooks : [], deliveries: deliveries };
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
  if (!targets.length) return [];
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

module.exports = {
  SETTINGS_FILE, DEFAULT_TIMEOUT_MS, MAX_DELIVERIES,
  EVENTS, WEBHOOK_TYPES, maskUrl, readSettings, saveWebhooks, listWebhooks, listDeliveries,
  describeEvent, formatPayload, sendWebhook, emit, testWebhook,
  signDingTalkUrl, signFeishuPayload, prepareSend,
};
