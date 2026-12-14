'use strict';
/*
 * Asura Streaming – online server
 *  - website (public/) for browsers, the Windows app and the phone apps
 *  - /api/*  accounts (username + password) and friends
 *  - /ws     presence (who is online), invites, parties and WebRTC signaling
 *  - /ingest YouTube relay for browsers/phones (the Windows app relays from the user's own PC)
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const express = require('express');
const { WebSocketServer } = require('ws');
const { DatabaseSync } = require('node:sqlite');
const createIngest = require('./lib/ingest');
const { FeedHub } = require('./lib/feeds');
const { createFeedView } = require('./lib/feedview');

const PORT = Number(process.env.PORT) || 4000;
const HTTPS_PORT = Number(process.env.HTTPS_PORT) || 4443;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FFMPEG = process.env.FFMPEG_PATH || safeRequire('ffmpeg-static') || 'ffmpeg';

function safeRequire(name) {
  try { return require(name); } catch { return null; }
}
function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}
function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((a) => a && (a.family === 'IPv4' || a.family === 4) && !a.internal)
    .map((a) => a.address);
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/* ------------------------------------------------------------------ database */
// With TURSO_DATABASE_URL set (free hosting without a disk), accounts live in Turso and this
// server keeps an in-memory copy. Otherwise they live in data/studio.db.
const cloud = require('./lib/cloud-db').fromEnv();
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(cloud ? ':memory:' : path.join(DATA_DIR, 'studio.db'));
if (!cloud) db.exec('PRAGMA journal_mode = WAL;');
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, pass TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS friends (
    a INTEGER NOT NULL, b INTEGER NOT NULL, requester INTEGER NOT NULL, accepted INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL, PRIMARY KEY (a, b));
  CREATE TABLE IF NOT EXISTS youtube (
    user_id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, channel_title TEXT NOT NULL,
    refresh_token TEXT NOT NULL, updated INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS recovery (
    user_id INTEGER PRIMARY KEY, code TEXT NOT NULL, created INTEGER NOT NULL);
`;
db.exec(SCHEMA);
// A statement that changes data: runs here, and is also saved to Turso when that is on.
// `remote` can give Turso a different form (e.g. with the new user's id filled in).
function change(sql, remote) {
  const st = db.prepare(sql);
  if (!cloud) return st;
  return {
    run: (...args) => {
      const res = st.run(...args);
      const r = remote ? remote(args, res) : { sql, args };
      cloud.push(r.sql, r.args);
      return res;
    },
  };
}
const q = {
  userByName: db.prepare('SELECT id, username, pass FROM users WHERE username = ?'),
  insertUser: change('INSERT INTO users (username, pass, created) VALUES (?, ?, ?)',
    (args, res) => ({ sql: 'INSERT INTO users (id, username, pass, created) VALUES (?, ?, ?, ?)', args: [Number(res.lastInsertRowid), ...args] })),
  insertSession: change('INSERT INTO sessions (token, user_id, created) VALUES (?, ?, ?)'),
  sessionUser: db.prepare('SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?'),
  deleteSession: change('DELETE FROM sessions WHERE token = ?'),
  deleteSessionsOf: change('DELETE FROM sessions WHERE user_id = ?'),
  userById: db.prepare('SELECT id, username, pass FROM users WHERE id = ?'),
  setPassword: change('UPDATE users SET pass = ? WHERE id = ?'),
  recoveryOf: db.prepare('SELECT user_id FROM recovery WHERE user_id = ?'),
  recoveryByCode: db.prepare('SELECT u.id, u.username FROM recovery r JOIN users u ON u.id = r.user_id WHERE r.code = ?'),
  setRecovery: change('INSERT OR REPLACE INTO recovery (user_id, code, created) VALUES (?, ?, ?)'),
  friendRow: db.prepare('SELECT * FROM friends WHERE a = ? AND b = ?'),
  insertFriend: change('INSERT INTO friends (a, b, requester, accepted, created) VALUES (?, ?, ?, 0, ?)'),
  acceptFriend: change('UPDATE friends SET accepted = 1 WHERE a = ? AND b = ?'),
  deleteFriend: change('DELETE FROM friends WHERE a = ? AND b = ?'),
  listFriends: db.prepare(`
    SELECT f.requester, f.accepted, u.id, u.username FROM friends f
    JOIN users u ON u.id = CASE WHEN f.a = ? THEN f.b ELSE f.a END
    WHERE f.a = ? OR f.b = ? ORDER BY u.username COLLATE NOCASE`),
};
const pair = (x, y) => (x < y ? [x, y] : [y, x]);
function userFromToken(token) {
  if (!token || typeof token !== 'string') return null;
  const u = q.sessionUser.get(sha256(token));
  return u ? { id: Number(u.id), username: u.username } : null;
}
function newSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  q.insertSession.run(sha256(token), userId, Date.now());
  return token;
}
// A recovery code stands in for e-mail: it finds the account (forgotten username) and sets a new password.
// Only its hash is stored. 16 characters without look-alikes (no 0/O, 1/I) = 80 random bits.
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const codeHash = (code) => sha256(String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''));
function newRecoveryCode(userId) {
  const code = Array.from({ length: 16 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('').replace(/(.{4})(?!$)/g, '$1-');
  q.setRecovery.run(userId, codeHash(code), Date.now());
  return code; // shown to the user once
}
function areFriends(x, y) {
  const r = q.friendRow.get(...pair(x, y));
  return !!(r && r.accepted);
}
function friendIds(userId) {
  return q.listFriends.all(userId, userId, userId).filter((r) => r.accepted).map((r) => Number(r.id));
}

function hashPassword(pass) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(pass, salt, 64, (err, key) => (err ? reject(err) : resolve(salt.toString('hex') + ':' + key.toString('hex'))));
  });
}
function checkPassword(pass, stored) {
  return new Promise((resolve) => {
    const [saltHex, keyHex] = String(stored).split(':');
    if (!saltHex || !keyHex) return resolve(false);
    crypto.scrypt(pass, Buffer.from(saltHex, 'hex'), 64, (err, key) => {
      resolve(!err && crypto.timingSafeEqual(key, Buffer.from(keyHex, 'hex')));
    });
  });
}

/* ------------------------------------------------------------------ http api */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '16kb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, file) => { if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); },
}));
app.get('/healthz', (req, res) => res.send('ok'));

const attempts = new Map(); // ip -> { n, reset }
function rateLimited(ip) {
  const now = Date.now();
  const a = attempts.get(ip) || { n: 0, reset: now + 10 * 60 * 1000 };
  if (now > a.reset) { a.n = 0; a.reset = now + 10 * 60 * 1000; }
  a.n++;
  attempts.set(ip, a);
  return a.n > 30;
}
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  console.error(e);
  res.status(500).json({ error: 'Something went wrong. Try again.' });
});
function requireUser(req, res, next) {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const user = userFromToken(token);
  if (!user) return res.status(401).json({ error: 'Please log in again.' });
  req.user = user;
  req.token = token;
  next();
}

app.post('/api/signup', wrap(async (req, res) => {
  if (rateLimited(req.ip)) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes.' });
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!/^[A-Za-z0-9_.]{3,20}$/.test(username)) return res.status(400).json({ error: 'Username: 3–20 letters, numbers, _ or .' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  if (q.userByName.get(username)) return res.status(409).json({ error: 'That username is taken.' });
  const info = q.insertUser.run(username, await hashPassword(password), Date.now());
  const id = Number(info.lastInsertRowid);
  res.json({ token: newSession(id), user: { id, username }, recoveryCode: newRecoveryCode(id) });
}));

app.post('/api/login', wrap(async (req, res) => {
  if (rateLimited(req.ip)) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes.' });
  const u = q.userByName.get(String(req.body.username || '').trim());
  // which of the two is wrong (sign-up already tells whether a username exists, so this gives nothing away)
  if (!u) return res.status(401).json({ field: 'username', error: 'Wrong username – there is no account with that name.' });
  if (!(await checkPassword(String(req.body.password || ''), u.pass))) {
    return res.status(401).json({ field: 'password', error: 'Wrong password. Use “Forgot username or password?” below to set a new one.' });
  }
  const id = Number(u.id);
  // accounts made before recovery codes get one the next time they log in
  const recoveryCode = q.recoveryOf.get(id) ? undefined : newRecoveryCode(id);
  res.json({ token: newSession(id), user: { id, username: u.username }, recoveryCode });
}));

// Forgot username or password. With only the code: tells the username. With a new password too: sets it,
// logs out every other device and hands out a fresh code (each code resets the password once).
app.post('/api/recover', wrap(async (req, res) => {
  if (rateLimited(req.ip)) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes.' });
  const u = q.recoveryByCode.get(codeHash(req.body.code));
  if (!u) return res.status(404).json({ error: 'That recovery code is not right.' });
  const password = String(req.body.password || '');
  if (!password) return res.json({ username: u.username });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  const id = Number(u.id);
  q.setPassword.run(await hashPassword(password), id);
  q.deleteSessionsOf.run(id);
  for (const c of [...(online.get(id) || [])]) { send(c.ws, { type: 'auth-failed' }); c.ws.close(); }
  res.json({ username: u.username, token: newSession(id), user: { id, username: u.username }, recoveryCode: newRecoveryCode(id) });
}));

// A logged-in user asks for a new code (lost the old one). Needs the password again.
app.post('/api/recovery-code', requireUser, wrap(async (req, res) => {
  if (rateLimited(req.ip)) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes.' });
  const u = q.userById.get(req.user.id);
  if (!u || !(await checkPassword(String(req.body.password || ''), u.pass))) return res.status(403).json({ error: 'Wrong password.' });
  res.json({ recoveryCode: newRecoveryCode(req.user.id) });
}));

app.post('/api/logout', requireUser, (req, res) => {
  q.deleteSession.run(sha256(req.token));
  res.json({ ok: true });
});
app.get('/api/me', requireUser, (req, res) => res.json({ user: req.user }));

app.get('/api/friends', requireUser, (req, res) => {
  const me = req.user.id;
  const list = q.listFriends.all(me, me, me).map((r) => ({
    id: Number(r.id),
    username: r.username,
    status: r.accepted ? 'friend' : Number(r.requester) === me ? 'outgoing' : 'incoming',
    online: !!r.accepted && online.has(Number(r.id)),
  }));
  res.json({ friends: list });
});

app.post('/api/friends/request', requireUser, (req, res) => {
  const me = req.user.id;
  const target = q.userByName.get(String(req.body.username || '').trim());
  if (!target) return res.status(404).json({ error: 'No user with that username.' });
  const them = Number(target.id);
  if (them === me) return res.status(400).json({ error: "That's you!" });
  const [a, b] = pair(me, them);
  const row = q.friendRow.get(a, b);
  if (row && row.accepted) return res.status(409).json({ error: 'You are already friends.' });
  if (row && Number(row.requester) === me) return res.status(409).json({ error: 'Request already sent.' });
  if (row) q.acceptFriend.run(a, b); // they had already asked us – accept
  else q.insertFriend.run(a, b, me, Date.now());
  notifyUser(them, { type: 'friends-changed' });
  if (row) notifyPresence(me, true);
  res.json({ ok: true, accepted: !!row });
});

app.post('/api/friends/accept', requireUser, (req, res) => {
  const me = req.user.id;
  const them = Number(req.body.id);
  const [a, b] = pair(me, them);
  const row = q.friendRow.get(a, b);
  if (!row || row.accepted || Number(row.requester) === me) return res.status(404).json({ error: 'No request to accept.' });
  q.acceptFriend.run(a, b);
  notifyUser(them, { type: 'friends-changed' });
  notifyPresence(me, online.has(me));
  res.json({ ok: true });
});

app.post('/api/friends/remove', requireUser, (req, res) => {
  const them = Number(req.body.id);
  q.deleteFriend.run(...pair(req.user.id, them));
  notifyUser(them, { type: 'friends-changed' });
  res.json({ ok: true });
});

/* Relay (TURN) servers so friends on different home/mobile networks can always connect. */
let meteredCache = { at: 0, servers: null };
async function iceServers() {
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (process.env.TURN_URL) {
    list.push({
      urls: process.env.TURN_URL.split(',').map((s) => s.trim()),
      username: process.env.TURN_USER || '',
      credential: process.env.TURN_PASS || '',
    });
  }
  if (process.env.METERED_DOMAIN && process.env.METERED_API_KEY) {
    if (!meteredCache.servers || Date.now() - meteredCache.at > 30 * 60 * 1000) {
      try {
        const r = await fetch(`https://${process.env.METERED_DOMAIN}/api/v1/turn/credentials?apiKey=${encodeURIComponent(process.env.METERED_API_KEY)}`);
        if (r.ok) meteredCache = { at: Date.now(), servers: await r.json() };
      } catch (e) {
        console.warn('[turn] could not fetch Metered credentials:', e.message);
      }
    }
    if (meteredCache.servers) list.push(...meteredCache.servers);
  }
  return list;
}
app.get('/api/config', requireUser, wrap(async (req, res) => {
  res.json({ iceServers: await iceServers(), relay: !!(process.env.TURN_URL || process.env.METERED_API_KEY) });
}));

/* ------------------------------------------------------------------ Sign in with YouTube
 * Each user connects their own Google/YouTube account once. Before every stream the server
 * creates a live broadcast on *their* channel (YouTube Live Streaming API) and hands the app
 * the RTMP address + key, so nobody has to copy stream keys. Needs GOOGLE_CLIENT_ID and
 * GOOGLE_CLIENT_SECRET (Google Cloud → OAuth client, redirect URI <server>/api/youtube/callback). */
const GOOGLE_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const youtubeReady = () => !!(GOOGLE_ID && GOOGLE_SECRET);
const yt = {
  get: db.prepare('SELECT * FROM youtube WHERE user_id = ?'),
  put: change(`INSERT INTO youtube (user_id, channel_id, channel_title, refresh_token, updated) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET channel_id = excluded.channel_id, channel_title = excluded.channel_title,
    refresh_token = excluded.refresh_token, updated = excluded.updated`),
  del: change('DELETE FROM youtube WHERE user_id = ?'),
};
const oauthStates = new Map(); // state -> { userId, redirect, exp }
const publicBase = (req) => (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');

class YouTubeError extends Error {}
async function googleToken(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: GOOGLE_ID, client_secret: GOOGLE_SECRET, ...params }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new YouTubeError(j.error_description || j.error || 'Google sign-in failed.'), { code: j.error });
  return j;
}
async function ytApi(accessToken, method, pathAndQuery, body) {
  const r = await fetch('https://www.googleapis.com/youtube/v3/' + pathAndQuery, {
    method,
    headers: { authorization: 'Bearer ' + accessToken, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const reason = j.error && j.error.errors && j.error.errors[0] && j.error.errors[0].reason;
    const friendly = {
      liveStreamingNotEnabled: 'Live streaming is not turned on for this YouTube channel yet. Enable it at youtube.com/features (the first time takes up to 24 hours).',
      insufficientLivePermissions: 'This YouTube channel is not allowed to live stream yet. Check youtube.com/features.',
      quotaExceeded: 'The server has used up its YouTube API quota for today. Use a stream key instead, or try again tomorrow.',
    }[reason];
    throw new YouTubeError(friendly || (j.error && j.error.message) || 'YouTube refused the request.');
  }
  return j;
}
async function ytAccessToken(userId) {
  const row = yt.get.get(userId);
  if (!row) throw new YouTubeError('Connect your YouTube account first.');
  try {
    return (await googleToken({ grant_type: 'refresh_token', refresh_token: row.refresh_token })).access_token;
  } catch (e) {
    if (e.code === 'invalid_grant') yt.del.run(userId);
    throw new YouTubeError('Your YouTube sign-in has expired. Press “Sign in with YouTube” again.');
  }
}
function resultPage(res, ok, message) {
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Asura Streaming</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0c11;color:#e9edf5;
font:16px/1.5 system-ui,sans-serif;text-align:center;padding:24px;box-sizing:border-box}h1{font-size:22px}p{color:#8b94a8}</style></head>
<body><div><h1>${ok ? '✅' : '⚠️'} ${message.replace(/[<>&]/g, '')}</h1><p>You can close this page and go back to Asura Streaming.</p></div>
<script>setTimeout(function(){window.close()},2500)</script></body></html>`);
}

app.get('/api/youtube/status', requireUser, (req, res) => {
  const row = yt.get.get(req.user.id);
  res.json({ available: youtubeReady(), connected: !!row, channelTitle: row ? row.channel_title : null, channelId: row ? row.channel_id : null });
});

app.post('/api/youtube/start', requireUser, (req, res) => {
  if (!youtubeReady()) return res.status(501).json({ error: 'YouTube sign-in is not set up on this server. Use a stream key instead.' });
  const state = crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  for (const [k, v] of oauthStates) if (v.exp < now) oauthStates.delete(k);
  const redirect = publicBase(req) + '/api/youtube/callback';
  oauthStates.set(state, { userId: req.user.id, redirect, exp: now + 10 * 60 * 1000 });
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: GOOGLE_ID, redirect_uri: redirect, response_type: 'code', state,
    scope: 'https://www.googleapis.com/auth/youtube', access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true',
  });
  res.json({ url });
});

app.get('/api/youtube/callback', wrap(async (req, res) => {
  const st = oauthStates.get(String(req.query.state || ''));
  oauthStates.delete(String(req.query.state || ''));
  if (!st || st.exp < Date.now()) return resultPage(res, false, 'This sign-in link expired. Try again from the app.');
  if (req.query.error) return resultPage(res, false, 'YouTube sign-in was cancelled.');
  try {
    const tok = await googleToken({ grant_type: 'authorization_code', code: String(req.query.code || ''), redirect_uri: st.redirect });
    if (!tok.refresh_token) return resultPage(res, false, 'Google did not give long-term access. Remove Asura Streaming at myaccount.google.com/permissions and sign in again.');
    const ch = await ytApi(tok.access_token, 'GET', 'channels?part=snippet&mine=true');
    const channel = ch.items && ch.items[0];
    if (!channel) return resultPage(res, false, 'This Google account has no YouTube channel. Create one at youtube.com first.');
    yt.put.run(st.userId, channel.id, channel.snippet.title, tok.refresh_token, Date.now());
    notifyUser(st.userId, { type: 'youtube-changed' });
    resultPage(res, true, `YouTube connected: ${channel.snippet.title}`);
  } catch (e) {
    resultPage(res, false, e.message);
  }
}));

app.post('/api/youtube/disconnect', requireUser, wrap(async (req, res) => {
  const row = yt.get.get(req.user.id);
  if (row) {
    yt.del.run(req.user.id);
    fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(row.refresh_token), { method: 'POST' }).catch(() => {});
  }
  res.json({ ok: true });
}));

// Creates a new live broadcast on the user's own channel and returns where to send the video.
async function createBroadcast(userId, title, privacy) {
  const token = await ytAccessToken(userId);
  const stream = await ytApi(token, 'POST', 'liveStreams?part=snippet,cdn,contentDetails', {
    snippet: { title },
    cdn: { ingestionType: 'rtmp', resolution: 'variable', frameRate: 'variable' },
    contentDetails: { isReusable: false },
  });
  const broadcast = await ytApi(token, 'POST', 'liveBroadcasts?part=snippet,status,contentDetails', {
    snippet: { title, scheduledStartTime: new Date().toISOString() },
    status: { privacyStatus: privacy, selfDeclaredMadeForKids: false },
    contentDetails: { enableAutoStart: true, enableAutoStop: true, latencyPreference: 'low', enableDvr: true, monitorStream: { enableMonitorStream: false } },
  });
  await ytApi(token, 'POST', `liveBroadcasts/bind?id=${encodeURIComponent(broadcast.id)}&part=id,contentDetails&streamId=${encodeURIComponent(stream.id)}`);
  const info = stream.cdn.ingestionInfo;
  return { url: info.ingestionAddress, key: info.streamName, broadcastId: broadcast.id, watchUrl: `https://www.youtube.com/watch?v=${broadcast.id}` };
}
const liveTitle = (req) => String(req.body.title || '').trim().slice(0, 100) || `${req.user.username} – live on Asura Streaming`;
const livePrivacy = (req) => (['public', 'unlisted', 'private'].includes(req.body.privacy) ? req.body.privacy : 'public');

app.post('/api/youtube/broadcast', requireUser, wrap(async (req, res) => {
  try {
    res.json(await createBroadcast(req.user.id, liveTitle(req), livePrivacy(req)));
  } catch (e) {
    if (e instanceof YouTubeError) return res.status(400).json({ error: e.message });
    throw e;
  }
}));

// Everywhere one "Go live" should send the stream: the host's channel (when signed in with
// YouTube) plus the channel of every player in the party who ticked "Also go live on my channel".
app.post('/api/live/targets', requireUser, wrap(async (req, res) => {
  const title = liveTitle(req);
  const privacy = livePrivacy(req);
  const targets = [];
  const warnings = [];
  if (req.body.useAccount) {
    try {
      targets.push({ ...(await createBroadcast(req.user.id, title, privacy)), owner: req.user.username, mine: true });
    } catch (e) {
      if (e instanceof YouTubeError) return res.status(400).json({ error: e.message });
      throw e;
    }
  }
  const p = parties.get(String(req.body.party || ''));
  if (p && p.host.user.id === req.user.id) {
    for (const [uid, username] of p.coStream) {
      try {
        targets.push({ ...(await createBroadcast(uid, title, privacy)), owner: username, mine: false });
      } catch (e) {
        warnings.push(`${username}'s channel: ${e.message}`);
      }
    }
  }
  res.json({ targets, warnings });
}));

/* ------------------------------------------------------------------ presence, invites, parties */
const online = new Map(); // userId -> Set<conn>
const parties = new Map(); // partyId -> { id, host: conn, members: Map<connId, {conn, slot}>, invites: Map<"userId:slot", true> }
let connSeq = 0;

function notifyUser(userId, msg) {
  for (const c of online.get(userId) || []) send(c.ws, msg);
}
function notifyPresence(userId, isOnline) {
  for (const f of friendIds(userId)) notifyUser(f, { type: 'presence', id: userId, online: isOnline });
}
const MAX_FRIENDS = 9; // host + 9 friends = 10 people in one studio
function friendCount(p) {
  let n = 0;
  for (const m of p.members.values()) if (m.slot === 'friend') n++;
  return n;
}
// friend: one per user, up to MAX_FRIENDS · phone-friend: one per friend · phone-me: one (the host's phone)
function slotTaken(p, slot, userId) {
  for (const m of p.members.values()) {
    if (m.slot !== slot) continue;
    if (slot === 'phone-me' || m.conn.user.id === userId) return true;
  }
  return slot === 'friend' && friendCount(p) >= MAX_FRIENDS;
}
function inParty(p, conn) {
  return p.host === conn || p.members.has(conn.id);
}
function connById(p, id) {
  if (p.host.id === id) return p.host;
  const m = p.members.get(id);
  return m ? m.conn : null;
}
function closeFeed(partyId, userId) {
  feeds.close(partyId, userId);
}
function endParty(p) {
  closeFeed(p.id);
  for (const m of p.members.values()) {
    send(m.conn.ws, { type: 'party-ended', party: p.id });
    m.conn.parties.delete(p.id);
  }
  for (const key of p.invites.keys()) notifyUser(Number(key.split(':')[0]), { type: 'invite-cancelled', party: p.id });
  p.host.parties.delete(p.id);
  parties.delete(p.id);
}
function leaveParty(conn, p) {
  if (p.host === conn) return endParty(p);
  if (p.members.delete(conn.id)) {
    conn.parties.delete(p.id);
    if (![...p.members.values()].some((x) => x.conn.user.id === conn.user.id)) closeFeed(p.id, conn.user.id);
    if (p.coStream.delete(conn.user.id)) send(p.host.ws, { type: 'co-stream', party: p.id, user: { id: conn.user.id, username: conn.user.username }, on: false });
    send(p.host.ws, { type: 'member-left', party: p.id, conn: conn.id });
  }
}

const handlers = {
  'start-party'(conn) {
    for (const id of conn.parties) { const p = parties.get(id); if (p && p.host === conn) endParty(p); }
    const p = { id: crypto.randomBytes(8).toString('hex'), host: conn, members: new Map(), invites: new Map(), coStream: new Map() };
    parties.set(p.id, p);
    conn.parties.add(p.id);
    send(conn.ws, { type: 'party-started', party: p.id });
  },

  invite(conn, m, p) {
    if (!p || p.host !== conn) return;
    const to = Number(m.to);
    if (!areFriends(conn.user.id, to)) return send(conn.ws, { type: 'notice', message: 'You can only invite friends.' });
    if (!online.has(to)) return send(conn.ws, { type: 'notice', message: 'Your friend is offline. Ask them to open the app.' });
    if ([...p.members.values()].some((x) => x.slot === 'friend' && x.conn.user.id === to)) return send(conn.ws, { type: 'notice', message: 'That friend is already in your studio.' });
    if (friendCount(p) >= MAX_FRIENDS) return send(conn.ws, { type: 'notice', message: `Your studio is full (${MAX_FRIENDS} friends + you).` });
    p.invites.set(`${to}:friend`, true);
    notifyUser(to, { type: 'invited', party: p.id, slot: 'friend', from: { id: conn.user.id, username: conn.user.username } });
    send(conn.ws, { type: 'notice', message: 'Invite sent – waiting for them to accept.' });
  },

  'invite-device'(conn, m, p) {
    if (!p) return;
    const member = p.members.get(conn.id);
    const slot = p.host === conn ? 'phone-me' : member && member.slot === 'friend' ? 'phone-friend' : null;
    if (!slot) return;
    if (slotTaken(p, slot, conn.user.id)) return send(conn.ws, { type: 'notice', message: 'A phone camera is already connected.' });
    const others = [...(online.get(conn.user.id) || [])].filter((c) => c !== conn);
    if (!others.length) {
      return send(conn.ws, { type: 'notice', message: 'Open Asura Streaming on your phone and log in with the same account, then press this again.' });
    }
    p.invites.set(`${conn.user.id}:${slot}`, true);
    for (const c of others) send(c.ws, { type: 'invited', party: p.id, slot, from: { id: conn.user.id, username: conn.user.username } });
    send(conn.ws, { type: 'notice', message: 'Check your phone and tap “Use as camera”.' });
  },

  accept(conn, m, p) {
    const key = `${conn.user.id}:${m.slot}`;
    if (!p || !p.invites.has(key)) return send(conn.ws, { type: 'notice', message: 'This invite has expired.' });
    if (!['friend', 'phone-me', 'phone-friend'].includes(m.slot)) return;
    if (slotTaken(p, m.slot, conn.user.id)) return send(conn.ws, { type: 'notice', message: m.slot === 'friend' ? 'The studio is full or you are already in it.' : 'A phone camera is already connected.' });
    p.invites.delete(key);
    p.members.set(conn.id, { conn, slot: m.slot });
    conn.parties.add(p.id);
    for (const c of online.get(conn.user.id) || []) if (c !== conn) send(c.ws, { type: 'invite-cancelled', party: p.id });
    send(conn.ws, { type: 'joined', party: p.id, slot: m.slot, hostConn: p.host.id, host: { username: p.host.user.username } });
    send(p.host.ws, { type: 'member-joined', party: p.id, conn: conn.id, slot: m.slot, user: { id: conn.user.id, username: conn.user.username } });
  },

  decline(conn, m, p) {
    if (!p || !p.invites.delete(`${conn.user.id}:${m.slot}`)) return;
    for (const c of online.get(conn.user.id) || []) if (c !== conn) send(c.ws, { type: 'invite-cancelled', party: p.id });
    send(p.host.ws, { type: 'notice', message: `${conn.user.username} declined the invite.` });
  },

  leave(conn, m, p) {
    if (p && inParty(p, conn)) leaveParty(conn, p);
  },

  kick(conn, m, p) {
    if (!p || p.host !== conn) return;
    const member = p.members.get(m.conn);
    if (!member) return;
    send(member.conn.ws, { type: 'kicked', party: p.id });
    leaveParty(member.conn, p);
  },

  // Player 2: "Also go live on my YouTube channel"
  'co-stream'(conn, m, p) {
    const member = p && p.members.get(conn.id);
    if (!member || member.slot !== 'friend') return;
    const row = yt.get.get(conn.user.id);
    const on = !!m.on && !!row;
    if (m.on && !row) send(conn.ws, { type: 'notice', message: 'Sign in with YouTube first.' });
    if (on) p.coStream.set(conn.user.id, conn.user.username); else p.coStream.delete(conn.user.id);
    send(conn.ws, { type: 'co-stream', party: p.id, on, self: true, channelTitle: row ? row.channel_title : null });
    send(p.host.ws, { type: 'co-stream', party: p.id, user: { id: conn.user.id, username: conn.user.username }, on, channelTitle: row ? row.channel_title : null });
  },

  signal(conn, m, p) {
    if (!p || !inParty(p, conn)) return;
    const target = connById(p, m.to);
    if (!target || target === conn || (conn !== p.host && target !== p.host)) return;
    send(target.ws, { type: 'signal', party: p.id, from: conn.id, data: m.data });
  },
};

function onSocket(ws) {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  let conn = null;

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.type !== 'string') return;

    if (!conn) {
      if (m.type !== 'auth') return;
      const user = userFromToken(m.token);
      if (!user) { send(ws, { type: 'auth-failed' }); ws.close(); return; }
      conn = { id: 'c' + ++connSeq + crypto.randomBytes(3).toString('hex'), ws, user, parties: new Set(), device: String(m.device || 'web').slice(0, 20) };
      const first = !online.has(user.id);
      if (first) online.set(user.id, new Set());
      online.get(user.id).add(conn);
      send(ws, { type: 'hello', user, conn: conn.id });
      if (first) notifyPresence(user.id, true);
      return;
    }

    const h = handlers[m.type];
    if (h) h(conn, m, m.party ? parties.get(m.party) : null);
  });

  ws.on('close', () => {
    if (!conn) return;
    for (const id of [...conn.parties]) { const p = parties.get(id); if (p) leaveParty(conn, p); }
    const set = online.get(conn.user.id);
    if (set) {
      set.delete(conn);
      if (!set.size) { online.delete(conn.user.id); notifyPresence(conn.user.id, false); }
    }
  });
}

/* ------------------------------------------------------------------ servers */
const socketWss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
socketWss.on('connection', onSocket);
const ingestWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
// Phone game feeds (player 2's phone waiting to be put into the host's split screen)
const feeds = new FeedHub((partyId, user, ready) => {
  const p = parties.get(partyId);
  if (p) send(p.host.ws, { type: 'phone-feed', party: partyId, user: { id: user.id, username: user.username }, ready });
});
ingestWss.on('connection', createIngest({
  ffmpegPath: FFMPEG,
  allowCopy: process.env.RELAY_REENCODE !== '1',
  x264Preset: process.env.X264_PRESET || 'veryfast',
  compositePreset: process.env.X264_PRESET_SPLIT || 'superfast',
  authorize: (m) => (userFromToken(m.token) ? null : 'Please log in again before going live.'),
  getFeed: (m) => {
    const user = userFromToken(m.token);
    const p = parties.get(String(m.party || ''));
    if (!p) return 'Your studio was closed. Open it again and invite your friend.';
    if (p.host.user.id !== user.id) return 'Only the host can go live.';
    // phone + phone stream: the first friend's phone game goes next to the host's (null → only the host's game)
    return feeds.list(p.id).find((f) => f.user.id !== user.id) || null;
  },
  onFeed: (ws, m) => {
    const user = userFromToken(m.token);
    const p = parties.get(String(m.party || ''));
    if (!p) return 'The studio was closed.';
    const inStudio = p.host.user.id === user.id || [...p.members.values()].some((x) => x.slot === 'friend' && x.conn.user.id === user.id);
    if (!inStudio) return 'Join your friend\'s studio first.';
    return feeds.register(p.id, user, ws);
  },
}));
// The studio host watching phone games (each friend's, or their own phone's) as video
const feedViewWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
feedViewWss.on('connection', createFeedView({
  ffmpegPath: FFMPEG,
  log: () => {},
  check: (m) => {
    const user = userFromToken(m.token);
    if (!user) return 'Please log in again.';
    const p = parties.get(String(m.party || ''));
    if (!p) return 'The studio was closed.';
    if (p.host.user.id !== user.id) return 'Only the host can watch phone games.';
    return feeds.get(p.id, Number(m.user)) || 'That phone game is not connected.';
  },
}));

setInterval(() => {
  for (const ws of socketWss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000).unref();

function attachWs(server) {
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    const wss = pathname === '/ws' ? socketWss : pathname === '/ingest' ? ingestWss : pathname === '/feedview' ? feedViewWss : null;
    if (!wss) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
}

const httpServer = http.createServer(app);
attachWs(httpServer);
(cloud ? cloud.load(db, SCHEMA, ['users', 'sessions', 'friends', 'youtube', 'recovery']) : Promise.resolve()).then(() => {
  httpServer.listen(PORT, () => {
    console.log('\n  Asura Streaming server is running\n');
    console.log(`  This PC:  http://localhost:${PORT}`);
  });
}, (e) => {
  console.error(`\n  ! Could not open the Turso database: ${e.message}\n    Check TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.\n`);
  process.exit(1);
});
// Hosts stop the server with SIGTERM on every update: save any last changes to Turso first.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, () => {
    (cloud ? cloud.drain() : Promise.resolve()).then(() => process.exit(0));
  });
}

// Self-signed HTTPS for testing phones on the same Wi-Fi. Hosting providers give you real HTTPS, so it is off there.
const selfsigned = process.env.NO_HTTPS === '1' ? null : safeRequire('selfsigned');
if (selfsigned) {
  const ips = lanAddresses();
  const pems = selfsigned.generate([{ name: 'commonName', value: 'Asura Streaming' }], {
    days: 825, keySize: 2048, algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }, ...ips.map((ip) => ({ type: 7, ip }))] }],
  });
  const httpsServer = https.createServer({ key: pems.private, cert: pems.cert }, app);
  attachWs(httpsServer);
  httpsServer.listen(HTTPS_PORT, () => {
    for (const ip of ips) console.log(`  Wi-Fi:    https://${ip}:${HTTPS_PORT}  (test only – accept the warning)`);
    console.log('');
  });
}

const probe = spawnSync(FFMPEG, ['-version'], { encoding: 'utf8', windowsHide: true });
if (probe.error || probe.status !== 0) console.warn(`  ! FFmpeg not found (${FFMPEG}). Website/phone streaming to YouTube will fail until it is installed.`);
