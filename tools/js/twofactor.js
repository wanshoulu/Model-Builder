'use strict';
// ── 两步验证（TOTP，当前用户自助设置）──
var twofaState = { supported: false, enabled: false, pending: false, secret: '', otpauthUri: '', backupCodes: [], note: '' };
async function openTwofaModal() {
  openModal('twofaModal');
  twofaState.secret = ''; twofaState.otpauthUri = ''; twofaState.backupCodes = [];
  await loadTwofa();
}
async function loadTwofa() {
  var box = $('twofaBody');
  box.innerHTML = '<div class="note">加载中…</div>';
  try {
    var r = await api('/2fa');
    twofaState.supported = !!r.supported;
    twofaState.enabled = !!r.enabled;
    twofaState.pending = !!r.pending || !!twofaState.secret;
    twofaState.note = r.note || '';
    renderTwofa();
  } catch (e) { box.innerHTML = '<div class="note" style="color:var(--red)">加载失败：' + esc(e.message) + '</div>'; }
}
function renderTwofa() {
  var box = $('twofaBody');
  if (!twofaState.supported) {
    box.innerHTML = '<div class="note">' + esc(twofaState.note || '当前账号不支持两步验证') + '</div>';
    return;
  }
  if (twofaState.secret) {
    box.innerHTML = '<div class="note" style="margin-bottom:10px">用验证器 App 添加下面的密钥（或手动输入），然后输入 App 显示的 6 位验证码确认启用：</div>' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px"><code style="font-size:15px;letter-spacing:1px">' + esc(twofaState.secret) + '</code><button class="btn btn-ghost btn-sm" onclick="copyTwofaSecret()">复制密钥</button></div>' +
      '<div class="note" style="margin-bottom:8px;word-break:break-all">otpauth 链接：<code>' + esc(twofaState.otpauthUri || '') + '</code></div>' +
      '<div class="note" style="margin-bottom:6px">一次性备份码（请立即保存；验证器丢失时每个可用一次）：</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">' + (twofaState.backupCodes || []).map(function (c) { return '<code>' + esc(c) + '</code>'; }).join('') + '</div>' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><input id="twofaEnableCode" inputmode="numeric" maxlength="6" placeholder="输入 6 位验证码确认启用" style="flex:1;min-width:180px" aria-label="两步验证确认码"><button class="btn btn-primary btn-sm" onclick="enableTwofa()">确认启用</button></div>';
    return;
  }
  if (twofaState.enabled) {
    box.innerHTML = '<div class="note" style="margin-bottom:10px">两步验证已启用：登录时除密码外还需 6 位动态验证码（验证器 App 生成）或一次性备份码。</div>' +
      '<div class="section-title">关闭两步验证</div>' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><input id="twofaDisablePass" type="password" placeholder="密码" autocomplete="current-password" style="flex:1;min-width:150px" aria-label="关闭两步验证的密码"><input id="twofaDisableCode" inputmode="numeric" maxlength="12" placeholder="验证码或备份码" style="width:170px" aria-label="关闭两步验证的验证码"><button class="btn btn-danger btn-sm" onclick="disableTwofa()">关闭两步验证</button></div>';
    return;
  }
  box.innerHTML = '<div class="note" style="margin-bottom:10px">未启用两步验证。启用后登录需额外输入 6 位 TOTP 动态验证码（Google Authenticator / Microsoft Authenticator 等）。' + (twofaState.pending ? ' <b>已生成待确认密钥</b>，重新开始会覆盖它。' : '') + '</div>' +
    '<button class="btn btn-primary btn-sm" onclick="startTwofaSetup()">开始设置两步验证</button>';
}
async function startTwofaSetup() {
  try {
    var r = await api('/2fa/setup', 'POST', {});
    twofaState.secret = r.secret || '';
    twofaState.otpauthUri = r.otpauthUri || '';
    twofaState.backupCodes = r.backupCodes || [];
    renderTwofa();
  } catch (e) { toast('设置失败：' + e.message, 'err'); }
}
async function enableTwofa() {
  var code = (($('twofaEnableCode') || {}).value || '').trim();
  if (!/^\d{6}$/.test(code)) { toast('请输入 6 位验证码', 'err'); return; }
  try {
    await api('/2fa/enable', 'POST', { code: code });
    toast('两步验证已启用');
    twofaState.secret = ''; twofaState.otpauthUri = ''; twofaState.backupCodes = []; twofaState.enabled = true;
    renderTwofa();
  } catch (e) { toast('启用失败：' + e.message, 'err'); }
}
async function disableTwofa() {
  var pass = ($('twofaDisablePass') || {}).value || '';
  var code = (($('twofaDisableCode') || {}).value || '').trim();
  if (!pass || !code) { toast('请输入密码和验证码', 'err'); return; }
  if (!confirm('确定关闭两步验证？')) return;
  try {
    await api('/2fa/disable', 'POST', { password: pass, code: code });
    toast('已关闭两步验证');
    twofaState.enabled = false; twofaState.secret = ''; twofaState.backupCodes = [];
    renderTwofa();
  } catch (e) { toast('关闭失败：' + e.message, 'err'); }
}
function copyTwofaSecret() {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(twofaState.secret).then(function () { toast('已复制密钥'); }, function () { toast('复制失败，请手动选择', 'err'); });
    return;
  }
  toast('当前环境不支持一键复制，请手动选择', 'err');
}
async function loadTokens() {
  var box = $('tokenList');
  box.innerHTML = '<div class="note">加载中…</div>';
  try {
    var data = await api('/tokens');
    renderTokens(data.tokens || []);
  } catch (e) { box.innerHTML = '<div class="note" style="color:var(--red)">加载失败：' + esc(e.message) + '</div>'; }
}
function renderTokens(list) {
  var box = $('tokenList');
  if (!list.length) { box.innerHTML = '<div class="note">还没有个人令牌。生成后请立即复制保存，平台只保存哈希。</div>'; return; }
  box.innerHTML = '<table class="dsp-table"><thead><tr><th>名称</th><th>角色</th><th>绑定标注员</th><th>前缀</th><th>创建时间</th><th>最近使用</th><th>有效期</th><th></th></tr></thead><tbody>' + list.map(function (t) {
    var exp = t.expiresAt ? (new Date(Number(t.expiresAt)).toLocaleDateString() + (t.expired ? '（已过期）' : '')) : '永不过期';
    return '<tr><td>' + esc(t.name) + '</td><td>' + esc(t.role) + '</td><td>' + esc(t.annotator || '—') + '</td><td><code>' + esc(t.prefix) + '…</code></td><td>' + new Date(Number(t.createdAt)).toLocaleString() + '</td><td>' + (t.lastUsedAt ? new Date(Number(t.lastUsedAt)).toLocaleString() : '—') + '</td><td>' + esc(exp) + '</td>' +
      '<td><button class="btn btn-danger btn-sm" onclick="delToken(\'' + esc(t.id) + '\')">吊销</button></td></tr>';
  }).join('') + '</tbody></table>';
}
async function submitToken() {
  var name = ($('tokenName').value || '').trim();
  if (!name) { toast('请填写令牌名称', 'err'); return; }
  try {
    var data = await api('/tokens', 'POST', { name: name, role: $('tokenRole').value, expiresInDays: Number(($('tokenExpiry') || {}).value || 0), annotator: ($('tokenAnnotator') && $('tokenAnnotator').value || '').trim() });
    var raw = data.token || '';
    $('tokenNew').innerHTML = '<div class="note" style="border:1px solid var(--border);border-radius:6px;padding:8px">新令牌（只显示这一次，请立即保存）：<div style="display:flex;gap:8px;align-items:center;margin-top:6px"><code id="tokenRaw" style="flex:1;word-break:break-all">' + esc(raw) + '</code><button class="btn btn-ghost btn-sm" onclick="copyTokenRaw()">复制</button></div></div>';
    $('tokenName').value = '';
    if ($('tokenAnnotator')) $('tokenAnnotator').value = '';
    await loadTokens();
  } catch (e) { toast('生成失败：' + e.message, 'err'); }
}
function copyTokenRaw() {
  var el = $('tokenRaw');
  if (!el) return;
  try { navigator.clipboard.writeText(el.textContent); toast('已复制令牌'); } catch (e) { toast('复制失败，请手动选择复制', 'err'); }
}
async function delToken(id) {
  if (!confirm('吊销该令牌后使用它的脚本将立即失效，确定？')) return;
  try { await api('/tokens/delete', 'POST', { id: id }); toast('已吊销'); await loadTokens(); }
  catch (e) { toast('吊销失败：' + e.message, 'err'); }
}
async function openNotifyModal() {
  openModal('notifyModal');
  try {
    var data = await api('/settings/notifications');
    _notifyEvents = data.events || [];
    _notifyTypes = data.types || [];
    _notifyDrafts = (data.webhooks || []).map(function (w) {
      return { id: w.id, name: w.name || '', type: w.type || 'generic', urlMasked: w.urlMasked || '', urlInput: '', hasSecret: !!w.hasSecret, secretInput: '', events: w.events || [], enabled: w.enabled !== false };
    });
    _emailCfg = data.email || null;
    $('emEnabled').checked = !!(_emailCfg && _emailCfg.enabled);
    $('emHost').value = (_emailCfg && _emailCfg.host) || '';
    $('emPort').value = (_emailCfg && _emailCfg.port) || '';
    $('emSecure').checked = !!(_emailCfg && _emailCfg.secure);
    $('emUser').value = (_emailCfg && _emailCfg.user) || '';
    $('emPass').value = '';
    $('emPass').placeholder = (_emailCfg && _emailCfg.hasPassword) ? '密码已配置（留空保持不变）' : '留空表示不认证';
    $('emFrom').value = (_emailCfg && _emailCfg.from) || '';
    $('emTo').value = (_emailCfg && Array.isArray(_emailCfg.to)) ? _emailCfg.to.join(', ') : '';
    var evs = _notifyEvents.map(function (e) {
      var on = !_emailCfg || !_emailCfg.events || _emailCfg.events.indexOf(e.id) >= 0;
      return '<label class="inline-check"><input type="checkbox" id="em-ev-' + e.id + '"' + (on ? ' checked' : '') + '> ' + esc(e.label) + '</label>';
    }).join('');
    $('emailEvents').innerHTML = evs;
    renderNotifyList();
    renderNotifyDeliveries(data.deliveries || []);
  } catch (e) { toast('通知设置加载失败：' + e.message, 'err'); }
}
function renderNotifyList() {
  var wrap = $('notifyList');
  if (!wrap) return;
  if (!_notifyDrafts.length) { wrap.innerHTML = '<div class="empty">还没有 Webhook，点击下方「添加 Webhook」。</div>'; return; }
  wrap.innerHTML = _notifyDrafts.map(function (w, i) {
    var evs = _notifyEvents.map(function (e) {
      return '<label class="inline-check"><input type="checkbox" id="nw-ev-' + i + '-' + e.id + '"' + ((w.events || []).indexOf(e.id) >= 0 ? ' checked' : '') + '> ' + esc(e.label) + '</label>';
    }).join('');
    var types = _notifyTypes.map(function (t) {
      return '<option value="' + esc(t.id) + '"' + (w.type === t.id ? ' selected' : '') + '>' + esc(t.label) + '</option>';
    }).join('');
    return '<div class="notify-row" style="border:1px solid var(--border);border-radius:8px;padding:10px;margin-bottom:10px">' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
        '<input id="nw-name-' + i + '" placeholder="名称" value="' + esc(w.name || '') + '" style="flex:1;min-width:120px" aria-label="Webhook 名称">' +
        '<select id="nw-type-' + i + '" aria-label="通知类型">' + types + '</select>' +
        '<label class="inline-check"><input type="checkbox" id="nw-en-' + i + '"' + (w.enabled !== false ? ' checked' : '') + '> 启用</label>' +
        '<button class="btn btn-ghost btn-sm" onclick="testNotifyDraft(' + i + ')">测试</button>' +
        '<button class="btn btn-danger btn-sm" onclick="removeNotifyDraft(' + i + ')">删除</button>' +
      '</div>' +
      '<div style="margin-top:8px"><input id="nw-url-' + i + '" type="url" placeholder="' + (w.urlMasked ? ('已配置 ' + esc(w.urlMasked) + '（留空保持不变）') : 'https://…') + '" style="width:100%" aria-label="Webhook 地址"></div>' +
      '<div style="margin-top:8px"><input id="nw-secret-' + i + '" type="password" autocomplete="off" placeholder="' + (w.hasSecret ? '加签密钥已配置（留空保持不变）' : '钉钉/飞书加签密钥（选填）') + '" style="width:100%" aria-label="加签密钥"></div>' +
      '<div style="margin-top:8px;display:flex;gap:10px;flex-wrap:wrap">' + evs + '</div>' +
    '</div>';
  }).join('');
}
function renderNotifyDeliveries(list) {
  var wrap = $('notifyDeliveries');
  if (!wrap) return;
  if (!list || !list.length) { wrap.innerHTML = '暂无投递记录。'; return; }
  wrap.innerHTML = list.slice(0, 10).map(function (d) {
    return '<div style="padding:2px 0">' + esc(new Date(d.at).toLocaleString()) + ' · ' + esc(d.webhookName || d.webhookId) + ' · ' + esc(d.event || '') + ' · ' +
      (d.ok ? '<b style="color:var(--green)">成功</b>' : '<b style="color:var(--red)">失败</b> ' + esc(d.error || '')) + '</div>';
  }).join('');
}
function collectNotifyDrafts() {
  _notifyDrafts.forEach(function (w, i) {
    var name = $('nw-name-' + i); if (name) w.name = name.value.trim();
    var typ = $('nw-type-' + i); if (typ) w.type = typ.value;
    var en = $('nw-en-' + i); if (en) w.enabled = en.checked;
    var url = $('nw-url-' + i); if (url) w.urlInput = url.value.trim();
    var sec = $('nw-secret-' + i); if (sec) w.secretInput = sec.value.trim();
    w.events = _notifyEvents.filter(function (e) { var c = $('nw-ev-' + i + '-' + e.id); return c && c.checked; }).map(function (e) { return e.id; });
  });
}
function addNotifyForm() {
  collectNotifyDrafts();
  _notifyDrafts.push({ id: '', name: '', type: 'generic', urlMasked: '', urlInput: '', hasSecret: false, secretInput: '', events: _notifyEvents.map(function (e) { return e.id; }), enabled: true });
  renderNotifyList();
}
function collectEmailDraft() {
  return {
    enabled: $('emEnabled').checked,
    host: $('emHost').value.trim(),
    port: parseInt($('emPort').value, 10) || 0,
    secure: $('emSecure').checked,
    user: $('emUser').value.trim(),
    pass: $('emPass').value,
    from: $('emFrom').value.trim(),
    to: $('emTo').value.trim(),
    events: _notifyEvents.filter(function (e) { var c = $('em-ev-' + e.id); return c && c.checked; }).map(function (e) { return e.id; }),
  };
}
function removeNotifyDraft(i) {
  collectNotifyDrafts();
  _notifyDrafts.splice(i, 1);
  renderNotifyList();
}
async function submitNotify() {
  collectNotifyDrafts();
  var btn = $('btnNotifySave');
  btn.disabled = true;
  try {
    var data = await api('/settings/notifications', 'POST', {
      webhooks: _notifyDrafts.map(function (w) {
        return { id: w.id || undefined, name: w.name, type: w.type, url: w.urlInput || '', secret: w.secretInput || '', events: w.events, enabled: w.enabled };
      }),
      email: collectEmailDraft(),
    });
    _notifyDrafts = (data.webhooks || []).map(function (w) {
      return { id: w.id, name: w.name, type: w.type, urlMasked: w.urlMasked, urlInput: '', hasSecret: !!w.hasSecret, secretInput: '', events: w.events, enabled: w.enabled };
    });
    renderNotifyList();
    if (data.email) {
      _emailCfg = data.email;
      $('emPass').value = '';
      $('emPass').placeholder = _emailCfg.hasPassword ? '密码已配置（留空保持不变）' : '留空表示不认证';
    }
    toast('通知设置已保存');
    try { var d2 = await api('/settings/notifications'); renderNotifyDeliveries(d2.deliveries || []); } catch (e) {}
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
  finally { btn.disabled = false; }
}
async function testEmailNotify() {
  try {
    var saved = await api('/settings/notifications', 'POST', { email: collectEmailDraft() });
    _emailCfg = saved.email || _emailCfg;
    $('emPass').value = '';
    $('emPass').placeholder = (_emailCfg && _emailCfg.hasPassword) ? '密码已配置（留空保持不变）' : '留空表示不认证';
    await api('/settings/notifications/test', 'POST', { channel: 'email' });
    toast('测试邮件已发送');
  } catch (e) { toast('测试邮件发送失败：' + e.message, 'err'); }
  try { var d2 = await api('/settings/notifications'); renderNotifyDeliveries(d2.deliveries || []); } catch (e) {}
}
async function testNotifyDraft(i) {
  collectNotifyDrafts();
  var w = _notifyDrafts[i];
  if (!w || !w.id) { toast('请先保存 Webhook，再发送测试通知'); return; }
  try {
    await api('/settings/notifications/test', 'POST', { id: w.id });
    toast('测试通知已发送');
  } catch (e) { toast('测试通知发送失败：' + e.message, 'err'); }
  try { var d2 = await api('/settings/notifications'); renderNotifyDeliveries(d2.deliveries || []); } catch (e) {}
}

