'use strict';
/*
 * Asura Streaming – client (website, Windows app and phone apps all run this file)
 *   Login → friends list (online status) → open studio / invite friend → stream to YouTube.
 *   Host:  composites both players' games, cameras and mics, enhances the picture, mixes audio, goes live.
 *   Guest: player 2 (game + camera + mic) or a phone used as a selfie camera.
 */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const NATIVE = window.studioNative || null; // Windows app bridge (desktop/preload.js)
const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
// Android app: the game screen is recorded by native code (GameCapture plugin) and sent through the server
const PHONE_SCREEN = (() => {
  const c = window.Capacitor;
  try { return !!(c && c.isNativePlatform && c.isNativePlatform() && c.getPlatform() === 'android' && c.Plugins && c.Plugins.GameCapture); } catch { return false; }
})();
const CAN_SHARE_SCREEN = NATIVE || PHONE_SCREEN ? true : !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) && !IS_MOBILE;
if (NATIVE) document.body.classList.add('is-desktop');
if (PHONE_SCREEN) document.body.classList.add('phone-screen');
if (!CAN_SHARE_SCREEN) document.body.classList.add('no-screen');
if (!window.isSecureContext || !navigator.mediaDevices) $('#secureWarn').hidden = false;

const QUALITY = {
  '720p30': { w: 1280, h: 720, fps: 30, vb: 4000 },
  '720p60': { w: 1280, h: 720, fps: 60, vb: 6000 },
  '1080p30': { w: 1920, h: 1080, fps: 30, vb: 6000 },
  '1080p60': { w: 1920, h: 1080, fps: 60, vb: 9000 },
};
const PRESETS = {
  auto: { sharp: 0.45, bright: 0, contrast: 1.06, sat: 1.1, vib: 0.3, warmth: 0, shadows: 0.15, auto: true },
  vivid: { sharp: 0.6, bright: 0.02, contrast: 1.14, sat: 1.32, vib: 0.45, warmth: 0.05, shadows: 0.1, auto: false },
  night: { sharp: 0.3, bright: 0.1, contrast: 1.04, sat: 1.12, vib: 0.25, warmth: 0.05, shadows: 0.6, auto: false },
  cinema: { sharp: 0.35, bright: -0.02, contrast: 1.2, sat: 0.92, vib: 0.1, warmth: 0.3, shadows: 0.05, auto: false },
};
const SLOT_LABEL = { friend: 'Friend', 'phone-me': 'My phone camera', 'phone-friend': 'Phone camera' };
const MAX_SCREENS = 4; // game screens on air at once (any of the up to 10 people)
const COLORS = ['#ff3d57', '#408cff', '#2fc98a', '#ffb020', '#a66bff', '#ff6bd0', '#21c7d9', '#ff7a33', '#9ccc3a', '#e0e0e0'];

/* ------------------------------------------------------------------ settings */
const DEFAULTS = {
  layout: 'auto', fit: 'cover', camShape: 'circle', camSize: 0.26, smooth: 0.25,
  names: true, title: '', mirror: true, quality: '720p30',
  preset: 'auto', fx: { ...PRESETS.auto },
  vol: {},
  monitorFriend: false, rtmp: 'rtmp://a.rtmp.youtube.com/live2', rtmpCustom: '',
  vertical: false, ticker: '', clock: false, countdown: true, mode: 'live',
  logoPos: 'tr', brbText: '',
  platform: '', free: {}, freeZ: [],
};
const s = loadSettings();
function loadSettings() {
  let v = {};
  try { v = JSON.parse(localStorage.getItem('asura.settings') || '{}') || {}; } catch {}
  const out = { ...DEFAULTS, ...v, fx: { ...DEFAULTS.fx, ...(v.fx || {}) }, vol: { ...(v.vol || {}) } };
  if (!QUALITY[out.quality]) out.quality = DEFAULTS.quality;
  // layouts from the 2-player version
  out.layout = { side: 'auto', stack: 'stack', meBig: 'spotlight', frBig: 'spotlight', me: 'auto', fr: 'auto' }[out.layout] || (['auto', 'stack', 'spotlight'].includes(out.layout) ? out.layout : 'auto');
  return out;
}
function saveSettings() {
  clearTimeout(saveSettings.t);
  saveSettings.t = setTimeout(() => localStorage.setItem('asura.settings', JSON.stringify(s)), 300);
}

/* ------------------------------------------------------------------ helpers */
function toast(msg, ms = 4500) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), ms);
}
function wsUrl(p) { return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + p; }
function fmtTime(ms) {
  const t = Math.floor(ms / 1000), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
}
function stopStream(st) { if (st) st.getTracks().forEach((t) => t.stop()); }

const mediaBox = $('#mediaBox');
function mediaEl(tag) {
  const el = document.createElement(tag);
  el.autoplay = true; el.playsInline = true; el.muted = true;
  mediaBox.appendChild(el);
  return el;
}
function attach(el, tracks) {
  const list = tracks.filter(Boolean);
  el.srcObject = list.length ? new MediaStream(list) : null;
  if (list.length) el.play().catch(() => {});
}
function ready(el) { return !!(el && el.srcObject && el.readyState >= 2 && el.videoWidth > 0); }

/* ------------------------------------------------------------------ app state */
let token = localStorage.getItem('asura.token') || '';
let me = null;
let friends = [];
let cfg = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
let ROLE = null;          // null (home) | 'host' | 'guest'
let SLOT = 'friend';      // guest spot: friend | phone-me | phone-friend
let IS_PHONE_CAM = false;
let party = null, hostConn = null, pendingInviteTo = null;

function setView(v) {
  const b = document.body.classList;
  b.remove('view-loading', 'view-auth', 'view-home', 'view-studio');
  b.add('view-' + v);
  window.scrollTo(0, 0);
}

/* ------------------------------------------------------------------ server api */
async function api(path, body) {
  let r;
  try {
    r = await fetch('/api' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("Can't reach the server. Check your internet connection.");
  }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && token && path !== '/login' && path !== '/signup') logout(true);
  if (!r.ok) throw Object.assign(new Error(j.error || 'Something went wrong.'), { field: j.field });
  return j;
}
async function loadConfig() {
  try { cfg = { ...cfg, ...(await api('/config')) }; } catch {}
}

/* ------------------------------------------------------------------ login */
let authMode = 'login';
function bindAuth() {
  const boxes = { username: $('#authUser'), password: $('#authPass') };
  const clearWrong = () => Object.values(boxes).forEach((el) => el.classList.remove('wrong'));
  Object.values(boxes).forEach((el) => el.addEventListener('input', () => el.classList.remove('wrong')));
  const setMode = (mode) => {
    clearWrong();
    authMode = mode;
    $('#tabLogin').classList.toggle('on', mode === 'login');
    $('#tabSignup').classList.toggle('on', mode === 'signup');
    $('#authSubmit').textContent = mode === 'login' ? 'Log in' : 'Create account';
    $('#authPass').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
    $('#authError').hidden = true;
  };
  $('#tabLogin').onclick = () => setMode('login');
  $('#tabSignup').onclick = () => setMode('signup');
  $('#authForm').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('#authSubmit');
    btn.disabled = true;
    $('#authError').hidden = true;
    clearWrong();
    try {
      const r = await api('/' + authMode, { username: $('#authUser').value.trim(), password: $('#authPass').value });
      token = r.token;
      localStorage.setItem('asura.token', token);
      $('#authPass').value = '';
      await afterLogin(r.user);
      showRecoveryCode(r.recoveryCode);
    } catch (err) {
      $('#authError').textContent = err.message;
      $('#authError').hidden = false;
      const box = boxes[err.field];
      if (box) { box.classList.add('wrong'); box.focus(); box.select(); }
    } finally {
      btn.disabled = false;
    }
  };
}
function showRecoveryCode(code) {
  if (!code) return;
  $('#codeUser').textContent = me ? me.username : '';
  $('#codeText').textContent = code;
  $('#codeModal').hidden = false;
}
function clearRecovery() {
  $('#recoverForm').reset();
  $('#newCodeForm').reset();
  $('#recoverForm').hidden = true;
  $('#recMsg').hidden = true;
  $('#recMsg').textContent = '';
}
function bindRecovery() {
  $('#forgotBtn').onclick = () => {
    $('#recoverForm').hidden = !$('#recoverForm').hidden;
    $('#recMsg').hidden = true;
  };
  const say = (text, bad) => {
    const el = $('#recMsg');
    el.textContent = text;
    el.className = bad ? 'error' : 'hint';
    el.hidden = false;
  };
  $('#recoverForm').onsubmit = async (e) => {
    e.preventDefault();
    $('#recSubmit').disabled = true;
    try {
      const r = await api('/recover', { code: $('#recCode').value, password: $('#recPass').value });
      $('#authUser').value = r.username;
      if (!r.token) return say(`Your username is “${r.username}”. To change the password too, type a new one and press the button again.`);
      token = r.token;
      localStorage.setItem('asura.token', token);
      await afterLogin(r.user);
      showRecoveryCode(r.recoveryCode);
      toast('Password changed. Your old recovery code no longer works – save the new one.', 8000);
    } catch (err) {
      say(err.message, true);
    } finally {
      $('#recSubmit').disabled = false;
    }
  };
  $('#newCodeForm').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await api('/recovery-code', { password: $('#newCodePass').value });
      $('#newCodePass').value = '';
      showRecoveryCode(r.recoveryCode);
    } catch (err) {
      toast(err.message);
    }
  };
  $('#codeCopy').onclick = async () => {
    try { await navigator.clipboard.writeText($('#codeText').textContent); toast('Copied.'); }
    catch { toast('Could not copy – take a screenshot instead.'); }
  };
  $('#codeDone').onclick = () => { $('#codeModal').hidden = true; $('#codeText').textContent = ''; };
}

/* ------------------------------------------------------------------ app updates
   The installed Windows / Android app shows a notice when a newer release is on GitHub.
   To release: raise the version in mobile/android/app/build.gradle and desktop/package.json, build both,
   and publish a GitHub release tagged v<version> with the .apk and .exe attached. */
const RELEASES_API = 'https://api.github.com/repos/asura-akuma/Asura-Streaming-app/releases/latest';
const FIRST_VERSIONED = '1.4.0'; // releases before this one don't say which version they are
function newerVersion(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}
async function installedVersion() {
  if (NATIVE) return (await NATIVE.info()).version;
  // Android apps built before this have no version to give: they count as 1.0
  if (PHONE_SCREEN) return (await window.Capacitor.Plugins.GameCapture.isSupported()).version || '1.0';
  return null; // a browser always has the newest page
}
let updateLink = '', updateSkipped = '';
async function checkForUpdate() {
  try {
    const mine = await installedVersion();
    if (!mine) return;
    const r = await fetch(RELEASES_API, { headers: { accept: 'application/vnd.github+json' } });
    if (!r.ok) return;
    const release = await r.json();
    const latest = String(release.tag_name || '').replace(/^v/, '');
    const file = (release.assets || []).find((f) => f.name.toLowerCase().endsWith(NATIVE ? '.exe' : '.apk'));
    if (!file || latest === updateSkipped || !newerVersion(latest, mine) || newerVersion(FIRST_VERSIONED, latest)) return;
    updateLink = file.browser_download_url;
    $('#updateText').textContent = `New update available: version ${latest}`;
    $('#updateBanner').hidden = false;
    $('#updateGet').onclick = () => {
      openExternal(updateLink);
      toast(NATIVE ? 'Downloading in your browser. Run the file when it finishes.' : 'Downloading. Open the file when it finishes and press Install.', 9000);
    };
    $('#updateLater').onclick = () => { updateSkipped = latest; $('#updateBanner').hidden = true; };
  } catch (e) {
    console.warn('Could not check for updates', e);
  }
}

async function afterLogin(user) {
  clearRecovery();
  me = user;
  $('#meName').textContent = user.username;
  $('#homeName').textContent = $('#meName2').textContent = user.username;
  $('#homeAvatar').textContent = $('#meAvatar').textContent = user.username.slice(0, 1).toUpperCase();
  showHomeTab('home');
  setView('home');
  connectNet();
  await Promise.all([loadFriends(), loadConfig()]);
}
async function logout(expired) {
  if (ROLE) leaveStudio(true);
  if (!expired) { try { await api('/logout', {}); } catch {} }
  if (localStorage.getItem('asura.token') === token) localStorage.removeItem('asura.token');
  token = '';
  me = null;
  friends = [];
  const ws = net;
  net = null;
  if (ws) ws.close();
  hideInvite();
  clearRecovery();
  $('#authPass').value = '';
  $('#codeModal').hidden = true;
  $('#codeText').textContent = '';
  setView('auth');
  if (expired) toast('Please log in again.');
}

/* ------------------------------------------------------------------ live connection (presence, invites, signaling) */
let net = null, netRetry = 0;
function connectNet() {
  if (!token) return;
  const ws = new WebSocket(wsUrl('/ws'));
  net = ws;
  ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token, device: NATIVE ? 'windows' : IS_MOBILE ? 'phone' : 'web' }));
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    onNet(m);
  };
  ws.onclose = () => {
    if (net !== ws) return; // replaced or logged out
    net = null;
    $('#offlineBanner').hidden = false;
    if (party) {
      if (ROLE === 'guest') { toast('Lost connection to the server.'); leaveStudio(true); }
      else { party = null; for (const id of [...peers.keys()]) dropPeer(id); toast('Lost connection – your guests were disconnected. Re-invite them when it reconnects.', 8000); }
    }
    setTimeout(connectNet, Math.min(10000, 1000 * 2 ** netRetry++));
  };
}
function nsend(m) { if (net && net.readyState === 1) net.send(JSON.stringify(m)); }
function sendSignal(to, data) { nsend({ type: 'signal', party, to, data }); }

function onNet(m) {
  switch (m.type) {
    case 'hello':
      netRetry = 0;
      $('#offlineBanner').hidden = true;
      loadFriends();
      if (ROLE === 'host' && !party) nsend({ type: 'start-party' });
      break;
    case 'auth-failed':
      logout(true);
      break;
    case 'presence': {
      const f = friends.find((x) => x.id === m.id);
      if (f) { f.online = m.online; renderFriends(); } else loadFriends();
      break;
    }
    case 'friends-changed':
      loadFriends();
      break;
    case 'youtube-changed':
      if (ROLE) loadYouTube();
      break;
    case 'phone-feed':
      if (m.party !== party || ROLE !== 'host') break;
      if (m.ready) openPhoneGame(m.user);
      else closePhoneGame(m.user.id);
      if (me && m.user.id !== me.id) { // a friend's phone game can also go into "Stream my phone game"
        friendFeedReady = !!m.ready;
        friendFeedName = m.user.username;
        renderFriendFeed();
      }
      if (m.ready && me && m.user.id !== me.id) toast(`${m.user.username}'s phone game is connected`);
      break;
    case 'co-stream':
      if (m.party !== party) break;
      if (m.self) {
        $('#coStream').checked = m.on;
        $('#coStatus').textContent = m.on ? `✓ The stream will also go live on your channel “${m.channelTitle}” when the host starts.` : 'Your viewers can watch the same stream on your own channel.';
      } else if (ROLE === 'host') {
        if (m.on) coStreamers.set(m.user.id, m.user.username); else coStreamers.delete(m.user.id);
        renderCoTargets();
        toast(m.on ? `${m.user.username} will also go live on their channel “${m.channelTitle}”` : `${m.user.username} turned off streaming on their channel`);
      }
      break;
    case 'notice':
      toast(m.message);
      break;
    case 'party-started':
      if (ROLE !== 'host') { nsend({ type: 'leave', party: m.party }); break; }
      party = m.party;
      renderPeers();
      if (pendingInviteTo) { nsend({ type: 'invite', party, to: pendingInviteTo }); pendingInviteTo = null; }
      break;
    case 'invited':
      showInvite(m);
      break;
    case 'invite-cancelled':
      if (shownInvite && shownInvite.party === m.party) hideInvite();
      break;
    case 'joined':
      party = m.party;
      hostConn = m.hostConn;
      SLOT = m.slot;
      enterStudio('guest', m);
      guestCall().catch((e) => setConn('Connection error: ' + e.message, 'bad'));
      break;
    case 'member-joined':
      if (m.party !== party || ROLE !== 'host') break;
      newHostPeer(m.conn, m.slot, m.user.username, m.user.id);
      renderPeers();
      toast(`${m.user.username} joined (${SLOT_LABEL[m.slot]})`);
      break;
    case 'member-left': {
      if (m.party !== party) break;
      const p = peers.get(m.conn);
      if (p) toast(`${p.name} left`);
      dropPeer(m.conn);
      break;
    }
    case 'signal':
      if (m.party !== party) break;
      if (ROLE === 'host') hostSignal(m.from, m.data);
      else if (ROLE === 'guest') guestSignal(m.data);
      break;
    case 'party-ended':
      if (m.party === party && ROLE === 'guest') { toast('The host closed the studio.'); leaveStudio(true); }
      break;
    case 'kicked':
      if (m.party === party) { toast('The host removed you from the studio.'); leaveStudio(true); }
      break;
  }
}

/* ------------------------------------------------------------------ friends (home) */
async function loadFriends() {
  try { friends = (await api('/friends')).friends; } catch { return; }
  renderFriends();
}
function renderFriends() {
  const asks = friends.filter((f) => f.status === 'incoming').length;
  $('#friendBadge').hidden = !asks;
  $('#friendBadge').textContent = asks;
  const ul = $('#friendList');
  ul.innerHTML = '';
  if (!friends.length) {
    ul.innerHTML = '<li class="empty-row">No friends yet – ask your friend for their username and add them above.</li>';
  }
  const groups = [['incoming', 'Friend requests'], ['friend', 'Friends'], ['outgoing', 'Sent requests']];
  for (const [status, title] of groups) {
    const list = friends.filter((f) => f.status === status).sort((a, b) => b.online - a.online);
    if (!list.length) continue;
    const head = document.createElement('li');
    head.className = 'section-label';
    head.textContent = title;
    ul.appendChild(head);
    for (const f of list) {
      const li = document.createElement('li');
      li.innerHTML = '<div class="avatar"><span class="letter"></span><span class="dot"></span></div><div class="who"><b></b><small></small></div>';
      li.querySelector('.letter').textContent = f.username[0].toUpperCase();
      li.querySelector('.dot').className = 'dot ' + (f.online ? 'ok' : 'off');
      li.querySelector('b').textContent = f.username;
      const small = li.querySelector('small');
      const btn = (label, cls, fn, disabled) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.className = cls;
        b.disabled = !!disabled;
        b.onclick = fn;
        li.appendChild(b);
      };
      if (status === 'friend') {
        small.textContent = f.online ? 'Online' : 'Offline';
        btn('Invite', 'primary sm', () => inviteFriend(f.id), !f.online);
        btn('✕', 'ghost sm', async () => {
          if (!confirm(`Remove ${f.username} from your friends?`)) return;
          await api('/friends/remove', { id: f.id }).catch((e) => toast(e.message));
          loadFriends();
        });
      } else if (status === 'incoming') {
        small.textContent = 'Wants to be your friend';
        btn('Accept', 'primary sm', async () => {
          await api('/friends/accept', { id: f.id }).catch((e) => toast(e.message));
          loadFriends();
        });
        btn('Decline', 'ghost sm', async () => { await api('/friends/remove', { id: f.id }).catch(() => {}); loadFriends(); });
      } else {
        small.textContent = 'Waiting for them to accept';
        btn('Cancel', 'ghost sm', async () => { await api('/friends/remove', { id: f.id }).catch(() => {}); loadFriends(); });
      }
      ul.appendChild(li);
    }
  }
  renderInviteSelect();
}
function renderInviteSelect() {
  const sel = $('#inviteSelect');
  const keep = sel.value;
  const inStudio = new Set([...people.values()].map((p) => p.userId));
  const on = friends.filter((f) => f.status === 'friend' && f.online && !(ROLE === 'host' && inStudio.has(f.id)));
  sel.innerHTML = '';
  if (!on.length) sel.add(new Option(friends.some((f) => f.online) && ROLE === 'host' ? 'All online friends are in' : 'No friends online', ''));
  on.forEach((f) => sel.add(new Option(f.username, f.id)));
  if (on.some((f) => String(f.id) === keep)) sel.value = keep;
  $('#inviteBtn').disabled = !on.length;
}
function bindHome() {
  $('#addFriendForm').onsubmit = async (e) => {
    e.preventDefault();
    const name = $('#addFriendName').value.trim();
    if (!name) return;
    try {
      const r = await api('/friends/request', { username: name });
      toast(r.accepted ? `You and ${name} are now friends!` : `Friend request sent to ${name}.`);
      $('#addFriendName').value = '';
      loadFriends();
    } catch (err) {
      toast(err.message);
    }
  };
  $('#openStudioBtn').onclick = () => { startHosting(); setMode('live'); };
  $('#openRecordBtn').onclick = () => { startHosting(); setMode('record'); };
  $('#openShortsBtn').onclick = () => { startHosting(); if (!s.vertical) setShape(true); };
  $('#openGameBtn').onclick = () => {
    startHosting();
    if (document.body.classList.contains('has-gc')) setMode('game');
    else { setMode('live'); openSheet('sources'); toast('Press “Share game screen”, then pick your game.'); }
  };
  $('#openFriendsBtn').onclick = () => showHomeTab('friends');
  for (const b of $$('[data-home-go]')) b.onclick = () => showHomeTab(b.dataset.homeGo);
  $('#logoutBtn').onclick = () => logout(false);
}
function showHomeTab(name) {
  for (const b of $$('[data-home-go]')) b.classList.toggle('on', b.dataset.homeGo === name);
  for (const p of $$('.home-pane')) p.classList.toggle('on', p.dataset.home === name);
  window.scrollTo(0, 0);
}
function startHosting() {
  if (ROLE === 'guest') leaveStudio();
  if (ROLE !== 'host') {
    enterStudio('host');
    nsend({ type: 'start-party' });
  }
}
function inviteFriend(id) {
  if (ROLE === 'host' && party) { nsend({ type: 'invite', party, to: id }); return; }
  pendingInviteTo = id;
  startHosting();
}

/* ------------------------------------------------------------------ invite popup */
let shownInvite = null, ringTimer = null, ringCtx = null, inviteTimeout = null;
function showInvite(m) {
  shownInvite = m;
  const friendInvite = m.slot === 'friend';
  $('#inviteText').textContent = friendInvite ? `${m.from.username} invited you to stream` : 'Use this device as a camera?';
  $('#inviteSub').textContent = friendInvite
    ? 'You join their studio with your game screen, camera and mic.'
    : 'Your studio on another device wants this camera in the stream.';
  $('#inviteAccept').textContent = friendInvite ? 'Join' : '📷 Use as camera';
  $('#inviteModal').hidden = false;
  startRing();
  clearTimeout(inviteTimeout);
  inviteTimeout = setTimeout(() => { if (shownInvite === m) declineInvite(); }, 60000);
}
function hideInvite() {
  shownInvite = null;
  $('#inviteModal').hidden = true;
  clearInterval(ringTimer);
  clearTimeout(inviteTimeout);
}
function startRing() {
  clearInterval(ringTimer);
  const beep = () => {
    try {
      ringCtx = ringCtx || new (window.AudioContext || window.webkitAudioContext)();
      ringCtx.resume();
      for (const [f, t] of [[880, 0], [1175, 0.18]]) {
        const o = ringCtx.createOscillator(), g = ringCtx.createGain();
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, ringCtx.currentTime + t);
        g.gain.exponentialRampToValueAtTime(0.15, ringCtx.currentTime + t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ringCtx.currentTime + t + 0.16);
        o.connect(g).connect(ringCtx.destination);
        o.start(ringCtx.currentTime + t);
        o.stop(ringCtx.currentTime + t + 0.18);
      }
      if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
    } catch {}
  };
  beep();
  ringTimer = setInterval(beep, 1800);
}
function acceptInvite() {
  const m = shownInvite;
  if (!m) return;
  hideInvite();
  if (ROLE) leaveStudio();
  nsend({ type: 'accept', party: m.party, slot: m.slot });
}
function declineInvite() {
  const m = shownInvite;
  if (!m) return;
  hideInvite();
  nsend({ type: 'decline', party: m.party, slot: m.slot });
}

/* ------------------------------------------------------------------ studio enter / leave */
function enterStudio(role, j) {
  ROLE = role;
  IS_PHONE_CAM = role === 'guest' && SLOT !== 'friend';
  const b = document.body.classList;
  b.toggle('is-host', role === 'host');
  b.toggle('is-guest', role === 'guest');
  b.toggle('is-phonecam', IS_PHONE_CAM);
  setView('studio');
  showTab('people');
  closeSheet();
  loadYouTube();
  if (role === 'host') {
    initHostOnce();
    const mine = people.get('me');
    if (mine && me) { mine.name = me.username; mine.userId = me.id; mine.air = { screen: true, face: true, voice: true, game: true }; }
    renderFriendFeed();
    renderMixer();
    $('#roleBadge').textContent = 'Host';
    renderPeers();
    renderInviteSelect();
    startTicker();
  } else {
    const host = j.host.username;
    $('#roleBadge').textContent = IS_PHONE_CAM ? SLOT_LABEL[SLOT] : `Guest · ${host}'s studio`;
    $('#guestAir').hidden = true;
    $('#guestTitle').textContent = IS_PHONE_CAM ? '📱 Phone camera' : `In ${host}'s studio`;
    $('#guestHint').textContent = IS_PHONE_CAM
      ? (PHONE_SCREEN ? 'Your camera goes to your studio. Want to play on this phone? Tap 🎮 Screen, then open your game – it shows in your studio.' : 'Prop the phone up facing you and keep the app open. Use ⟲ Flip to switch cameras.')
      : 'Share your game screen, camera and mic below. The big picture shows the live stream preview.';
    $('#guestEmpty').textContent = IS_PHONE_CAM ? 'Starting camera…' : 'Share your game screen – the stream preview appears here.';
    setConn('Connecting…');
    updateGuestStage();
    if (IS_PHONE_CAM) startCam();
  }
  keepAwake(true);
  refreshDevices();
}
// Stop phones/laptops from sleeping while in the studio.
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {}
}
document.addEventListener('visibilitychange', () => { if (ROLE && document.visibilityState === 'visible') keepAwake(true); });
function leaveStudio(skipNotify) {
  if (!ROLE) return;
  if (live) stopLive();
  gcStop();
  friendFeedReady = false;
  coStreamers.clear();
  renderCoTargets();
  $('#coStream').checked = false;
  stopRecording();
  brbOn = false;
  $('#railBrb').classList.remove('on');
  if (party && !skipNotify) nsend({ type: 'leave', party });
  for (const id of [...peers.keys()]) dropPeer(id);
  closeGuest();
  stopScreen();
  stopCam();
  stopMic();
  if (ticker) ticker.postMessage(0);
  party = null;
  hostConn = null;
  pendingInviteTo = null;
  ROLE = null;
  if (setupMini.update) setupMini.update();
  keepAwake(false);
  document.body.classList.remove('is-host', 'is-guest', 'is-phonecam');
  setView(me ? 'home' : 'auth');
}
// Phones show one group of studio settings at a time (the tab bar is hidden on bigger screens).
function showTab(name) {
  let title = '';
  for (const c of $$('.panel > .card')) {
    const on = c.dataset.tab === name;
    c.classList.toggle('tab-on', on);
    if (on && !title && getComputedStyle(c).display !== 'none') title = c.dataset.title || '';
  }
  for (const b of $$('[data-go]')) b.classList.toggle('on', b.dataset.go === name && document.body.classList.contains('sheet-open'));
  $('#sheetTitle').textContent = title;
}
/* Phones: the preview fills the screen; a tool opens its settings in a sheet from the bottom
   (from the right when the phone is held sideways). */
function openSheet(name) {
  document.body.classList.add('sheet-open');
  showTab(name);
  $('.panel').scrollTop = 0;
}
function closeSheet() {
  document.body.classList.remove('sheet-open');
  for (const b of $$('[data-go]')) b.classList.remove('on');
}
function syncRail() {
  $('#railCam').classList.toggle('on', !!local.cam);
  $('#railMic').classList.toggle('on', !!local.mic);
  $('#railScreen').classList.toggle('on', !!(local.screen || local.phoneScreen));
  $('#railShape').querySelector('span').textContent = s.vertical ? '9:16' : '16:9';
  $('#railShape').querySelector('.shp').classList.toggle('v', !!s.vertical);
  $('#railShape').classList.toggle('on', !!s.vertical);
}

/* LIVE / RECORD mode and the big round button */
let mode = s.mode === 'record' ? 'record' : 'live';
function setMode(m) {
  const gc = document.body.classList.contains('has-gc');
  mode = m === 'record' ? 'record' : m === 'game' && gc ? 'game' : 'live';
  s.mode = mode;
  saveSettings();
  syncShutter();
}
function syncShutter() {
  const busy = mode === 'live' ? !!(live || goingLive) : mode === 'game' ? gcState !== 'off' : !!recFile;
  const b = $('#shutter');
  b.classList.toggle('rec', mode === 'record');
  b.classList.toggle('busy', busy);
  b.classList.toggle('game', mode === 'game');
  b.setAttribute('aria-label', mode === 'live' ? (busy ? 'End live stream' : 'Go live') : mode === 'game' ? (busy ? 'Stop game stream' : 'Go live with my phone game') : (busy ? 'Stop recording' : 'Start recording'));
  for (const x of $$('#modeSwitch button')) x.classList.toggle('on', x.dataset.mode === mode);
  let label;
  if (mode === 'live') label = live && live.started ? `● LIVE ${$('#liveTime').textContent} · tap to end` : live || goingLive ? 'Connecting… tap to cancel' : 'Go live';
  else if (mode === 'game') label = gcState === 'live' ? '● GAME LIVE · tap to stop' : busy ? 'Starting… tap to stop' : 'Go live with my phone game';
  else label = recFile ? `⏺ ${$('#recTime').textContent} · ${$('#recSize').textContent} · tap to stop` : 'Record';
  $('#shutterLabel').textContent = label;
  $('#dockDest').hidden = mode === 'record';
}
let counting = null;
function countdown() {
  if (!s.countdown) return Promise.resolve(true);
  if (counting) { counting(false); return Promise.resolve(false); } // second tap cancels
  const el = $('#countdown');
  return new Promise((done) => {
    let n = 3, t = null;
    const finish = (ok) => { clearTimeout(t); counting = null; el.hidden = true; done(ok); };
    counting = finish;
    const step = () => {
      if (!n) return finish(true);
      el.hidden = false;
      el.textContent = n;
      el.classList.remove('pop');
      void el.offsetWidth;
      el.classList.add('pop');
      n--;
      t = setTimeout(step, 1000);
    };
    step();
  });
}
async function pressShutter() {
  if (mode === 'live') {
    if (goingLive) return;
    if (live) {
      if (!live.started || confirm('End the live stream?')) stopLive();
      return;
    }
    try { checkDestination(); } catch (e) { openSheet('live'); return toast(e.message); }
    if (await countdown()) goLive();
  } else if (mode === 'game') {
    if (gcState !== 'off') return gcStop();
    try { checkDestination(); } catch (e) { openSheet('live'); return toast(e.message); }
    if (await countdown()) gcStartHost();
  } else {
    if (recFile) return stopRecording();
    if (await countdown()) toggleRecord();
  }
}
function railAction(act) {
  if (act === 'flip') return local.cam ? flipCam() : startCam();
  if (act === 'cam') return local.cam ? stopCam() : startCam();
  if (act === 'mic') return local.mic ? stopMic() : startMic();
  if (act === 'screen') return local.screen || local.phoneScreen ? stopScreen() : startScreen();
  if (act === 'shape') return setShape(!s.vertical);
  if (act === 'help') return openHelp();
  if (act === 'brb') {
    brbOn = !brbOn;
    $('#railBrb').classList.toggle('on', brbOn);
    return toast(brbOn ? '“Be right back” screen is on – viewers see it instead of you. Tap ☕ again to come back.' : 'Welcome back – you are on screen again.', 3500);
  }
}
// the guide opens on top of the studio, so a stream or recording keeps going
function openHelp() {
  const f = $('#helpFrame');
  if (!f.src) f.src = 'help.html';
  $('#helpOverlay').hidden = false;
}
function closeHelp() { $('#helpOverlay').hidden = true; }
window.addEventListener('message', (e) => { if (e.origin === location.origin && e.data === 'asura-help-close') closeHelp(); });
function bindStudioUI() {
  $('#helpTopBtn').onclick = openHelp;
  for (const b of $$('[data-go]')) b.onclick = () => (b.classList.contains('on') ? closeSheet() : openSheet(b.dataset.go));
  for (const b of $$('[data-act]')) b.onclick = () => railAction(b.dataset.act);
  $('#sheetClose').onclick = closeSheet;
  $('.screen').addEventListener('click', () => { if (document.body.classList.contains('sheet-open')) closeSheet(); });
  for (const b of $$('#modeSwitch button')) b.onclick = () => setMode(b.dataset.mode);
  $('#shutter').onclick = pressShutter;
  syncShutter();
  $('#leaveBtn').onclick = () => {
    if (live && !confirm('You are live. End the stream and leave the studio?')) return;
    leaveStudio();
  };
  $('#inviteBtn').onclick = () => {
    const id = Number($('#inviteSelect').value);
    if (id) inviteFriend(id);
  };
  $('#phoneCamBtn').onclick = () => party && nsend({ type: 'invite-device', party });
  $('#guestPhoneCamBtn').onclick = () => party && nsend({ type: 'invite-device', party });
  $('#inviteAccept').onclick = acceptInvite;
  $('#inviteDecline').onclick = declineInvite;
  window.addEventListener('beforeunload', (e) => { if (live || recFile) { e.preventDefault(); e.returnValue = ''; } });
}

/* ------------------------------------------------------------------ local capture */
const local = { screen: null, cam: null, mic: null, facing: 'user' };
const localScreenEl = mediaEl('video');
const localCamEl = mediaEl('video');

function pickNativeSource() {
  return new Promise((resolve) => {
    NATIVE.screenSources().then((list) => {
      const box = $('#pickerList');
      box.innerHTML = '';
      for (const src of list) {
        const b = document.createElement('button');
        const img = new Image();
        img.src = src.thumbnail;
        const label = document.createElement('span');
        label.textContent = src.name;
        b.append(img, label);
        b.onclick = () => { $('#pickerModal').hidden = true; resolve(src.id); };
        box.appendChild(b);
      }
      $('#pickerCancel').onclick = () => { $('#pickerModal').hidden = true; resolve(null); };
      $('#pickerModal').hidden = false;
    }, () => resolve(null));
  });
}

async function startScreen() {
  if (!CAN_SHARE_SCREEN) return toast('Screen sharing works on a computer or in the Android app. This device can send its camera and mic.');
  if (PHONE_SCREEN) return startPhoneScreen();
  try {
    let st;
    if (NATIVE) {
      const id = await pickNativeSource();
      if (!id) return;
      await NATIVE.chooseSource(id, $('#pickerAudio').checked);
      st = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 60, max: 60 } }, audio: true });
    } else {
      st = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 60, max: 60 }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false, restrictOwnAudio: true },
        systemAudio: 'include', selfBrowserSurface: 'exclude', surfaceSwitching: 'include', monitorTypeSurfaces: 'include',
      });
    }
    stopStream(local.screen);
    local.screen = st;
    const v = st.getVideoTracks()[0];
    if ('contentHint' in v) v.contentHint = 'motion';
    v.addEventListener('ended', stopScreen);
    attach(localScreenEl, [v]);
    if (ROLE === 'host') setChannel('me:game', st.getAudioTracks().length ? new MediaStream(st.getAudioTracks()) : null);
    if (!st.getAudioTracks().length) {
      toast(NATIVE ? 'Shared without game sound.' : 'Shared without sound. For game audio choose “Entire screen” and tick “Share system audio”.', 8000);
    }
  } catch (e) {
    if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') toast('Could not share the screen: ' + e.message);
  }
  sourcesChanged();
}
/* Android app: the phone's game screen + game sound go to the server, which passes them to the
   studio host (lib/feedview.js). Camera and mic keep going through the normal connection. */
async function startPhoneScreen() {
  if (!party) return toast('Open a studio or join one first.');
  if (gcState !== 'off') return toast('Your phone screen is already being shared.');
  gcRole = 'studio';
  local.phoneScreen = 'starting';
  sourcesChanged();
  try {
    const r = await GC.start({
      wsUrl: wsUrl('/ingest'),
      start: { type: 'start', token, mode: 'feed', party, mime: 'video/x-flv' },
      height: 720, fps: 30, videoBitrate: 3000,
      gameAudio: true, mic: false, cameraBubble: false,
    });
    gcState = 'connecting';
    if (r && !r.gameAudio) toast('This phone can\'t record game sound (Android 10 or newer is needed). The picture still works.', 8000);
    toast('Now open your game. Come back here to stop sharing.', 6000);
  } catch (e) {
    gcRole = null;
    local.phoneScreen = null;
    sourcesChanged();
    toast(e.message || String(e), 8000);
  }
}
function stopScreen() {
  if (local.phoneScreen) {
    if (GC && gcState !== 'off') GC.stop();
    local.phoneScreen = null;
    sourcesChanged();
    return;
  }
  stopStream(local.screen);
  local.screen = null;
  attach(localScreenEl, []);
  if (ROLE === 'host') setChannel('me:game', null);
  sourcesChanged();
}

async function startCam() {
  stopStream(local.cam); // phones can't open two cameras at once
  local.cam = null;
  const deviceId = $('#camSelect').value;
  const video = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
  if (deviceId) video.deviceId = { exact: deviceId };
  else video.facingMode = { ideal: local.facing };
  try {
    local.cam = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    const settings = local.cam.getVideoTracks()[0].getSettings();
    if (settings.facingMode) local.facing = settings.facingMode === 'environment' ? 'environment' : 'user';
    attach(localCamEl, local.cam.getVideoTracks());
    setupCamExtras(local.cam.getVideoTracks()[0]);
  } catch (e) {
    toast('Could not open the camera: ' + (e.name === 'NotAllowedError' ? 'permission was denied.' : e.message));
  }
  sourcesChanged();
}
// phones: zoom and flashlight when the camera supports them
function setupCamExtras(track) {
  const caps = (track.getCapabilities && track.getCapabilities()) || {};
  const z = caps.zoom;
  $('#zoomRow').hidden = !(z && z.max > z.min);
  if (z && z.max > z.min) {
    const el = $('#camZoom');
    el.min = z.min; el.max = Math.min(z.max, 10); el.step = z.step || 0.1; el.value = z.min;
    el.oninput = () => track.applyConstraints({ advanced: [{ zoom: parseFloat(el.value) }] }).catch(() => {});
  }
  $('#torchRow').hidden = !caps.torch;
  $('#camTorch').checked = false;
  $('#camTorch').onchange = (e) => track.applyConstraints({ advanced: [{ torch: e.target.checked }] }).catch(() => toast('The flashlight could not be turned on.'));
}
function stopCam() {
  $('#zoomRow').hidden = $('#torchRow').hidden = true;
  stopStream(local.cam);
  local.cam = null;
  attach(localCamEl, []);
  sourcesChanged();
}
function flipCam() {
  local.facing = local.facing === 'user' ? 'environment' : 'user';
  $('#camSelect').value = '';
  startCam();
}

async function startMic() {
  stopStream(local.mic);
  local.mic = null;
  const deviceId = $('#micSelect').value;
  const audio = { echoCancellation: true, noiseSuppression: $('#noiseSup').checked, autoGainControl: true };
  if (deviceId) audio.deviceId = { exact: deviceId };
  try {
    local.mic = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    if (ROLE === 'host') setChannel('me:mic', local.mic);
  } catch (e) {
    toast('Could not open the microphone: ' + (e.name === 'NotAllowedError' ? 'permission was denied.' : e.message));
  }
  sourcesChanged();
}
function stopMic() {
  stopStream(local.mic);
  local.mic = null;
  if (ROLE === 'host') setChannel('me:mic', null);
  sourcesChanged();
}

function setState(id, on, text) {
  const el = $(id);
  el.textContent = on ? text || 'on' : 'off';
  el.classList.toggle('on', on);
}
function sourcesChanged() {
  if (local.phoneScreen) setState('#screenState', true, local.phoneScreen === 'live' ? 'on · phone game' : local.phoneScreen === 'standby' ? 'on · waiting' : 'starting…');
  else setState('#screenState', !!local.screen, local.screen && !local.screen.getAudioTracks().length ? 'on · no sound' : 'on · with sound');
  setState('#camState', !!local.cam, local.facing === 'environment' ? 'on · back' : 'on');
  setState('#micState', !!local.mic);
  syncRail();
  if (ROLE === 'guest') { syncGuestTracks(); updateGuestStage(); }
  if (ROLE === 'host') renderPeople();
  refreshDevices();
}

async function refreshDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  const list = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  const fill = (sel, kind, first, prefix) => {
    const el = $(sel), keep = el.value;
    const devs = list.filter((d) => d.kind === kind && d.deviceId);
    el.innerHTML = '';
    el.add(new Option(first, ''));
    devs.forEach((d, i) => el.add(new Option(d.label || `${prefix} ${i + 1}`, d.deviceId)));
    el.value = devs.some((d) => d.deviceId === keep) ? keep : '';
  };
  fill('#camSelect', 'videoinput', 'Auto (front / selfie)', 'Camera');
  fill('#micSelect', 'audioinput', 'Default microphone', 'Microphone');
}

function bindSourceUI() {
  $('#screenBtn').onclick = startScreen;
  $('#screenStop').onclick = stopScreen;
  $('#camBtn').onclick = startCam;
  $('#camStop').onclick = stopCam;
  $('#flipBtn').onclick = flipCam;
  $('#camSelect').onchange = () => local.cam && startCam();
  $('#micBtn').onclick = startMic;
  $('#micStop').onclick = stopMic;
  $('#micSelect').onchange = () => local.mic && startMic();
  $('#noiseSup').onchange = () => local.mic && startMic();
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', refreshDevices);
}

/* ================================================================== HOST */
/* Up to 10 people: me + 9 friends. Each person has a game screen, a face (camera – their own
   or their phone), a voice (mic) and game sound. The host decides per person what goes live. */
const peers = new Map();   // conn id -> WebRTC peer (friends, and phone cameras)
const people = new Map();  // 'me' | 'u<userId>' -> person
let screenOrder = ['me'];  // order of on-air screens (first = ★ main)

function makePerson(key, userId, name) {
  const air = { screen: true, face: true, voice: true, game: true };
  const p = { key, userId, name, peer: null, phone: null, air, color: COLORS[people.size % COLORS.length], tile: null };
  people.set(key, p);
  if (key !== 'me') {
    if (screensOnAir().length >= MAX_SCREENS) p.air.screen = false;
    if (!screenOrder.includes(key)) screenOrder.push(key);
  }
  ensureChannel(key + ':mic');
  ensureChannel(key + ':game');
  return p;
}
function personOfPeer(peer) {
  for (const p of people.values()) if (p.peer === peer || p.phone === peer) return p;
  return null;
}
function screenOf(p) {
  if (p.key === 'me' && local.screen && ready(localScreenEl)) return localScreenEl;
  if (p.key !== 'me' && p.peer && p.peer.status.screen && ready(p.peer.screenEl)) return p.peer.screenEl;
  const g = phoneGames.get(p.userId);
  return g && g.el.readyState >= 2 && g.el.videoWidth > 0 ? g.el : null;
}
function camOf(p) {
  const remote = (x) => (x && x.status.cam && ready(x.camEl) ? { el: x.camEl, mirror: s.mirror && x.status.facing !== 'environment', peer: x } : null);
  if (p.key === 'me') {
    if (local.cam && ready(localCamEl)) return { el: localCamEl, mirror: s.mirror && local.facing === 'user', peer: null };
    return remote(p.phone);
  }
  return remote(p.phone) || remote(p.peer);
}
function hasScreen(p) { return phoneGames.has(p.userId) || (p.key === 'me' ? !!local.screen : !!(p.peer && p.peer.status.screen)); }
function personByUser(userId) {
  for (const p of people.values()) if (p.userId === userId) return p;
  return null;
}

/* ---------------- phone games (Android app "Share game screen"), played through MediaSource */
const phoneGames = new Map(); // userId -> { el, ms, sb, q, ws, src }
function openPhoneGame(user) {
  closePhoneGame(user.id);
  if (!window.MediaSource) return toast('This browser can\'t play phone games. Use Chrome or Edge.');
  const g = { user, el: document.createElement('video'), ms: new MediaSource(), sb: null, q: [], ws: null, src: null };
  g.el.playsInline = true;
  g.el.autoplay = true;
  g.el.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  document.body.appendChild(g.el);
  g.el.src = URL.createObjectURL(g.ms);
  phoneGames.set(user.id, g);
  // game sound goes only into the mixer (not your speakers)
  try { g.src = ac.createMediaElementSource(g.el); } catch {}
  const p = personByUser(user.id);
  if (p && g.src) setChannelNode(p.key + ':game', g.src);

  const ws = (g.ws = new WebSocket(wsUrl('/feedview')));
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => ws.send(JSON.stringify({ token, party, user: user.id }));
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'codecs') addSourceBuffer(g, m.codecs);
      else if (m.type === 'error') toast(`${user.username}'s phone game: ${m.message}`, 8000);
      return;
    }
    g.q.push(new Uint8Array(e.data));
    pumpPhoneGame(g);
  };
  ws.onclose = () => { if (phoneGames.get(user.id) === g) closePhoneGame(user.id); };
  renderPeople();
}
function addSourceBuffer(g, codecs) {
  const go = () => {
    const type = `video/mp4; codecs="${codecs}"`;
    try {
      g.sb = g.ms.addSourceBuffer(MediaSource.isTypeSupported(type) ? type : 'video/mp4; codecs="avc1.42e01f,mp4a.40.2"');
      g.sb.mode = 'segments';
      g.sb.addEventListener('updateend', () => { keepLive(g); pumpPhoneGame(g); });
      pumpPhoneGame(g);
    } catch (e) { toast('Could not play the phone game: ' + e.message); }
  };
  if (g.ms.readyState === 'open') go(); else g.ms.addEventListener('sourceopen', go, { once: true });
}
function pumpPhoneGame(g) {
  if (!g.sb || g.sb.updating || !g.q.length || g.ms.readyState !== 'open') return;
  const parts = g.q.splice(0);
  let n = 0;
  for (const x of parts) n += x.length;
  const buf = new Uint8Array(n);
  let o = 0;
  for (const x of parts) { buf.set(x, o); o += x.length; }
  try { g.sb.appendBuffer(buf); } catch (e) { if (e.name === 'QuotaExceededError') g.q.unshift(buf); }
}
// stay close to live: jump ahead if more than a second behind, and drop old video
function keepLive(g) {
  const b = g.el.buffered;
  if (!b.length) return;
  const end = b.end(b.length - 1);
  if (g.el.currentTime < b.start(0) || end - g.el.currentTime > 1.2) g.el.currentTime = Math.max(b.start(b.length - 1), end - 0.25);
  if (g.el.paused) g.el.play().catch(() => { g.el.muted = true; g.el.play().catch(() => {}); });
  if (!g.sb.updating && g.el.currentTime - b.start(0) > 30) {
    try { g.sb.remove(b.start(0), g.el.currentTime - 10); } catch {}
  }
}
function closePhoneGame(userId) {
  const g = phoneGames.get(userId);
  if (!g) return;
  phoneGames.delete(userId);
  try { g.ws.onclose = null; g.ws.close(); } catch {}
  try { if (g.src) g.src.disconnect(); } catch {}
  const p = personByUser(userId);
  if (p) {
    const c = ch[p.key + ':game'];
    if (c && c.src === g.src) c.src = null;
  }
  g.el.removeAttribute('src');
  g.el.load();
  g.el.remove();
  renderPeople();
}
function hasCam(p) { return p.key === 'me' ? !!(local.cam || (p.phone && p.phone.status.cam)) : !!((p.phone && p.phone.status.cam) || (p.peer && p.peer.status.cam)); }
function screensOnAir() { return screenOrder.map((k) => people.get(k)).filter((p) => p && p.air.screen); }

/* ---------------- audio: two channels per person (voice + game sound) */
let ac = null, dest = null;
const ch = {};
function initAudio() {
  ac = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  dest = ac.createMediaStreamDestination();
  document.addEventListener('pointerdown', () => { if (ac.state !== 'running') ac.resume(); });
}
function ensureChannel(id) {
  if (ch[id] || !ac) return ch[id];
  const gain = ac.createGain();
  const an = ac.createAnalyser();
  an.fftSize = 1024;
  gain.connect(dest);
  gain.connect(an);
  ch[id] = { gain, an, src: null, buf: new Float32Array(an.fftSize), meterEl: null };
  applyGain(id);
  return ch[id];
}
function removeChannel(id) {
  const c = ch[id];
  if (!c) return;
  try { if (c.src) c.src.disconnect(); c.gain.disconnect(); } catch {}
  delete ch[id];
}
function setChannel(id, stream) {
  const c = ensureChannel(id);
  if (!c) return;
  if (c.src) { try { c.src.disconnect(); } catch {} c.src = null; }
  if (stream && stream.getAudioTracks().length) {
    c.src = ac.createMediaStreamSource(stream);
    c.src.connect(c.gain);
  }
}
function setChannelNode(id, node) {
  const c = ensureChannel(id);
  if (!c) return;
  if (c.src) { try { c.src.disconnect(); } catch {} }
  c.src = node;
  if (node) node.connect(c.gain);
}
function applyGain(id) {
  const c = ch[id];
  if (!c) return;
  const [key, kind] = id.split(':');
  const p = people.get(key);
  const on = p ? (kind === 'mic' ? p.air.voice : p.air.game) : true;
  const vol = s.vol[id] !== undefined ? s.vol[id] : 1;
  c.gain.gain.setTargetAtTime(on ? vol : 0, ac.currentTime, 0.02);
}

/* ---------------- peers */
function peerBySlot(slot) {
  for (const p of peers.values()) if (p.slot === slot) return p;
  return null;
}
function newHostPeer(id, slot, name, userId) {
  const peer = {
    id, slot, name, userId, pc: null, conn: 'new', status: {}, pending: [], sentQuality: '',
    screenEl: mediaEl('video'), camEl: mediaEl('video'), screenAudioEl: mediaEl('audio'), micEl: mediaEl('audio'),
  };
  peers.set(id, peer);
  if (slot === 'friend') {
    const p = people.get('u' + userId) || makePerson('u' + userId, userId, name);
    p.peer = peer;
    p.name = name;
  } else if (slot === 'phone-friend') {
    const p = people.get('u' + userId);
    if (p) p.phone = peer;
  } else if (slot === 'phone-me') {
    people.get('me').phone = peer;
  }
  renderMixer();
  renderInviteSelect();
  return peer;
}
function dropPeer(id) {
  const peer = peers.get(id);
  if (!peer) return;
  try { if (peer.pc) peer.pc.close(); } catch {}
  for (const el of [peer.screenEl, peer.camEl, peer.screenAudioEl, peer.micEl]) { el.srcObject = null; el.remove(); }
  peers.delete(id);
  const p = personOfPeer(peer);
  if (p && p.phone === peer) p.phone = null;
  if (p && p.peer === peer) {
    // the friend left: their phone camera goes too
    if (p.phone) { const ph = p.phone; p.phone = null; dropPeer(ph.id); }
    closePhoneGame(p.userId);
    removeChannel(p.key + ':mic');
    removeChannel(p.key + ':game');
    if (p.tile) p.tile.remove();
    people.delete(p.key);
    screenOrder = screenOrder.filter((k) => k !== p.key);
    renderMixer();
    renderInviteSelect();
  }
  tunePreviews();
  renderPeople();
}

function hostSignal(from, data) {
  const peer = peers.get(from);
  if (!peer || !data) return;
  if (data.type === 'offer') {
    hostAnswer(peer, data.sdp).catch((e) => toast('Connection error: ' + e.message));
  } else if (data.type === 'candidate' && data.candidate) {
    if (peer.pc && peer.pc.remoteDescription) peer.pc.addIceCandidate(data.candidate).catch(() => {});
    else peer.pending.push(data.candidate);
  } else if (data.type === 'status') {
    peer.status = data.status || {};
    renderPeople();
  }
}

/* Guests always offer 5 transceivers in this order:
 *   0 screen video, 1 screen audio, 2 camera video, 3 mic audio  (guest -> host)
 *   4 program video                                               (host -> friend's preview) */
async function hostAnswer(peer, sdp) {
  try { if (peer.pc) peer.pc.close(); } catch {}
  const pc = (peer.pc = new RTCPeerConnection({ iceServers: cfg.iceServers }));
  peer.sentQuality = '';
  pc.onicecandidate = (e) => { if (e.candidate) sendSignal(peer.id, { type: 'candidate', candidate: e.candidate }); };
  pc.onconnectionstatechange = () => {
    peer.conn = pc.connectionState;
    if (peer.conn === 'failed') toast(`Could not connect to ${peer.name}. A TURN relay is needed for your networks (see README).`, 9000);
    if (peer.conn === 'connected') sendQualities();
    renderPeople();
  };
  pc.ontrack = (e) => {
    const i = pc.getTransceivers().indexOf(e.transceiver);
    const st = new MediaStream([e.track]);
    const p = personOfPeer(peer);
    const own = p && p.peer === peer; // a friend's own connection (not a phone camera)
    if (i === 0) attach(peer.screenEl, [e.track]);
    else if (i === 2) attach(peer.camEl, [e.track]);
    else if (i === 1) {
      attach(peer.screenAudioEl, [e.track]); // remote audio must be playing (muted) for Web Audio to receive it
      if (own && !phoneGames.has(p.userId)) setChannel(p.key + ':game', st);
    } else if (i === 3) {
      attach(peer.micEl, [e.track]);
      if (own) { setChannel(p.key + ':mic', st); peer.micEl.muted = !s.monitorFriend; }
    }
    setTimeout(renderPeople, 600);
  };
  await pc.setRemoteDescription(sdp);
  const t = pc.getTransceivers();
  const friend = peer.slot === 'friend';
  t.forEach((x, i) => { x.direction = i === 4 ? (friend ? 'sendonly' : 'inactive') : 'recvonly'; });
  if (t[4] && friend) await t[4].sender.replaceTrack(programTrack());
  await pc.setLocalDescription(await pc.createAnswer());
  sendSignal(peer.id, { type: 'answer', sdp: pc.localDescription });
  for (const c of peer.pending.splice(0)) pc.addIceCandidate(c).catch(() => {});
  tunePreviews();
}

// The live preview sent back to friends: full quality for 1–2 friends, lighter when many are connected.
async function tunePreviews() {
  const friends = [...peers.values()].filter((x) => x.slot === 'friend' && x.pc);
  const many = friends.length > 2;
  for (const x of friends) {
    const t = x.pc.getTransceivers()[4];
    if (!t) continue;
    try {
      const prm = t.sender.getParameters();
      if (!prm.encodings || !prm.encodings.length) prm.encodings = [{}];
      prm.encodings[0].maxBitrate = many ? 700_000 : 2_000_000;
      prm.encodings[0].scaleResolutionDownBy = many ? 2 : 1;
      await t.sender.setParameters(prm);
    } catch {}
  }
}

// Tells each friend whether their screen / face is on air. Off-air video is sent as a small
// preview (enough for the host's tiles), which keeps 10 people from flooding the host's internet.
function sendQualities() {
  for (const peer of peers.values()) {
    if (!peer.pc || peer.conn !== 'connected') continue;
    const p = personOfPeer(peer);
    if (!p) continue;
    const cam = camOf(p);
    const q = peer === p.phone
      ? { screen: 'preview', cam: p.air.face ? 'full' : 'preview', onAir: { face: p.air.face } }
      : {
        screen: p.air.screen ? 'full' : 'preview',
        cam: p.air.face && (!cam || cam.peer === peer) ? 'full' : 'preview',
        onAir: { screen: p.air.screen, face: p.air.face, voice: p.air.voice, game: p.air.game },
      };
    const key = JSON.stringify(q);
    if (key === peer.sentQuality) continue;
    peer.sentQuality = key;
    sendSignal(peer.id, { type: 'quality', ...q });
  }
}

/* ---------------- director panel */
function setAir(p, what, on) {
  if (what === 'screen' && on && !p.air.screen && screensOnAir().length >= MAX_SCREENS) {
    return toast(`Up to ${MAX_SCREENS} game screens at once. Turn one off first.`);
  }
  p.air[what] = on;
  if (what === 'voice') applyGain(p.key + ':mic');
  if (what === 'game') applyGain(p.key + ':game');
  sendQualities();
  renderPeople();
  renderMixer();
}
function scene(kind) {
  let screens = 0;
  for (const k of screenOrder) {
    const p = people.get(k);
    if (!p) continue;
    if (kind === 'all') { p.air.screen = screens < MAX_SCREENS; if (p.air.screen) screens++; p.air.face = p.air.voice = p.air.game = true; }
    if (kind === 'me') p.air.screen = p.key === 'me';
    if (kind === 'faces') { p.air.screen = false; p.air.face = true; }
    if (kind === 'only') p.air.screen = false;
  }
  for (const p of people.values()) { applyGain(p.key + ':mic'); applyGain(p.key + ':game'); }
  sendQualities();
  renderPeople();
  renderMixer();
}
function makeMain(p) {
  screenOrder = [p.key, ...screenOrder.filter((k) => k !== p.key)];
  if (!p.air.screen) setAir(p, 'screen', true);
  renderPeople();
}

function renderPeople() {
  const box = $('#people');
  if (!box || ROLE !== 'host') return;
  $('#peopleCount').textContent = `${people.size}/10`;
  $('#dockPeople').textContent = people.size > 1 ? `Guests ${people.size - 1}` : 'Invite';
  if (!party) { box.innerHTML = '<p class="muted">Connecting to the server…</p>'; return; }
  const empty = box.querySelector('.muted');
  if (empty) empty.remove();
  const order = ['me', ...[...people.keys()].filter((k) => k !== 'me')];
  for (const key of order) {
    const p = people.get(key);
    if (!p.tile) {
      p.tile = document.createElement('div');
      p.tile.className = 'person';
      p.tile.innerHTML = '<div class="pv"><video muted playsinline autoplay></video><span>no video</span></div>' +
        '<div class="pinfo"><span class="dot"></span><b></b><span class="sp"></span><small></small></div>' +
        '<div class="ptog"><button data-t="screen">🖥 Screen</button><button data-t="face">🙂 Face</button><button data-t="voice">🎙 Voice</button><button data-t="game">🎮 Sound</button></div>' +
        '<div class="pact"><button class="ghost sm star" data-a="main" title="Put this screen first (big in Spotlight)">★ Main</button>' +
        '<button class="ghost sm" data-a="only" title="Show only this screen">Only this screen</button>' +
        (key === 'me' ? '' : '<button class="ghost sm" data-a="kick">Remove</button>') + '</div>';
      p.tile.querySelectorAll('[data-t]').forEach((b) => (b.onclick = () => setAir(p, b.dataset.t, !p.air[b.dataset.t])));
      p.tile.querySelector('[data-a="main"]').onclick = () => makeMain(p);
      p.tile.querySelector('[data-a="only"]').onclick = () => { scene('only'); setAir(p, 'screen', true); makeMain(p); };
      const kick = p.tile.querySelector('[data-a="kick"]');
      if (kick) kick.onclick = () => { if (p.peer && confirm(`Remove ${p.name} from the studio?`)) nsend({ type: 'kick', party, conn: p.peer.id }); };
      box.appendChild(p.tile);
    }
    const t = p.tile;
    const conn = p.key === 'me' ? 'connected' : p.peer ? p.peer.conn : 'new';
    const dot = t.querySelector('.dot');
    dot.className = 'dot ' + (conn === 'connected' ? 'ok' : conn === 'failed' ? 'bad' : 'wait');
    t.querySelector('b').textContent = p.key === 'me' ? `${p.name} (me)` : p.name;
    t.querySelector('b').style.color = p.color;
    const mic = p.key === 'me' ? !!local.mic : !!(p.peer && p.peer.status.mic);
    t.querySelector('small').textContent = [hasScreen(p) && '🎮', hasCam(p) && '📷', mic && '🎙️', p.phone && '📱'].filter(Boolean).join(' ') || 'nothing shared yet';
    t.querySelectorAll('[data-t]').forEach((b) => {
      const w = b.dataset.t;
      b.classList.toggle('on', !!p.air[w]);
      const available = w === 'screen' ? hasScreen(p) : w === 'face' ? hasCam(p) : w === 'voice' ? mic : hasScreen(p);
      b.classList.toggle('na', !available);
      b.title = available ? '' : `${p.key === 'me' ? 'You are' : p.name + ' is'} not sharing this yet`;
    });
    const main = screensOnAir()[0] === p;
    t.querySelector('.star').classList.toggle('on', main);
    t.classList.toggle('live-on', p.air.screen || p.air.face);
    // preview: their screen, or their face
    const v = t.querySelector('video');
    const src = screenOf(p) || (camOf(p) || {}).el || null;
    let track = src && src.srcObject ? src.srcObject.getVideoTracks()[0] : null;
    if (src && !src.srcObject && src.captureStream) { // a phone game (MediaSource) – preview a copy of it
      try { src.capture = src.capture || src.captureStream(); track = src.capture.getVideoTracks()[0] || null; } catch {}
    }
    const cur = v.srcObject && v.srcObject.getVideoTracks()[0];
    if (cur !== track) { v.srcObject = track ? new MediaStream([track]) : null; if (track) v.play().catch(() => {}); }
    t.querySelector('.pv span').hidden = !!track;
  }
  sendQualities();
}

// kept for older callers
function renderPeers() { renderPeople(); }

/* ---------------- mixer: voice + game sound per person */
function renderMixer() {
  const mixer = $('#mixer');
  if (!mixer || !ac) return;
  mixer.innerHTML = '';
  const order = ['me', ...[...people.keys()].filter((k) => k !== 'me')];
  for (const key of order) {
    const p = people.get(key);
    for (const kind of ['mic', 'game']) {
      const id = `${key}:${kind}`;
      const c = ensureChannel(id);
      const row = document.createElement('div');
      row.className = 'ch';
      row.innerHTML = '<div class="ch-top"><span></span><button class="ghost sm"></button></div><div class="meter"><i></i></div><input type="range" min="0" max="2" step="0.01">';
      row.querySelector('span').textContent = `${kind === 'mic' ? '🎙' : '🎮'} ${p.key === 'me' ? 'My' : p.name + "'s"} ${kind === 'mic' ? 'voice' : 'game sound'}`;
      row.querySelector('span').style.color = p.color;
      const btn = row.querySelector('button'), range = row.querySelector('input');
      c.meterEl = row.querySelector('.meter i');
      const airKey = kind === 'mic' ? 'voice' : 'game';
      const vol = () => (s.vol[id] !== undefined ? s.vol[id] : 1);
      btn.textContent = p.air[airKey] ? '🔊 ' + Math.round(vol() * 100) + '%' : '🔇 Off air';
      row.classList.toggle('muted', !p.air[airKey]);
      range.value = vol();
      range.oninput = () => { s.vol[id] = parseFloat(range.value); applyGain(id); btn.textContent = p.air[airKey] ? '🔊 ' + Math.round(vol() * 100) + '%' : '🔇 Off air'; saveSettings(); };
      btn.onclick = () => setAir(p, airKey, !p.air[airKey]);
      mixer.appendChild(row);
    }
  }
}

/* ------------------------------------------------------------------ compositor */
const comp = document.createElement('canvas');
const cx = comp.getContext('2d');
const out = $('#program');
let outCtx = null, glCanvas = null, gl = null, uni = {};
let programStream = null;

function sizeCanvases() {
  const q = QUALITY[s.quality];
  const [w, h] = s.vertical ? [q.h, q.w] : [q.w, q.h];
  comp.width = out.width = w;
  comp.height = out.height = h;
  if (gl) { glCanvas.width = w; glCanvas.height = h; gl.viewport(0, 0, w, h); }
  document.body.classList.toggle('portrait-out', !!s.vertical);
}
function programTrack() { return programStream.getVideoTracks()[0]; }

function pathRound(x, y, w, h, r) {
  cx.beginPath();
  if (cx.roundRect) cx.roundRect(x, y, w, h, r);
  else cx.rect(x, y, w, h);
}
function drawMedia(el, x, y, w, h, fit, mirror) {
  const vw = el.videoWidth || el.width, vh = el.videoHeight || el.height; // video, or a canvas (examples)
  let sx = 0, sy = 0, sw = vw, sh = vh, dx = x, dy = y, dw = w, dh = h;
  const sr = vw / vh, dr = w / h;
  if (fit === 'cover') {
    if (sr > dr) { sw = vh * dr; sx = (vw - sw) / 2; } else { sh = vw / dr; sy = (vh - sh) / 2; }
  } else if (sr > dr) { dh = w / sr; dy = y + (h - dh) / 2; } else { dw = h * sr; dx = x + (w - dw) / 2; }
  cx.save();
  if (mirror) { cx.translate(2 * dx + dw, 0); cx.scale(-1, 1); }
  cx.drawImage(el, sx, sy, sw, sh, dx, dy, dw, dh);
  cx.restore();
}
function nameTag(text, x, y, k, color, alignRight, scale = 1) {
  cx.save();
  cx.font = `700 ${Math.round(18 * k * scale)}px system-ui, "Segoe UI", sans-serif`;
  cx.textAlign = 'left';
  const ph = 32 * k * scale, pw = cx.measureText(text).width + 30 * k * scale;
  if (alignRight) x -= pw;
  pathRound(x, y, pw, ph, ph / 2);
  cx.globalAlpha = 0.92;
  cx.fillStyle = color;
  cx.fill();
  cx.globalAlpha = 1;
  cx.fillStyle = '#fff';
  cx.textBaseline = 'middle';
  cx.fillText(text, x + 15 * k * scale, y + ph / 2 + k);
  cx.restore();
}
function drawPov(t, k) {
  const [x, y, w, h] = t.r;
  cx.save();
  if (t.inset) { cx.shadowColor = 'rgba(0,0,0,.55)'; cx.shadowBlur = 26 * k; }
  pathRound(x, y, w, h, t.inset ? 14 * k : 0);
  cx.fillStyle = '#141824';
  cx.fill();
  cx.shadowBlur = 0;
  cx.clip();
  if (t.el) {
    drawMedia(t.el, x, y, w, h, t.inset ? 'cover' : s.fit, false);
  } else {
    const msg = t.p.key === 'me' ? 'Share your game screen' : `Waiting for ${t.p.name}'s screen…`;
    cx.fillStyle = 'rgba(255,255,255,.5)';
    cx.textAlign = 'center';
    cx.textBaseline = 'middle';
    const big = !t.inset && h > 300 * k;
    if (big) {
      cx.font = `${Math.round(54 * k)}px system-ui, sans-serif`;
      cx.fillText('🎮', x + w / 2, y + h / 2 - 44 * k);
    }
    cx.font = `600 ${Math.round((big ? 24 : 15) * k)}px system-ui, "Segoe UI", sans-serif`;
    cx.fillText(msg, x + w / 2, y + h / 2 + (big ? 14 * k : 0));
  }
  cx.restore();
  if (t.inset) {
    cx.save();
    pathRound(x, y, w, h, 14 * k);
    cx.lineWidth = 3 * k;
    cx.strokeStyle = 'rgba(255,255,255,.85)';
    cx.stroke();
    cx.restore();
  }
  if (s.names) {
    const W = comp.width;
    const right = !t.inset && x > 1 && x + w >= W - 1; // right-hand tiles: tag on the right, clear of the title
    nameTag(t.p.name, right ? x + w - 14 * k : x + 14 * k, y + 14 * k, k, t.p.color, right, t.inset ? 0.75 : 1);
  }
}
function faceShape(x, y, w, h, k) {
  if (s.camShape === 'circle') { cx.beginPath(); cx.arc(x + w / 2, y + h / 2, Math.min(w, h) / 2, 0, Math.PI * 2); } else pathRound(x, y, w, h, 18 * k);
}
function drawFace(cam, x, y, w, h, k, color) {
  cx.save();
  cx.shadowColor = 'rgba(0,0,0,.5)';
  cx.shadowBlur = 22 * k;
  faceShape(x, y, w, h, k);
  cx.fillStyle = '#000';
  cx.fill();
  cx.restore();

  cx.save();
  faceShape(x, y, w, h, k);
  cx.clip();
  drawMedia(cam.el, x, y, w, h, 'cover', cam.mirror);
  if (s.smooth > 0.01) { // soft-focus "beauty" pass
    cx.filter = `blur(${(1.5 + 3 * s.smooth) * k}px)`;
    cx.globalAlpha = 0.6 * s.smooth;
    drawMedia(cam.el, x, y, w, h, 'cover', cam.mirror);
  }
  cx.restore();

  cx.save();
  faceShape(x, y, w, h, k);
  cx.lineWidth = 4 * k;
  cx.strokeStyle = color || 'rgba(255,255,255,.92)';
  cx.stroke();
  cx.restore();
}
function faceSize(k) {
  const h = Math.min(comp.width, comp.height) * s.camSize;
  return [s.camShape === 'circle' ? h : (h * 4) / 3, h];
}
function drawTitle(text, k) {
  cx.save();
  cx.font = `800 ${Math.round(22 * k)}px system-ui, "Segoe UI", sans-serif`;
  const ph = 40 * k, pw = cx.measureText(text).width + 40 * k;
  const x = (comp.width - pw) / 2, y = 14 * k;
  pathRound(x, y, pw, ph, 10 * k);
  cx.fillStyle = 'rgba(8,10,16,.75)';
  cx.fill();
  cx.fillStyle = '#fff';
  cx.textAlign = 'center';
  cx.textBaseline = 'middle';
  cx.fillText(text, comp.width / 2, y + ph / 2 + k);
  cx.restore();
}

// Where the on-air screens go, for 1–4 screens.
function screenRects(n, W, H, k) {
  const full = [0, 0, W, H];
  if (n <= 1) return [{ r: full }];
  if (s.layout === 'spotlight') {
    const iw = W * (H > W ? 0.42 : 0.24), ih = (iw * 9) / 16, m = 20 * k;
    const out = [{ r: full }];
    for (let i = 1; i < n; i++) out.push({ r: [W - iw - m, m + (i - 1) * (ih + m * 0.6), iw, ih], inset: true });
    return out;
  }
  if (n === 2) {
    return s.layout === 'stack' || H > W
      ? [{ r: [0, 0, W, H / 2] }, { r: [0, H / 2, W, H / 2] }]
      : [{ r: [0, 0, W / 2, H] }, { r: [W / 2, 0, W / 2, H] }];
  }
  const g = [{ r: [0, 0, W / 2, H / 2] }, { r: [W / 2, 0, W / 2, H / 2] }];
  if (H > W) return Array.from({ length: n }, (_, i) => ({ r: [0, (i * H) / n, W, H / n] })); // portrait: one above the other
  if (n === 3) g.push({ r: [W / 4, H / 2, W / 2, H / 2] });
  else g.push({ r: [0, H / 2, W / 2, H / 2] }, { r: [W / 2, H / 2, W / 2, H / 2] });
  return g;
}

/* ---------------- free layout: you move and resize every screen on the preview */
// saved per person, so a friend's screen keeps its place when they come back
function freeKey(p) { return p.key === 'me' ? 'me' : 'u' + p.userId; }
function freeRects(screens, W, H, k) {
  const auto = screenRects(screens.length, W, H, k);
  return screens.map((p, i) => {
    const f = s.free[freeKey(p)];
    if (!f) return { r: auto[i].r, inset: !!auto[i].inset };
    // a screen that fills the picture has no frame; smaller ones get a rounded border
    const full = f[2] > 0.97 && f[3] > 0.97;
    return { r: [f[0] * W, f[1] * H, f[2] * W, f[3] * H], inset: !full };
  });
}
// boxes over the preview (not part of the stream or recording) that you drag
let freeDrag = null, freeSync = 0;
function syncFreeEdit(tiles, W, H) {
  const box = $('#freeEdit');
  if (!tiles || ROLE !== 'host') {
    if (!box.hidden) { box.hidden = true; box.textContent = ''; }
    return;
  }
  const now = performance.now();
  if (freeDrag || now - freeSync < 150) return;
  freeSync = now;
  // the canvas is shown "contain": find where the picture really is
  const c = $('#program'), cr = c.getBoundingClientRect(), pr = c.parentElement.getBoundingClientRect();
  if (!cr.width) return;
  const sc = Math.min(cr.width / W, cr.height / H), w = W * sc, h = H * sc;
  Object.assign(box.style, { left: cr.left - pr.left + (cr.width - w) / 2 + 'px', top: cr.top - pr.top + (cr.height - h) / 2 + 'px', width: w + 'px', height: h + 'px' });
  box.hidden = false;
  const seen = new Set();
  tiles.forEach((t, i) => {
    seen.add(t.key);
    let el = box.querySelector(`[data-k="${t.key}"]`);
    if (!el) {
      el = document.createElement('div');
      el.className = 'free-box';
      el.dataset.k = t.key;
      el.innerHTML = '<span></span><i class="free-grip" title="Drag to resize">◢</i>';
      el.addEventListener('pointerdown', (e) => freeStart(e, el, e.target.classList.contains('free-grip')));
      box.appendChild(el);
    }
    el.querySelector('span').textContent = t.p.name;
    const [x, y, rw, rh] = t.r;
    Object.assign(el.style, { left: (x / W) * 100 + '%', top: (y / H) * 100 + '%', width: (rw / W) * 100 + '%', height: (rh / H) * 100 + '%', zIndex: i + 1 });
  });
  for (const el of [...box.children]) if (!seen.has(el.dataset.k)) box.removeChild(el);
}
function freeStart(e, el, resize) {
  e.preventDefault();
  e.stopPropagation();
  const key = el.dataset.k, br = $('#freeEdit').getBoundingClientRect();
  // start from where it is on screen now (its automatic place if never moved)
  const start = ['left', 'top', 'width', 'height'].map((x) => parseFloat(el.style[x]) / 100);
  s.freeZ = [...s.freeZ.filter((x) => x !== key), key];
  const d = (freeDrag = { key, resize, start, x: e.clientX, y: e.clientY, bw: br.width, bh: br.height });
  d.ratio = (start[2] * d.bw) / (start[3] * d.bh); // the screen's shape on the preview, kept while resizing
  try { el.setPointerCapture(e.pointerId); } catch {}
  el.classList.add('moving');
  const move = (ev) => {
    const dx = (ev.clientX - d.x) / d.bw, dy = (ev.clientY - d.y) / d.bh;
    let [x, y, w, h] = d.start;
    if (d.resize) {
      // at least 15% wide, at most the whole picture
      const pw = Math.max(w * d.bw + Math.max(dx * d.bw, dy * d.bh * d.ratio), 0.15 * d.bw);
      w = Math.min(1, pw / d.bw);
      h = (w * d.bw) / d.ratio / d.bh;
      if (h > 1) { h = 1; w = (h * d.bh * d.ratio) / d.bw; }
      x = Math.max(0, Math.min(x, 1 - w));
      y = Math.max(0, Math.min(y, 1 - h));
    } else {
      x = Math.min(1 - w, Math.max(0, x + dx));
      y = Math.min(1 - h, Math.max(0, y + dy));
    }
    const r = [x, y, w, h].map((v) => Math.round(v * 1000) / 1000);
    s.free[key] = r;
    Object.assign(el.style, { left: r[0] * 100 + '%', top: r[1] * 100 + '%', width: r[2] * 100 + '%', height: r[3] * 100 + '%', zIndex: 99 });
  };
  const up = () => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', up);
    el.classList.toggle('moving', false);
    freeDrag = null;
    freeSync = 0;
    saveSettings();
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
}

/* ---------------- example mode: sample friends, game screens and faces (preview only) */
const DEMO_NAMES = ['Example friend 1', 'Example friend 2', 'Example friend 3'];
const demoCast = [];
const demoCanvases = new Map();
// Sample friends follow your own choices: if your screen / face is on, theirs are too.
function demoPeople() {
  const real = people.size - 1;
  const want = Math.max(0, 3 - real); // fill the studio up to 4 people
  while (demoCast.length < DEMO_NAMES.length) {
    const i = demoCast.length;
    demoCast.push({ key: 'demo' + i, userId: -1 - i, name: DEMO_NAMES[i], color: COLORS[(i + 1) % COLORS.length], air: {}, demo: true });
  }
  const mine = people.get('me');
  const a = mine ? mine.air : { screen: true, face: true };
  return demoCast.slice(0, want).map((d) => Object.assign(d, { air: { screen: a.screen || screensOnAir().length > 0, face: a.face } }));
}
function demoCanvas(key, w, h) {
  let c = demoCanvases.get(key);
  if (!c) { c = document.createElement('canvas'); c.width = w; c.height = h; demoCanvases.set(key, c); }
  return c;
}
// a simple moving "game": sky, hills, a runner, coins, and a HUD
function demoScreen(p) {
  const c = demoCanvas('s:' + p.key, 640, 360), g = c.getContext('2d');
  const t = performance.now() / 1000, hue = (parseInt(p.color.slice(1), 16) % 360);
  const sky = g.createLinearGradient(0, 0, 0, 360);
  sky.addColorStop(0, `hsl(${hue},60%,30%)`);
  sky.addColorStop(1, `hsl(${(hue + 40) % 360},70%,60%)`);
  g.fillStyle = sky;
  g.fillRect(0, 0, 640, 360);
  g.fillStyle = `hsl(${hue},40%,22%)`;
  g.beginPath();
  g.moveTo(0, 360);
  for (let x = 0; x <= 640; x += 20) g.lineTo(x, 270 + 22 * Math.sin((x + t * 90) / 70));
  g.lineTo(640, 360);
  g.fill();
  g.fillStyle = '#ffd34d';
  for (let i = 0; i < 6; i++) {
    const x = (i * 130 - t * 120) % 780 + 700;
    g.beginPath();
    g.arc(x % 780 - 70, 200 + 18 * Math.sin(i + t * 2), 9, 0, 7);
    g.fill();
  }
  const jump = Math.abs(Math.sin(t * 2.4)) * 50;
  g.fillStyle = '#fff';
  g.fillRect(150, 236 - jump, 34, 40);
  g.fillStyle = p.color;
  g.fillRect(156, 244 - jump, 22, 12);
  g.fillStyle = 'rgba(0,0,0,.45)';
  g.fillRect(0, 0, 640, 34);
  g.fillStyle = '#fff';
  g.font = 'bold 18px system-ui, sans-serif';
  g.textBaseline = 'middle';
  g.fillText(`EXAMPLE GAME · ${p.name}`, 12, 17);
  g.textAlign = 'right';
  g.fillText(`★ ${Math.floor(t * 7) % 1000}`, 628, 17);
  g.textAlign = 'left';
  return c;
}
function demoFace(p) {
  const c = demoCanvas('f:' + p.key, 240, 240), g = c.getContext('2d');
  const t = performance.now() / 1000, bob = Math.sin(t * 2 + p.name.length) * 6;
  g.fillStyle = '#2a3142';
  g.fillRect(0, 0, 240, 240);
  g.fillStyle = p.color;
  g.beginPath();
  g.arc(120, 250, 95, Math.PI, 0); // shoulders
  g.fill();
  g.fillStyle = '#f1c9a5';
  g.beginPath();
  g.arc(120, 105 + bob, 55, 0, 7); // head
  g.fill();
  g.fillStyle = '#222';
  g.beginPath();
  g.arc(100, 98 + bob, 6, 0, 7);
  g.arc(140, 98 + bob, 6, 0, 7);
  g.fill();
  g.strokeStyle = '#222';
  g.lineWidth = 4;
  g.beginPath();
  g.arc(120, 115 + bob, 18, 0.2, Math.PI - 0.2);
  g.stroke();
  return c;
}

let brbOn = false;
function drawBrb(W, H, k) {
  const g = cx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, '#2a0f3d');
  g.addColorStop(0.5, '#141a3a');
  g.addColorStop(1, '#0b2a33');
  cx.fillStyle = g;
  cx.fillRect(0, 0, W, H);
  const t = performance.now() / 1000;
  cx.save();
  cx.textAlign = 'center';
  cx.textBaseline = 'middle';
  cx.font = `${Math.round(90 * k)}px system-ui, sans-serif`;
  cx.fillText('☕', W / 2, H / 2 - 90 * k + Math.sin(t * 2) * 8 * k);
  cx.fillStyle = '#fff';
  cx.font = `800 ${Math.round(52 * k)}px system-ui, "Segoe UI", sans-serif`;
  cx.fillText(s.brbText || 'Be right back', W / 2, H / 2 + 20 * k);
  cx.fillStyle = 'rgba(255,255,255,.6)';
  cx.font = `500 ${Math.round(22 * k)}px system-ui, "Segoe UI", sans-serif`;
  cx.fillText('The stream continues in a moment' + '.'.repeat(1 + (Math.floor(t * 2) % 3)), W / 2, H / 2 + 74 * k);
  cx.restore();
}
function frame() {
  const W = comp.width, H = comp.height, k = Math.min(W, H) / 720;
  if (brbOn) { drawBrb(W, H, k); overlays(k); syncFreeEdit(null); return; }
  cx.fillStyle = '#0b0d12';
  cx.fillRect(0, 0, W, H);

  // Example mode (preview only): sample friends fill the studio, and anyone with nothing shared gets a sample picture
  const demoOn = !!s.demo && !live;
  const cast = demoOn ? [...people.values(), ...demoPeople()] : [...people.values()];
  const onAirScreens = demoOn
    ? [...screensOnAir(), ...demoPeople().filter((p) => p.air.screen)]
    // my own empty screen slot is left out, so with only my camera on it fills the picture (camera mode)
    : screensOnAir().filter((p) => p.key !== 'me' || hasScreen(p));
  const screens = onAirScreens.slice(0, MAX_SCREENS);
  const faces = cast.filter((p) => p.air.face)
    .map((p) => ({ p, cam: camOf(p) || (demoOn ? { el: demoFace(p), mirror: false } : null) }))
    .filter((f) => f.cam);
  const screenEl = (p) => screenOf(p) || (demoOn ? demoScreen(p) : null);

  if (!screens.length) {
    syncFreeEdit(null);
    // no game screens: everyone's faces as a video-call grid
    if (faces.length) {
      const n = faces.length, cols = (H > W ? [1, 1, 1, 2, 2, 2, 2, 2, 3, 3] : [1, 2, 3, 2, 3, 3, 4, 4, 3, 5])[n - 1] || 5, rows = Math.ceil(n / cols);
      const gap0 = n === 1 ? 0 : 12 * k; // one camera: edge to edge, like a camera app
      const gap = gap0, cw = (W - gap * (cols + 1)) / cols, rh = (H - gap * (rows + 1)) / rows;
      faces.forEach((f, i) => {
        const r = Math.floor(i / cols), c = i % cols;
        const inRow = Math.min(cols, n - r * cols);
        const x = gap + c * (cw + gap) + ((cols - inRow) * (cw + gap)) / 2, y = gap + r * (rh + gap);
        cx.save();
        pathRound(x, y, cw, rh, n === 1 ? 0 : 16 * k);
        cx.clip();
        drawMedia(f.cam.el, x, y, cw, rh, 'cover', f.cam.mirror);
        cx.restore();
        if (n > 1) {
          cx.save();
          pathRound(x, y, cw, rh, 16 * k);
          cx.lineWidth = 3 * k;
          cx.strokeStyle = f.p.color;
          cx.stroke();
          cx.restore();
        }
        if (s.names) nameTag(f.p.name, x + 12 * k, y + rh - 44 * k, k, f.p.color, false, 0.85);
      });
    } else {
      cx.save();
      cx.fillStyle = 'rgba(255,255,255,.5)';
      cx.textAlign = 'center';
      cx.textBaseline = 'middle';
      cx.font = `600 ${Math.round(26 * k)}px system-ui, "Segoe UI", sans-serif`;
      cx.fillText(H > W ? 'Turn on your 📷 camera' : 'Nothing on air – turn on a 🖥 screen or 🙂 face', W / 2, H / 2);
      cx.restore();
    }
    overlays(k);
    return;
  }

  const free = s.layout === 'free';
  const rects = free ? freeRects(screens, W, H, k) : screenRects(screens.length, W, H, k);
  const tiles = screens.map((p, i) => ({ p, el: screenEl(p), r: rects[i].r, inset: !!rects[i].inset, key: freeKey(p) }));
  if (free) {
    // you placed every screen yourself: the one you touched last is on top
    tiles.sort((a, b) => s.freeZ.indexOf(a.key) - s.freeZ.indexOf(b.key));
    tiles.forEach((t) => drawPov(t, k));
  } else tiles.filter((t) => !t.inset).forEach((t) => drawPov(t, k));
  syncFreeEdit(free ? tiles : null, comp.width, comp.height);
  // white dividers between equal tiles
  if (!free && s.layout !== 'spotlight' && tiles.length > 1) {
    cx.fillStyle = 'rgba(255,255,255,.9)';
    for (const t of tiles) {
      const [x, y, w, h] = t.r;
      if (x > 0) cx.fillRect(x - 2 * k, y, 4 * k, h);
      if (y > 0) cx.fillRect(x, y - 2 * k, w, 4 * k);
    }
  }
  if (!free) tiles.filter((t) => t.inset).forEach((t) => drawPov(t, k));

  if (s.camShape === 'off') { overlays(k); return; }
  // faces: in the corner of their own big tile, everyone else in a row along the bottom
  const [fw0, fh0] = faceSize(k);
  const m = 18 * k;
  const loose = [];
  for (const f of faces) {
    const t = tiles.find((x) => x.p === f.p && !x.inset);
    if (!t) { loose.push(f); continue; }
    const [x, y, w, h] = t.r;
    const fh = Math.min(fh0, h * 0.42), fw = s.camShape === 'circle' ? fh : (fh * 4) / 3;
    const right = x > 1 && x + w >= W - 1;
    drawFace(f.cam, right ? x + w - fw - m : x + m, y + h - fh - m, fw, fh, k, f.p.color);
  }
  if (loose.length) {
    let fh = fh0 * (loose.length > 3 ? 0.75 : 1);
    let fw = s.camShape === 'circle' ? fh : (fh * 4) / 3;
    const maxW = W * 0.62;
    const need = loose.length * (fw + m * 0.6);
    if (need > maxW) { const r = maxW / need; fw *= r; fh *= r; }
    const total = loose.length * fw + (loose.length - 1) * m * 0.6;
    let x = (W - total) / 2;
    const y = H - fh - m - (s.names ? 16 * k : 0);
    for (const f of loose) {
      drawFace(f.cam, x, y, fw, fh, k, f.p.color);
      if (s.names) {
        cx.save();
        cx.font = `700 ${Math.round(14 * k)}px system-ui, "Segoe UI", sans-serif`;
        cx.textAlign = 'center';
        cx.textBaseline = 'top';
        cx.lineWidth = 4 * k;
        cx.strokeStyle = 'rgba(0,0,0,.75)';
        cx.strokeText(f.p.name, x + fw / 2, y + fh + 4 * k);
        cx.fillStyle = '#fff';
        cx.fillText(f.p.name, x + fw / 2, y + fh + 4 * k);
        cx.restore();
      }
      x += fw + m * 0.6;
    }
  }
  overlays(k);
}
// text on top of everything: title, scrolling ticker, clock
function overlays(k) {
  if (s.title) drawTitle(s.title, k);
  if (s.ticker) drawTicker(s.ticker, k);
  if (s.clock) drawClock(k);
  if (logoImg) drawLogo(k);
}
let logoImg = null;
function loadLogo() {
  const url = localStorage.getItem('asura.logo');
  if (!url) { logoImg = null; return; }
  const img = new Image();
  img.onload = () => { logoImg = img; };
  img.src = url;
}
function drawLogo(k) {
  const W = comp.width, H = comp.height, m = 16 * k;
  const h = 70 * k, w = Math.min(h * (logoImg.width / logoImg.height), W * 0.3);
  const right = s.logoPos[1] === 'r', bottom = s.logoPos[0] === 'b';
  const x = right ? W - w - m : m;
  const y = bottom ? H - h - m - (s.ticker ? 40 * k : 0) : m + (s.clock && right && !bottom ? 40 * k : 0);
  cx.save();
  cx.globalAlpha = 0.92;
  cx.drawImage(logoImg, x, y, w, h);
  cx.restore();
}
// shrink the picked image so it fits in local storage
function setLogoFile(file) {
  if (!file) return;
  const img = new Image();
  img.onload = () => {
    const sc = Math.min(1, 256 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * sc);
    c.height = Math.round(img.height * sc);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    try { localStorage.setItem('asura.logo', c.toDataURL('image/png')); } catch { return toast('That image is too big.'); }
    URL.revokeObjectURL(img.src);
    loadLogo();
    toast('Logo added to the stream.', 2500);
  };
  img.onerror = () => toast('That file is not an image.');
  img.src = URL.createObjectURL(file);
}
let tickerX = null, tickerLast = 0;
function drawTicker(text, k) {
  const W = comp.width, H = comp.height, bh = 40 * k, y = H - bh;
  cx.save();
  cx.fillStyle = 'rgba(8,10,16,.78)';
  cx.fillRect(0, y, W, bh);
  cx.fillStyle = '#ff3d57';
  cx.fillRect(0, y, W, 3 * k);
  cx.font = `700 ${Math.round(20 * k)}px system-ui, "Segoe UI", sans-serif`;
  cx.textBaseline = 'middle';
  cx.fillStyle = '#fff';
  const item = text + '     •     ', iw = cx.measureText(item).width;
  const now = performance.now();
  if (tickerX === null || now - tickerLast > 1000) { tickerX = W * 0.3; tickerLast = now; }
  tickerX -= ((now - tickerLast) / 1000) * 110 * k; // about 110 px a second at 720p
  tickerLast = now;
  if (tickerX < -iw) tickerX += iw;
  for (let x = tickerX; x < W; x += iw) cx.fillText(item, x, y + bh / 2 + 1.5 * k);
  cx.restore();
}
function drawClock(k) {
  const t = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  cx.save();
  cx.font = `700 ${Math.round(18 * k)}px system-ui, "Segoe UI", sans-serif`;
  const pw = cx.measureText(t).width + 22 * k, ph = 32 * k, x = comp.width - pw - 14 * k, y = 14 * k;
  pathRound(x, y, pw, ph, 8 * k);
  cx.fillStyle = 'rgba(8,10,16,.7)';
  cx.fill();
  cx.fillStyle = '#fff';
  cx.textAlign = 'center';
  cx.textBaseline = 'middle';
  cx.fillText(t, x + pw / 2, y + ph / 2 + k);
  cx.restore();
}

/* ------------------------------------------------------------------ image enhancer (WebGL) */
const VS = 'attribute vec2 p;varying vec2 uv;void main(){uv=p*0.5+0.5;gl_Position=vec4(p,0.,1.);}';
const FS = `precision mediump float;
varying vec2 uv;
uniform sampler2D t;
uniform vec2 px;
uniform float sharp, bright, contrast, sat, vib, warmth, shadows;
const vec3 LW = vec3(0.2126, 0.7152, 0.0722);
void main(){
  vec3 c = texture2D(t, uv).rgb;
  vec3 n = texture2D(t, uv + vec2(px.x, 0.)).rgb + texture2D(t, uv - vec2(px.x, 0.)).rgb
         + texture2D(t, uv + vec2(0., px.y)).rgb + texture2D(t, uv - vec2(0., px.y)).rgb;
  c += sharp * (c - n * 0.25);                                   // unsharp mask
  float l = dot(clamp(c, 0., 1.), LW);
  c += shadows * 0.3 * (1. - smoothstep(0., 0.55, l));           // lift shadows
  c = (c - 0.5) * contrast + 0.5 + bright;                       // contrast / brightness
  l = dot(c, LW);
  c = mix(vec3(l), c, sat);                                      // saturation
  float s = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
  c = mix(vec3(l), c, 1. + vib * (1. - clamp(s, 0., 1.)));       // vibrance (boosts dull colours most)
  c.r += warmth * 0.07; c.b -= warmth * 0.07;                    // warmth
  gl_FragColor = vec4(clamp(c, 0., 1.), 1.);
}`;
function setupGL() {
  outCtx = out.getContext('2d', { alpha: false });
  glCanvas = document.createElement('canvas');
  gl = glCanvas.getContext('webgl', { alpha: false, antialias: false, premultipliedAlpha: false });
  if (!gl) return;
  const sh = (type, src) => {
    const o = gl.createShader(type);
    gl.shaderSource(o, src);
    gl.compileShader(o);
    if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o));
    return o;
  };
  try {
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    for (const n of ['px', 'sharp', 'bright', 'contrast', 'sat', 'vib', 'warmth', 'shadows']) uni[n] = gl.getUniformLocation(prog, n);
  } catch (e) {
    console.warn('WebGL enhancer unavailable, using basic filters', e);
    gl = null;
  }
}
function enhance() {
  const fx = s.fx;
  if (s.preset === 'off') {
    outCtx.drawImage(comp, 0, 0);
  } else if (gl) {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, comp);
    gl.uniform2f(uni.px, 1 / comp.width, 1 / comp.height);
    for (const n of ['sharp', 'bright', 'contrast', 'sat', 'vib', 'warmth', 'shadows']) gl.uniform1f(uni[n], fx[n]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    outCtx.drawImage(glCanvas, 0, 0); // 2D output canvas keeps capturing even when the window is in the background
  } else {
    outCtx.filter = `brightness(${1 + fx.bright + fx.shadows * 0.1}) contrast(${fx.contrast}) saturate(${fx.sat})`;
    outCtx.drawImage(comp, 0, 0);
    outCtx.filter = 'none';
  }
}

const probe = document.createElement('canvas');
probe.width = 32; probe.height = 18;
const probeCtx = probe.getContext('2d', { willReadFrequently: true });
function autoLight() {
  if (s.preset === 'off' || !s.fx.auto) return;
  probeCtx.drawImage(comp, 0, 0, 32, 18);
  const d = probeCtx.getImageData(0, 0, 32, 18).data;
  let sum = 0;
  for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
  const l = sum / (d.length / 4) / 255;
  const tb = clamp((0.42 - l) * 0.5, -0.08, 0.16);
  const ts = clamp((0.45 - l) * 1.3, 0.05, 0.6);
  s.fx.bright += (tb - s.fx.bright) * 0.25;
  s.fx.shadows += (ts - s.fx.shadows) * 0.25;
  syncFxUI();
}

/* ------------------------------------------------------------------ render loop */
// A worker timer keeps ticking when the window is in the background (rAF and page timers get throttled).
let ticker = null, frameNo = 0, lastTick = 0, tickMs = 33;
function startTicker() {
  tickMs = Math.round(1000 / QUALITY[s.quality].fps);
  if (!ticker) {
    const src = 'let id=null;onmessage=e=>{clearInterval(id);id=e.data>0?setInterval(()=>postMessage(0),e.data):null;}';
    ticker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    ticker.onmessage = tick;
  }
  ticker.postMessage(tickMs);
}
function tick() {
  if (ROLE !== 'host') return;
  const now = performance.now();
  if (now - lastTick < tickMs * 0.5) return; // drop backlog
  lastTick = now;
  frameNo++;
  frame();
  enhance();
  if (miniOn && frameNo % 2 === 0) drawMini();
  if (frameNo % 15 === 0 && setupMini.check) setupMini.check(); // e.g. the panel grew without scrolling
  if (frameNo % 3 === 0) meters();
  if (frameNo % Math.round(1000 / tickMs) === 0) { autoLight(); everySecond(); }
}
/* Floating preview: when the big preview scrolls out of sight (phones, small windows), a small
   copy follows you while you change layout, cameras, enhancer… Tap it to jump back up. */
let miniOn = false, miniClosed = false, programVisible = true, miniCtx = null;
function setupMini() {
  const box = $('#miniPreview');
  miniCtx = $('#miniCanvas').getContext('2d');
  const update = () => {
    miniOn = ROLE === 'host' && !programVisible && !miniClosed;
    box.hidden = !miniOn;
  };
  const check = () => {
    const r = out.getBoundingClientRect();
    const seen = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0); // visible height of the big preview
    const vis = r.height > 0 && seen > r.height * 0.25;
    if (vis === programVisible) return;
    programVisible = vis;
    if (vis) miniClosed = false; // show it again next time you scroll down
    update();
  };
  addEventListener('scroll', check, { passive: true });
  addEventListener('resize', check);
  setupMini.check = check;
  $('#miniCanvas').onclick = () => out.scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('#miniClose').onclick = () => { miniClosed = true; update(); };
  setupMini.update = update;
}
function drawMini() {
  const c = miniCtx.canvas;
  miniCtx.drawImage(out, 0, 0, c.width, c.height);
  $('#miniLabel').textContent = live && live.started ? '🔴 LIVE' : s.demo ? 'Preview · example' : 'Live preview';
}

function meters() {
  for (const id in ch) {
    const c = ch[id];
    if (!c.meterEl) continue;
    c.an.getFloatTimeDomainData(c.buf);
    let sum = 0;
    for (let i = 0; i < c.buf.length; i++) sum += c.buf[i] * c.buf[i];
    const db = 20 * Math.log10(Math.sqrt(sum / c.buf.length) + 1e-8);
    c.meterEl.style.width = clamp((db + 60) / 60, 0, 1) * 100 + '%';
    c.meterEl.classList.toggle('hot', db > -6);
  }
}
function everySecond() {
  if (live && live.started) $('#liveTime').textContent = fmtTime(Date.now() - live.started);
  recTick();
  if (ROLE === 'host') syncShutter();
}

/* ------------------------------------------------------------------ go live */
let live = null, recFile = null;
function pickMime() {
  const list = ['video/webm;codecs=h264,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
  return list.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}
function outputStream() { return new MediaStream([programTrack(), dest.stream.getAudioTracks()[0]]); }

/* Where one "Go live" sends the stream: my channel (YouTube sign-in or stream key) plus the
   channel of every player who ticked "Also go live on my channel". */
function checkDestination() {
  if (!s.platform) throw new Error('Pick where to go live.');
  if (useYouTubeAccount()) {
    if (!ytState.connected) throw new Error('Press “Sign in with Google” and pick your Gmail account.');
    return;
  }
  if (!$('#streamKey').value.trim()) throw new Error(`Paste your ${PLATFORMS[s.platform].name} stream key.`);
  const rtmp = $('#rtmpSel').value === 'custom' ? $('#rtmpCustom').value.trim() : $('#rtmpSel').value;
  if (!rtmp) throw new Error('Enter the RTMP server address.');
}
async function resolveTargets() {
  checkDestination();
  const useAccount = useYouTubeAccount();
  const r = await api('/live/targets', { party, useAccount, title: $('#ytTitle').value.trim(), privacy: $('#ytPrivacy').value });
  for (const w of r.warnings || []) toast(w, 9000);
  const mine = r.targets.filter((t) => t.mine);
  const others = r.targets.filter((t) => !t.mine);
  if (!useAccount) {
    const rtmp = $('#rtmpSel').value === 'custom' ? $('#rtmpCustom').value.trim() : $('#rtmpSel').value;
    mine.push({ url: rtmp, key: $('#streamKey').value.trim() });
  }
  return {
    targets: [...mine, ...others].map((t) => ({ url: t.url, key: t.key })),
    watchUrl: (mine[0] && mine[0].watchUrl) || null,
    also: others.map((t) => t.owner),
  };
}

let goingLive = false;
async function goLive() {
  if (live || goingLive) return;
  if (!window.MediaRecorder) return toast('This device cannot encode video. Use the Windows app or Chrome.');
  let dest, watchUrl = null;
  try { checkDestination(); } catch (e) { return toast(e.message); }
  goingLive = true;
  setLiveUI('starting');
  try {
    dest = await resolveTargets();
    watchUrl = dest.watchUrl;
  } catch (e) {
    goingLive = false;
    setLiveUI('off');
    return toast(e.message, 10000);
  }
  goingLive = false;
  if (dest.also.length) toast(`Also going live on ${dest.also.join(', ')}'s channel`);
  await ac.resume();
  if (watchUrl) { $('#watchLink').href = watchUrl; }

  // The Windows app relays from this PC (bundled FFmpeg); website and phones relay through the online server.
  const nativeInfo = NATIVE ? await NATIVE.info() : null;
  const q = QUALITY[s.quality];
  let rec;
  try {
    rec = new MediaRecorder(outputStream(), {
      mimeType: pickMime(), videoBitsPerSecond: q.vb * 2000, audioBitsPerSecond: 192000,
      videoKeyFrameIntervalDuration: 2000, // YouTube wants a keyframe at least every 4 s
    });
  } catch (e) {
    setLiveUI('off');
    return toast('Could not start the encoder: ' + e.message);
  }
  const ws = new WebSocket(nativeInfo ? nativeInfo.ingest : wsUrl('/ingest'));
  live = { rec, ws, started: 0, stopping: false };
  $('#liveLog').hidden = true;
  setLiveUI('starting');

  ws.onopen = () => ws.send(JSON.stringify({
    type: 'start', token, secret: nativeInfo && nativeInfo.secret,
    targets: dest.targets, videoBitrate: q.vb, fps: q.fps, mime: rec.mimeType,
  }));
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'ready') {
      rec.start(250);
    } else if (m.type === 'status') {
      if (live && !live.started && m.fps !== null) {
        live.started = Date.now();
        setLiveUI('live');
        $('#watchLink').hidden = !watchUrl;
        toast('You are live! Viewers see it in about 15 seconds.');
      }
      const slow = (m.speed !== null && m.speed < 0.95) || ws.bufferedAmount > 4e6;
      const st = $('#stats');
      st.className = 'stats host-only ' + (slow ? 'bad' : 'live');
      st.textContent = `LIVE · ${Math.round(m.fps || 0)} fps` + (m.kbps ? ` · ${Math.round(m.kbps)} kbps` : '') +
        (slow ? ' · ⚠ falling behind – pick a lower quality or close other apps' : ' · healthy');
    } else if (m.type === 'ended' || m.type === 'error') {
      if (live && !live.stopping) {
        toast(m.message, 8000);
        if (m.log) { $('#liveLog').hidden = false; $('#liveLog').textContent = m.message + '\n\n' + m.log; }
      }
      endLive();
    }
  };
  ws.onclose = () => endLive();
  rec.ondataavailable = (e) => { if (e.data.size && ws.readyState === 1) ws.send(e.data); };
  rec.onstop = () => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'stop' })); };
}
function stopLive() {
  if (!live) return;
  live.stopping = true;
  if (live.rec.state !== 'inactive') live.rec.stop();
  else endLive();
  const l = live;
  setTimeout(() => { if (live === l) endLive(); }, 10000);
}
function endLive() {
  if (!live) return;
  const l = live;
  live = null;
  try { if (l.rec.state !== 'inactive') l.rec.stop(); } catch {}
  try { l.ws.close(); } catch {}
  setLiveUI('off');
}
function setLiveUI(state) {
  setTimeout(syncShutter);
  $('#liveBtn').hidden = state !== 'off';
  $('#stopBtn').hidden = state === 'off';
  $('#stopBtn').textContent = state === 'starting' ? 'Connecting… (cancel)' : '■ End stream';
  $('#livePill').hidden = state !== 'live';
  $('#liveTime').textContent = '0:00';
  if (state === 'off') $('#watchLink').hidden = true;
  $('#ytConnect').disabled = $('#ytDisconnect').disabled = $('#useKey').disabled = state !== 'off';
  $('#qualitySel').disabled = state !== 'off' || !!recFile;
  $('#streamKey').disabled = $('#rtmpSel').disabled = $('#rtmpCustom').disabled = state !== 'off';
  if (state === 'off') { $('#stats').className = 'stats host-only'; $('#stats').textContent = 'Preview · not live'; }
  if (state === 'starting') $('#stats').textContent = 'Connecting…';
}

/* ------------------------------------------------------------------ record a video
   Records the finished picture + mix (what the preview shows) to a file, like a screen recording.
   Where it goes, best first:
     1. a folder you choose (computer: Chrome/Edge/Windows app) – written to disk while recording,
        so long recordings don't fill the memory and a crash still leaves the file;
     2. the Android app: Documents › Asura Streaming (asks for storage permission once);
     3. otherwise: kept in memory and downloaded when you stop. */
const REC_BITS = { high: 3000, normal: 1600, small: 800 }; // × stream kbps → bits per second
const PHONE_FS = (() => {
  const c = window.Capacitor;
  try { return c && c.isNativePlatform && c.isNativePlatform() && c.Plugins && c.Plugins.Filesystem ? c.Plugins.Filesystem : null; } catch { return null; }
})();
const CAN_PICK_FOLDER = !!window.showDirectoryPicker && !PHONE_FS;
let recDir = null; // FileSystemDirectoryHandle
const recordings = [];

function pickRecMime() {
  const list = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4',
    'video/webm;codecs=h264,opus', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  return list.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}
function fmtSize(n) { return n > 1e9 ? (n / 1e9).toFixed(2) + ' GB' : (n / 1e6).toFixed(1) + ' MB'; }

// the chosen folder is remembered on this device (IndexedDB)
function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('asura', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
    };
  });
}
async function loadRecFolder() {
  if (!CAN_PICK_FOLDER) return renderRecWhere();
  try { recDir = (await idb('readonly', (st) => st.get('recDir'))) || null; } catch { recDir = null; }
  renderRecWhere();
}
async function chooseRecFolder() {
  if (PHONE_FS) {
    try { await PHONE_FS.requestPermissions(); toast('Recordings are saved in Documents › Asura Streaming.'); } catch { toast('Storage permission was not given.'); }
    return renderRecWhere();
  }
  if (!CAN_PICK_FOLDER) return toast('This browser can\'t pick a folder – recordings go to your Downloads folder when you stop. Chrome or Edge can save straight into a folder.', 8000);
  try {
    recDir = await window.showDirectoryPicker({ id: 'asura-recordings', mode: 'readwrite', startIn: 'videos' });
    await idb('readwrite', (st) => st.put(recDir, 'recDir')).catch(() => {});
    toast(`Recordings will be saved in “${recDir.name}”.`);
  } catch (e) {
    if (e.name !== 'AbortError') toast('Could not use that folder: ' + e.message, 8000);
  }
  renderRecWhere();
}
function renderRecWhere() {
  const el = $('#recWhere');
  if (PHONE_FS) { el.textContent = 'Saving to: Documents › Asura Streaming (on this phone)'; $('#recFolderBtn').textContent = '📁 Allow saving to this phone'; return; }
  if (recDir) { el.textContent = `Saving to: 📁 ${recDir.name} (written while recording)`; $('#recFolderBtn').textContent = '📁 Change folder'; return; }
  el.textContent = CAN_PICK_FOLDER
    ? 'No folder chosen yet – recordings will download to your Downloads folder when you stop. Choose a folder to save straight into it.'
    : 'Recordings download to your Downloads folder when you stop.';
}

// One place to put the video bytes, whichever saving method is used.
async function openRecSink(name, mime) {
  if (recDir) {
    let perm = await recDir.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted') perm = await recDir.requestPermission({ mode: 'readwrite' });
    if (perm === 'granted') {
      const fh = await recDir.getFileHandle(name, { create: true });
      const w = await fh.createWritable();
      let chain = Promise.resolve();
      let size = 0;
      return {
        where: `📁 ${recDir.name}`,
        write: (blob) => { size += blob.size; chain = chain.then(() => w.write(blob)); return chain; },
        close: async (index) => {
          await chain;
          if (index) {
            await w.write({ type: 'write', position: size, data: index.tail });
            for (const p of index.patches) await w.write({ type: 'write', position: p.offset, data: p.bytes });
          }
          await w.close();
          return { open: async () => URL.createObjectURL(await fh.getFile()) };
        },
      };
    }
    toast('No permission for the folder – this recording will download when you stop.', 8000);
  }
  if (PHONE_FS) {
    const path = `Asura Streaming/${name}`;
    const opt = { path, directory: 'DOCUMENTS' };
    try { await PHONE_FS.requestPermissions(); } catch {}
    await PHONE_FS.writeFile({ ...opt, data: '', recursive: true });
    let chain = Promise.resolve();
    // the file type can contain commas (codecs=avc1…,mp4a…), so cut at "base64," and not at the first comma
    const b64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => { const u = String(r.result), i = u.indexOf('base64,'); res(i < 0 ? '' : u.slice(i + 7)); }; r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
    return {
      where: 'Documents › Asura Streaming',
      write: (blob) => { chain = chain.then(async () => PHONE_FS.appendFile({ ...opt, data: await b64(blob) })); return chain; },
      close: async (index) => {
        await chain;
        if (!index) return null;
        try {
          const { uri } = await PHONE_FS.getUri(opt);
          await GC.patchRecording({
            uri,
            tail: await b64(new Blob([index.tail])),
            offsets: index.patches.map((p) => p.offset),
          });
        } catch (e) {
          console.warn('Could not finalise the recording', e);
          toast('Update the Android app: this version saves videos that some players stop after a second. VLC plays them fully.', 12000);
        }
        return null;
      },
    };
  }
  const chunks = [];
  return {
    where: 'Downloads',
    write: (blob) => { chunks.push(blob); return Promise.resolve(); },
    close: async (index) => {
      let parts = chunks;
      if (index) {
        const all = new Blob(chunks);
        parts = [];
        let at = 0;
        for (const p of index.patches) { parts.push(all.slice(at, p.offset), p.bytes); at = p.offset + p.bytes.length; }
        parts.push(all.slice(at), index.tail);
      }
      const url = URL.createObjectURL(new Blob(parts, { type: mime }));
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      return { open: async () => url };
    },
  };
}

async function toggleRecord() {
  if (recFile) return stopRecording();
  if (!window.MediaRecorder) return toast('This device cannot record video.');
  await ac.resume();
  const mime = pickRecMime();
  const ext = mime.includes('mp4') ? 'mp4' : 'webm';
  const name = `Asura ${new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '-')}.${ext}`;
  let sink, rec;
  try {
    sink = await openRecSink(name, mime);
    rec = new MediaRecorder(outputStream(), {
      mimeType: mime, audioBitsPerSecond: 192000,
      videoBitsPerSecond: QUALITY[s.quality].vb * (REC_BITS[$('#recQuality').value] || REC_BITS.normal),
      videoKeyFrameIntervalDuration: 2000, // MP4 is only handed over in pieces at keyframes: without this it all sits in memory until Stop
    });
  } catch (e) {
    return toast('Could not start recording: ' + e.message, 8000);
  }
  const fix = ext === 'mp4' ? createMp4Fixer() : null; // makes the saved file play in every player (mp4fix.js)
  const r = (recFile = { rec, sink, name, t0: Date.now(), size: 0, failed: false, indexing: Promise.resolve() });
  rec.onerror = (e) => toast('The recorder stopped with an error: ' + ((e.error && e.error.message) || 'unknown') + '. Try a lower quality.', 10000);
  rec.ondataavailable = (e) => {
    if (!e.data.size) return;
    r.size += e.data.size;
    if (fix) r.indexing = r.indexing.then(async () => fix.push(new Uint8Array(await e.data.arrayBuffer()))).catch(() => { r.unindexed = true; });
    sink.write(e.data).catch((err) => {
      if (r.failed) return;
      r.failed = true;
      toast('Saving stopped: ' + err.message + ' (disk full?)', 10000);
      stopRecording();
    });
  };
  rec.onstop = async () => {
    const dur = Date.now() - r.t0;
    recFile = null;
    setRecUI(false);
    let saved = null;
    let index = null;
    try { await r.indexing; index = fix && !r.failed && !r.unindexed ? fix.finish() : null; } catch (e) { console.warn(e); }
    if (fix && !r.failed && !index) toast('This recording could not be finished properly. Some players stop it early – VLC plays it fully.', 12000);
    try { saved = await sink.close(index); } catch (e) { toast('Could not finish the file: ' + e.message, 10000); }
    recordings.unshift({ name, size: r.size, dur, where: sink.where, saved });
    renderRecList();
    toast(`Recording saved (${fmtTime(dur)}, ${fmtSize(r.size)}) → ${sink.where}`, 7000);
  };
  rec.start(1000);
  setRecUI(true);
  if (s.demo) toast('“Show example” is on, so the sample games and faces are being recorded too. Untick it for a real recording.', 8000);
  $('#recFileName').textContent = `${name} → ${sink.where}`;
}
function stopRecording() {
  if (recFile && recFile.rec.state !== 'inactive') recFile.rec.stop();
}
function setRecUI(on) {
  setTimeout(syncShutter);
  $('#recPill').hidden = !on;
  $('#recStatus').hidden = !on;
  $('#recTime').textContent = $('#recClock').textContent = '0:00';
  $('#recSize').textContent = '0 MB';
  $('#recBtn').textContent = on ? '■ Stop recording & save' : '⏺ Start recording';
  $('#recBtn').classList.toggle('danger', on);
  $('#recBtn').classList.toggle('primary', !on);
  $('#recQuality').disabled = $('#recFolderBtn').disabled = on;
  $('#qualitySel').disabled = on || !!live;
}
function recTick() {
  if (!recFile) return;
  const t = fmtTime(Date.now() - recFile.t0);
  $('#recTime').textContent = $('#recClock').textContent = t;
  $('#recSize').textContent = fmtSize(recFile.size);
}
function renderRecList() {
  const ul = $('#recList');
  ul.innerHTML = '';
  for (const r of recordings) {
    const li = document.createElement('li');
    li.innerHTML = '<span></span><small></small>';
    li.querySelector('span').textContent = '🎞 ' + r.name;
    li.querySelector('span').title = `${r.name} – ${r.where}`;
    li.querySelector('small').textContent = `${fmtTime(r.dur)} · ${fmtSize(r.size)}`;
    if (r.saved && r.saved.open) {
      const b = document.createElement('button');
      b.className = 'ghost sm';
      b.textContent = '▶ Watch';
      b.onclick = async () => { const url = await r.saved.open(); window.open(url, '_blank'); };
      li.appendChild(b);
    }
    ul.appendChild(li);
  }
}

function setQuality(q) {
  if (live || recFile) { $('#qualitySel').value = s.quality; return toast('Stop streaming/recording before changing quality.'); }
  s.quality = q;
  saveSettings();
  sizeCanvases();
  const old = programStream;
  programStream = out.captureStream(QUALITY[q].fps);
  for (const p of peers.values()) {
    const t = p.pc && p.pc.getTransceivers()[4];
    if (t && p.slot === 'friend') t.sender.replaceTrack(programTrack()).catch(() => {});
  }
  stopStream(old);
  startTicker();
}

function setShape(vertical) {
  if (live || recFile) { $('#shapeSel').value = s.vertical ? 'port' : 'land'; return toast('Stop streaming/recording before changing the picture shape.'); }
  s.vertical = !!vertical;
  $('#shapeSel').value = s.vertical ? 'port' : 'land';
  setQuality(s.quality);
  syncRail();
  toast(s.vertical ? 'Portrait 9:16 – for Shorts, TikTok and Reels' : 'Landscape 16:9', 2500);
}
const KEY_HINTS = {
  'live.twitch.tv': 'Get your key: Twitch → Creator Dashboard → Settings → Stream → copy “Primary Stream key”.',
  'facebook.com': 'Get your key: Facebook → Live video → Streaming software → copy “Stream key”.',
  'live-video.net': 'Get your key: Kick → Creator Dashboard → Settings → Stream URL & Key → copy “Stream Key”.',
  custom: 'Paste the server address and stream key from your streaming service.',
};
function renderKeyHint() {
  const v = $('#rtmpSel').value;
  const k = Object.keys(KEY_HINTS).find((x) => v === x || v.includes(x));
  $('#keyHint').textContent = k ? KEY_HINTS[k] : 'Get your key: YouTube Studio → Create → Go live → Stream → copy “Stream key”.';
}

/* ------------------------------------------------------------------ where to go live (PRISM-style picker) */
const PLATFORMS = {
  youtube: { name: 'YouTube', rtmp: 'rtmp://a.rtmp.youtube.com/live2' },
  twitch: { name: 'Twitch', rtmp: 'rtmp://live.twitch.tv/app' },
  facebook: { name: 'Facebook', rtmp: 'rtmps://live-api-s.facebook.com:443/rtmp' },
  kick: { name: 'Kick', rtmp: 'rtmps://fa723fc1b171.global-contribute.live-video.net:443/app' },
  custom: { name: 'your service', rtmp: 'custom' },
};
function setPlatform(name) {
  if (!PLATFORMS[name]) name = '';
  s.platform = name;
  saveSettings();
  for (const b of $$('#platGrid button')) b.classList.toggle('on', b.dataset.plat === name);
  $('#platBody').hidden = !name;
  if (!name) return renderDest();
  const sel = $('#rtmpSel');
  const keep = name === 'youtube' && sel.value.includes('youtube.com');
  if (!keep) sel.value = PLATFORMS[name].rtmp;
  s.rtmp = sel.value;
  $('#rtmpCustom').hidden = name !== 'custom';
  // each service has its own stream key (the old single key counts as YouTube's)
  const old = localStorage.getItem('asura.key');
  if (old && !localStorage.getItem('asura.key.youtube')) { localStorage.setItem('asura.key.youtube', old); localStorage.removeItem('asura.key'); }
  $('#streamKey').value = localStorage.getItem('asura.key.' + name) || '';
  renderKeyHint();
  renderYouTube();
  renderDest();
}
// the dock button shows where the stream goes
function renderDest() {
  const p = PLATFORMS[s.platform];
  const b = $('#dockDest');
  b.querySelector('i').textContent = p ? { youtube: '▶', twitch: 't', facebook: 'f', kick: 'k', custom: '⋯' }[s.platform] : '📡';
  b.querySelector('i').className = p ? 'pl ' + { youtube: 'yt', twitch: 'tw', facebook: 'fb', kick: 'kk', custom: 'cu' }[s.platform] : '';
  b.querySelector('span').textContent = p ? (s.platform === 'custom' ? 'Other' : p.name) : 'Where?';
}
function bindPlatforms() {
  for (const b of $$('#platGrid button')) b.onclick = () => { if (!live && gcState === 'off') setPlatform(b.dataset.plat); };
  if (!s.platform && localStorage.getItem('asura.key')) {
    const r = s.rtmp || '';
    s.platform = r === 'custom' ? 'custom' : r.includes('twitch') ? 'twitch' : r.includes('facebook') ? 'facebook' : r.includes('live-video.net') ? 'kick' : 'youtube';
  }
  setPlatform(s.platform);
}
// "Go live now" in the panel: same as the big button
async function goLiveNow() {
  try { checkDestination(); } catch (e) { return toast(e.message); }
  closeSheet();
  if (!(await countdown())) return;
  if (mode === 'game') gcStartHost(); else goLive();
}

/* ------------------------------------------------------------------ Sign in with YouTube */
let ytState = { available: false, connected: false, channelTitle: null };
let ytPoll = null;
let liveAfterSignIn = false; // signed in from the Go live panel: go live straight away
async function loadYouTube() {
  try { ytState = await api('/youtube/status'); } catch { return; }
  renderYouTube();
}
function useYouTubeAccount() { return s.platform === 'youtube' && ytState.available && !$('#useKey').checked; }
function renderYouTube() {
  // already signed in with Google from before: YouTube is the service, no need to pick it again
  if (ytState.connected && !s.platform) return setPlatform('youtube');
  $('#ytBox').hidden = !ytState.available || s.platform !== 'youtube';
  $('#ytOff').hidden = ytState.connected;
  $('#ytOn').hidden = !ytState.connected;
  $('#ytChannel').textContent = ytState.channelTitle || '';
  $('#keyBox').hidden = useYouTubeAccount();
  $('#guestYtConnect').hidden = !ytState.available || ytState.connected;
  if (ytState.connected) {
    clearInterval(ytPoll); ytPoll = null;
    if (liveAfterSignIn) { liveAfterSignIn = false; if (!live && !goingLive && gcState === 'off') goLiveNow(); }
  }
}
// Google does not allow sign-in inside embedded app windows, so open the system browser.
function openExternal(url) {
  const cap = window.Capacitor;
  if (cap && cap.Plugins && cap.Plugins.Browser) return cap.Plugins.Browser.open({ url });
  window.open(url, '_blank', 'noopener');
}
function bindYouTubeUI() {
  $('#useKey').checked = !!s.useKey;
  $('#ytTitle').value = s.ytTitle || '';
  $('#ytPrivacy').value = s.ytPrivacy || 'public';
  $('#useKey').onchange = () => { s.useKey = $('#useKey').checked; saveSettings(); renderYouTube(); };
  $('#ytTitle').oninput = () => { s.ytTitle = $('#ytTitle').value; saveSettings(); };
  $('#ytPrivacy').onchange = () => { s.ytPrivacy = $('#ytPrivacy').value; saveSettings(); };
  $('#ytConnect').onclick = async () => {
    try {
      const r = await api('/youtube/start', {});
      openExternal(r.url);
      liveAfterSignIn = ROLE === 'host';
      toast('Pick your Gmail account in the browser that opened and allow YouTube. You go live as soon as you come back.', 9000);
      clearInterval(ytPoll);
      const until = Date.now() + 5 * 60 * 1000;
      ytPoll = setInterval(() => { if (Date.now() > until) { clearInterval(ytPoll); ytPoll = null; } loadYouTube(); }, 2500);
    } catch (e) {
      toast(e.message);
    }
  };
  $('#ytDisconnect').onclick = async () => {
    if (!confirm(`Disconnect the YouTube channel “${ytState.channelTitle}” from Asura Streaming?`)) return;
    await api('/youtube/disconnect', {}).catch(() => {});
    loadYouTube();
  };
}

/* ------------------------------------------------------------------ phone game streaming (Android app)
   The native GameCapture plugin records the phone screen (the game), game sound, mic and a
   floating selfie-camera bubble and sends it to the server. Host: the server sends it to YouTube
   (combined with player 2's phone game when they send theirs). Player 2: waits in the server
   and joins the host's stream when the host goes live. */
const GC = (() => {
  const c = window.Capacitor;
  try {
    return c && c.isNativePlatform && c.isNativePlatform() && c.getPlatform() === 'android' && c.Plugins && c.Plugins.GameCapture ? c.Plugins.GameCapture : null;
  } catch { return null; }
})();
let gcState = 'off'; // off | starting | connecting | standby | live
let gcRole = null;
let friendFeedReady = false;
let friendFeedName = '';
const coStreamers = new Map(); // userId -> username (host view)

function setGcUI(state, text) {
  gcState = state;
  setTimeout(syncShutter);
  const busy = state !== 'off';
  $('#gcStart').hidden = busy;
  $('#gcStop').hidden = !busy || gcRole !== 'host';
  $('#gcSend').hidden = busy;
  $('#gcSendStop').hidden = !busy || gcRole !== 'guest';
  for (const id of ['#gcCam', '#gcMic', '#gcGame', '#gcLayout', '#gcQuality', '#gcgCam', '#gcgMic']) $(id).disabled = busy;
  if (!busy) $('#gcWatch').hidden = true;
  if (text !== undefined) $(gcRole === 'guest' ? '#gcGuestStatus' : '#gcStatus').textContent = text;
}

function renderFriendFeed() {
  const el = $('#friendFeed');
  el.textContent = friendFeedReady
    ? `✓ ${friendFeedName}'s phone game is connected – it goes into the split screen`
    : 'Friend\'s phone game: not connected (a friend presses “Send my phone game”)';
  el.classList.toggle('on', friendFeedReady);
}

function renderCoTargets() {
  const el = $('#coTargets');
  const names = [...coStreamers.values()];
  el.hidden = !names.length;
  el.textContent = names.length ? `✓ Also goes live on ${names.join(', ')}'s channel` : '';
}

async function gcStartHost() {
  if (!GC || gcState !== 'off') return;
  gcRole = 'host';
  let dest;
  try { checkDestination(); } catch (e) { return toast(e.message); }
  setGcUI('starting', 'Getting YouTube ready…');
  try { dest = await resolveTargets(); } catch (e) { setGcUI('off', ''); return toast(e.message, 10000); }
  const hd = $('#gcQuality').value === '1080';
  const outBitrate = hd ? 6500 : 4000;
  const duo = friendFeedReady;
  const start = {
    type: 'start', token, mode: 'duo', party, layout: $('#gcLayout').value, fps: 30,
    videoBitrate: outBitrate, mime: 'video/x-flv; codecs="avc1, mp4a"', targets: dest.targets,
  };
  if (dest.watchUrl) $('#gcWatch').href = dest.watchUrl;
  try {
    const r = await GC.start({
      wsUrl: wsUrl('/ingest'), start, height: hd ? 1080 : 720, fps: 30,
      videoBitrate: duo ? (hd ? 4500 : 3000) : outBitrate, // with a split screen the server re-encodes anyway
      gameAudio: $('#gcGame').checked, mic: $('#gcMic').checked, cameraBubble: $('#gcCam').checked,
    });
    setGcUI('connecting', 'Connecting to YouTube… now open your game.');
    if (dest.also.length) toast(`Also going live on ${dest.also.join(', ')}'s channel`);
    afterGcStart(r, $('#gcCam').checked);
  } catch (e) {
    setGcUI('off', '');
    toast(e.message || String(e), 8000);
  }
}

async function gcStartGuest() {
  if (!GC || gcState !== 'off' || !party) return;
  gcRole = 'guest';
  setGcUI('starting', 'Starting…');
  try {
    const r = await GC.start({
      wsUrl: wsUrl('/ingest'),
      start: { type: 'start', token, mode: 'feed', party, mime: 'video/x-flv' },
      height: 720, fps: 30, videoBitrate: 3000,
      gameAudio: true, mic: $('#gcgMic').checked, cameraBubble: $('#gcgCam').checked,
    });
    setGcUI('connecting', 'Connecting… now open your game.');
    afterGcStart(r, $('#gcgCam').checked);
  } catch (e) {
    setGcUI('off', '');
    toast(e.message || String(e), 8000);
  }
}

function afterGcStart(r, wantedCam) {
  if (r && !r.audio) toast('Microphone permission is off, so there is no game sound or mic.', 8000);
  else if (r && !r.gameAudio) toast('This phone can\'t record game sound (Android 10 or newer is needed). Your mic still works.', 8000);
  if (wantedCam && r && !r.cameraBubble) {
    if (confirm('The selfie camera bubble needs “Display over other apps”. Open that setting now? (Turn it on, come back, and start again to get the bubble.)')) GC.openOverlaySettings();
  }
}

function gcStop() {
  if (GC && gcState !== 'off') GC.stop();
}

function bindGameCapture() {
  if (!GC) return;
  document.body.classList.add('has-gc');
  $('#gcStart').onclick = gcStartHost;
  $('#gcStop').onclick = gcStop;
  $('#gcSend').onclick = gcStartGuest;
  $('#gcSendStop').onclick = gcStop;
  GC.addListener('state', (e) => {
    if (gcRole === 'studio') { // "Share game screen" in the studio
      if (e.state === 'live' || e.state === 'standby') { gcState = e.state; local.phoneScreen = e.state; }
      else if (e.state === 'connecting') gcState = 'connecting';
      else {
        gcState = 'off';
        gcRole = null;
        local.phoneScreen = null;
        if (e.state === 'error' && e.message) toast(e.message, 9000);
      }
      sourcesChanged();
      return;
    }
    const host = gcRole === 'host';
    switch (e.state) {
      case 'connecting': setGcUI('connecting'); break;
      case 'standby': setGcUI('standby', '✓ Ready. Your game joins the stream when the host goes live.'); break;
      case 'live':
        setGcUI('live', host ? '● LIVE – YouTube shows it in about 15 seconds.' : '● Your game is in the live stream!');
        if (host && $('#gcWatch').getAttribute('href') !== '#') $('#gcWatch').hidden = false;
        break;
      default: // ended | stopped | error
        setGcUI('off', e.state === 'error' ? '⚠ ' + (e.message || 'Stopped') : 'Stopped.');
        if (e.message) toast(e.message, 9000);
        $('#gcWatch').setAttribute('href', '#');
        gcRole = null;
    }
  });
  GC.addListener('status', (m) => {
    if (gcRole !== 'host' || gcState === 'off') return;
    const slow = m.speed !== null && m.speed !== undefined && m.speed < 0.95;
    $('#gcStatus').textContent = `● LIVE · ${Math.round(m.fps || 0)} fps · ${Math.round(m.kbps || 0)} kbps` + (slow ? ' · ⚠ upload too slow – pick 720p' : '');
  });
  GC.addListener('local', (m) => {
    if (gcRole === 'guest' && gcState === 'live') $('#gcGuestStatus').textContent = `● Your game is in the live stream · ${m.localFps} fps` + (m.queued > 1500000 ? ' · ⚠ slow upload' : '');
  });
  GC.addListener('notice', (m) => toast(m.message, 8000));
  GC.isSupported().then((r) => { if (r.running) toast('A phone stream is still running – stop it from the notification.'); }).catch(() => {});
}

function bindCoStream() {
  $('#coStream').onchange = () => {
    const on = $('#coStream').checked;
    if (on && !ytState.connected) {
      $('#coStream').checked = false;
      if (!ytState.available) return toast('YouTube sign-in is not set up on this server yet.');
      $('#guestYtConnect').hidden = false;
      return toast('Sign in with YouTube first, then tick this again.');
    }
    if (party) nsend({ type: 'co-stream', party, on });
  };
  $('#guestYtConnect').onclick = () => $('#ytConnect').click();
}

/* ------------------------------------------------------------------ host UI */
function syncFxUI() {
  for (const inp of $$('[data-fx]')) {
    const v = s.fx[inp.dataset.fx];
    inp.value = v;
    inp.parentElement.querySelector('output').textContent = (+v).toFixed(2);
  }
  $('#autoLight').checked = !!s.fx.auto;
}
function syncHostUI() {
  $$('#layoutSeg button').forEach((b) => b.classList.toggle('on', b.dataset.layout === s.layout));
  $('#freeHint').hidden = s.layout !== 'free';
  $$('[data-preset]').forEach((b) => b.classList.toggle('on', b.dataset.preset === s.preset));
  $('#fitSel').value = s.fit;
  $('#shapeSel').value = s.vertical ? 'port' : 'land';
  $('#tickerText').value = s.ticker;
  $('#brbText').value = s.brbText;
  $('#logoPos').value = s.logoPos;
  $('#showClock').checked = !!s.clock;
  $('#countdownOn').checked = !!s.countdown;
  $('#camShape').value = s.camShape;
  $('#camSize').value = s.camSize;
  $('#smooth').value = s.smooth;
  $('#titleText').value = s.title;
  $('#showNames').checked = s.names;
  $('#mirrorCam').checked = s.mirror;
  $('#monitorFriend').checked = s.monitorFriend;
  $('#qualitySel').value = s.quality;
  syncFxUI();
}
function bindHostUI() {
  $$('#layoutSeg button').forEach((b) => (b.onclick = () => {
    s.layout = b.dataset.layout;
    saveSettings();
    syncHostUI();
    if (s.layout === 'free') toast('Drag the screens on the preview to place them. Drag a corner ◢ to resize.', 5000);
  }));
  $('#freeReset').onclick = () => { s.free = {}; s.freeZ = []; saveSettings(); };
  $$('[data-preset]').forEach((b) => (b.onclick = () => {
    s.preset = b.dataset.preset;
    if (PRESETS[s.preset]) s.fx = { ...PRESETS[s.preset] };
    saveSettings();
    syncHostUI();
  }));
  $$('[data-fx]').forEach((inp) => (inp.oninput = () => {
    s.fx[inp.dataset.fx] = parseFloat(inp.value);
    if (s.preset === 'off') s.preset = 'custom';
    $$('[data-preset]').forEach((b) => b.classList.toggle('on', b.dataset.preset === s.preset));
    inp.parentElement.querySelector('output').textContent = (+inp.value).toFixed(2);
    saveSettings();
  }));
  $('#autoLight').onchange = (e) => { s.fx.auto = e.target.checked; saveSettings(); };
  const bind = (id, key, ev = 'input', get = (el) => el.value) => {
    $(id).addEventListener(ev, (e) => { s[key] = get(e.target); saveSettings(); });
  };
  bind('#fitSel', 'fit', 'change');
  bind('#camShape', 'camShape', 'change');
  bind('#camSize', 'camSize', 'input', (el) => parseFloat(el.value));
  bind('#smooth', 'smooth', 'input', (el) => parseFloat(el.value));
  bind('#titleText', 'title');
  bind('#tickerText', 'ticker');
  bind('#brbText', 'brbText');
  bind('#logoPos', 'logoPos', 'change');
  $('#logoFile').onchange = (e) => setLogoFile(e.target.files[0]);
  $('#logoClear').onclick = () => { localStorage.removeItem('asura.logo'); $('#logoFile').value = ''; loadLogo(); };
  loadLogo();
  bind('#showClock', 'clock', 'change', (el) => el.checked);
  bind('#countdownOn', 'countdown', 'change', (el) => el.checked);
  $('#shapeSel').onchange = (e) => setShape(e.target.value === 'port');
  bind('#showNames', 'names', 'change', (el) => el.checked);
  bind('#mirrorCam', 'mirror', 'change', (el) => el.checked);
  $('#monitorFriend').onchange = (e) => {
    s.monitorFriend = e.target.checked;
    saveSettings();
    for (const f of peers.values()) {
      if (f.slot !== 'friend') continue;
      f.micEl.muted = !s.monitorFriend;
      f.micEl.play().catch(() => {});
    }
  };
  $('#demoMode').checked = !!s.demo;
  $('#demoMode').onchange = (e) => {
    s.demo = e.target.checked;
    saveSettings();
    if (s.demo) toast('Example on: sample games and friends show in the preview only. They never go on the real stream.', 6000);
  };
  setupMini();
  $('#sceneAll').onclick = () => scene('all');
  $('#sceneMe').onclick = () => scene('me');
  $('#sceneFaces').onclick = () => scene('faces');

  // go live
  $('#rememberKey').checked = localStorage.getItem('asura.keyRemember') !== '0';
  const storeKey = () => {
    const k = 'asura.key.' + (s.platform || 'youtube');
    localStorage.setItem('asura.keyRemember', $('#rememberKey').checked ? '1' : '0');
    if ($('#rememberKey').checked) localStorage.setItem(k, $('#streamKey').value.trim());
    else localStorage.removeItem(k);
  };
  $('#streamKey').oninput = storeKey;
  $('#rememberKey').onchange = storeKey;
  $('#showKey').onclick = () => {
    const k = $('#streamKey');
    k.type = k.type === 'password' ? 'text' : 'password';
    $('#showKey').textContent = k.type === 'password' ? 'Show' : 'Hide';
  };
  $('#rtmpSel').value = [...$('#rtmpSel').options].some((o) => o.value === s.rtmp) ? s.rtmp : DEFAULTS.rtmp;
  $('#rtmpCustom').value = s.rtmpCustom;
  $('#rtmpCustom').hidden = $('#rtmpSel').value !== 'custom';
  $('#rtmpSel').onchange = () => { s.rtmp = $('#rtmpSel').value; $('#rtmpCustom').hidden = s.rtmp !== 'custom'; saveSettings(); renderKeyHint(); };
  renderKeyHint();
  $('#rtmpCustom').oninput = () => { s.rtmpCustom = $('#rtmpCustom').value; saveSettings(); };
  $('#qualitySel').onchange = (e) => setQuality(e.target.value);
  $('#liveBtn').onclick = goLiveNow;
  bindPlatforms();
  $('#stopBtn').onclick = stopLive;
  $('#recBtn').onclick = toggleRecord;
  $('#recFolderBtn').onclick = chooseRecFolder;
  loadRecFolder();
}

let hostReady = false;
function initHostOnce() {
  if (hostReady) return;
  hostReady = true;
  initAudio();
  makePerson('me', me ? me.id : 0, me ? me.username : 'Me');
  setupGL();
  sizeCanvases();
  programStream = out.captureStream(QUALITY[s.quality].fps);
  bindHostUI();
  renderMixer();
  bindYouTubeUI();
  syncHostUI();
  loadYouTube();
}

/* ================================================================== GUEST */
let gpc = null, gtx = [], gPending = [], hostProgram = null;

function setConn(text, cls = '') {
  const el = $('#guestConn');
  el.textContent = text;
  el.className = 'conn guest-only ' + cls;
}
function guestSignal(data) {
  if (!data || !gpc) return;
  if (data.type === 'answer') {
    gpc.setRemoteDescription(data.sdp).then(() => {
      for (const c of gPending.splice(0)) gpc.addIceCandidate(c).catch(() => {});
    }).catch((e) => setConn('Connection error: ' + e.message, 'bad'));
  } else if (data.type === 'candidate' && data.candidate) {
    if (gpc.remoteDescription) gpc.addIceCandidate(data.candidate).catch(() => {});
    else gPending.push(data.candidate);
  } else if (data.type === 'quality') {
    gQuality = { screen: data.screen === 'preview' ? 'preview' : 'full', cam: data.cam === 'preview' ? 'preview' : 'full' };
    tuneSenders();
    showAirState(data.onAir || {});
  }
}
let gQuality = { screen: 'full', cam: 'full' };
function showAirState(a) {
  const el = $('#guestAir');
  if (!el) return;
  const on = [a.screen && '🖥 your screen', a.face && '🙂 your face', a.voice && '🎙 your voice', a.game && '🎮 your game sound'].filter(Boolean);
  el.hidden = false;
  el.classList.toggle('on', on.length > 0);
  el.textContent = on.length ? `🔴 On the stream: ${on.join(', ')}` : 'You are off the stream right now – the host can put you on any time.';
}
function closeGuest() {
  try { if (gpc) gpc.close(); } catch {}
  gpc = null;
  gPending = [];
  hostProgram = null;
  updateGuestStage();
}
async function guestCall() {
  closeGuest();
  const pc = (gpc = new RTCPeerConnection({ iceServers: cfg.iceServers }));
  gtx = ['video', 'audio', 'video', 'audio'].map((kind) => pc.addTransceiver(kind, { direction: 'sendonly' }));
  gtx.push(pc.addTransceiver('video', { direction: 'recvonly' }));
  pc.ontrack = (e) => {
    if (e.transceiver === gtx[4]) {
      hostProgram = e.track;
      e.track.onunmute = updateGuestStage;
      updateGuestStage();
    }
  };
  pc.onicecandidate = (e) => { if (e.candidate) sendSignal(hostConn, { type: 'candidate', candidate: e.candidate }); };
  pc.onconnectionstatechange = () => {
    if (gpc !== pc) return;
    const st = pc.connectionState;
    if (st === 'connected') {
      setConn(IS_PHONE_CAM ? 'Connected ✓ – your camera is in the stream. Keep the app open.' : 'Connected ✓ – share your game screen, camera and mic below.', 'good');
      tuneSenders();
    } else if (st === 'failed') setConn('Connection failed. Your networks need a TURN relay – ask the server owner to set one up (see README).', 'bad');
    else if (st === 'disconnected') setConn('Connection interrupted… trying to recover.', 'bad');
  };
  await syncGuestTracks();
  await pc.setLocalDescription(await pc.createOffer());
  sendSignal(hostConn, { type: 'offer', sdp: pc.localDescription });
}
async function syncGuestTracks() {
  if (!gpc) return;
  const tr = [
    local.screen && local.screen.getVideoTracks()[0],
    local.screen && local.screen.getAudioTracks()[0],
    local.cam && local.cam.getVideoTracks()[0],
    local.mic && local.mic.getAudioTracks()[0],
  ];
  await Promise.all(tr.map((t, i) => gtx[i].sender.replaceTrack(t || null).catch(() => {})));
  sendSignal(hostConn, { type: 'status', status: { screen: !!tr[0], phoneScreen: !!local.phoneScreen, cam: !!tr[2], mic: !!tr[3], facing: local.facing } });
}
async function tuneSenders() {
  if (!gpc || !gtx.length) return;
  // off air = small preview for the host's tile; on air = full quality
  const set = async (sender, bitrate, scale, fps) => {
    try {
      const prm = sender.getParameters();
      if (!prm.encodings || !prm.encodings.length) prm.encodings = [{}];
      prm.encodings[0].maxBitrate = bitrate;
      prm.encodings[0].scaleResolutionDownBy = scale;
      if (fps) prm.encodings[0].maxFramerate = fps; else delete prm.encodings[0].maxFramerate;
      await sender.setParameters(prm);
    } catch {}
  };
  const pv = gQuality.screen === 'preview';
  await set(gtx[0].sender, pv ? 250_000 : 6_000_000, pv ? 4 : 1, pv ? 10 : 0); // game screen
  const cv = gQuality.cam === 'preview';
  await set(gtx[2].sender, cv ? 150_000 : 1_500_000, cv ? 3 : 1, cv ? 12 : 0); // camera
}
function setVid(el, track) {
  const cur = el.srcObject && el.srcObject.getVideoTracks()[0];
  if (cur === track) return;
  el.srcObject = track ? new MediaStream([track]) : null;
  if (track) el.play().catch(() => {});
}
function updateGuestStage() {
  const camT = local.cam && local.cam.getVideoTracks()[0];
  const scrT = local.screen && local.screen.getVideoTracks()[0];
  let main = null, mirror = false;
  if (!IS_PHONE_CAM && hostProgram && hostProgram.readyState === 'live' && !hostProgram.muted) main = hostProgram;
  else if (!IS_PHONE_CAM && scrT) main = scrT;
  else if (camT) { main = camT; mirror = local.facing === 'user'; }
  setVid($('#guestMain'), main);
  $('#guestMain').classList.toggle('mirror', mirror);
  const pip = !IS_PHONE_CAM && camT && main !== camT ? camT : null;
  setVid($('#guestPip'), pip);
  $('#guestPip').hidden = !pip;
  $('#guestPip').classList.toggle('mirror', local.facing === 'user');
  $('#guestEmpty').hidden = !!main;
}

/* ================================================================== start */
async function boot() {
  bindAuth();
  bindRecovery();
  checkForUpdate();
  setInterval(checkForUpdate, 6 * 60 * 60 * 1000);
  bindHome();
  bindSourceUI();
  bindStudioUI();
  bindGameCapture();
  bindCoStream();
  if (!token) return setView('auth');
  try {
    const r = await api('/me');
    await afterLogin(r.user);
  } catch (e) {
    setView('auth');
    if (token) { $('#authError').textContent = e.message; $('#authError').hidden = false; }
  }
}
boot();
