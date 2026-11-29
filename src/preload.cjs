const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lectures', {
  call: async (name, value) => {
    const result = await ipcRenderer.invoke('app:action', name, value);
    if (result.error) throw new Error(result.error);
    return result.data;
  },
  subscribe: callback => ipcRenderer.on('app:state', (_event, data) => callback(data)),
});
