const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('munora', {
  platform: 'electron',
  loadStore: () => ipcRenderer.invoke('store:load'),
  saveStore: (json) => ipcRenderer.invoke('store:save', json),
  setAsideStore: () => ipcRenderer.invoke('store:setAside'),
  eraseStore: () => ipcRenderer.invoke('store:erase'),
  openDataFolder: () => ipcRenderer.invoke('data:openFolder'),
  netFetch: (req) => ipcRenderer.invoke('net:fetch', req),
  saveTextFile: (req) => ipcRenderer.invoke('file:saveText', req),
  secretsProtected: () => ipcRenderer.invoke('app:secretsProtected'),
  scanEmail: (req) => ipcRenderer.invoke('email:scan', req),
  // The main process holds the window open until `flush` settles, so the last edit is
  // on disk before the window goes. It always answers, even if the flush throws.
  onBeforeClose: (flush) => {
    ipcRenderer.removeAllListeners('app:before-close');
    ipcRenderer.on('app:before-close', () => {
      Promise.resolve()
        .then(() => flush())
        .catch(() => {})
        .finally(() => ipcRenderer.send('app:close-ready'));
    });
  },
});
