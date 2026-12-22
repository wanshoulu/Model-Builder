/**
 * 两步验证（TOTP）测试：
 *  1) 模块：Base32 往返、RFC 6238 测试向量、±1 步窗口、错误验证码拒绝、otpauth URI、
 *     备份码生成/匹配/一次性；用户记录集成（setup→enable→verify→disable）；
 *     挑战令牌（p:2fa）不能当会话 cookie、会话 token 不能当挑战令牌；
 *  2) 真实 server.js：两步验证用户登录第一步返回 need2fa+challenge（不发 cookie）、
 *     第二步校验验证码/备份码后发 mt_user cookie、挑战令牌一次性、错误码 401、
 *     备份码用后失效、/2fa 自助接口、关闭两步验证后恢复普通登录、.env 管理员 /2fa 返回 supported:false、
 *     绑定标注员账号可访问 /2fa 自助接口。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const TWOFA = require('../routes/twofactor');
const USERS = require('../routes/users');

const repoRoot = path.join(__dirname, '..');
const usersFile = path.join(repoRoot, 'data', 'model-training', 'users.json');
let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function request(port, method, p, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    const body = opts.body ? JSON.stringify(opts.body) : null;
    if (body) headers['Content-Length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
function cookieOf(r) {
  const sc = r.headers['set-cookie'] || [];
  return sc.map(c => c.split(';')[0]).join('; ');
}
function wrongCode(secret) {
  const cur = TWOFA.totp(secret);
  return cur === '000000' ? '111111' : '000000';
}

(async () => {
  console.log('=== 1. 两步验证模块 ===');
  const backup = fs.existsSync(usersFile) ? fs.readFileSync(usersFile) : null;
  try {
    if (fs.existsSync(usersFile)) fs.unlinkSync(usersFile);

    await check('Base32 往返，RFC 6238 测试向量（SHA1，T=59s → 94287082）', async function () {
      const buf = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01]);
      assert.deepStrictEqual(TWOFA.base32Decode(TWOFA.base32Encode(buf)), buf);
      const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';   // base32('12345678901234567890')
      assert.strictEqual(TWOFA.hotp(secret, Math.floor(59 / 30), 8), '94287082');
      assert.strictEqual(TWOFA.totp(secret, { time: 59000, digits: 8 }), '94287082');
      assert.strictEqual(TWOFA.generateSecret().length, 32);
    });

    await check('verifyTotp：当前码通过、±1 步窗口、超窗/错误码/非 6 位拒绝', async function () {
      const secret = TWOFA.generateSecret();
      const now = Date.now();
      const code = TWOFA.totp(secret, { time: now });
      assert.strictEqual(TWOFA.verifyTotp(secret, code, { time: now }), true);
      const prev = TWOFA.totp(secret, { time: now - 30000 });
      assert.strictEqual(TWOFA.verifyTotp(secret, prev, { time: now }), true, '±1 窗口应接受上一步');
      const far = TWOFA.totp(secret, { time: now - 90000 });
      assert.strictEqual(TWOFA.verifyTotp(secret, far, { time: now }), false, '超出窗口应拒绝');
      assert.strictEqual(TWOFA.verifyTotp(secret, '000000', { time: now }), false);
      assert.strictEqual(TWOFA.verifyTotp(secret, 'abc123', { time: now }), false);
      assert.strictEqual(TWOFA.verifyTotp('', code, { time: now }), false);
      // 码格式正确且恰好等于预期以外的值应拒绝
      const wrong = code === '000000' ? '111111' : '000000';
      assert.strictEqual(TWOFA.verifyTotp(secret, wrong, { time: now }), false);
    });

    await check('otpauth URI 格式与备份码生成/匹配', async function () {
      const uri = TWOFA.otpauthUri('ABC234', 'alice', 'Model Builder');
      assert.ok(uri.startsWith('otpauth://totp/'), uri);
      assert.ok(uri.includes('secret=ABC234') && uri.includes('issuer=Model%20Builder') && uri.includes('period=30'), uri);
      const bc = TWOFA.generateBackupCodes(8);
      assert.strictEqual(bc.codes.length, 8);
      assert.strictEqual(new Set(bc.codes).size, 8);
      assert.strictEqual(bc.hashes.length, 8);
      assert.ok(!bc.hashes.includes(bc.codes[0]), '不应保存备份码明文');
      assert.strictEqual(TWOFA.matchBackup(bc.codes[3], bc.hashes), 3);
      assert.strictEqual(TWOFA.matchBackup('deadbeef', bc.hashes), -1);
      // 备份码统一大小写/分隔符
      assert.strictEqual(TWOFA.matchBackup(' ' + bc.codes[0].toUpperCase() + ' ', bc.hashes), 0);
    });

    await check('用户记录：setup → enable（错误码拒绝）→ verify（TOTP/备份码/复用拒绝）→ disable', async function () {
      let r = USERS.createUser('tfuser', 'password123', 'member');
      assert.ok(r.user, JSON.stringify(r));
      assert.strictEqual(r.user.twoFactor, false);
      assert.strictEqual(USERS.needsTwoFactor('tfuser'), false);
      assert.deepStrictEqual(USERS.twoFactorStatus('tfuser'), { enabled: false, pending: false });
      assert.deepStrictEqual(USERS.twoFactorStatus('ghost'), null);
      const s = USERS.beginTwoFactor('tfuser');
      assert.ok(s.secret && s.otpauthUri && s.backupCodes.length === 8, JSON.stringify(s));
      assert.ok(!USERS.needsTwoFactor('tfuser'), '未确认启用前不应要求两步验证');
      assert.deepStrictEqual(USERS.twoFactorStatus('tfuser'), { enabled: false, pending: true });
      const bad = USERS.enableTwoFactor('tfuser', wrongCode(s.secret));
      assert.ok(bad.error && /验证码/.test(bad.error), JSON.stringify(bad));
      const en = USERS.enableTwoFactor('tfuser', TWOFA.totp(s.secret));
      assert.ok(en.user && en.user.twoFactor === true, JSON.stringify(en));
      assert.ok(USERS.needsTwoFactor('tfuser'));
      assert.ok(!USERS.listUsers()[0].hash && !JSON.stringify(USERS.getUser('tfuser')).includes(s.secret), '公开记录不得泄漏密钥');
      // 落盘含密钥与备份码哈希，不含备份码明文
      const raw = fs.readFileSync(usersFile, 'utf8');
      assert.ok(raw.includes(s.secret), '应保存 TOTP 密钥');
      assert.ok(!raw.includes(s.backupCodes[0]), '不得保存备份码明文');
      // 校验：TOTP 通过
      let v = USERS.verifyTwoFactor('tfuser', TWOFA.totp(s.secret));
      assert.ok(v.ok && v.via === 'totp', JSON.stringify(v));
      // 校验：备份码通过，且一次性
      v = USERS.verifyTwoFactor('tfuser', s.backupCodes[0]);
      assert.ok(v.ok && v.via === 'backup' && v.remaining === 7, JSON.stringify(v));
      v = USERS.verifyTwoFactor('tfuser', s.backupCodes[0]);
      assert.ok(!v.ok, '备份码复用应失败');
      v = USERS.verifyTwoFactor('tfuser', wrongCode(s.secret));
      assert.ok(!v.ok, '错误验证码应失败');
      // 关闭：错误密码 / 正确密码+验证码
      assert.ok(/密码/.test(USERS.disableTwoFactor('tfuser', 'wrong-pass', s.backupCodes[1]).error || ''));
      const dis = USERS.disableTwoFactor('tfuser', 'password123', TWOFA.totp(s.secret));
      assert.ok(dis.user && dis.user.twoFactor === false, JSON.stringify(dis));
      assert.strictEqual(USERS.needsTwoFactor('tfuser'), false);
      USERS.deleteUser('tfuser');
    });

    await check('挑战令牌（p:2fa）与登录会话令牌不能互相冒用', async function () {
      USERS.createUser('tfch', 'password123', 'member');
      const s = USERS.beginTwoFactor('tfch');
      assert.ok(USERS.enableTwoFactor('tfch', TWOFA.totp(s.secret)).user);
      const SECRET = 'challenge-secret-0123456789';
      const ch = USERS.signChallenge(SECRET, 'tfch');
      assert.strictEqual(USERS.verifyChallenge(SECRET, ch), 'tfch');
      assert.strictEqual(USERS.verifySession(SECRET, ch), null, '挑战令牌不能当会话 cookie');
      const sess = USERS.signSession(SECRET, 'tfch');
      assert.strictEqual(USERS.verifyChallenge(SECRET, sess), null, '会话令牌不能当挑战令牌');
      assert.strictEqual(USERS.verifyChallenge('other-secret', ch), null);
      USERS.deleteUser('tfch');
    });

    console.log('\n=== 2. 真实服务：两步验证登录 ===');
    const TOKEN = 'twofa-token-' + Math.floor(Math.random() * 1e9);
    const ADMIN_USER = 'envadmin';
    const ADMIN_PASS = 'env-pass-1234567890';
    const port = 5600 + Math.floor(Math.random() * 300);
    const env = Object.assign({}, process.env, {
      PORT: String(port), HOST: '127.0.0.1', MT_TOKEN: TOKEN,
      MT_USERNAME: ADMIN_USER, MT_PASSWORD: ADMIN_PASS, MT_TRUST_PROXY: '0',
    });
    const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let childErr = '';
    child.stdout.on('data', function () {});
    child.stderr.on('data', function (c) { childErr += c.toString(); });
    try {
      let up = false;
      for (let i = 0; i < 80; i++) {
        try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
        await sleep(150);
      }
      if (!up) throw new Error('server did not start: ' + childErr.slice(0, 300));
      const H = { Authorization: 'Bearer ' + TOKEN };
      const api = function (method, p, body) { return request(port, method, p, { headers: H, body }); };
      const login = function (username, password) { return request(port, 'POST', '/api/auth/login', { body: { username, password } }); };
      const login2fa = function (challenge, code) { return request(port, 'POST', '/api/auth/login-2fa', { body: { challenge, code } }); };

      if (fs.existsSync(usersFile)) fs.unlinkSync(usersFile);
      let r = await api('POST', '/api/model-training/users', { name: 'tfbob', password: 'tf-bob-password-1', role: 'member' });
      assert.strictEqual(r.status, 200, r.body);
      r = await api('POST', '/api/model-training/users', { name: 'tfann', password: 'tf-ann-password-1', role: 'member', annotator: 'alice' });
      assert.strictEqual(r.status, 200, r.body);

      const ck0 = cookieOf(await login('tfbob', 'tf-bob-password-1'));
      const C0 = { headers: { Cookie: ck0 } };
      let secret = '', backupCodes = [];

      await check('真实服务：/2fa 自助设置 → enable；.env 管理员 /2fa supported:false', async function () {
        r = await api('GET', '/api/model-training/2fa');
        assert.strictEqual(r.status, 200, r.body);
        const admin2 = JSON.parse(r.body);
        assert.strictEqual(admin2.supported, false, r.body);
        r = await request(port, 'GET', '/api/model-training/2fa', C0);
        assert.strictEqual(r.status, 200, r.body);
        assert.strictEqual(JSON.parse(r.body).enabled, false, r.body);
        r = await request(port, 'POST', '/api/model-training/2fa/setup', Object.assign({ body: {} }, C0));
        assert.strictEqual(r.status, 200, r.body);
        const s = JSON.parse(r.body);
        secret = s.secret; backupCodes = s.backupCodes;
        assert.ok(secret && backupCodes.length === 8, r.body);
        r = await request(port, 'POST', '/api/model-training/2fa/enable', Object.assign({ body: { code: TWOFA.totp(secret) === '000000' ? '111111' : '000000' } }, C0));
        assert.strictEqual(r.status, 400, r.body);
        r = await request(port, 'POST', '/api/model-training/2fa/enable', Object.assign({ body: { code: TWOFA.totp(secret) } }, C0));
        assert.strictEqual(r.status, 200, r.body);
        r = await request(port, 'GET', '/api/model-training/me', C0);
        assert.strictEqual(JSON.parse(r.body).twoFactor, true, r.body);
      });

      await check('真实服务：启用后登录第一步返回 need2fa+challenge（不发 cookie）；错误码 401；正确码发 mt_user cookie', async function () {
        r = await login('tfbob', 'tf-bob-password-1');
        assert.strictEqual(r.status, 200, r.body);
        const j = JSON.parse(r.body);
        assert.strictEqual(j.need2fa, true, r.body);
        assert.ok(j.challenge, r.body);
        assert.ok(!(r.headers['set-cookie'] || []).some(c => /mt_user=/.test(c)), '第一步不得下发会话 cookie');
        const bad = await login2fa(j.challenge, TWOFA.totp(secret) === '000000' ? '111111' : '000000');
        assert.strictEqual(bad.status, 401, bad.body);
        assert.ok(!/mt_user=/.test(bad.headers['set-cookie'] || []), '错误码不得下发 cookie');
        const ok = await login2fa(j.challenge, TWOFA.totp(secret));
        assert.strictEqual(ok.status, 200, ok.body);
        const ck = cookieOf(ok);
        assert.ok(/^mt_user=/.test(ck), ck);
        const me = await request(port, 'GET', '/api/model-training/me', { headers: { Cookie: ck } });
        assert.strictEqual(JSON.parse(me.body).actor, 'tfbob', me.body);
        // 挑战令牌一次性：同一 challenge 再用即使验证码正确也拒绝
        const replay = await login2fa(j.challenge, TWOFA.totp(secret));
        assert.strictEqual(replay.status, 401, replay.body);
      });

      await check('真实服务：备份码登录成功一次，复用失败；挑战令牌不能当 cookie', async function () {
        r = await login('tfbob', 'tf-bob-password-1');
        const j = JSON.parse(r.body);
        let ok = await login2fa(j.challenge, backupCodes[0]);
        assert.strictEqual(ok.status, 200, ok.body);
        assert.ok(/^mt_user=/.test(cookieOf(ok)));
        r = await login('tfbob', 'tf-bob-password-1');
        const j2 = JSON.parse(r.body);
        ok = await login2fa(j2.challenge, backupCodes[0]);
        assert.strictEqual(ok.status, 401, '已用备份码应拒绝：' + ok.body);
        ok = await login2fa(j2.challenge, backupCodes[1]);
        assert.strictEqual(ok.status, 200, ok.body);
        // 挑战令牌不能直接当 mt_user cookie 使用
        r = await login('tfbob', 'tf-bob-password-1');
        const j3 = JSON.parse(r.body);
        const me = await request(port, 'GET', '/api/model-training/me', { headers: { Cookie: 'mt_user=' + j3.challenge } });
        assert.strictEqual(me.status, 401, me.body);
      });

      await check('真实服务：annotator 账号可访问 /2fa 自助接口；关闭两步验证后恢复普通登录', async function () {
        r = await login('tfann', 'tf-ann-password-1');
        assert.strictEqual(r.status, 200, r.body);
        const ck = cookieOf(r);
        const C = { headers: { Cookie: ck } };
        r = await request(port, 'GET', '/api/model-training/2fa', C);
        assert.strictEqual(r.status, 200, r.body);
        assert.strictEqual(JSON.parse(r.body).supported, true, r.body);
        // 关闭两步验证
        r = await request(port, 'POST', '/api/model-training/2fa/disable', Object.assign({ body: { password: 'tf-bob-password-1', code: TWOFA.totp(secret) } }, C0));
        assert.strictEqual(r.status, 200, r.body);
        r = await login('tfbob', 'tf-bob-password-1');
        assert.strictEqual(r.status, 200, r.body);
        const j = JSON.parse(r.body);
        assert.ok(!j.need2fa, r.body);
        assert.ok(/^mt_user=/.test(cookieOf(r)), '关闭后应直接下发会话 cookie');
      });
    } finally {
      try { child.kill(); } catch (e) {}
      await sleep(200);
    }
  } finally {
    try {
      if (backup === null) { if (fs.existsSync(usersFile)) fs.unlinkSync(usersFile); }
      else fs.writeFileSync(usersFile, backup);
    } catch (e) {}
  }
  console.log('\n=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('测试异常:', e); process.exit(1); });
