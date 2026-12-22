'use strict';

// 多用户账号（无依赖）：用户名 + 密码（scrypt 加盐哈希落盘），角色 admin/member/viewer，
// 可选绑定标注员（annotator，登录后即进入审核/偏好标注的隔离范围）。
// 登录会话：`mt_user` cookie = base64url(payload).HMAC-SHA256(authToken, payload)，无状态、重启不失效；
// 每次请求按当前用户记录取角色，改角色/删用户立即生效。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const STORE = require('./json-store');
const TWOFA = require('./twofactor');

const USERS_FILE = path.join(__dirname, '..', 'data', 'model-training', 'users.json');
const ROLES = ['admin', 'member', 'viewer'];
const MAX_USERS = 200;
const MAX_ANNOTATOR = 40;
const NAME_RE = /^[A-Za-z0-9_.-]{2,32}$/;
const SESSION_TTL_MS = 180 * 24 * 3600 * 1000;
// 按用户配额：0 = 不限（maxJobs 总任务数、maxRunning 同时运行中任务数、maxDatasets 数据集数）
const DEFAULT_QUOTA = { maxJobs: 0, maxDatasets: 0, maxRunning: 0 };
const QUOTA_KEYS = ['maxJobs', 'maxDatasets', 'maxRunning'];
const QUOTA_MAX = 100000;

function cleanQuota(q) {
  const out = Object.assign({}, DEFAULT_QUOTA);
  if (!q || typeof q !== 'object') return out;
  for (const k of QUOTA_KEYS) {
    if (q[k] == null || q[k] === '') continue;
    const n = Number(q[k]);
    out[k] = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), QUOTA_MAX) : 0;
  }
  return out;
}

// 与 dataset-review.js / tokens.js 的 cleanAnnotator 一致
function cleanAnnotator(name) {
  return String(name == null ? '' : name).trim().replace(/\s+/g, ' ').slice(0, MAX_ANNOTATOR);
}

function load() {
  const data = STORE.readJsonDetailed(USERS_FILE, []);
  const v = data.value;
  const list = Array.isArray(v) ? v : (v && Array.isArray(v.users) ? v.users : []);
  return list.filter(u => u && u.name && u.salt && u.hash);
}

function save(list) {
  STORE.writeJsonSync(USERS_FILE, list.slice(0, MAX_USERS));
}

function publicRecord(u) {
  return {
    name: u.name, role: u.role, annotator: u.annotator || '',
    quota: cleanQuota(u.quota),
    twoFactor: !!u.twoFactorEnabled,
    createdAt: u.createdAt || 0, updatedAt: u.updatedAt || 0,
  };
}

function listUsers() {
  return load().map(publicRecord);
}

function findUser(name) {
  const n = String(name == null ? '' : name).trim();
  if (!n) return null;
  const low = n.toLowerCase();
  return load().find(u => String(u.name).toLowerCase() === low) || null;
}

function getUser(name) {
  const u = findUser(name);
  return u ? publicRecord(u) : null;
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), String(salt), 64).toString('hex');
}

function validatePassword(p) {
  if (typeof p !== 'string' || p.length < 8) return '密码至少 8 位';
  if (p.length > 200) return '密码过长（不超过 200 字）';
  return '';
}

function validateRole(role) {
  return ROLES.includes(role) ? '' : '角色只能是 admin / member / viewer';
}

function createUser(name, password, role, annotator, quota) {
  const n = String(name == null ? '' : name).trim();
  if (!NAME_RE.test(n)) return { error: '用户名需为 2–32 位字母、数字、下划线、点或连字符' };
  if (findUser(n)) return { error: '用户名已存在' };
  const r = role == null || role === '' ? 'member' : String(role);
  const roleErr = validateRole(r);
  if (roleErr) return { error: roleErr };
  const pwdErr = validatePassword(password);
  if (pwdErr) return { error: pwdErr };
  const annot = cleanAnnotator(annotator);
  if (annot && r === 'viewer') return { error: '绑定标注员的账号需要「成员」或「管理员」角色' };
  const list = load();
  if (list.length >= MAX_USERS) return { error: '用户数量已达上限（' + MAX_USERS + '）' };
  const salt = crypto.randomBytes(16).toString('hex');
  const rec = {
    name: n, role: r, annotator: annot,
    quota: cleanQuota(quota),
    salt: salt, hash: hashPassword(password, salt),
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  list.push(rec);
  save(list);
  return { user: publicRecord(rec) };
}

function updateUser(name, patch) {
  patch = patch || {};
  const list = load();
  const low = String(name == null ? '' : name).trim().toLowerCase();
  const hit = list.find(u => String(u.name).toLowerCase() === low);
  if (!hit) return { error: '用户不存在' };
  if (patch.role !== undefined && patch.role !== '') {
    const roleErr = validateRole(String(patch.role));
    if (roleErr) return { error: roleErr };
  }
  if (patch.password !== undefined && patch.password !== '') {
    const pwdErr = validatePassword(patch.password);
    if (pwdErr) return { error: pwdErr };
  }
  if (patch.password !== undefined && patch.password !== '') {
    hit.salt = crypto.randomBytes(16).toString('hex');
    hit.hash = hashPassword(patch.password, hit.salt);
  }
  if (patch.role !== undefined && patch.role !== '') hit.role = String(patch.role);
  if (patch.annotator !== undefined) hit.annotator = cleanAnnotator(patch.annotator);
  if (patch.quota !== undefined || QUOTA_KEYS.some(k => patch[k] !== undefined)) {
    const merged = Object.assign({}, cleanQuota(hit.quota), patch.quota || {});
    for (const k of QUOTA_KEYS) if (patch[k] !== undefined) merged[k] = patch[k];
    hit.quota = cleanQuota(merged);
  }
  if (hit.annotator && hit.role === 'viewer') return { error: '绑定标注员的账号需要「成员」或「管理员」角色' };
  hit.updatedAt = Date.now();
  save(list);
  return { user: publicRecord(hit) };
}

function deleteUser(name) {
  const list = load();
  const low = String(name == null ? '' : name).trim().toLowerCase();
  const next = list.filter(u => String(u.name).toLowerCase() !== low);
  if (next.length === list.length) return false;
  save(next);
  return true;
}

// 校验用户名密码；失败返回 null。未找到用户时同样做一次 scrypt 以降低时序差异
const DUMMY_SALT = '00000000000000000000000000000000';
function authenticate(name, password) {
  const u = findUser(name);
  if (!u) { try { hashPassword(String(password || ''), DUMMY_SALT); } catch (e) {} return null; }
  if (typeof password !== 'string' || !password) return null;
  let got;
  try { got = hashPassword(password, u.salt); } catch (e) { return null; }
  const a = Buffer.from(got, 'hex');
  const b = Buffer.from(String(u.hash || ''), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return publicRecord(u);
}

function signSession(secret, name) {
  const payload = Buffer.from(JSON.stringify({ u: String(name), exp: Date.now() + SESSION_TTL_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', String(secret)).update(payload).digest('base64url');
  return payload + '.' + sig;
}

function verifySession(secret, raw) {
  if (!raw || typeof raw !== 'string') return null;
  const i = raw.indexOf('.');
  if (i <= 0 || i === raw.length - 1) return null;
  const payload = raw.slice(0, i);
  const sig = raw.slice(i + 1);
  const expect = crypto.createHmac('sha256', String(secret)).update(payload).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let j;
  try { j = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch (e) { return null; }
  if (!j || j.p || typeof j.u !== 'string' || !(Number(j.exp) > Date.now())) return null;
  const u = findUser(j.u);
  return u ? publicRecord(u) : null;
}

// ── 两步验证（TOTP + 一次性备份码）──
const TWOFA_CHALLENGE_TTL_MS = 5 * 60 * 1000;

function findHit(list, name) {
  const low = String(name == null ? '' : name).trim().toLowerCase();
  if (!low) return null;
  return list.find(u => String(u.name).toLowerCase() === low) || null;
}

function twoFactorStatus(name) {
  const u = findUser(name);
  if (!u) return null;
  return { enabled: !!u.twoFactorEnabled, pending: !!u.totpPending };
}

function needsTwoFactor(name) {
  const u = findUser(name);
  return !!(u && u.twoFactorEnabled && u.totpSecret);
}

function consumeSecondFactor(hit, code) {
  const c = String(code == null ? '' : code).trim();
  if (/^\d{6}$/.test(c)) {
    if (hit.totpSecret && TWOFA.verifyTotp(hit.totpSecret, c)) return { ok: true, via: 'totp' };
    return { ok: false, error: '验证码不正确' };
  }
  const idx = TWOFA.matchBackup(c, hit.backupHashes);
  if (idx >= 0) {
    hit.backupHashes.splice(idx, 1);
    return { ok: true, via: 'backup' };
  }
  return { ok: false, error: '验证码不正确' };
}

// 生成新密钥 + 备份码（挂起状态，确认验证码后才启用）
function beginTwoFactor(name) {
  const list = load();
  const hit = findHit(list, name);
  if (!hit) return { error: '用户不存在' };
  if (hit.twoFactorEnabled) return { error: '两步验证已启用' };
  const secret = TWOFA.generateSecret();
  const bc = TWOFA.generateBackupCodes(8);
  hit.totpPending = secret;
  hit.backupPending = bc.hashes;
  hit.updatedAt = Date.now();
  save(list);
  return { secret, otpauthUri: TWOFA.otpauthUri(secret, hit.name), backupCodes: bc.codes };
}

function enableTwoFactor(name, code) {
  const list = load();
  const hit = findHit(list, name);
  if (!hit) return { error: '用户不存在' };
  if (hit.twoFactorEnabled) return { error: '两步验证已启用' };
  if (!hit.totpPending) return { error: '请先开始设置两步验证' };
  if (!TWOFA.verifyTotp(hit.totpPending, code)) return { error: '验证码不正确' };
  hit.totpSecret = hit.totpPending;
  hit.twoFactorEnabled = true;
  hit.backupHashes = Array.isArray(hit.backupPending) ? hit.backupPending : [];
  hit.totpPending = '';
  hit.backupPending = [];
  hit.updatedAt = Date.now();
  save(list);
  return { user: publicRecord(hit) };
}

function disableTwoFactor(name, password, code) {
  const list = load();
  const hit = findHit(list, name);
  if (!hit) return { error: '用户不存在' };
  if (!hit.twoFactorEnabled) return { error: '两步验证未启用' };
  if (typeof password !== 'string' || !password) return { error: '请输入密码' };
  let got;
  try { got = hashPassword(password, hit.salt); } catch (e) { return { error: '密码不正确' }; }
  const a = Buffer.from(got, 'hex'), b = Buffer.from(String(hit.hash || ''), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { error: '密码不正确' };
  const v = consumeSecondFactor(hit, code);
  if (!v.ok) return { error: v.error };
  hit.twoFactorEnabled = false;
  hit.totpSecret = '';
  hit.backupHashes = [];
  hit.totpPending = '';
  hit.backupPending = [];
  hit.updatedAt = Date.now();
  save(list);
  return { user: publicRecord(hit) };
}

// 登录第二步校验：TOTP 验证码或一次性备份码（备份码用后即焚）
function verifyTwoFactor(name, code) {
  const list = load();
  const hit = findHit(list, name);
  if (!hit || !hit.twoFactorEnabled) return { ok: false, error: '未启用两步验证' };
  const v = consumeSecondFactor(hit, code);
  if (!v.ok) return v;
  if (v.via === 'backup') { hit.updatedAt = Date.now(); save(list); }
  return { ok: true, via: v.via, remaining: (hit.backupHashes || []).length };
}

// 登录第一步签发的短期挑战令牌（p:'2fa'），不能当作会话 cookie 使用
function signChallenge(secret, name) {
  const payload = Buffer.from(JSON.stringify({ u: String(name), exp: Date.now() + TWOFA_CHALLENGE_TTL_MS, p: '2fa' })).toString('base64url');
  const sig = crypto.createHmac('sha256', String(secret)).update(payload).digest('base64url');
  return payload + '.' + sig;
}

function verifyChallenge(secret, raw) {
  if (!raw || typeof raw !== 'string') return null;
  const i = raw.indexOf('.');
  if (i <= 0 || i === raw.length - 1) return null;
  const payload = raw.slice(0, i), sig = raw.slice(i + 1);
  const expect = crypto.createHmac('sha256', String(secret)).update(payload).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let j;
  try { j = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch (e) { return null; }
  if (!j || j.p !== '2fa' || typeof j.u !== 'string' || !(Number(j.exp) > Date.now())) return null;
  const u = findUser(j.u);
  if (!u || !u.twoFactorEnabled) return null;
  return u.name;
}

module.exports = {
  USERS_FILE, ROLES, DEFAULT_QUOTA, listUsers, getUser, createUser, updateUser, deleteUser, authenticate,
  signSession, verifySession, hashPassword, cleanAnnotator, cleanQuota,
  twoFactorStatus, needsTwoFactor, beginTwoFactor, enableTwoFactor, disableTwoFactor, verifyTwoFactor,
  signChallenge, verifyChallenge,
};
