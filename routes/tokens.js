'use strict';

// 个人 API token（无依赖）：管理端生成/吊销，明文本只在创建时返回一次，落盘只存 SHA-256。
// 角色：admin（全部）/ member（可读写训练、数据、评估，不能改服务器配置与设置）/ viewer（只读）。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const STORE = require('./json-store');

const TOKENS_FILE = path.join(__dirname, '..', 'data', 'model-training', 'tokens.json');
const ROLES = ['admin', 'member', 'viewer'];
const MAX_TOKENS = 200;
const MAX_ANNOTATOR = 40;

// 与 dataset-review.js 的 cleanAnnotator 保持一致：trim + 折叠空白 + 截断
function cleanAnnotator(name) {
  return String(name == null ? '' : name).trim().replace(/\s+/g, ' ').slice(0, MAX_ANNOTATOR);
}

function load() {
  const data = STORE.readJsonDetailed(TOKENS_FILE, []);
  const v = data.value;
  const list = Array.isArray(v) ? v : (v && Array.isArray(v.tokens) ? v.tokens : []);
  return list.filter(t => t && t.id && t.hash);
}

function save(list) {
  STORE.writeJsonSync(TOKENS_FILE, list.slice(0, MAX_TOKENS));
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw || '')).digest('hex');
}

function publicRecord(t) {
  const expiresAt = Number(t.expiresAt) || 0;
  return {
    id: t.id, name: t.name, role: t.role, prefix: t.prefix, createdAt: t.createdAt,
    lastUsedAt: t.lastUsedAt || 0, expiresAt: expiresAt, expired: !!(expiresAt && expiresAt <= Date.now()),
    annotator: t.annotator || '',
  };
}

function listTokens() {
  return load().map(publicRecord);
}

function createToken(name, role, expiresInDays, annotator) {
  const n = String(name || '').trim();
  if (!n || n.length > 60) return { error: '令牌名称必填且不超过 60 字' };
  const r = ROLES.includes(role) ? role : 'member';
  const boundAnnotator = cleanAnnotator(annotator);
  if (boundAnnotator && r === 'viewer') return { error: '标注员令牌需要「成员」或「管理员」角色' };
  let days = 0;
  if (expiresInDays != null && expiresInDays !== '' && expiresInDays !== 0 && expiresInDays !== '0') {
    days = Number(expiresInDays);
    if (!Number.isFinite(days) || days < 1 || days > 3650) return { error: '有效期需为 1–3650 天（0 表示永不过期）' };
    days = Math.floor(days);
  }
  const raw = 'mb_' + crypto.randomBytes(24).toString('hex');
  const rec = {
    id: 'tk_' + crypto.randomBytes(6).toString('hex'),
    name: n,
    role: r,
    hash: hashToken(raw),
    prefix: raw.slice(0, 10),
    createdAt: Date.now(),
    lastUsedAt: 0,
    expiresAt: days ? Date.now() + days * 86400000 : 0,
    annotator: boundAnnotator,
  };
  const list = load();
  if (list.length >= MAX_TOKENS) return { error: '令牌数量已达上限（' + MAX_TOKENS + '）' };
  list.unshift(rec);
  save(list);
  return { token: raw, record: publicRecord(rec) };
}

function deleteToken(id) {
  const list = load();
  const next = list.filter(t => t.id !== id);
  if (next.length === list.length) return false;
  save(next);
  return true;
}

// 校验个人令牌；命中时返回 { id, name, role }，并节流更新 lastUsedAt
function verifyToken(raw) {
  if (!raw || typeof raw !== 'string' || raw.indexOf('mb_') !== 0) return null;
  const h = hashToken(raw);
  const list = load();
  const hit = list.find(t => t.hash === h);
  if (!hit) return null;
  if (hit.expiresAt && Number(hit.expiresAt) <= Date.now()) return null;
  if (!hit.lastUsedAt || Date.now() - hit.lastUsedAt > 60000) {
    try {
      hit.lastUsedAt = Date.now();
      save(list);
    } catch (e) { /* 忽略节流更新时间写失败 */ }
  }
  return { id: hit.id, name: hit.name, role: hit.role, annotator: hit.annotator || '' };
}

module.exports = { TOKENS_FILE, ROLES, listTokens, createToken, deleteToken, verifyToken, hashToken };
