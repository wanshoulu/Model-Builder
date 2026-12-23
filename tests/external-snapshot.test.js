/**
 * 外部快照任务/模型（所属训练服务器未在本实例配置）的降级处理测试：
 *  1) 前端 jobServerMissing / modelServerMissing 判断函数；
 *  2) 前端列表与详情：隐藏需服务器的操作、日志/评估给出说明、不再自动发 refresh 请求；
 *  3) 后端：找不到服务器时返回可操作的中文错误，而不是含糊的 'server config missing'。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

const repoRoot = path.join(__dirname, '..');
const { readFrontend } = require('./frontend-source');
const front = readFrontend();
// 页面已拆分为 HTML + /tools/js/*.js：前端断言在「HTML + 脚本」合并文本上做
const html = (front.html + '\n' + front.js).replace(/\r\n/g, '\n');
const src = fs.readFileSync(path.join(repoRoot, 'routes', 'model-training.js'), 'utf8').replace(/\r\n/g, '\n');

let passed = 0, failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}

function extractFn(name) {
  const re = new RegExp('function ' + name + '\\(([^)]*)\\) \\{[\\s\\S]*?\\n\\}');
  const m = html.match(re);
  assert.ok(m, name + ' 应存在于 model-training.html');
  return m[0];
}

const jobFnSrc = extractFn('jobServerMissing');
const modelFnSrc = extractFn('modelServerMissing');
function makeFn(srcText, deps) {
  return new (Function.prototype.bind.apply(Function, [null].concat(Object.keys(deps), ['return ' + srcText])))().apply(null, Object.values(deps));
}
function stateOf(servers, loaded) { return { servers: servers || [], serversLoaded: loaded !== false }; }

check('jobServerMissing：servers 未加载时不误判', function () {
  const fn = makeFn(jobFnSrc, { state: stateOf([], false) });
  assert.strictEqual(fn({ id: 'j1', serverId: 'srv-x' }), false);
});
check('jobServerMissing：所属服务器缺失 → true；存在 → false', function () {
  const state = stateOf([{ id: 'srv-a' }], true);
  const fn = makeFn(jobFnSrc, { state });
  assert.strictEqual(fn({ id: 'j1', serverId: 'srv-b' }), true);
  assert.strictEqual(fn({ id: 'j1', serverId: 'srv-a' }), false);
  assert.strictEqual(fn({ id: 'j1' }), false, '无 serverId 的旧任务不判定为外部快照');
  assert.strictEqual(fn(null), false);
});
check('modelServerMissing：模型无 serverId / 服务器存在时不误判', function () {
  const state = stateOf([{ id: 'srv-a' }], true);
  const fn = makeFn(modelFnSrc, { state });
  assert.strictEqual(fn({ id: 'm1', serverId: 'srv-b' }), true);
  assert.strictEqual(fn({ id: 'm1', serverId: 'srv-a' }), false);
  assert.strictEqual(fn({ id: 'm1' }), false);
});
check('前端：任务卡片对缺失服务器隐藏需服务器的操作并显示外部快照标记', function () {
  assert.ok(/var srvMissing = jobServerMissing\(j\);/.test(html));
  assert.ok(/srvMissing \? '<span class="job-status stopped"[^']*外部快照/.test(html));
  assert.ok(/\(\(j\.status === 'running' \|\| j\.status === 'queued'\) && !srvMissing \?/.test(html), '停止/取消排队按钮');
  assert.ok(/canResume && !srvMissing \?/.test(html), '续训按钮');
  assert.ok(/j\.status === 'completed' && !srvMissing \?/.test(html), '测试对话按钮');
  assert.ok(/j\.status === 'completed' && j\.trainMode !== 'kev' && j\.trainMode !== 'rlcd' && !srvMissing \? '[^']*exportModel/.test(html), '导出模型按钮');
  assert.ok(/!srvMissing \? '<button[^']*cloneJob/.test(html), '克隆按钮');
});
check('前端：toggleDetail 不再对外部快照任务自动发 refresh', function () {
  assert.ok(/if \(state\.openLogJobId && !jobServerMissing\(j\)\) refreshOne\(id\);/.test(html));
});
check('前端：详情显示外部快照说明，日志/评估/续训不再发起服务器操作', function () {
  assert.ok(/id="detail-ext-' \+ id/.test(html));
  assert.ok(/该任务是从其他实例同步的历史快照/.test(html));
  assert.ok(/完整日志保存在原训练服务器上/.test(html));
  assert.ok(/评估所需的训练服务器未在本实例配置/.test(html));
  assert.ok(/jobServerMissing\(j\) \? '' : '<button[^']*resumeJob/.test(html));
});
check('前端：模型卡片对缺失服务器的模型显示外部快照并隐藏对话/部署/下载/日志', function () {
  assert.ok(/var msrvMissing = modelServerMissing\(m\);/.test(html));
  assert.ok(/if \(msrvMissing\) \{[\s\S]*?外部快照/.test(html));
  assert.ok(/if \(!msrvMissing\) ops \+= '<button[^']*openModelLog/.test(html));
});
check('后端：missingServerError 返回可操作的中文说明', function () {
  const m = src.match(/function missingServerError\(serverId\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'missingServerError 应存在');
  const fn = new Function('return ' + m[0])();
  const msg = fn('srv-mw9kgshe2l5d');
  assert.ok(/未在本实例配置/.test(msg));
  assert.ok(/srv-mw9kgshe2l5d/.test(msg));
  assert.ok(/原实例/.test(msg));
});
check('后端：任务 refresh 与模型 refresh 使用新的错误说明', function () {
  assert.ok(/if \(!server\) return sendJson\(res, 400, \{ ok: false, error: missingServerError\(job\.serverId\) \}\);[\s\S]{0,200}refreshJobStatus/.test(src));
  assert.ok(/if \(!mServer\) return sendJson\(res, 400, \{ ok: false, error: missingServerError\(model\.serverId\) \}\);\n\s+(?:const|let) cur = await MODEL_REGISTRY\.refreshModel/.test(src));
});
check('后端：任务 refresh/stop/chat/export/log/resume/clone 已无 server config missing 硬编码', function () {
  const jobBlock = src.slice(src.indexOf("if (action === 'refresh'"), src.indexOf("if (action === 'clone'"));
  assert.ok(!/server config missing/.test(jobBlock), '任务动作仍残留 server config missing');
});

console.log('\n总计: ' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
