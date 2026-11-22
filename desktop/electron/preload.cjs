const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('shotaiImages', {
  importFolder: () => ipcRenderer.invoke('shotai:image-import'),
  test: () => ipcRenderer.invoke('shotai:image-test'),
  onProgress(callback) {
    const listener = (_event, progress) => callback(progress)
    ipcRenderer.on('shotai:image-progress', listener)
    return () => ipcRenderer.removeListener('shotai:image-progress', listener)
  },
})
