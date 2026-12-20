'use strict';

const path = require('path');
const STORE = require('./json-store');

const AUDIT_FILE = path.join(__dirname, '..', 'data', 'model-training', 'audit.json');
const MAX_ENTRIES = 2000;
const EVENTS = [
  { id: 'auth.login_ok', label: '登录成功' },
  { id: 'auth.login_failed', label: '登录失败' },
  { id: 'auth.login_blocked', label: '登录被限流' },
  { id: 'api.write', label: '数据变更' },
];

function readEntries() {
  try {
    const v = STORE.readJsonDetailed(AUDIT_FILE, { entries: [] }).value;
    return (v && Array.isArray(v.entries)) ? v.entries : [];
  } catch (e) { return []; }
}

function record(entry) {
  try {
    const item = {
      at: Date.now(),
      event: String((entry && entry.event) || 'api.write'),
      actor: String((entry && entry.actor) || 'admin').slice(0, 64),
      ip: String((entry && entry.ip) || '').slice(0, 64),
      method: String((entry && entry.method) || '').slice(0, 8),
      path: String((entry && entry.path) || '').slice(0, 200),
      status: Number((entry && entry.status) || 0) || 0,
      detail: String((entry && entry.detail) || '').slice(0, 300),
    };
    STORE.updateJsonSync(AUDIT_FILE, { entries: [] }, (cur) => {
      const entries = (cur && Array.isArray(cur.entries)) ? cur.entries : [];
      entries.unshift(item);
      return { entries: entries.slice(0, MAX_ENTRIES) };
    });
    return item;
  } catch (e) {
    console.error('[audit] 写入失败:', e.message);
    return null;
  }
}

function list(filter) {
  filter = filter || {};
  const event = String(filter.event || '');
  const q = String(filter.q || '').toLowerCase();
  let entries = readEntries();
  if (event) entries = entries.filter((e) => e.event === event);
  if (q) entries = entries.filter((e) => (String(e.path || '') + ' ' + String(e.detail || '') + ' ' + String(e.actor || '')).toLowerCase().indexOf(q) >= 0);
  const limit = Math.max(1, Math.min(500, Number(filter.limit) || 200));
  return entries.slice(0, limit);
}

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function toCsv(entries) {
  const head = ['time', 'event', 'actor', 'ip', 'method', 'path', 'status', 'detail'];
  const rows = (entries || []).map((e) => [
    e.at ? new Date(e.at).toISOString() : '', e.event, e.actor, e.ip, e.method, e.path, e.status, e.detail,
  ]);
  return '\uFEFF' + [head].concat(rows).map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

module.exports = { record, list, toCsv, EVENTS, AUDIT_FILE, MAX_ENTRIES };
