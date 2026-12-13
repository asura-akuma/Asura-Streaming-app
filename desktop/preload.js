'use strict';
// Bridge between the studio page and the Windows app (see public/app.js → NATIVE).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('studioNative', {
  platform: 'windows',
  info: () => ipcRenderer.invoke('native-info'),
  screenSources: () => ipcRenderer.invoke('screen-sources'),
  chooseSource: (id, audio) => ipcRenderer.invoke('choose-source', { id, audio }),
  setServer: (url) => ipcRenderer.invoke('set-server', url),
  getServer: () => ipcRenderer.invoke('get-server'),
});
