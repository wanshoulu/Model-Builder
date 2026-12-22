/**
 * 多用户账号测试：
 *  1) 模块：用户创建校验/重复/密码强度/角色/标注员绑定、authenticate、更新（角色/密码/标注员）、删除、
 *     会话签名/篡改/过期/用户删除后失效；
 *  2) 真实 server.js：.env 管理员登录、创建用户、用户登录（mt_user cookie）、
 *     角色约束（member 不能改服务器/用户管理，viewer 只读）、改角色立即生效、删除用户会话失效、
 *     绑定标注员账号进入标注员范围、logout 清除 cookie、跨站写请求被 CSRF 拒绝。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const USERS = require('../routes/users');
const MT = require('../routes/model-training');
const STORE = require('../routes/json-store');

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

(async () => {
  console.log('=== 1. 用户模块 ===');
  const backup = fs.existsSync(usersFile) ? fs.readFileSync(usersFile) : null;
  try {
    if (fs.existsSync(usersFile)) fs.unlinkSync(usersFile);

    await check('createUser：校验用户名/密码/角色/重名/标注员绑定', async function () {
      let r = USERS.createUser('a', 'password123', 'member');
      assert.ok(r.error && /用户名/.test(r.error), '短用户名应报错');
      r = USERS.createUser('bad name!', 'password123', 'member');
      assert.ok(r.error, '非法字符应报错');
      r = USERS.createUser('alice', 'short', 'member');
      assert.ok(r.error && /至少 8 位/.test(r.error), r.error);
      r = USERS.createUser('alice', 'password123', 'root');
      assert.ok(r.error && /角色/.test(r.error), r.error);
      r = USERS.createUser('alice', 'password123', 'viewer', '审校');
      assert.ok(r.error && /标注员/.test(r.error), r.error);
      r = USERS.createUser('alice', 'password123', 'member', '审校');
      assert.ok(r.user && !('hash' in r.user) && !('salt' in r.user), '公开记录不应含哈希/盐：' + JSON.stringify(r));
      assert.strictEqual(r.user.name, 'alice');
      assert.strictEqual(r.user.role, 'member');
      assert.strictEqual(r.user.annotator, '审校');
      // 重名（大小写不敏感）
      r = USERS.createUser('ALICE', 'password123', 'member');
      assert.ok(r.error && /已存在/.test(r.error), r.error);
      // 落盘只有哈希，不含明文
      const raw = fs.readFileSync(usersFile, 'utf8');
      assert.ok(!raw.includes('password123'), '不得落盘明文密码');
      assert.ok(/"hash"\s*:\s*"[0-9a-f]{32,}"/.test(raw), '应保存 scrypt 哈希');
    });

    await check('authenticate：正确/错误密码/不存在用户；listUsers 不泄漏哈希', async function () {
      const ok = USERS.authenticate('alice', 'password123');
      assert.ok(ok && ok.name === 'alice' && ok.role === 'member' && ok.annotator === '审校', JSON.stringify(ok));
      assert.strictEqual(USERS.authenticate('alice', 'password124'), null);
      assert.strictEqual(USERS.authenticate('nobody', 'password123'), null);
      assert.strictEqual(USERS.authenticate('alice', ''), null);
      const list = USERS.listUsers();
      assert.ok(list.length === 1 && !('hash' in list[0]) && !('salt' in list[0]));
    });

    await check('updateUser：改角色/改密码/清空标注员；改角色为 viewer 且保留标注员报错', async function () {
      let r = USERS.updateUser('alice', { role: 'viewer' });
      assert.ok(r.error && /标注员/.test(r.error), 'viewer 不能绑定标注员：' + (r.error || ''));
      r = USERS.updateUser('alice', { role: 'viewer', annotator: '' });
      assert.ok(r.user && r.user.role === 'viewer' && r.user.annotator === '', JSON.stringify(r));
      assert.ok(USERS.updateUser('alice', { role: 'viewer', annotator: '' }).user, '清空标注员后可改为 viewer');
      assert.strictEqual(USERS.authenticate('alice', 'password123').role, 'viewer', '未改密码时旧密码仍可登录');
      r = USERS.updateUser('alice', { password: 'newpassword1' });
      assert.ok(r.user, JSON.stringify(r));
      assert.strictEqual(USERS.authenticate('alice', 'password123'), null, '旧密码应失效');
      const ok = USERS.authenticate('alice', 'newpassword1');
      assert.ok(ok && ok.role === 'viewer');
      assert.ok(USERS.updateUser('alice', { password: '123' }).error, '短密码应报错');
      assert.ok(USERS.updateUser('ghost', { role: 'member' }).error, '不存在用户应报错');
    });

    await check('签名会话：签发/校验、篡改、过期、删除用户后失效', async function () {
      const SECRET = 'test-secret-0123456789';
      const raw = USERS.signSession(SECRET, 'alice');
      const v = USERS.verifySession(SECRET, raw);
      assert.ok(v && v.name === 'alice' && v.role === 'viewer', JSON.stringify(v));
      assert.strictEqual(USERS.verifySession('other-secret', raw), null, '错误密钥应拒绝');
      assert.strictEqual(USERS.verifySession(SECRET, raw + 'x'), null, '篡改签名应拒绝');
      assert.strictEqual(USERS.verifySession(SECRET, 'garbage'), null);
      // 构造一个签名正确但已过期的会话
      const crypto = require('node:crypto');
      const payload = Buffer.from(JSON.stringify({ u: 'alice', exp: Date.now() - 1000 })).toString('base64url');
      const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
      assert.strictEqual(USERS.verifySession(SECRET, payload + '.' + sig), null, '过期会话应拒绝');
      // 改角色立即反映在 verifySession 返回值中
      USERS.updateUser('alice', { role: 'member' });
      assert.strictEqual(USERS.verifySession(SECRET, raw).role, 'member');
      // 删除用户后会话失效
      assert.strictEqual(USERS.deleteUser('alice'), true);
      assert.strictEqual(USERS.deleteUser('alice'), false);
      assert.strictEqual(USERS.verifySession(SECRET, raw), null, '删除用户后旧会话应失效');
    });

    await check('按用户配额：cleanQuota 归一化、createUser/updateUser 写入与读取', async function () {
      assert.deepStrictEqual(USERS.cleanQuota({ maxJobs: 'abc', maxDatasets: 1e12, maxRunning: -5 }), { maxJobs: 0, maxDatasets: 100000, maxRunning: 0 });
      assert.deepStrictEqual(USERS.cleanQuota(null), { maxJobs: 0, maxDatasets: 0, maxRunning: 0 });
      let r = USERS.createUser('quota1', 'password123', 'member', '', { maxJobs: 3, maxDatasets: '2', maxRunning: 9 });
      assert.strictEqual(r.user.quota.maxJobs, 3);
      assert.strictEqual(r.user.quota.maxDatasets, 2);
      assert.strictEqual(r.user.quota.maxRunning, 9);
      r = USERS.updateUser('quota1', { maxJobs: 5 });
      assert.strictEqual(r.user.quota.maxJobs, 5);
      assert.strictEqual(r.user.quota.maxDatasets, 2);
      r = USERS.updateUser('quota1', { quota: { maxJobs: 0, maxDatasets: 0, maxRunning: 0 } });
      assert.deepStrictEqual(r.user.quota, { maxJobs: 0, maxDatasets: 0, maxRunning: 0 });
      assert.strictEqual(USERS.getUser('quota1').name, 'quota1');
      assert.strictEqual(USERS.getUser('nobody-xyz'), null);
      USERS.deleteUser('quota1');
    });

    await check('任务配额判定：maxJobs / maxRunning 用尽时拦截，0=不限', async function () {
      const jobsDir = path.join(repoRoot, 'data', 'model-training', 'jobs');
      fs.mkdirSync(jobsDir, { recursive: true });
      const f1 = path.join(jobsDir, 'job-quota-u-test1.json');
      const f2 = path.join(jobsDir, 'job-quota-u-test2.json');
      try {
        USERS.createUser('quota2', 'password123', 'member', '', { maxJobs: 1, maxRunning: 1 });
        USERS.createUser('quota3', 'password123', 'member', '', { maxRunning: 1 });
        STORE.writeJsonSync(f1, { id: 'job-quota-u-test1', createdBy: 'quota2', status: 'completed', serverId: 's1', name: 't1' });
        assert.ok(MT.quotaError('quota2', 'job').includes('任务配额已用尽'), MT.quotaError('quota2', 'job'));
        assert.ok(MT.quotaError('quota3', 'job') === '', '未达上限应放行');
        STORE.writeJsonSync(f2, { id: 'job-quota-u-test2', createdBy: 'quota3', status: 'running', serverId: 's1', name: 't2' });
        assert.ok(/并发任务配额已用尽/.test(MT.quotaError('quota3', 'job')), MT.quotaError('quota3', 'job'));
        // 未注册的 actor（env 管理员 / token）不限
        assert.strictEqual(MT.quotaError('admin', 'job'), '');
        assert.strictEqual(MT.quotaError('token:ci', 'job'), '');
      } finally {
        try { fs.unlinkSync(f1); } catch (e) {}
        try { fs.unlinkSync(f2); } catch (e) {}
        USERS.deleteUser('quota2');
        USERS.deleteUser('quota3');
      }
    });

    console.log('\n=== 2. 真实服务：登录与角色边界 ===');
    const TOKEN = 'users-token-' + Math.floor(Math.random() * 1e9);
    const ADMIN_USER = 'envadmin';
    const ADMIN_PASS = 'env-pass-1234567890';
    const port = 5200 + Math.floor(Math.random() * 300);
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

      if (fs.existsSync(usersFile)) fs.unlinkSync(usersFile);
      // 管理员（Bearer 主令牌）创建用户
      let r = await api('POST', '/api/model-training/users', { name: 'bob', password: 'bob-password-1', role: 'member' });
      assert.strictEqual(r.status, 200, r.body);
      r = await api('POST', '/api/model-training/users', { name: 'carol', password: 'carol-password-1', role: 'viewer' });
      assert.strictEqual(r.status, 200, r.body);
      r = await api('POST', '/api/model-training/users', { name: 'dave', password: 'dave-password-1', role: 'member', annotator: 'alice' });
      assert.strictEqual(r.status, 200, r.body);

      await check('多用户创建/列表：重名 400、密码过短 400、列表不含哈希', async function () {
        let x = await api('POST', '/api/model-training/users', { name: 'bob', password: 'bob-password-1', role: 'member' });
        assert.strictEqual(x.status, 400, x.body);
        x = await api('POST', '/api/model-training/users', { name: 'shorty', password: '123', role: 'member' });
        assert.strictEqual(x.status, 400, x.body);
        x = await api('GET', '/api/model-training/users');
        assert.strictEqual(x.status, 200);
        const j = JSON.parse(x.body);
        assert.ok(j.users.some(u => u.name === 'bob') && j.users.some(u => u.name === 'carol'));
        assert.ok(!JSON.stringify(j).includes('password') && !JSON.stringify(j).includes('hash') && !JSON.stringify(j).includes('salt'));
      });

      await check('.env 管理员登录 → mt_token cookie；/me role=admin', async function () {
        const lr = await login(ADMIN_USER, ADMIN_PASS);
        assert.strictEqual(lr.status, 200, lr.body);
        const ck = cookieOf(lr);
        assert.ok(/^mt_token=/.test(ck), ck);
        const j = JSON.parse(lr.body);
        assert.strictEqual(j.username, ADMIN_USER);
        assert.strictEqual(j.role, 'admin');
        const me = await request(port, 'GET', '/api/model-training/me', { headers: { Cookie: ck } });
        assert.strictEqual(me.status, 200);
        const m = JSON.parse(me.body);
        assert.strictEqual(m.role, 'admin');
        assert.strictEqual(m.actor, ADMIN_USER);
      });

      await check('普通用户登录 → mt_user cookie；/me 返回用户名与角色；错误密码 401', async function () {
        const bad = await login('bob', 'wrong-password');
        assert.strictEqual(bad.status, 401, bad.body);
        const lr = await login('bob', 'bob-password-1');
        assert.strictEqual(lr.status, 200, lr.body);
        const ck = cookieOf(lr);
        assert.ok(/^mt_user=/.test(ck), ck);
        const j = JSON.parse(lr.body);
        assert.strictEqual(j.username, 'bob');
        assert.strictEqual(j.role, 'member');
        const me = await request(port, 'GET', '/api/model-training/me', { headers: { Cookie: ck } });
        assert.strictEqual(me.status, 200, me.body);
        const m = JSON.parse(me.body);
        assert.strictEqual(m.actor, 'bob');
        assert.strictEqual(m.role, 'member');
      });

      await check('member 用户：可读任务、可写数据集，不能改服务器配置/用户管理/令牌管理', async function () {
        const ck = cookieOf(await login('bob', 'bob-password-1'));
        const C = { headers: { Cookie: ck } };
        let r = await request(port, 'GET', '/api/model-training/jobs', C);
        assert.strictEqual(r.status, 200, r.body);
        r = await request(port, 'POST', '/api/model-training/users', Object.assign({ body: { name: 'x1', password: 'password-123', role: 'member' } }, C));
        assert.strictEqual(r.status, 403, r.body);
        r = await request(port, 'GET', '/api/model-training/users', C);
        assert.strictEqual(r.status, 403, r.body);
        r = await request(port, 'POST', '/api/model-training/tokens', Object.assign({ body: { name: 't1', role: 'viewer' } }, C));
        assert.strictEqual(r.status, 403, r.body);
        r = await request(port, 'POST', '/api/model-training/servers', Object.assign({ body: {} }, C));
        assert.strictEqual(r.status, 403, r.body);
      });

      await check('viewer 用户：只读，写操作 403', async function () {
        const ck = cookieOf(await login('carol', 'carol-password-1'));
        const C = { headers: { Cookie: ck } };
        let r = await request(port, 'GET', '/api/model-training/jobs', C);
        assert.strictEqual(r.status, 200, r.body);
        r = await request(port, 'POST', '/api/dataset-tools/analyze', Object.assign({ body: { samples: [] } }, C));
        assert.strictEqual(r.status, 403, r.body);
      });

      await check('改角色立即生效（member→viewer 后写 403），无需重新登录', async function () {
        const ck = cookieOf(await login('bob', 'bob-password-1'));
        const C = { headers: { Cookie: ck } };
        let r = await request(port, 'POST', '/api/dataset-tools/analyze', Object.assign({ body: { samples: [] } }, C));
        assert.notStrictEqual(r.status, 403, 'member 应可写：' + r.body);
        r = await api('POST', '/api/model-training/users/update', { name: 'bob', role: 'viewer' });
        assert.strictEqual(r.status, 200, r.body);
        r = await request(port, 'POST', '/api/dataset-tools/analyze', Object.assign({ body: { samples: [] } }, C));
        assert.strictEqual(r.status, 403, r.body);
        // 改回 member
        r = await api('POST', '/api/model-training/users/update', { name: 'bob', role: 'member' });
        assert.strictEqual(r.status, 200, r.body);
      });

      await check('绑定标注员账号：登录后进入标注员隔离范围（/me、review 可访问，jobs 403）', async function () {
        const cr = await api('POST', '/api/model-training/datasets', {
          name: 'users-review-test', kind: 'sft',
          samples: [{ instruction: 'q1', output: 'a1' }, { instruction: 'q2', output: 'a2' }],
        });
        assert.strictEqual(cr.status, 200, cr.body);
        const dsId = JSON.parse(cr.body).dataset.id;
        try {
          const ar = await api('POST', '/api/model-training/datasets/review/assign', { id: dsId, annotators: ['alice'], mode: 'all' });
          assert.strictEqual(ar.status, 200, ar.body);
          const lr = await login('dave', 'dave-password-1');
          assert.strictEqual(lr.status, 200, lr.body);
          const ck = cookieOf(lr);
          const C = { headers: { Cookie: ck } };
          const me = await request(port, 'GET', '/api/model-training/me', C);
          const m = JSON.parse(me.body);
          assert.strictEqual(m.annotator, 'alice', me.body);
          let r = await request(port, 'GET', '/api/model-training/jobs', C);
          assert.strictEqual(r.status, 403, r.body);
          r = await request(port, 'GET', '/api/model-training/datasets/review?id=' + dsId, C);
          assert.strictEqual(r.status, 200, r.body);
          const rev = JSON.parse(r.body);
          assert.ok(rev.ok && rev.review && Array.isArray(rev.review.items) && rev.review.items.length === 2, r.body);
          r = await request(port, 'GET', '/api/model-training/datasets', C);
          assert.strictEqual(r.status, 200, r.body);
        } finally {
          const del = await api('POST', '/api/model-training/datasets/delete', { id: dsId });
          assert.strictEqual(del.status, 200, del.body);
        }
      });

      await check('删除用户后其登录会话立即失效（401）', async function () {
        const ck = cookieOf(await login('dave', 'dave-password-1'));
        let r = await api('POST', '/api/model-training/users/delete', { name: 'dave' });
        assert.strictEqual(r.status, 200, r.body);
        r = await request(port, 'GET', '/api/model-training/me', { headers: { Cookie: ck } });
        assert.strictEqual(r.status, 401, r.body);
        r = await login('dave', 'dave-password-1');
        assert.strictEqual(r.status, 401, r.body);
      });

      await check('logout 清除 cookie；跨站写请求 CSRF 被拒（mt_user cookie）', async function () {
        const ck = cookieOf(await login('bob', 'bob-password-1'));
        const r = await request(port, 'POST', '/api/auth/logout', { headers: { Cookie: ck } });
        assert.strictEqual(r.status, 200, r.body);
        const sc = (r.headers['set-cookie'] || []).join(';');
        assert.ok(/mt_token=;/.test(sc) && /mt_user=;/.test(sc), sc);
        const cross = await request(port, 'POST', '/api/dataset-tools/analyze', {
          headers: { Cookie: ck, Origin: 'http://evil.example' }, body: { samples: [] },
        });
        assert.strictEqual(cross.status, 403, cross.body);
      });

      await check('未鉴权访问 /users 仍 401', async function () {
        const r = await request(port, 'GET', '/api/model-training/users');
        assert.strictEqual(r.status, 401, r.body);
      });

      await check('按用户配额（真实服务）：数据集配额用尽 429，管理员调高配额后恢复', async function () {
        let r = await api('POST', '/api/model-training/users', { name: 'quotauser', password: 'quota-password-1', role: 'member', quota: { maxDatasets: 1 } });
        assert.strictEqual(r.status, 200, r.body);
        assert.deepStrictEqual(JSON.parse(r.body).user.quota, { maxJobs: 0, maxDatasets: 1, maxRunning: 0 });
        const ck = cookieOf(await login('quotauser', 'quota-password-1'));
        const C = { headers: { Cookie: ck } };
        const mk = function (nm) { return request(port, 'POST', '/api/model-training/datasets', Object.assign({ body: { name: nm, kind: 'sft', samples: [{ instruction: 'q', output: 'a' }] } }, C)); };
        let d = await mk('quota-ds-1');
        assert.strictEqual(d.status, 200, d.body);
        const id1 = JSON.parse(d.body).dataset.id;
        d = await mk('quota-ds-2');
        assert.strictEqual(d.status, 429, d.body);
        assert.ok(/配额已用尽/.test(JSON.parse(d.body).error), d.body);
        r = await api('POST', '/api/model-training/users/update', { name: 'quotauser', quota: { maxDatasets: 2 } });
        assert.strictEqual(r.status, 200, r.body);
        d = await mk('quota-ds-3');
        assert.strictEqual(d.status, 200, d.body);
        const id2 = JSON.parse(d.body).dataset.id;
        // 清理
        await api('POST', '/api/model-training/datasets/delete', { id: id1 });
        await api('POST', '/api/model-training/datasets/delete', { id: id2 });
        await api('POST', '/api/model-training/users/delete', { name: 'quotauser' });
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
