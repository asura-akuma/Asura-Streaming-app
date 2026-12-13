'use strict';
/*
 * Asura Streaming – Windows app
 *  - opens the studio from your online server (same accounts, friends and invites as the website/phones)
 *  - its own screen picker with game-sound capture (Windows system audio loopback)
 *  - never pauses in the background while you play
 *  - relays the stream to YouTube from this PC with a bundled FFmpeg (no load on your server)
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { app, BrowserWindow, session, desktopCapturer, ipcMain, shell, Menu, dialog } = require('electron');
const { WebSocketServer } = require('ws');
const createIngest = require('./ingest');
const pkg = require('./package.json');

const ffmpegPath = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
const configFile = () => path.join(app.getPath('userData'), 'config.json');
let config = {};
let win = null;
let ingestPort = 0;
const ingestSecret = crypto.randomBytes(24).toString('hex');
let chosenSource = null;

function loadConfig() {
  try { config = JSON.parse(fs.readFileSync(configFile(), 'utf8')); } catch { config = {}; }
  if (!config.serverUrl) config.serverUrl = process.env.STUDIO_SERVER || pkg.studioServerUrl || '';
}
function saveConfig() {
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(config, null, 2));
}

function startIngest() {
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ server, path: '/ingest', maxPayload: 64 * 1024 * 1024 });
  wss.on('connection', createIngest({
    ffmpegPath,
    allowCopy: false, // encode on this PC for the best quality
    authorize: (m) => (m.secret === ingestSecret ? null : 'Not authorised.'),
  }));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => { ingestPort = server.address().port; resolve(); }));
}

function openStudio() {
  if (config.serverUrl) win.loadURL(config.serverUrl);
  else win.loadFile(path.join(__dirname, 'setup.html'));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0a0c11',
    title: 'Asura Streaming',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      backgroundThrottling: false, // keep compositing/streaming while the game is in front
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    win.loadFile(path.join(__dirname, 'setup.html'), { query: { error: `Could not open ${config.serverUrl} (${desc}).` } });
  });
  openStudio();
}

app.whenReady().then(async () => {
  loadConfig();
  await startIngest();

  const allowed = new Set(['media', 'display-capture', 'notifications', 'clipboard-sanitized-write', 'fullscreen', 'fileSystem']); // fileSystem: save recordings into a chosen folder
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(allowed.has(permission)));
  session.defaultSession.setPermissionCheckHandler((wc, permission) => allowed.has(permission));

  // getDisplayMedia() in the page → the source picked in our own picker (+ game sound on Windows)
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
    const pick = chosenSource && sources.find((s) => s.id === chosenSource.id);
    const answer = { video: pick || sources[0] };
    if (chosenSource && chosenSource.audio && process.platform === 'win32') answer.audio = 'loopback';
    chosenSource = null;
    callback(answer);
  });

  ipcMain.handle('native-info', () => ({ ingest: `ws://127.0.0.1:${ingestPort}/ingest`, secret: ingestSecret, version: app.getVersion() }));
  ipcMain.handle('screen-sources', async () => {
    const list = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 } });
    return list
      .filter((s) => !/^Asura Streaming/.test(s.name))
      .map((s) => ({ id: s.id, name: s.name, thumbnail: s.thumbnail.toDataURL() }));
  });
  ipcMain.handle('choose-source', (e, { id, audio }) => { chosenSource = { id, audio: !!audio }; return true; });
  ipcMain.handle('set-server', (e, url) => {
    let u;
    try { u = new URL(String(url).trim()); } catch { return 'That is not a valid address.'; }
    if (!/^https?:$/.test(u.protocol)) return 'The address must start with https:// (or http://localhost for testing).';
    config.serverUrl = u.origin;
    saveConfig();
    openStudio();
    return null;
  });
  ipcMain.handle('get-server', () => config.serverUrl || '');

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'App',
      submenu: [
        { label: 'Change server…', click: () => win.loadFile(path.join(__dirname, 'setup.html')) },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { label: 'About', click: () => dialog.showMessageBox(win, { message: `Asura Streaming ${app.getVersion()}`, detail: `Server: ${config.serverUrl || 'not set'}` }) },
        { role: 'quit' },
      ],
    },
    { role: 'viewMenu' },
  ]));

  createWindow();
});

app.on('window-all-closed', () => app.quit());
