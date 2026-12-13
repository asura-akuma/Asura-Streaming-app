'use strict';
/*
 * Points the phone apps at your server and adds camera/microphone permissions.
 *   npm run set-server -- https://your-server.example.com
 * Run it again after `npx cap add android` / `npx cap add ios`, then `npx cap sync`.
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const cfgPath = path.join(root, 'capacitor.config.json');
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));

const arg = process.argv[2];
if (arg) {
  const u = new URL(arg);
  cfg.server = { ...(cfg.server || {}), url: u.origin, cleartext: u.protocol === 'http:' };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
  console.log(`Server set to ${u.origin}`);
  if (u.protocol === 'http:' && u.hostname !== 'localhost') {
    console.warn('! Phones only allow the camera on https:// addresses (or http://localhost with "adb reverse"). Use your https server address.');
  }
} else {
  console.log(`Server: ${cfg.server && cfg.server.url}`);
}

// Android: camera + microphone permissions
const manifest = path.join(root, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
if (fs.existsSync(manifest)) {
  let xml = fs.readFileSync(manifest, 'utf8');
  const perms = ['android.permission.CAMERA', 'android.permission.RECORD_AUDIO', 'android.permission.MODIFY_AUDIO_SETTINGS', 'android.permission.WAKE_LOCK'];
  const missing = perms.filter((p) => !xml.includes(`"${p}"`));
  if (missing.length) {
    const lines = missing.map((p) => `    <uses-permission android:name="${p}" />`).join('\n');
    xml = xml.replace(/(\s*<application)/, `\n${lines}\n    <uses-feature android:name="android.hardware.camera" android:required="false" />$1`);
    fs.writeFileSync(manifest, xml);
    console.log('Android: added camera/microphone permissions');
  }
}

// iOS: camera + microphone usage descriptions
const plist = path.join(root, 'ios', 'App', 'App', 'Info.plist');
if (fs.existsSync(plist)) {
  let xml = fs.readFileSync(plist, 'utf8');
  const add = [];
  if (!xml.includes('NSCameraUsageDescription')) add.push('\t<key>NSCameraUsageDescription</key>\n\t<string>Your camera is shown in the live stream.</string>');
  if (!xml.includes('NSMicrophoneUsageDescription')) add.push('\t<key>NSMicrophoneUsageDescription</key>\n\t<string>Your voice is included in the live stream.</string>');
  if (add.length) {
    const i = xml.lastIndexOf('</dict>');
    xml = xml.slice(0, i) + add.join('\n') + '\n' + xml.slice(i);
    fs.writeFileSync(plist, xml);
    console.log('iOS: added camera/microphone descriptions');
  }
}
