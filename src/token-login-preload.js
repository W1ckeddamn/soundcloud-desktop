const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tokenLogin', {
  submit: (token) => ipcRenderer.invoke('token-login:submit', token),
  openSoundCloud: () => ipcRenderer.send('token-login:open-browser'),
  close: () => ipcRenderer.send('token-login:close')
});
