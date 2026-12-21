/**
 * 数据集版本快照 / 对比 / 恢复 测试：
 *  1) 模块：parseSamples、syncDataset 自动对账、createSnapshot 去重、diffVersions 多重集差异、
 *     restoreVersion 写回并形成线性历史、错误处理、removeVersions；
 *  2) 真实 server.js：未鉴权 401、创建数据集后 versions 自动 v1、数据文件变更后自动 v2、
 *     diff 统计新增/删除/变更、restore v1 写回数据文件并生成新版本、非法 id 400 / 不存在版本 404。
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const DV = require('../routes/dataset-versions');

const repoRoot = path.join(__dirname, '..');
const DATASETS_DIR = path.join(repoRoot, 'data', 'model-training', 'datasets');
const VERSIONS_ROOT = path.join(repoRoot, 'data', 'model-training', 'dataset-versions');
const tmpRoot = path.join(os.tmpdir(), 'mb-versions-test-' + Date.now() + '-' + Math.floor(Math.random() * 1e6));
const stamp = Date.now() + '-' + Math.floor(Math.random() * 1e6);
const dsId = 'testver-' + stamp;
const dsFile = dsId + '.json';
const dsPath = path.join(DATASETS_DIR, dsFile);
const vdir = path.join(VERSIONS_ROOT, dsId);

function listDir(d) { try { return new Set(fs.readdirSync(d)); } catch (e) { return new Set(); } }
const dsBefore = listDir(DATASETS_DIR);
const verBefore = listDir(VERSIONS_ROOT);
const serversFile = path.join(repoRoot, 'data', 'model-training', 'servers.json');
const serversBackup = fs.existsSync(serversFile) ? fs.readFileSync(serversFile, 'utf8') : null;

function cleanup() {
  try { fs.rmSync(dsPath, { force: true }); } catch (e) {}
  try { fs.rmSync(vdir, { recursive: true, force: true }); } catch (e) {}
  for (const [dir, before] of [[DATASETS_DIR, dsBefore], [VERSIONS_ROOT, verBefore]]) {
    for (const f of listDir(dir)) {
      if (!before.has(f)) { try { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); } catch (e) {} }
    }
  }
  try {
    if (serversBackup != null) fs.writeFileSync(serversFile, serversBackup);
    else { try { fs.unlinkSync(serversFile); } catch (e) {} }
  } catch (e) {}
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
}

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function request(port, method, p, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    const data = opts.body ? JSON.stringify(opts.body) : null;
    const headers = Object.assign({}, opts.headers || {});
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port: port, method: method, path: p, headers: headers }, function (res) {
      let buf = '';
      res.on('data', function (c) { buf += c; });
      res.on('end', function () { resolve({ status: res.statusCode, headers: res.headers, body: buf }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async function main() {
  console.log('\n=== 模块测试 ===');
  fs.mkdirSync(DATASETS_DIR, { recursive: true });
  const ds = { id: dsId, name: '版本测试', kind: 'sft', fileName: dsFile, count: 2 };

  await check('parseSamples 解析 JSON 数组 / {samples} / JSONL', function () {
    assert.deepStrictEqual(DV.parseSamples('a.json', '[{"x":1},{"x":2}]'), [{ x: 1 }, { x: 2 }]);
    assert.deepStrictEqual(DV.parseSamples('a.json', '{"samples":[{"x":1}]}'), [{ x: 1 }]);
    assert.deepStrictEqual(DV.parseSamples('a.jsonl', '{"x":1}\n{"x":2}\n'), [{ x: 1 }, { x: 2 }]);
    assert.throws(function () { DV.parseSamples('a.jsonl', '{bad\n'); }, /不是合法 JSON/);
  });

  await check('syncDataset 首次自动生成 v1，相同内容不重复', function () {
    fs.writeFileSync(dsPath, JSON.stringify([{ q: 'a', a: '1' }, { q: 'b', a: '2' }]));
    const r1 = DV.syncDataset(ds);
    assert.strictEqual(r1.created, true);
    assert.strictEqual(r1.version.version, 1);
    assert.strictEqual(r1.version.count, 2);
    assert.strictEqual(r1.total, 1);
    const r2 = DV.syncDataset(ds);
    assert.strictEqual(r2.created, false);
    assert.strictEqual(r2.total, 1);
    assert.strictEqual(DV.listVersions(ds).length, 1);
  });

  await check('内容变更后 syncDataset 生成 v2，createSnapshot 内容相同返回 created=false', function () {
    fs.writeFileSync(dsPath, JSON.stringify([{ q: 'a', a: '1' }, { q: 'b', a: '2' }, { q: 'c', a: '3' }]));
    const r = DV.syncDataset(ds);
    assert.strictEqual(r.created, true);
    assert.strictEqual(r.version.version, 2);
    assert.strictEqual(r.version.count, 3);
    const snap = DV.createSnapshot(ds, '重复快照');
    assert.strictEqual(snap.created, false);
    assert.strictEqual(snap.total, 2);
    const vers = DV.listVersions(ds);
    assert.strictEqual(vers[0].note, '初始版本');
    assert.strictEqual(vers[1].note, '内容变更自动快照');
  });

  await check('diffVersions 统计新增/删除/变更与字段增删', function () {
    // v1: [{q:a,a:1},{q:b,a:2}]  v2: [{q:a,a:1},{q:b,a:2},{q:c,a:3}]
    let d = DV.diffVersions(ds, 1, 2);
    assert.strictEqual(d.identical, false);
    assert.strictEqual(d.addedCount, 1);
    assert.strictEqual(d.changedCount, 0);
    assert.strictEqual(d.removedCount, 0);
    assert.strictEqual(d.added.length, 1);
    assert.deepStrictEqual(d.added[0].sample, { q: 'c', a: '3' });
    // 同版本
    d = DV.diffVersions(ds, 2, 2);
    assert.strictEqual(d.identical, true);
    // 新增字段 + 同位置变更：v3 改第 2 条并给第 3 条加 extra 字段
    fs.writeFileSync(dsPath, JSON.stringify([{ q: 'a', a: '1' }, { q: 'b', a: '2b' }, { q: 'c', a: '3', extra: true }]));
    DV.syncDataset(ds);
    d = DV.diffVersions(ds, 1, 3);
    assert.ok(d.fieldsAdded.indexOf('extra') >= 0, '应报告新增字段 extra');
    assert.strictEqual(d.changedCount, 1, '第 2 条同位置内容变更');
    assert.strictEqual(d.addedCount, 2, '第 2 条（变更后键值）+ 第 3 条为新增');
    assert.strictEqual(d.removedCount, 1, '原第 2 条为删除');
  });

  await check('restoreVersion 写回内容并形成线性新版本（不丢历史）', function () {
    const vers = DV.listVersions(ds);
    const before = vers.length;
    const v1 = DV.listVersions(ds).find(function (v) { return v.version === 1; });
    const r = DV.restoreVersion(ds, 1);
    assert.strictEqual(r.version, 1);
    assert.strictEqual(r.count, 2);
    assert.strictEqual(fs.readFileSync(dsPath, 'utf8'), JSON.stringify([{ q: 'a', a: '1' }, { q: 'b', a: '2' }]));
    // 恢复后对账应生成新版本（内容与 v1 相同 sha，但最新版本是 v3 不同 sha，因此会追加 v4?）
    const snap = DV.createSnapshot(ds, '恢复后快照');
    assert.strictEqual(snap.total, before + 1);
    const all = DV.listVersions(ds);
    assert.strictEqual(all[all.length - 1].sha256, v1.sha256);
    assert.strictEqual(all.length, before + 1);
  });

  await check('错误处理：非法 id 400、不存在版本 404、非法版本号 404', function () {
    assert.throws(function () { DV.listVersions({ id: '../x' }); }, /非法数据集 id/);
    assert.throws(function () { DV.restoreVersion(ds, 999); }, function (e) { return e.status === 404; });
    assert.throws(function () { DV.diffVersions(ds, 1, 'abc'); }, function (e) { return e.status === 404; });
  });

  await check('removeVersions 删除版本目录（数据文件仍在时重新对账生成新 v1）', function () {
    DV.removeVersions(dsId);
    assert.strictEqual(fs.existsSync(vdir), false);
    const after = DV.listVersions(ds);
    assert.strictEqual(after.length, 1);
    assert.strictEqual(after[0].version, 1);
  });

  console.log('\n=== 真实服务测试 ===');
  const TOKEN = 'ver-token-' + Math.floor(Math.random() * 1e9);
  const port = 4600 + Math.floor(Math.random() * 300);
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'veradmin', MT_PASSWORD: 'ver-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
  let childErr = '';
  child.stdout.on('data', function () {});
  child.stderr.on('data', function (c) { childErr += c.toString(); });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(150);
  }
  try {
    if (!up) throw new Error('server did not start: ' + childErr.slice(0, 300));
    const H = { Authorization: 'Bearer ' + TOKEN };
    const api = function (method, p, body) { return request(port, method, p, { headers: H, body: body }); };

    await check('未鉴权 GET /datasets/versions → 401', async function () {
      const r = await request(port, 'GET', '/api/model-training/datasets/versions?id=' + dsId);
      assert.strictEqual(r.status, 401);
    });

    let createdId = '';
    await check('创建数据集 → GET versions 自动生成 v1（含 count/sha256）', async function () {
      const r = await api('POST', '/api/model-training/datasets', {
        name: '版本测试集_' + stamp, kind: 'sft',
        samples: [{ instruction: 'q1', output: 'o1' }, { instruction: 'q2', output: 'o2' }],
      });
      assert.strictEqual(r.status, 200, r.body);
      createdId = JSON.parse(r.body).dataset.id;
      const v = await api('GET', '/api/model-training/datasets/versions?id=' + createdId);
      assert.strictEqual(v.status, 200, v.body);
      const j = JSON.parse(v.body);
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.versions.length, 1);
      assert.strictEqual(j.versions[0].version, 1);
      assert.strictEqual(j.versions[0].count, 2);
      assert.ok(j.versions[0].sha256);
      assert.strictEqual(j.dataset.latestVersion, 1);
      // 非法 id → 400
      const bad = await api('GET', '/api/model-training/datasets/versions?id=../x');
      assert.strictEqual(bad.status, 400);
    });

    await check('数据集文件变更 → 自动 v2；diff from=1&to=2 返回新增 1 条', async function () {
      const f = path.join(DATASETS_DIR, createdId + '.json');
      fs.writeFileSync(f, JSON.stringify([{ instruction: 'q1', output: 'o1' }, { instruction: 'q2', output: 'o2' }, { instruction: 'q3', output: 'o3' }]));
      const v = await api('GET', '/api/model-training/datasets/versions?id=' + createdId);
      const j = JSON.parse(v.body);
      assert.strictEqual(j.versions.length, 2, v.body);
      assert.strictEqual(j.versions[1].version, 2);
      const d = await api('GET', '/api/model-training/datasets/versions/diff?id=' + createdId + '&from=1&to=2');
      assert.strictEqual(d.status, 200, d.body);
      const dj = JSON.parse(d.body).diff;
      assert.strictEqual(dj.addedCount, 1);
      assert.strictEqual(dj.removedCount, 0);
      assert.strictEqual(dj.changedCount, 0);
      // 不存在版本 → 404
      const nf = await api('GET', '/api/model-training/datasets/versions/diff?id=' + createdId + '&from=1&to=99');
      assert.strictEqual(nf.status, 404);
    });

    await check('打快照 created=false（内容未变）；restore v1 写回并生成新版本', async function () {
      const s = await api('POST', '/api/model-training/datasets/versions/snapshot', { id: createdId, note: '手动' });
      assert.strictEqual(s.status, 200, s.body);
      const sj = JSON.parse(s.body);
      assert.strictEqual(sj.created, false);
      const r = await api('POST', '/api/model-training/datasets/versions/restore', { id: createdId, version: 1 });
      assert.strictEqual(r.status, 200, r.body);
      const rj = JSON.parse(r.body);
      assert.strictEqual(rj.restored.version, 1);
      assert.strictEqual(rj.restored.count, 2);
      assert.strictEqual(rj.latest.version, 3, r.body);
      const f = path.join(DATASETS_DIR, createdId + '.json');
      assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).length, 2);
      // 恢复后的内容正是 v1
      const v = await api('GET', '/api/model-training/datasets/versions?id=' + createdId);
      const vj = JSON.parse(v.body);
      assert.strictEqual(vj.versions.length, 3);
      assert.strictEqual(vj.versions[2].sha256, vj.versions[0].sha256);
    });
  } finally {
    try { child.kill(); } catch (e) {}
    await sleep(200);
    cleanup();
  }
  console.log('\n=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
  process.exit(failed ? 1 : 0);
})().catch(function (e) { console.error(e); cleanup(); process.exit(2); });
