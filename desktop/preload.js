// What the app's pages may ask for. `rec` is for the hidden recorder page, `app` for the window and the pill.
const { contextBridge, ipcRenderer } = require('electron')

if (location.pathname.endsWith('/recorder.html')) {
  contextBridge.exposeInMainWorld('rec', {
    chunk: (name, ext, buf) => ipcRenderer.send('chunk', name, ext, buf),
    info: info => ipcRenderer.send('info', info),
    devices: list => ipcRenderer.send('devices', list),
    onPicture: fn => ipcRenderer.on('picture', (_e, jpeg) => fn(jpeg)),
  })
} else {
  contextBridge.exposeInMainWorld('app', {
    get: () => ipcRenderer.invoke('get'),
    on: (name, fn) => { if (['state', 'picture', 'show'].includes(name)) ipcRenderer.on(name, (_e, value) => fn(value)) },
    do: async (name, value) => {
      const { error } = await ipcRenderer.invoke('do', name, value)
      if (error) throw new Error(error)
    },
  })
}
