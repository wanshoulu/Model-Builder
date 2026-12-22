'use strict';

// 两步验证（TOTP，RFC 6238）：纯 Node 无依赖实现。
// - 密钥：20 字节随机数 → Base32（32 字符），兼容 Google Authenticator / Microsoft Authenticator 等；
// - 验证码：HMAC-SHA1，6 位，30 秒步长，校验窗口 ±1 步；
// - 备份码：8 个一次性 8 位十六进制码，仅存 SHA-256 哈希（不存明文）。
const crypto = require('crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const s = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0; const out = [];
  for (const ch of s) {
    const idx = B32.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

function generateSecret(bytes) {
  return base32Encode(crypto.randomBytes(bytes || 20));
}

function hotp(secret, counter, digits) {
  digits = digits || 6;
  const key = base32Decode(secret);
  const buf = Buffer.alloc(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) { buf[i] = c & 255; c = Math.floor(c / 256); }
  const mac = crypto.createHmac('sha1', key).update(buf).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const code = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(code % Math.pow(10, digits)).padStart(digits, '0');
}

function totp(secret, opts) {
  opts = opts || {};
  const step = opts.step || 30;
  const t = opts.time == null ? Date.now() : opts.time;
  return hotp(secret, Math.floor(t / 1000 / step), opts.digits || 6);
}

function verifyTotp(secret, code, opts) {
  opts = opts || {};
  if (!secret) return false;
  const window = opts.window == null ? 1 : opts.window;
  const c = String(code == null ? '' : code).replace(/\s+/g, '');
  if (!/^\d{6}$/.test(c)) return false;
  const stepSec = opts.step || 30;
  const now = opts.time == null ? Date.now() : opts.time;
  for (let w = -window; w <= window; w++) {
    const expect = totp(secret, { time: now + w * stepSec * 1000, step: stepSec, digits: 6 });
    const a = Buffer.from(c), b = Buffer.from(expect);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
}

function otpauthUri(secret, name, issuer) {
  issuer = issuer || 'Model Builder';
  return 'otpauth://totp/' + encodeURIComponent(issuer + ':' + String(name || 'user'))
    + '?secret=' + secret + '&issuer=' + encodeURIComponent(issuer) + '&algorithm=SHA1&digits=6&period=30';
}

function hashBackup(code) {
  return crypto.createHash('sha256').update(String(code == null ? '' : code).trim().toLowerCase().replace(/[^a-z0-9]/g, '')).digest('hex');
}

function generateBackupCodes(n) {
  n = n || 8;
  const codes = [];
  for (let i = 0; i < n; i++) codes.push(crypto.randomBytes(4).toString('hex'));
  return { codes, hashes: codes.map(hashBackup) };
}

function matchBackup(code, hashes) {
  const h = hashBackup(code);
  const list = Array.isArray(hashes) ? hashes : [];
  for (let i = 0; i < list.length; i++) {
    const a = Buffer.from(h, 'hex'), b = Buffer.from(String(list[i] || ''), 'hex');
    if (a.length === b.length && a.length && crypto.timingSafeEqual(a, b)) return i;
  }
  return -1;
}

module.exports = {
  base32Encode, base32Decode, generateSecret, hotp, totp, verifyTotp,
  otpauthUri, hashBackup, generateBackupCodes, matchBackup,
};
