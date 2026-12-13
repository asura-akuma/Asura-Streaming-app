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
const CAN_SHARE_SCREEN = NATIVE ? true : !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) && !IS_MOBILE;
if (NATIVE) document.body.classList.add('is-desktop');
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
const CHANNELS = { myGame: 'My game sound', myMic: 'My mic', friendGame: "Friend's game sound", friendMic: "Friend's mic" };
const SLOT_LABEL = { friend: 'Player 2', 'phone-me': 'My phone camera', 'phone-friend': "Player 2's phone camera" };

/* ------------------------------------------------------------------ settings */
const DEFAULTS = {
  layout: 'side', fit: 'cover', camShape: 'circle', camSize: 0.26, smooth: 0.25,
  names: true, title: '', mirror: true, quality: '720p30',
  preset: 'auto', fx: { ...PRESETS.auto },
  vol: { myGame: 1, myMic: 1, friendGame: 1, friendMic: 1 }, mute: {},
  monitorFriend: false, rtmp: 'rtmp://a.rtmp.youtube.com/live2', rtmpCustom: '',
};
const s = loadSettings();
function loadSettings() {
  let v = {};
  try { v = JSON.parse(localStorage.getItem('asura.settings') || '{}') || {}; } catch {}
  const out = { ...DEFAULTS, ...v, fx: { ...DEFAULTS.fx, ...(v.fx || {}) }, vol: { ...DEFAULTS.vol, ...(v.vol || {}) }, mute: { ...(v.mute || {}) } };
  if (!QUALITY[out.quality]) out.quality = DEFAULTS.quality;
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
  if (!r.ok) throw new Error(j.error || 'Something went wrong.');
  return j;
}
async function loadConfig() {
  try { cfg = { ...cfg, ...(await api('/config')) }; } catch {}
}

/* ------------------------------------------------------------------ login */
let authMode = 'login';
function bindAuth() {
  const setMode = (mode) => {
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
    try {
      const r = await api('/' + authMode, { username: $('#authUser').value.trim(), password: $('#authPass').value });
      token = r.token;
      localStorage.setItem('asura.token', token);
      $('#authPass').value = '';
      await afterLogin(r.user);
    } catch (err) {
      $('#authError').textContent = err.message;
      $('#authError').hidden = false;
    } finally {
      btn.disabled = false;
    }
  };
}
async function afterLogin(user) {
  me = user;
  $('#meName').textContent = user.username;
  setView('home');
  connectNet();
  await Promise.all([loadFriends(), loadConfig()]);
}
async function logout(expired) {
  if (ROLE) leaveStudio(true);
  if (!expired) { try { await api('/logout', {}); } catch {} }
  token = '';
  localStorage.removeItem('asura.token');
  me = null;
  friends = [];
  const ws = net;
  net = null;
  if (ws) ws.close();
  hideInvite();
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
      friendFeedReady = !!m.ready;
      renderFriendFeed();
      if (m.ready) toast(`${m.user.username}'s phone game is connected`);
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
      newHostPeer(m.conn, m.slot, m.user.username);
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
  const on = friends.filter((f) => f.status === 'friend' && f.online);
  sel.innerHTML = '';
  if (!on.length) sel.add(new Option('No friends online', ''));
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
  $('#openStudioBtn').onclick = startHosting;
  $('#logoutBtn').onclick = () => logout(false);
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
  loadYouTube();
  if (role === 'host') {
    initHostOnce();
    renderFriendFeed();
    $('#roleBadge').textContent = 'Host';
    renderPeers();
    renderInviteSelect();
    startTicker();
  } else {
    const host = j.host.username;
    $('#roleBadge').textContent = IS_PHONE_CAM ? SLOT_LABEL[SLOT] : `Player 2 · ${host}'s studio`;
    $('#guestTitle').textContent = IS_PHONE_CAM ? '📱 Phone camera' : `In ${host}'s studio`;
    $('#guestHint').textContent = IS_PHONE_CAM
      ? 'Prop the phone up facing you and keep the app open. Use ⟲ Flip to switch cameras.'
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
  if (recFile) recFile.rec.stop();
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
  keepAwake(false);
  document.body.classList.remove('is-host', 'is-guest', 'is-phonecam');
  setView(me ? 'home' : 'auth');
}
function bindStudioUI() {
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
  if (!CAN_SHARE_SCREEN) return toast('Screen sharing works on a computer. Phones can send their camera and mic.');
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
    if (ROLE === 'host') setChannel('myGame', st.getAudioTracks().length ? new MediaStream(st.getAudioTracks()) : null);
    if (!st.getAudioTracks().length) {
      toast(NATIVE ? 'Shared without game sound.' : 'Shared without sound. For game audio choose “Entire screen” and tick “Share system audio”.', 8000);
    }
  } catch (e) {
    if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') toast('Could not share the screen: ' + e.message);
  }
  sourcesChanged();
}
function stopScreen() {
  stopStream(local.screen);
  local.screen = null;
  attach(localScreenEl, []);
  if (ROLE === 'host') setChannel('myGame', null);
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
  } catch (e) {
    toast('Could not open the camera: ' + (e.name === 'NotAllowedError' ? 'permission was denied.' : e.message));
  }
  sourcesChanged();
}
function stopCam() {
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
    if (ROLE === 'host') setChannel('myMic', local.mic);
  } catch (e) {
    toast('Could not open the microphone: ' + (e.name === 'NotAllowedError' ? 'permission was denied.' : e.message));
  }
  sourcesChanged();
}
function stopMic() {
  stopStream(local.mic);
  local.mic = null;
  if (ROLE === 'host') setChannel('myMic', null);
  sourcesChanged();
}

function setState(id, on, text) {
  const el = $(id);
  el.textContent = on ? text || 'on' : 'off';
  el.classList.toggle('on', on);
}
function sourcesChanged() {
  setState('#screenState', !!local.screen, local.screen && !local.screen.getAudioTracks().length ? 'on · no sound' : 'on · with sound');
  setState('#camState', !!local.cam, local.facing === 'environment' ? 'on · back' : 'on');
  setState('#micState', !!local.mic);
  if (ROLE === 'guest') { syncGuestTracks(); updateGuestStage(); }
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
const peers = new Map(); // conn id -> peer

let ac = null, dest = null;
const ch = {};
function initAudio() {
  ac = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  dest = ac.createMediaStreamDestination();
  for (const id of Object.keys(CHANNELS)) {
    const gain = ac.createGain();
    const an = ac.createAnalyser();
    an.fftSize = 1024;
    gain.connect(dest);
    gain.connect(an);
    ch[id] = { gain, an, src: null, buf: new Float32Array(an.fftSize), meterEl: null };
    applyGain(id);
  }
  document.addEventListener('pointerdown', () => { if (ac.state !== 'running') ac.resume(); });
}
function setChannel(id, stream) {
  const c = ch[id];
  if (!c) return;
  if (c.src) { try { c.src.disconnect(); } catch {} c.src = null; }
  if (stream && stream.getAudioTracks().length) {
    c.src = ac.createMediaStreamSource(stream);
    c.src.connect(c.gain);
  }
}
function applyGain(id) {
  const c = ch[id];
  c.gain.gain.setTargetAtTime(s.mute[id] ? 0 : s.vol[id], ac.currentTime, 0.02);
}

function peerBySlot(slot) {
  for (const p of peers.values()) if (p.slot === slot) return p;
  return null;
}
function newHostPeer(id, slot, name) {
  const p = {
    id, slot, name, pc: null, conn: 'new', status: {}, pending: [],
    screenEl: mediaEl('video'), camEl: mediaEl('video'), screenAudioEl: mediaEl('audio'), micEl: mediaEl('audio'),
  };
  peers.set(id, p);
  return p;
}
function dropPeer(id) {
  const p = peers.get(id);
  if (!p) return;
  try { if (p.pc) p.pc.close(); } catch {}
  for (const el of [p.screenEl, p.camEl, p.screenAudioEl, p.micEl]) { el.srcObject = null; el.remove(); }
  if (p.slot === 'friend') { setChannel('friendGame', null); setChannel('friendMic', null); }
  peers.delete(id);
  renderPeers();
}

function hostSignal(from, data) {
  const p = peers.get(from);
  if (!p || !data) return;
  if (data.type === 'offer') {
    hostAnswer(p, data.sdp).catch((e) => toast('Connection error: ' + e.message));
  } else if (data.type === 'candidate' && data.candidate) {
    if (p.pc && p.pc.remoteDescription) p.pc.addIceCandidate(data.candidate).catch(() => {});
    else p.pending.push(data.candidate);
  } else if (data.type === 'status') {
    p.status = data.status || {};
    renderPeers();
  }
}

/* Guests always offer 5 transceivers in this order:
 *   0 screen video, 1 screen audio, 2 camera video, 3 mic audio  (guest -> host)
 *   4 program video                                               (host -> player 2's preview) */
async function hostAnswer(p, sdp) {
  try { if (p.pc) p.pc.close(); } catch {}
  const pc = (p.pc = new RTCPeerConnection({ iceServers: cfg.iceServers }));
  pc.onicecandidate = (e) => { if (e.candidate) sendSignal(p.id, { type: 'candidate', candidate: e.candidate }); };
  pc.onconnectionstatechange = () => {
    p.conn = pc.connectionState;
    if (p.conn === 'failed') toast(`Could not connect to ${p.name}. A TURN relay is needed for your networks (see README).`, 9000);
    renderPeers();
  };
  pc.ontrack = (e) => {
    const i = pc.getTransceivers().indexOf(e.transceiver);
    const st = new MediaStream([e.track]);
    if (i === 0) attach(p.screenEl, [e.track]);
    else if (i === 2) attach(p.camEl, [e.track]);
    else if (i === 1) {
      attach(p.screenAudioEl, [e.track]); // remote audio must be playing (muted) for Web Audio to receive it
      if (p.slot === 'friend') setChannel('friendGame', st);
    } else if (i === 3) {
      attach(p.micEl, [e.track]);
      if (p.slot === 'friend') {
        setChannel('friendMic', st);
        p.micEl.muted = !s.monitorFriend;
      }
    }
  };
  await pc.setRemoteDescription(sdp);
  const t = pc.getTransceivers();
  t.forEach((x, i) => { x.direction = i === 4 ? (p.slot === 'friend' ? 'sendonly' : 'inactive') : 'recvonly'; });
  if (t[4] && p.slot === 'friend') await t[4].sender.replaceTrack(programTrack());
  await pc.setLocalDescription(await pc.createAnswer());
  sendSignal(p.id, { type: 'answer', sdp: pc.localDescription });
  for (const c of p.pending.splice(0)) pc.addIceCandidate(c).catch(() => {});
  if (t[4] && p.slot === 'friend') {
    try { // the preview sent back to player 2 doesn't need full quality
      const prm = t[4].sender.getParameters();
      if (!prm.encodings || !prm.encodings.length) prm.encodings = [{}];
      prm.encodings[0].maxBitrate = 2_000_000;
      await t[4].sender.setParameters(prm);
    } catch {}
  }
}

function renderPeers() {
  const ul = $('#peerList');
  ul.innerHTML = '';
  if (!party) {
    ul.innerHTML = '<li class="muted">Connecting to the server…</li>';
    return;
  }
  if (!peers.size) {
    ul.innerHTML = '<li class="muted">Just you so far. Pick an online friend above and press Invite.</li>';
    return;
  }
  for (const p of peers.values()) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="dot"></span><b></b><small></small><span class="ic"></span><button class="ghost sm">Remove</button>';
    li.querySelector('.dot').classList.add(p.conn === 'connected' ? 'ok' : p.conn === 'failed' ? 'bad' : 'wait');
    li.querySelector('b').textContent = p.name;
    li.querySelector('small').textContent = SLOT_LABEL[p.slot];
    li.querySelector('.ic').textContent = [p.status.screen && '🎮', p.status.cam && '📷', p.status.mic && '🎙️'].filter(Boolean).join(' ') || '—';
    li.querySelector('button').onclick = () => nsend({ type: 'kick', party, conn: p.id });
    ul.appendChild(li);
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
  comp.width = out.width = q.w;
  comp.height = out.height = q.h;
  if (gl) { glCanvas.width = q.w; glCanvas.height = q.h; gl.viewport(0, 0, q.w, q.h); }
}
function programTrack() { return programStream.getVideoTracks()[0]; }

function pathRound(x, y, w, h, r) {
  cx.beginPath();
  if (cx.roundRect) cx.roundRect(x, y, w, h, r);
  else cx.rect(x, y, w, h);
}
function drawMedia(el, x, y, w, h, fit, mirror) {
  const vw = el.videoWidth, vh = el.videoHeight;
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
function nameTag(text, x, y, k, who, alignRight) {
  cx.save();
  cx.font = `700 ${Math.round(18 * k)}px system-ui, "Segoe UI", sans-serif`;
  const ph = 32 * k, pw = cx.measureText(text).width + 30 * k;
  if (alignRight) x -= pw;
  pathRound(x, y, pw, ph, ph / 2);
  cx.fillStyle = who === 'me' ? 'rgba(255,61,87,.92)' : 'rgba(64,140,255,.92)';
  cx.fill();
  cx.fillStyle = '#fff';
  cx.textBaseline = 'middle';
  cx.fillText(text, x + 15 * k, y + ph / 2 + k);
  cx.restore();
}
function drawPov(p, k) {
  const [x, y, w, h] = p.r;
  cx.save();
  if (p.inset) { cx.shadowColor = 'rgba(0,0,0,.55)'; cx.shadowBlur = 26 * k; }
  pathRound(x, y, w, h, p.inset ? 14 * k : 0);
  cx.fillStyle = '#141824';
  cx.fill();
  cx.shadowBlur = 0;
  cx.clip();
  if (p.el) {
    drawMedia(p.el, x, y, w, h, p.inset ? 'cover' : s.fit, false);
  } else {
    const msg = p.who === 'me' ? 'Click “Share game screen”' : p.waiting ? 'Invite a friend to play' : `Waiting for ${p.name}'s game…`;
    cx.fillStyle = 'rgba(255,255,255,.5)';
    cx.textAlign = 'center';
    cx.textBaseline = 'middle';
    if (!p.inset) {
      cx.font = `${Math.round(54 * k)}px system-ui, sans-serif`;
      cx.fillText('🎮', x + w / 2, y + h / 2 - 44 * k);
    }
    cx.font = `600 ${Math.round((p.inset ? 15 : 24) * k)}px system-ui, "Segoe UI", sans-serif`;
    cx.fillText(msg, x + w / 2, y + h / 2 + (p.inset ? 0 : 14 * k));
  }
  cx.restore();
  if (p.inset) {
    cx.save();
    pathRound(x, y, w, h, 14 * k);
    cx.lineWidth = 3 * k;
    cx.strokeStyle = 'rgba(255,255,255,.85)';
    cx.stroke();
    cx.restore();
  }
  if (s.names) {
    // in side-by-side the right player's tag goes top-right so it never sits under the centred title
    const right = s.layout === 'side' && p.who === 'fr';
    nameTag(p.name, right ? x + w - 14 * k : x + 14 * k, y + 14 * k, k, p.who, right);
  }
}
function drawCam(cam, rect, corner, k) {
  const [ax, ay, aw, ah] = rect;
  const h = Math.min(comp.height * s.camSize, ah * 0.8);
  const w = s.camShape === 'circle' ? h : (h * 4) / 3;
  const m = 18 * k;
  const x = corner[1] === 'r' ? ax + aw - w - m : ax + m;
  const y = corner[0] === 'b' ? ay + ah - h - m : ay + m;
  const shape = () => {
    if (s.camShape === 'circle') { cx.beginPath(); cx.arc(x + w / 2, y + h / 2, w / 2, 0, Math.PI * 2); } else pathRound(x, y, w, h, 18 * k);
  };
  cx.save();
  cx.shadowColor = 'rgba(0,0,0,.5)';
  cx.shadowBlur = 22 * k;
  shape();
  cx.fillStyle = '#000';
  cx.fill();
  cx.restore();

  cx.save();
  shape();
  cx.clip();
  drawMedia(cam.el, x, y, w, h, 'cover', cam.mirror);
  if (s.smooth > 0.01) { // soft-focus "beauty" pass
    cx.filter = `blur(${(1.5 + 3 * s.smooth) * k}px)`;
    cx.globalAlpha = 0.6 * s.smooth;
    drawMedia(cam.el, x, y, w, h, 'cover', cam.mirror);
  }
  cx.restore();

  cx.save();
  shape();
  cx.lineWidth = 4 * k;
  cx.strokeStyle = 'rgba(255,255,255,.92)';
  cx.stroke();
  cx.restore();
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

function frame() {
  const W = comp.width, H = comp.height, k = H / 720;
  cx.fillStyle = '#0b0d12';
  cx.fillRect(0, 0, W, H);

  const friend = peerBySlot('friend'), phMe = peerBySlot('phone-me'), phFr = peerBySlot('phone-friend');
  const remoteCam = (p) => (p && p.status.cam && ready(p.camEl) ? { el: p.camEl, mirror: s.mirror && p.status.facing !== 'environment' } : null);
  const meScreen = local.screen && ready(localScreenEl) ? localScreenEl : null;
  const frScreen = friend && friend.status.screen && ready(friend.screenEl) ? friend.screenEl : null;
  const meCam = local.cam && ready(localCamEl) ? { el: localCamEl, mirror: s.mirror && local.facing === 'user' } : remoteCam(phMe);
  const frCam = remoteCam(phFr) || remoteCam(friend);

  const full = [0, 0, W, H];
  const inset = [W - W * 0.3 - 20 * k, 20 * k, W * 0.3, H * 0.3];
  const A = {};
  switch (s.layout) {
    case 'stack': A.me = [0, 0, W, H / 2]; A.fr = [0, H / 2, W, H / 2]; A.meCam = [A.me, 'br']; A.frCam = [A.fr, 'br']; break;
    case 'meBig': A.me = full; A.fr = inset; A.meCam = [full, 'bl']; A.frCam = [full, 'br']; break;
    case 'frBig': A.fr = full; A.me = inset; A.frCam = [full, 'bl']; A.meCam = [full, 'br']; break;
    case 'me': A.me = full; A.meCam = [full, 'bl']; A.frCam = [full, 'br']; break;
    case 'fr': A.fr = full; A.frCam = [full, 'bl']; A.meCam = [full, 'br']; break;
    default: A.me = [0, 0, W / 2, H]; A.fr = [W / 2, 0, W / 2, H]; A.meCam = [A.me, 'bl']; A.frCam = [A.fr, 'br'];
  }

  const povs = [];
  if (A.me) povs.push({ el: meScreen, r: A.me, name: me ? me.username : 'Me', inset: A.me === inset, who: 'me' });
  if (A.fr) povs.push({ el: frScreen, r: A.fr, name: friend ? friend.name : 'Player 2', inset: A.fr === inset, who: 'fr', waiting: !friend });
  povs.sort((a, b) => a.inset - b.inset).forEach((p) => drawPov(p, k));

  if (s.layout === 'side' || s.layout === 'stack') {
    cx.fillStyle = 'rgba(255,255,255,.9)';
    if (s.layout === 'side') cx.fillRect(W / 2 - 2 * k, 0, 4 * k, H);
    else cx.fillRect(0, H / 2 - 2 * k, W, 4 * k);
  }
  if (s.camShape !== 'off') {
    if (meCam) drawCam(meCam, A.meCam[0], A.meCam[1], k);
    if (frCam) drawCam(frCam, A.frCam[0], A.frCam[1], k);
  }
  if (s.title) drawTitle(s.title, k);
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
  if (frameNo % 3 === 0) meters();
  if (frameNo % Math.round(1000 / tickMs) === 0) { autoLight(); everySecond(); }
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
  if (recFile) $('#recTime').textContent = fmtTime(Date.now() - recFile.t0);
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
  if (useYouTubeAccount()) {
    if (!ytState.connected) throw new Error('Press “Sign in with YouTube” first (or tick “Use a stream key instead”).');
    return;
  }
  if (!$('#streamKey').value.trim()) { $('#streamKey').focus(); throw new Error('Paste your YouTube stream key first.'); }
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
        toast('You are live! YouTube shows it in ~15 seconds.');
      }
      const slow = (m.speed !== null && m.speed < 0.95) || ws.bufferedAmount > 4e6;
      const st = $('#stats');
      st.className = 'stats host-only ' + (slow ? 'bad' : 'live');
      st.textContent = `LIVE · ${Math.round(m.fps || 0)} fps · ${Math.round(m.kbps || 0)} kbps` +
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
  $('#liveBtn').hidden = state !== 'off';
  $('#stopBtn').hidden = state === 'off';
  $('#stopBtn').textContent = state === 'starting' ? 'Connecting to YouTube… (cancel)' : '■ End stream';
  $('#livePill').hidden = state !== 'live';
  $('#liveTime').textContent = '0:00';
  if (state === 'off') $('#watchLink').hidden = true;
  $('#ytConnect').disabled = $('#ytDisconnect').disabled = $('#useKey').disabled = state !== 'off';
  $('#qualitySel').disabled = state !== 'off' || !!recFile;
  $('#streamKey').disabled = $('#rtmpSel').disabled = $('#rtmpCustom').disabled = state !== 'off';
  if (state === 'off') { $('#stats').className = 'stats host-only'; $('#stats').textContent = 'Preview · not live'; }
  if (state === 'starting') $('#stats').textContent = 'Connecting to YouTube…';
}

function toggleRecord() {
  if (recFile) { recFile.rec.stop(); return; }
  if (!window.MediaRecorder) return toast('This device cannot record video.');
  ac.resume();
  const chunks = [];
  const rec = new MediaRecorder(outputStream(), { mimeType: pickMime(), videoBitsPerSecond: QUALITY[s.quality].vb * 1500 });
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  rec.onstop = () => {
    const blob = new Blob(chunks, { type: rec.mimeType });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `asura-stream-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${rec.mimeType.includes('mp4') ? 'mp4' : 'webm'}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    recFile = null;
    $('#recPill').hidden = true;
    $('#recBtn').textContent = '⏺ Record to file';
    $('#qualitySel').disabled = !!live;
  };
  rec.start(1000);
  recFile = { rec, t0: Date.now() };
  $('#recPill').hidden = false;
  $('#recTime').textContent = '0:00';
  $('#recBtn').textContent = '■ Stop recording & save';
  $('#qualitySel').disabled = true;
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

/* ------------------------------------------------------------------ Sign in with YouTube */
let ytState = { available: false, connected: false, channelTitle: null };
let ytPoll = null;
async function loadYouTube() {
  try { ytState = await api('/youtube/status'); } catch { return; }
  renderYouTube();
}
function useYouTubeAccount() { return ytState.available && !$('#useKey').checked; }
function renderYouTube() {
  $('#ytBox').hidden = !ytState.available;
  $('#ytOff').hidden = ytState.connected;
  $('#ytOn').hidden = !ytState.connected;
  $('#ytChannel').textContent = ytState.channelTitle || '';
  $('#keyBox').hidden = useYouTubeAccount();
  $('#guestYtConnect').hidden = !ytState.available || ytState.connected;
  if (ytState.connected) { clearInterval(ytPoll); ytPoll = null; }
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
      toast('Finish signing in to YouTube in the browser that opened, then come back here.', 9000);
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
const coStreamers = new Map(); // userId -> username (host view)

function setGcUI(state, text) {
  gcState = state;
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
  const name = (peerBySlot('friend') || {}).name || 'Player 2';
  el.textContent = friendFeedReady ? `✓ ${name}'s phone game is connected – it goes into the split screen` : `${name}'s game: not connected (they press “Send my phone game”)`;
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
  $$('#presetSeg button').forEach((b) => b.classList.toggle('on', b.dataset.preset === s.preset));
  $('#fitSel').value = s.fit;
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
  $$('#layoutSeg button').forEach((b) => (b.onclick = () => { s.layout = b.dataset.layout; saveSettings(); syncHostUI(); }));
  $$('#presetSeg button').forEach((b) => (b.onclick = () => {
    s.preset = b.dataset.preset;
    if (PRESETS[s.preset]) s.fx = { ...PRESETS[s.preset] };
    saveSettings();
    syncHostUI();
  }));
  $$('[data-fx]').forEach((inp) => (inp.oninput = () => {
    s.fx[inp.dataset.fx] = parseFloat(inp.value);
    if (s.preset === 'off') s.preset = 'custom';
    $$('#presetSeg button').forEach((b) => b.classList.toggle('on', b.dataset.preset === s.preset));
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
  bind('#showNames', 'names', 'change', (el) => el.checked);
  bind('#mirrorCam', 'mirror', 'change', (el) => el.checked);
  $('#monitorFriend').onchange = (e) => {
    s.monitorFriend = e.target.checked;
    saveSettings();
    const f = peerBySlot('friend');
    if (f) { f.micEl.muted = !s.monitorFriend; f.micEl.play().catch(() => {}); }
  };

  // mixer
  const mixer = $('#mixer');
  for (const [id, label] of Object.entries(CHANNELS)) {
    const row = document.createElement('div');
    row.className = 'ch';
    row.innerHTML = '<div class="ch-top"><span></span><button class="ghost sm"></button></div><div class="meter"><i></i></div><input type="range" min="0" max="2" step="0.01">';
    row.querySelector('span').textContent = label;
    const btn = row.querySelector('button'), range = row.querySelector('input');
    ch[id].meterEl = row.querySelector('.meter i');
    const paint = () => { btn.textContent = s.mute[id] ? '🔇 Muted' : '🔊 ' + Math.round(s.vol[id] * 100) + '%'; row.classList.toggle('muted', !!s.mute[id]); };
    range.value = s.vol[id];
    range.oninput = () => { s.vol[id] = parseFloat(range.value); applyGain(id); paint(); saveSettings(); };
    btn.onclick = () => { s.mute[id] = !s.mute[id]; applyGain(id); paint(); saveSettings(); };
    paint();
    mixer.appendChild(row);
  }

  // go live
  const savedKey = localStorage.getItem('asura.key');
  if (savedKey) { $('#streamKey').value = savedKey; $('#rememberKey').checked = true; }
  const storeKey = () => {
    if ($('#rememberKey').checked) localStorage.setItem('asura.key', $('#streamKey').value.trim());
    else localStorage.removeItem('asura.key');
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
  $('#rtmpSel').onchange = () => { s.rtmp = $('#rtmpSel').value; $('#rtmpCustom').hidden = s.rtmp !== 'custom'; saveSettings(); };
  $('#rtmpCustom').oninput = () => { s.rtmpCustom = $('#rtmpCustom').value; saveSettings(); };
  $('#qualitySel').onchange = (e) => setQuality(e.target.value);
  $('#liveBtn').onclick = goLive;
  $('#stopBtn').onclick = stopLive;
  $('#recBtn').onclick = toggleRecord;
}

let hostReady = false;
function initHostOnce() {
  if (hostReady) return;
  hostReady = true;
  initAudio();
  setupGL();
  sizeCanvases();
  programStream = out.captureStream(QUALITY[s.quality].fps);
  bindHostUI();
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
  }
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
  sendSignal(hostConn, { type: 'status', status: { screen: !!tr[0], cam: !!tr[2], mic: !!tr[3], facing: local.facing } });
}
async function tuneSenders() {
  const set = async (sender, bitrate) => {
    try {
      const prm = sender.getParameters();
      if (!prm.encodings || !prm.encodings.length) prm.encodings = [{}];
      prm.encodings[0].maxBitrate = bitrate;
      await sender.setParameters(prm);
    } catch {}
  };
  await set(gtx[0].sender, 6_000_000); // game screen
  await set(gtx[2].sender, 1_500_000); // camera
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
