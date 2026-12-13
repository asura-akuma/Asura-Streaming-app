'use strict';
// Builds an installable debug APK using Android Studio's bundled Java and SDK.
//   npm run android:apk   ->   android/app/build/outputs/apk/debug/app-debug.apk
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const env = { ...process.env };
const studioJbr = ['C:\\Program Files\\Android\\Android Studio\\jbr', '/Applications/Android Studio.app/Contents/jbr/Contents/Home']
  .find((p) => fs.existsSync(p));
if (studioJbr) env.JAVA_HOME = studioJbr;
const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT ||
  [path.join(env.LOCALAPPDATA || '', 'Android', 'Sdk'), path.join(env.HOME || '', 'Library', 'Android', 'sdk')].find((p) => p && fs.existsSync(p));
if (sdk) env.ANDROID_HOME = sdk;

const androidDir = path.join(__dirname, '..', 'android');
// Java on Windows fails with "Unable to establish loopback connection" when the temp path is too long
const shortTmp = path.join(__dirname, '..', '.tmp');
fs.mkdirSync(shortTmp, { recursive: true });
env.JAVA_TOOL_OPTIONS = `${env.JAVA_TOOL_OPTIONS || ''} -Djdk.net.unixdomain.tmpdir="${shortTmp}" -Djava.io.tmpdir="${shortTmp}"`.trim();
if (sdk) fs.writeFileSync(path.join(androidDir, 'local.properties'), `sdk.dir=${sdk.replace(/\\/g, '\\\\')}\n`);
const gradlew = path.join(androidDir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
execSync(`"${gradlew}" assembleDebug`, { cwd: androidDir, env, stdio: 'inherit' });
console.log('\nAPK: ' + path.join(androidDir, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'));
