const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('recordingFile', {
  write: bytes => ipcRenderer.invoke('recording:write', bytes),
  failure: message => ipcRenderer.invoke('recording:failure', String(message)),
});
