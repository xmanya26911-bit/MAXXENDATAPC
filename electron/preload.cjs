const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('maxxendataDesktop', {
  isDesktopApp: true,
  platform: process.platform,
});
