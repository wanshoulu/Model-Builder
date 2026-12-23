'use strict';
// ── 个人 API 令牌 ──
async function openTokensModal() {
  $('tokenNew').innerHTML = '';
  $('tokenName').value = '';
  if ($('tokenAnnotator')) $('tokenAnnotator').value = '';
  openModal('tokensModal');
  await loadTokens();
}
async function openUsersModal() {
  openModal('usersModal');
  await loadUsers();
}
async function loadUsers() {
  var box = $('userList');
  box.innerHTML = '<div class="note">加载中…</div>';
  try {
    var data = await api('/users');
    renderUsers(data.users || []);
  } catch (e) { box.innerHTML = '<div class="note" style="color:var(--red)">加载失败：' + esc(e.message) + '</div>'; }
}
function renderUsers(list) {
  var box = $('userList');
  state.usersList = list;
  if (!list.length) { box.innerHTML = '<div class="note">还没有多用户账号；.env 管理员（MT_USERNAME/MT_PASSWORD）始终可登录。</div>'; return; }
  box.innerHTML = '<table class="dsp-table"><thead><tr><th>用户名</th><th>角色</th><th>绑定标注员</th><th>配额（任务/数据集/并发）</th><th>创建时间</th><th>更新时间</th><th></th></tr></thead><tbody>' + list.map(function (u) {
    var q = u.quota || {};
    var qText = (Number(q.maxJobs) || Number(q.maxDatasets) || Number(q.maxRunning)) ? ((q.maxJobs || '不限') + ' / ' + (q.maxDatasets || '不限') + ' / ' + (q.maxRunning || '不限')) : '不限';
    return '<tr><td>' + esc(u.name) + '</td><td>' + esc(u.role) + '</td><td>' + esc(u.annotator || '—') + '</td><td>' + esc(qText) + '</td><td>' + new Date(Number(u.createdAt)).toLocaleString() + '</td><td>' + (u.updatedAt ? new Date(Number(u.updatedAt)).toLocaleString() : '—') + '</td>' +
      '<td><button class="btn btn-ghost btn-sm" onclick="fillUserEdit(\'' + esc(u.name) + '\')">编辑</button> <button class="btn btn-danger btn-sm" onclick="delUser(\'' + esc(u.name) + '\')">删除</button></td></tr>';
  }).join('') + '</tbody></table>';
}
function fillUserEdit(name) {
  var u = (state.usersList || []).find(function (x) { return x.name === name; });
  $('userEditName').value = name;
  $('userEditPass').value = '';
  $('userEditRole').value = u ? u.role : '';
  $('userEditAnnot').value = u ? (u.annotator || '') : '';
  var uq = (u && u.quota) || {};
  $('userEditMaxJobs').value = Number(uq.maxJobs) ? String(uq.maxJobs) : '';
  $('userEditMaxDs').value = Number(uq.maxDatasets) ? String(uq.maxDatasets) : '';
  $('userEditMaxRunning').value = Number(uq.maxRunning) ? String(uq.maxRunning) : '';
  var el = $('userEditName');
  if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
}
function readQuotaInputs(prefix) {
  return {
    maxJobs: Number(($(prefix + 'MaxJobs') || {}).value || 0) || 0,
    maxDatasets: Number(($(prefix + 'MaxDs') || {}).value || 0) || 0,
    maxRunning: Number(($(prefix + 'MaxRunning') || {}).value || 0) || 0,
  };
}
async function submitUser() {
  var name = ($('userNewName').value || '').trim();
  var pass = $('userNewPass').value || '';
  if (!name || !pass) { toast('请填写用户名和密码', 'err'); return; }
  try {
    await api('/users', 'POST', { name: name, password: pass, role: $('userNewRole').value, annotator: ($('userNewAnnot').value || '').trim(), quota: readQuotaInputs('userNew') });
    $('userNewName').value = ''; $('userNewPass').value = ''; $('userNewAnnot').value = '';
    $('userNewMaxJobs').value = ''; $('userNewMaxDs').value = ''; $('userNewMaxRunning').value = '';
    toast('账号已创建');
    await loadUsers();
  } catch (e) { toast('创建失败：' + e.message, 'err'); }
}
async function updateUserAction() {
  var name = ($('userEditName').value || '').trim();
  if (!name) { toast('请填写要修改的用户名', 'err'); return; }
  var body = { name: name };
  if ($('userEditRole').value) body.role = $('userEditRole').value;
  if ($('userEditPass').value) body.password = $('userEditPass').value;
  body.annotator = ($('userEditAnnot').value || '').trim();
  body.quota = readQuotaInputs('userEdit');
  try {
    await api('/users/update', 'POST', body);
    $('userEditPass').value = '';
    toast('已保存');
    await loadUsers();
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
}
async function delUser(name) {
  if (!confirm('删除账号 ' + name + ' 后其登录会话立即失效，确定？')) return;
  try { await api('/users/delete', 'POST', { name: name }); toast('已删除'); await loadUsers(); }
  catch (e) { toast('删除失败：' + e.message, 'err'); }
}
async function logoutSession() {
  try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }); } catch (e) { /* 忽略 */ }
  location.href = '/tools/login.html';
}
