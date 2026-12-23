'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

// ---------- .env 加载（零依赖：文件存在才读，不覆盖已有环境变量） ----------
try {
  for (const raw of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    const q = value[0];
    if ((q === '"' || q === "'") && value.length >= 2 && value.endsWith(q)) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(' #');   // 未加引号时去掉行内注释
      if (hash !== -1) value = value.slice(0, hash).trim();
    }
    if (key && !(key in process.env)) process.env[key] = value;
  }
} catch (e) { /* 无 .env 则跳过 */ }

const { handleModelTrainingRequest } = require('./routes/model-training');
const { handleDatasetToolsRequest } = require('./routes/dataset-tools-router');
const { handleExperimentReportRequest } = require('./routes/experiment-report');
const AUDIT = require('./routes/audit');
const TOKENS = require('./routes/tokens');
const USERS = require('./routes/users');
const OPENAPI = require('./routes/openapi');
const SSO = require('./routes/sso');

const MIME = {
  '.html': 'text/html;charset=utf-8',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function sendJSON(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json;charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
  });
  res.end(JSON.stringify(data));
}

// ---------- 访问令牌 ----------
const DATA_DIR = path.join(__dirname, 'data', 'model-training');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
let authToken = process.env.MT_TOKEN || '';

function loadOrCreateToken() {
  if (!authToken) {
    try {
      const saved = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
      if (saved && typeof saved.token === 'string' && saved.token.length >= 16) {
        authToken = saved.token;
        console.log(`[ai-harbor] 访问令牌已加载自 ${AUTH_FILE}（遗忘可查看该文件，删除后重启将重新生成）`);
        return;
      }
    } catch (e) { /* 文件不存在则生成 */ }
    authToken = crypto.randomBytes(24).toString('base64url');
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(AUTH_FILE, JSON.stringify({ token: authToken, createdAt: new Date().toISOString() }, null, 2));
    } catch (e) {
      console.error('[ai-harbor] 令牌持久化失败（本次仅内存有效）:', e.message);
    }
    console.log('='.repeat(64));
    console.log('[ai-harbor] 首次启动已生成访问令牌: ' + authToken);
    console.log('[ai-harbor] 请在登录页输入该令牌；也可通过环境变量 MT_TOKEN 固定令牌');
    console.log('='.repeat(64));
  } else {
    console.log('[ai-harbor] 访问令牌来自环境变量 MT_TOKEN');
  }
}
loadOrCreateToken();

// ---------- 用户名 + 密码登录（2026-11-13：人性化登录层）----------
// MT_USERNAME / MT_PASSWORD 由 ai-harbor.env 提供；未配置时用户名默认 admin，
// 密码则复用 MT_TOKEN（保证升级后至少有一种方式能登录）。校验用 timingSafeEqual 防时序侧信道。
// 登录成功后由服务端下发 HttpOnly + SameSite=Lax cookie（防 XSS 窃取）。
let loginAttempts = [];  // 简单防爆破：5 分钟窗口内同一 IP 最多 10 次失败
function tooManyAttempts(ip) {
  const cutoff = Date.now() - 5 * 60 * 1000;
  loginAttempts = loginAttempts.filter(a => a.at > cutoff);
  return loginAttempts.filter(a => a.ip === ip).length >= 10;
}
function recordFailedAttempt(ip) { loginAttempts.push({ ip, at: Date.now() }); }

function clientIp(req) {
  const proxied = process.env.MT_TRUST_PROXY === '1' && req.headers['x-forwarded-for']
    ? String(req.headers['x-forwarded-for']).split(',')[0].trim()
    : '';
  return (proxied || req.socket.remoteAddress || '?').split(',')[0].trim();
}

function safeEq(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
// 校验账号：优先 .env 管理员（MT_USERNAME/MT_PASSWORD），其次 users.json 中的多用户账号。
// 返回 { actor, role, annotator, envAdmin } 或 null。
function checkCredentials(username, password) {
  const u = process.env.MT_USERNAME || 'admin';
  const p = process.env.MT_PASSWORD || authToken;   // 未设密码时复用访问令牌
  if (safeEq(username, u) && safeEq(password, p)) {
    return { actor: username, role: 'admin', annotator: '', envAdmin: true };
  }
  const user = USERS.authenticate(username, password);
  if (user) return { actor: user.name, role: user.role, annotator: user.annotator || '', envAdmin: false };
  return null;
}

function handleLogin(req, res, url) {
  let body = '';
  req.on('data', c => { body += c; if (body.length > 8192) req.destroy(); });
  req.on('end', () => {
    let username = '', password = '';
    try {
      const j = JSON.parse(body);
      username = String(j.username || '');
      password = String(j.password || '');
    } catch (e) { /* fallthrough */ }
    // XFF 可伪造（每次换一个值即绕过限流）：默认用 TCP 对端地址限流；
    // 仅在 .env 设 MT_TRUST_PROXY=1（挂了可信反向代理）才信任 XFF
    const ip = clientIp(req);
    if (tooManyAttempts(ip)) {
      AUDIT.record({ event: 'auth.login_blocked', actor: username || '(未提供)', ip, method: 'POST', path: url.pathname, status: 429, detail: '5 分钟内失败次数过多' });
      res.writeHead(429, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '失败次数过多，请 5 分钟后重试' }));
      return;
    }
    const who = checkCredentials(username, password);
    // 已启用两步验证的账号：不直接发会话 cookie，返回短期挑战令牌，等待第二步验证码
    if (who && !who.envAdmin && USERS.needsTwoFactor(who.actor)) {
      AUDIT.record({ event: 'auth.login_2fa', actor: who.actor, ip, method: 'POST', path: url.pathname, status: 200, detail: '需要两步验证' });
      res.writeHead(200, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(JSON.stringify({ ok: true, need2fa: true, username: who.actor, challenge: USERS.signChallenge(authToken, who.actor) }));
      return;
    }
    if (who) {
      AUDIT.record({ event: 'auth.login_ok', actor: who.actor, ip, method: 'POST', path: url.pathname, status: 200, detail: '登录成功' });
      // 登录成功：HttpOnly cookie（JS 不可读，XSS 拿不到）；180 天免登。
      // .env 管理员沿用 mt_token；多用户账号（含绑定标注员）签发签名会话 mt_user。
      const cookieValue = who.envAdmin
        ? 'mt_token=' + encodeURIComponent(authToken)
        : 'mt_user=' + encodeURIComponent(USERS.signSession(authToken, who.actor));
      res.writeHead(200, {
        'Content-Type': 'application/json;charset=utf-8',
        'Set-Cookie': cookieValue + '; Path=/; Max-Age=15552000; HttpOnly; SameSite=Lax' + cookieSecureSuffix(req),
      });
      res.end(JSON.stringify({ ok: true, username: who.actor, role: who.role }));
    } else {
      recordFailedAttempt(ip);
      AUDIT.record({ event: 'auth.login_failed', actor: username || '(未提供)', ip, method: 'POST', path: url.pathname, status: 401, detail: '用户名或密码错误' });
      res.writeHead(401, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '用户名或密码错误' }));
    }
  });
}

// 两步验证登录第二步：校验挑战令牌 + TOTP 验证码/备份码 → 签发 mt_user 会话 cookie。
// 挑战令牌一次性使用（成功登录后作废），有效期 5 分钟。
const usedChallenges = new Map();
function handleLogin2fa(req, res, url) {
  let body = '';
  req.on('data', c => { body += c; if (body.length > 8192) req.destroy(); });
  req.on('end', () => {
    let challenge = '', code = '';
    try { const j = JSON.parse(body); challenge = String(j.challenge || ''); code = String(j.code || ''); } catch (e) { /* fallthrough */ }
    const ip = clientIp(req);
    if (tooManyAttempts(ip)) {
      AUDIT.record({ event: 'auth.login_blocked', actor: '(2fa)', ip, method: 'POST', path: url.pathname, status: 429, detail: '5 分钟内失败次数过多' });
      res.writeHead(429, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '失败次数过多，请 5 分钟后重试' }));
      return;
    }
    const now = Date.now();
    for (const [k, exp] of usedChallenges) if (exp < now) usedChallenges.delete(k);
    const name = USERS.verifyChallenge(authToken, challenge);
    if (!name || usedChallenges.has(challenge)) {
      AUDIT.record({ event: 'auth.login_failed', actor: '(2fa)', ip, method: 'POST', path: url.pathname, status: 401, detail: '两步验证挑战无效或已过期' });
      res.writeHead(401, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '验证已过期，请重新登录' }));
      return;
    }
    const v = USERS.verifyTwoFactor(name, code);
    if (!v.ok) {
      recordFailedAttempt(ip);
      AUDIT.record({ event: 'auth.login_failed', actor: name, ip, method: 'POST', path: url.pathname, status: 401, detail: '两步验证码错误' });
      res.writeHead(401, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '两步验证码不正确' }));
      return;
    }
    usedChallenges.set(challenge, now + 10 * 60 * 1000);
    const u = USERS.getUser(name);
    if (!u) {
      res.writeHead(401, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '用户不存在' }));
      return;
    }
    AUDIT.record({ event: 'auth.login_ok', actor: u.name, ip, method: 'POST', path: url.pathname, status: 200, detail: '两步验证登录成功' + (v.via === 'backup' ? '（备份码）' : '') });
    res.writeHead(200, {
      'Content-Type': 'application/json;charset=utf-8',
      'Set-Cookie': 'mt_user=' + encodeURIComponent(USERS.signSession(authToken, u.name)) + '; Path=/; Max-Age=15552000; HttpOnly; SameSite=Lax' + cookieSecureSuffix(req),
    });
    res.end(JSON.stringify({ ok: true, username: u.name, role: u.role }));
  });
}

function tokenEquals(candidate) {
  if (!candidate || typeof candidate !== 'string') return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(authToken);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractToken(req, url) {
  const h = req.headers['x-auth-token'];
  if (typeof h === 'string' && h) return h;
  const authz = req.headers['authorization'];
  if (typeof authz === 'string' && authz.startsWith('Bearer ')) return authz.slice(7).trim();
  const cookie = req.headers.cookie || '';
  const m = /(?:^|;\s*)mt_token=([^;]+)/.exec(cookie);
  if (m) { try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; } }
  const q = url.searchParams.get('token');
  if (q) return q;
  return '';
}

// HTTPS 反向代理后为 cookie 追加 Secure（直连 HTTP 时沿用原行为，避免本地开发无法登录）
function cookieSecureSuffix(req) {
  if (req.socket && req.socket.encrypted) return '; Secure';
  if (process.env.MT_TRUST_PROXY === '1' && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') return '; Secure';
  return '';
}

// 无需令牌即可访问的静态资源（登录页与其依赖）：逐项放行，不放开整个目录
const PUBLIC_STATIC = new Set(['/tools/login.html', '/tools/vendor/plotly.min.js', '/tools/vendor/PLOTLY-LICENSE.txt']);
function isPublicPath(p) {
  return PUBLIC_STATIC.has(p);
}

// 仅当请求依赖 cookie 鉴权时才做 CSRF 同源校验；携带 Authorization / X-Auth-Token 的脚本调用不受影响
function isCookieAuth(req) {
  if (req.headers['x-auth-token']) return false;
  const authz = req.headers['authorization'];
  if (typeof authz === 'string' && authz.startsWith('Bearer ')) return false;
  return /(?:^|;\s*)mt_(token|user)=/.test(req.headers.cookie || '');
}

// 多用户登录会话 cookie（mt_user），返回当前用户记录或 null
function extractSession(req) {
  const m = /(?:^|;\s*)mt_user=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  let raw;
  try { raw = decodeURIComponent(m[1]); } catch (e) { raw = m[1]; }
  return USERS.verifySession(authToken, raw);
}

// CSRF 防护：浏览器同源写请求会带 Origin，跨站请求的 Origin 与 Host 不一致时拒绝
function csrfRejected(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return false;
  if (!isCookieAuth(req)) return false;
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return !(req.headers.host && new URL(origin).host === req.headers.host);
  } catch (e) { return true; }
}

function auditDetail(method, pathname) {
  if (pathname === '/api/model-training/jobs' && method === 'POST') return '创建训练任务';
  let m = pathname.match(/^\/api\/model-training\/jobs\/([^\/]+)\/(stop|delete|clone|resume|rename|export-run|evaluate|evaluate\/judge)$/);
  if (m) {
    const map = { stop: '停止训练任务', delete: '删除训练任务', clone: '克隆训练任务', resume: '续训训练任务', rename: '重命名训练任务', 'export-run': '执行模型导出', evaluate: '提交模型评估', 'evaluate/judge': '重跑 LLM 评审' };
    return map[m[2]] + ' ' + m[1];
  }
  m = pathname.match(/^\/api\/model-training\/models\/([^\/]+)$/);
  if (m && method === 'DELETE') return '删除模型产物 ' + m[1];
  if (pathname === '/api/model-training/services' && method === 'POST') return '创建推理服务';
  m = pathname.match(/^\/api\/model-training\/services\/([^\/]+)\/(stop|start|delete)$/);
  if (m) return ({ stop: '停止推理服务 ', start: '启动推理服务 ', delete: '删除推理服务 ' }[m[2]] || '操作推理服务 ') + m[1];
  m = pathname.match(/^\/api\/model-training\/services\/([^\/]+)$/);
  if (m && method === 'DELETE') return '删除推理服务 ' + m[1];
  if (pathname === '/api/model-training/settings/notifications' && method === 'POST') return '保存通知设置';
  if (pathname === '/api/model-training/settings/notifications/test' && method === 'POST') return '发送测试通知';
  if (pathname === '/api/model-training/servers' && method === 'POST') return '保存训练服务器配置';
  if (pathname === '/api/model-training/datasets' && method === 'POST') return '导入/创建数据集';
  return '';
}

// 对鉴权后的写 API 记录审计日志（不阻塞响应，回调里写文件）
function auditMutatingApi(req, res) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  if (!req.pathname.startsWith('/api/')) return;
  if (req.pathname === '/api/auth/login') return;
  const ip = clientIp(req);
  const origEnd = res.end;
  let recorded = false;
  res.end = function (...args) {
    if (!recorded) {
      recorded = true;
      const status = res.statusCode || 0;
      setImmediate(() => {
        try {
          AUDIT.record({ event: 'api.write', actor: req.authActor || process.env.MT_USERNAME || 'admin', ip, method: req.method, path: req.pathname, status, detail: auditDetail(req.method, req.pathname) });
        } catch (e) { /* 审计失败不影响主流程 */ }
      });
    }
    return origEnd.apply(this, args);
  };
}

// 静态资源缓存与压缩：plotly.min.js 有 4.8MB，公网带宽有限（实测 ~150-370KB/s），
// 不压缩/不带 ETag 时每次打开页面都要重新下载十几秒。这里按 mtime+size 缓存文件内容、
// 预压缩 gzip/brotli，并用 ETag 支持 304 协商。
const COMPRESSIBLE_EXT = new Set(['.html', '.css', '.js', '.json', '.svg', '.txt']);
const staticCache = new Map();   // filePath -> { mtimeMs, size, etag, ext, data, gzip, br }
const TOOLS_DIR = path.join(__dirname, 'tools');

// 静态资源只允许 tools/ 下的页面与前端资源：data/（auth.json 主令牌、servers.json 服务器凭据、
// 数据集与任务记录）、.env 与后端源码绝不通过静态服务暴露。
function resolveStaticFile(pathname) {
  const rel = pathname === '/' ? 'tools/model-training.html' : String(pathname || '').replace(/^\/+/, '');
  let decoded;
  try { decoded = decodeURIComponent(rel); } catch (e) { return null; }
  if (!decoded || decoded.indexOf('\0') !== -1) return null;
  const abs = path.resolve(__dirname, decoded);
  if (!abs.startsWith(TOOLS_DIR + path.sep)) return null;
  const segments = path.relative(TOOLS_DIR, abs).split(path.sep);
  if (segments.some(s => s.startsWith('.'))) return null;
  return abs;
}

function loadStaticFile(filePath, done) {
  fs.stat(filePath, (err, st) => {
    if (err) return done(err);
    if (!st.isFile()) return done(new Error('not a file'));
    const cached = staticCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return done(null, cached);
    fs.readFile(filePath, (err2, data) => {
      if (err2) return done(err2);
      const ext = path.extname(filePath).toLowerCase();
      const etag = '"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
      const entry = { mtimeMs: st.mtimeMs, size: st.size, etag: etag, ext: ext, data: data };
      const finish = () => { staticCache.set(filePath, entry); done(null, entry); };
      if (!COMPRESSIBLE_EXT.has(ext) || data.length < 1024) return finish();
      zlib.gzip(data, { level: 6 }, (eg, gz) => {
        if (!eg && gz) entry.gzip = gz;
        zlib.brotliCompress(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } }, (eb, br) => {
          if (!eb && br) entry.br = br;
          finish();
        });
      });
    });
  });
}

function serveStatic(req, res) {
  if (res.headersSent) return;
  const filePath = resolveStaticFile(req.pathname);
  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain;charset=utf-8' });
    res.end('404 Not Found');
    return;
  }
  loadStaticFile(filePath, (err, entry) => {
    if (res.headersSent) return;
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain;charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const headers = {
      'Content-Type': MIME[entry.ext] || 'application/octet-stream',
      'ETag': entry.etag,
      'Vary': 'Accept-Encoding',
    };
    if (entry.ext === '.html') headers['Cache-Control'] = 'no-cache, must-revalidate';
    else if (req.pathname.startsWith('/tools/vendor/')) headers['Cache-Control'] = 'public, max-age=604800';
    else headers['Cache-Control'] = 'no-cache';
    // 条件请求：有 ETag 且匹配则回 304，浏览器复用本地缓存
    const inm = req.headers['if-none-match'];
    if (inm) {
      const tags = String(inm).split(',').map(s => s.trim().replace(/^W\//, ''));
      if (tags.includes(entry.etag)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
    }
    const ae = String(req.headers['accept-encoding'] || '');
    let body = entry.data;
    if (entry.br && /\bbr\b/i.test(ae)) {
      headers['Content-Encoding'] = 'br';
      body = entry.br;
    } else if (entry.gzip && /\bgzip\b/i.test(ae)) {
      headers['Content-Encoding'] = 'gzip';
      body = entry.gzip;
    }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(body);
  });
}

const server = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // 畸形 Host / 绝对形式 URL 会让 new URL() 抛异常：必须在这里兜住并回 400，
  // 否则未捕获异常会直接终止进程（远程 DoS）。
  let url;
  try {
    url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain;charset=utf-8' });
    res.end('400 Bad Request');
    return;
  }
  req.pathname = url.pathname;

  if (req.pathname === '/') { res.writeHead(302, { Location: '/tools/model-training.html' }); res.end(); return; }
  if (req.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }

  // CORS preflight（预检不携带自定义头，放行）。
  // 收紧（2026-11-13）：不再回 Allow-Origin: * —— 与凭据 cookie 并存时任意网页
  // 都能带用户 cookie 打 API。仅回显同源请求的 Origin（跨站请求拿不到授权头）。
  if (req.method === 'OPTIONS') {
    const origin = req.headers.origin;
    const headers = {
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Auth-Token',
    };
    if (origin) {
      // 同源校验：Origin 的 host 必须与 Host 头一致（浏览器同源场景必然成立）
      try {
        const o = new URL(origin);
        if (req.headers.host && o.host === req.headers.host) {
          headers['Access-Control-Allow-Origin'] = origin;
          headers['Access-Control-Allow-Credentials'] = 'true';
          headers['Vary'] = 'Origin';
        }
      } catch (e) { /* 非法 Origin 不回授权头 */ }
    }
    res.writeHead(204, headers);
    res.end();
    return;
  }

  // ---- 用户名密码登录端点（无需令牌）----
  if (req.pathname === '/api/auth/login' && req.method === 'POST') {
    handleLogin(req, res, url);
    return;
  }
  if (req.pathname === '/api/auth/login-2fa' && req.method === 'POST') {
    handleLogin2fa(req, res, url);
    return;
  }
  if (req.pathname === '/api/auth/logout' && req.method === 'POST') {
    res.writeHead(200, {
      'Content-Type': 'application/json;charset=utf-8',
      'Set-Cookie': [
        'mt_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax' + cookieSecureSuffix(req),
        'mt_user=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax' + cookieSecureSuffix(req),
      ],
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  // ---- 单点登录端点（OIDC，无需令牌）----
  if (req.pathname.startsWith('/api/auth/sso/')) {
    if (req.method !== 'GET') {
      sendJSON(res, 405, { ok: false, error: 'Method Not Allowed' });
      return;
    }
    Promise.resolve(SSO.handleSso(req, res, url, {
      authToken: authToken,
      cookieSecureSuffix: cookieSecureSuffix,
      ip: clientIp(req),
      audit: AUDIT,
      envAdminName: process.env.MT_USERNAME || 'admin',
    })).catch(e => {
      console.error('[ai-harbor] SSO 处理异常:', e);
      if (!res.headersSent) sendJSON(res, 500, { ok: false, error: 'SSO 服务异常' });
      else try { res.end(); } catch (_) { /* ignore */ }
    });
    return;
  }

  // ---- 鉴权网关：除登录页/vendor 外全部需要令牌 ----
  if (!isPublicPath(req.pathname)) {
    const queryToken = url.searchParams.get('token');
    const rawToken = extractToken(req, url);
    if (tokenEquals(rawToken)) {
      req.authActor = process.env.MT_USERNAME || 'admin';
      req.authRole = 'admin';
    } else {
      const sess = extractSession(req);
      if (sess) {
        req.authActor = sess.name;
        req.authRole = sess.role;
        req.annotatorScope = sess.annotator || '';
      } else {
        const tk = TOKENS.verifyToken(rawToken);
        if (tk) {
          req.authActor = 'token:' + tk.name;
          req.authRole = tk.role;
          req.annotatorScope = tk.annotator || '';
        } else {
      if (req.pathname.startsWith('/api/')) {
        sendJSON(res, 401, { ok: false, error: '未授权：访问令牌缺失或无效' });
      } else {
        res.writeHead(302, { Location: '/tools/login.html?next=' + encodeURIComponent(req.pathname) });
        res.end();
      }
      return;
        }
      }
    }
    // 通过 ?token= 访问时下发 cookie（兼容自动化脚本）；HttpOnly 防脚本读取
    if (queryToken && tokenEquals(queryToken) && !req.headers.cookie) {
      res.setHeader('Set-Cookie', 'mt_token=' + encodeURIComponent(queryToken) + '; Path=/; Max-Age=15552000; HttpOnly; SameSite=Lax' + cookieSecureSuffix(req));
    }
  }

  // ---- 个人令牌角色约束（平台主令牌与账密 cookie 视为 admin）----
  if (req.authRole && req.authRole !== 'admin') {
    const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (req.authRole === 'viewer' && isWrite) {
      sendJSON(res, 403, { ok: false, error: '只读令牌不能执行写操作' });
      return;
    }
    if (req.pathname.startsWith('/api/model-training/tokens')) {
      sendJSON(res, 403, { ok: false, error: '仅管理员可管理个人令牌' });
      return;
    }
    if (req.pathname.startsWith('/api/model-training/users')) {
      sendJSON(res, 403, { ok: false, error: '仅管理员可管理用户账号' });
      return;
    }
    if (req.authRole === 'member' && isWrite && /^\/api\/model-training\/(servers|settings)(\/|$)/.test(req.pathname)) {
      sendJSON(res, 403, { ok: false, error: '成员令牌无权修改训练服务器配置或通知设置' });
      return;
    }
  }

  // ---- 标注员令牌：只能访问被分派的审核/偏好标注接口 ----
  if (req.annotatorScope && req.pathname.startsWith('/api/')) {
    const allow = (req.method === 'GET' && (req.pathname === '/api/model-training/datasets'
        || req.pathname === '/api/model-training/me'
        || req.pathname === '/api/model-training/2fa'
        || req.pathname === '/api/model-training/datasets/review'
        || req.pathname === '/api/model-training/datasets/preference'))
      || (req.method === 'POST' && (/^\/api\/model-training\/datasets\/review\/decide(-many)?$/.test(req.pathname)
        || /^\/api\/model-training\/2fa\/(setup|enable|disable)$/.test(req.pathname)
        || req.pathname === '/api/model-training/datasets/review/rating'
        || req.pathname === '/api/model-training/datasets/preference/decide'));
    if (!allow) {
      sendJSON(res, 403, { ok: false, error: '标注员令牌仅可访问分派给自己的审核/偏好标注接口' });
      return;
    }
  }

  // ---- CSRF 同源校验（cookie 鉴权的写请求）----
  if (csrfRejected(req)) {
    sendJSON(res, 403, { ok: false, error: '跨站请求被拒绝（CSRF 防护）' });
    return;
  }

  // ---- 写操作审计（登录端点单独记录）----
  auditMutatingApi(req, res);

  // 三个路由处理器都是 async：必须兜住 rejection（Node ≥15 默认
  // unhandledRejection 直接退出进程），统一转 500
  const guard = h => Promise.resolve(h(req, res)).then(r => {
    // 路由处理器用 `return false` 表示「不归本处理器管」；此前返回 false
    // 后没有任何兜底响应，导致未匹配的 API 路径请求一直挂起。
    if (r === false && !res.headersSent) sendJSON(res, 404, { ok: false, error: 'not found' });
  }).catch(e => {
    console.error('[ai-harbor] 路由处理异常:', e);
    if (!res.headersSent) sendJSON(res, 500, { ok: false, error: '服务器内部错误: ' + (e && e.message || String(e)) });
    else try { res.end(); } catch (_) { /* 已发送响应则仅结束 */ }
  });

  // OpenAPI 规格（GET /api/openapi.json，需鉴权）
  if (req.pathname === '/api/openapi.json') {
    guard(OPENAPI.handleOpenApiRequest);
    return;
  }

  // 数据集工具
  if (req.pathname === '/api/dataset-tools' || req.pathname.startsWith('/api/dataset-tools/')) {
    guard(handleDatasetToolsRequest);
    return;
  }

  // 模型训练工作台
  if (req.pathname === '/api/model-training' || req.pathname.startsWith('/api/model-training/')) {
    guard(handleModelTrainingRequest);
    return;
  }

  // 实验报告
  if (req.pathname === '/api/experiment-report' || req.pathname.startsWith('/api/experiment-report/')) {
    guard(handleExperimentReportRequest);
    return;
  }

  // 静态文件
  serveStatic(req, res);
});

// 默认 127.0.0.1:3011（与 README / .env.example 口径一致）；公网部署在 .env 设 HOST=0.0.0.0
const PORT = Number(process.env.PORT) || 3011;
const HOST = process.env.HOST || '127.0.0.1';
server.listen(PORT, HOST, () => {
  console.log(`[ai-harbor] 模型训练工作台已启动: http://${HOST}:${PORT}（已启用令牌鉴权）`);
  if (!['127.0.0.1', '::1', 'localhost'].includes(HOST)) {
    console.warn(`[ai-harbor] 警告：监听全部网卡（${HOST}），服务暴露于公网——请确保已在 .env 设置 MT_USERNAME/MT_PASSWORD 强口令；传输层加密需自行加反向代理（HTTPS）`);
  }
  // 预热静态资源（压缩缓存），避免重启后首个页面请求等待压缩
  for (const rel of ['tools/model-training.html', 'tools/vendor/plotly.min.js']) {
    loadStaticFile(path.join(__dirname, rel), () => {});
  }
});
