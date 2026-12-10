const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('recordingFile', {
  write: bytes => ipcRenderer.invoke('recording:write', bytes),
  failure: message => ipcRenderer.invoke('recording:failure', String(message)),
  onRegion: callback => ipcRenderer.on('recording:region', (_event, area) => callback(area)),
});
