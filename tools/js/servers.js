'use strict';
// ── 服务器 ──
async function loadServers() {
  var data = await api('/servers');
  state.servers = data.servers || [];
  state.serversLoaded = true;
  renderServers();
}
function renderServers() {
  var wrap = $('srvList');
  if (!state.servers.length) {
    wrap.innerHTML = '<div class="empty">' + ic('server', 'e-icon') + '还没有训练服务器<br>上方可一键添加"本机"，或添加远端 SSH GPU 服务器</div>';
    return;
  }
  wrap.innerHTML = state.servers.map(function (s) {
    var st = s.lastTest || {};
    var statusCls = st.reachable === true ? 'ok' : st.reachable === false ? 'bad' : 'unknown';
    var statusTxt = st.reachable === true ? (st.llamafactoryInstalled ? ' 在线 · LF 已装' : '在线 · LF 未装') : st.reachable === false ? ' 不可达' : '未测试';
    if (s.local) statusTxt = st.reachable === true ? (st.llamafactoryInstalled ? ' 本机可用' : '本机 · LF 未装') : (st.reachable === false ? ' 本机不可用' : '未测试');
    return '<div class="srv-item' + (state.selectedServerId === s.id ? ' selected' : '') + '" onclick="selectServer(\'' + s.id + '\')">' +
      '<div class="s-icon">' + (s.local ? ic('laptop') : ic('server')) + '</div>' +
      '<div class="s-main">' +
        '<div class="s-title">' + esc(s.name || s.host) + (s.local ? ' <span style="font-size:11px;color:var(--green);font-weight:600">本地模式</span>' : '') + '</div>' +
        '<div class="s-meta">' + (s.local ? esc(s.remoteWorkdir || '') : esc(s.username + '@' + s.host + ':' + (s.port || 22))) + (s.windowsShell ? ' · Windows' : '') + (s.gpus && s.gpus.length ? ' · ' + esc(s.gpus.join(' / ')) : '') + '</div>' +
      '</div>' +
      '<span class="s-status ' + statusCls + '">' + statusTxt + '</span>' +
      '<div class="s-ops">' +
        '<button class="btn btn-ghost btn-sm" onclick="event.stopPropagation();testSrvById(\'' + s.id + '\')">测试</button>' +
        '<button class="btn btn-ghost btn-sm" onclick="event.stopPropagation();editSrv(\'' + s.id + '\')">' + (s.local ? '编辑' : '编辑') + '</button>' +
        '<button class="btn btn-danger btn-sm" onclick="event.stopPropagation();delSrv(\'' + s.id + '\')">删除</button>' +
      '</div>' +
    '</div>';
  }).join('');
}
function selectServer(id) {
  state.selectedServerId = id;
  renderServers();
  if (id) toast('已选择服务器', 'ok');
}
function openSrvModal() {
  state.editingSrvId = null;
  $('srvModalTitle').textContent = '添加训练服务器';
  ['srvName', 'srvHost', 'srvPass', 'srvKey', 'srvPyBin', 'srvCli', 'srvRlcd', 'srvEnv'].forEach(function (i) { $(i).value = ''; });
  $('srvPort').value = 22; $('srvUser').value = ''; $('srvWorkdir').value = '~/ai-harbor-training';
  $('srvWinShell').checked = false;
  $('srvTestResult').classList.add('hidden');
  openModal('srvModal');
}
/** 一键添加本机为训练服务器（本地执行模式，无需 SSH） */
async function addLocalServer() {
  var workdir = prompt('本机训练工作目录（数据集/日志/产物存放处）：', '~/ai-harbor-training');
  if (workdir === null) return;
  var cliPath = prompt('llamafactory-cli 路径（留空则使用 PATH 中的 llamafactory-cli）：', '');
  if (cliPath === null) return;
  try {
    var data = await api('/servers', 'POST', {
      local: true,
      name: '本机（localhost GPU）',
      remoteWorkdir: workdir || '~/ai-harbor-training',
      cliPath: cliPath.trim() || undefined,
    });
    toast('本机服务器已添加，正在测试…', 'ok');
    state.selectedServerId = data.server.id;
    await loadServers();
    testSrvById(data.server.id);
  } catch (e) { toast(e.message, 'err'); }
}
function editSrv(id) {
  var s = state.servers.find(function (x) { return x.id === id; });
  if (!s) return;
  state.editingSrvId = id;
  $('srvModalTitle').textContent = '编辑服务器';
  $('srvName').value = s.name || ''; $('srvHost').value = s.host || '';
  $('srvPort').value = s.port || 22; $('srvUser').value = s.username || '';
  $('srvPass').value = ''; $('srvPass').placeholder = s.hasPassword ? '（已保存，留空则不修改）' : 'SSH 密码';
  $('srvKey').value = ''; $('srvKey').placeholder = s.hasPrivateKey ? '（私钥已保存，留空则不修改）' : '-----BEGIN OPENSSH PRIVATE KEY-----\n（粘贴私钥内容，优先于密码）';
  $('srvWorkdir').value = s.remoteWorkdir || '~/ai-harbor-training';
  $('srvPyBin').value = s.pythonBin || '';
  $('srvCli').value = s.cliPath || '';
  $('srvRlcd').value = s.rlcdRoot || '';
  $('srvEnv').value = s.extraEnv || '';
  $('srvWinShell').checked = !!s.windowsShell;
  $('srvTestResult').classList.add('hidden');
  openModal('srvModal');
}
async function saveSrv() {
  var existing = state.editingSrvId ? state.servers.find(function (x) { return x.id === state.editingSrvId; }) : null;
  var isLocalEdit = !!(existing && existing.local);
  var p = {
    id: state.editingSrvId || undefined,
    name: $('srvName').value.trim() || ($('srvHost').value.trim()),
    host: $('srvHost').value.trim(),
    port: parseInt($('srvPort').value, 10) || 22,
    username: $('srvUser').value.trim(),
    password: $('srvPass').value || undefined,
    privateKey: $('srvKey').value.trim() || undefined,
    remoteWorkdir: $('srvWorkdir').value.trim() || '~/ai-harbor-training',
    pythonBin: $('srvPyBin').value.trim() || undefined,
    cliPath: $('srvCli').value.trim() || undefined,
    rlcdRoot: $('srvRlcd').value.trim() || undefined,
    extraEnv: $('srvEnv').value.trim() || undefined,
    windowsShell: $('srvWinShell').checked,
  };
  if (isLocalEdit) { p.local = true; }
  if (!isLocalEdit && (!p.host || !p.username)) { toast('主机和用户名必填', 'err'); return; }
  try {
    var data = await api('/servers', 'POST', p);
    closeModal('srvModal');
    toast('服务器已保存', 'ok');
    state.selectedServerId = data.server.id;
    await loadServers();
  } catch (e) { toast(e.message, 'err'); }
}
async function delSrv(id) {
  if (!confirm('确认删除该服务器配置？（不影响已创建的训练任务记录）')) return;
  await api('/servers/delete', 'POST', { id: id });
  if (state.selectedServerId === id) state.selectedServerId = null;
  await loadServers();
  toast('已删除');
}
function srvPayloadFromModal() {
  var existing = state.editingSrvId ? state.servers.find(function (x) { return x.id === state.editingSrvId; }) : null;
  return {
    id: state.editingSrvId || undefined,
    local: !!(existing && existing.local) || undefined,
    name: $('srvName').value.trim() || undefined,
    host: $('srvHost').value.trim(),
    port: parseInt($('srvPort').value, 10) || 22,
    username: $('srvUser').value.trim(),
    password: $('srvPass').value || undefined,
    privateKey: $('srvKey').value.trim() || undefined,
    remoteWorkdir: $('srvWorkdir').value.trim() || undefined,
    pythonBin: $('srvPyBin').value.trim() || undefined,
    cliPath: $('srvCli').value.trim() || undefined,
    rlcdRoot: $('srvRlcd').value.trim() || undefined,
    extraEnv: $('srvEnv').value.trim() || undefined,
    windowsShell: $('srvWinShell').checked,
  };
}
async function testSrv() {
  var box = $('srvTestResult');
  box.classList.remove('hidden');
  box.innerHTML = '<b>连接中…</b>';
  try {
    var data = await api('/servers/test', 'POST', srvPayloadFromModal());
    var r = data.result || {};
    if (!r.reachable) {
      box.innerHTML = '<b style="color:var(--red)"> 连接失败</b><br>' + esc(r.error || '');
      return;
    }
    var lf = r.llamafactoryInstalled
      ? '<b style="color:var(--green)"> LLaMA-Factory 已安装</b>'
      : '<b style="color:var(--amber)"> LLaMA-Factory 未检测到</b>——远端执行 <code>pip install llamafactory</code> 后重试';
    box.innerHTML = '<b style="color:var(--green)"> SSH 连接成功</b><br>' + lf +
      (r.gpus && r.gpus.length ? '<br><b>GPU：</b>' + esc(r.gpus.join('<br>')) : '<br> 未检测到 nvidia-smi（无 GPU 或驱动未装）') +
      (r.disk ? '<br><b>磁盘：</b>' + esc(r.disk) : '');
  } catch (e) {
    box.innerHTML = '<b style="color:var(--red)"> 测试失败</b><br>' + esc(e.message);
  }
}
async function testSrvById(id) {
  toast('正在测试连接…');
  try {
    var data = await api('/servers/test', 'POST', { id: id });
    var r = data.result || {};
    if (!r.reachable) { toast('不可达：' + (r.error || ''), 'err'); }
    else {
      var s = state.servers.find(function (x) { return x.id === id; });
      if (s) {
        s.lastTest = { reachable: true, llamafactoryInstalled: r.llamafactoryInstalled };
        s.gpus = r.gpus || [];
      }
      toast(r.llamafactoryInstalled ? '在线，LLaMA-Factory 已安装' : '在线，但 LLaMA-Factory 未安装', r.llamafactoryInstalled ? 'ok' : 'err');
      renderServers();
    }
  } catch (e) { toast(e.message, 'err'); }
}

