const { app, BrowserWindow, Menu, Tray, dialog, nativeImage, nativeTheme, shell } = require('electron');
const http = require('http');
const path = require('path');

app.setAppUserModelId('com.aistudio.maxxendata.desktop');
nativeTheme.themeSource = 'dark';

let mainWindow = null;
let tray = null;
let httpServer = null;
let isQuitting = false;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

function getResourceRoot() {
  return app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '..');
}

function resolveIconImage() {
  const root = getResourceRoot();
  const candidates = [
    path.join(root, 'build', 'icon.png'),
    path.join(root, 'dist', 'maxxen-icon.png'),
    path.join(root, 'public', 'maxxen-icon.png'),
    path.join(__dirname, '..', 'public', 'maxxen-icon.png'),
  ];
  for (const p of candidates) {
    const img = nativeImage.createFromPath(p);
    if (!img.isEmpty()) return img;
  }
  return undefined;
}

function checkHealthPort(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve(Boolean(parsed && parsed.ok));
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function ensureBackendServer(port) {
  process.env.NODE_ENV = 'production';
  process.env.PORT = String(port);
  process.env.MAXXENDATA_NO_AUTOSTART = '1';
  process.env.MAXXENDATA_APP_ROOT = getResourceRoot();
  process.env.MAXXENDATA_IS_PACKAGED = app.isPackaged ? '1' : '0';
  process.env.MAXXENDATA_EXE_PATH = process.env.PORTABLE_EXECUTABLE_FILE || (app.isPackaged ? process.execPath : '');

  // If Vault Server is already running on this port (e.g. via start-windows.bat), attach cleanly
  if (await checkHealthPort(port)) {
    return;
  }

  const serverCjs = path.join(getResourceRoot(), 'dist-server', 'server.cjs');
  const mod = require(serverCjs);
  if (typeof mod.setServerShutdownHandler === 'function') {
    mod.setServerShutdownHandler(() => {
      isQuitting = true;
      app.quit();
    });
  }
  const started = await mod.startVaultServer({ port, host: '0.0.0.0' });
  httpServer = started.server;
}

function createTray(icon) {
  if (tray || !icon) return;
  try {
    tray = new Tray(icon.resize({ width: 16, height: 16 }));
    tray.setToolTip('MAXXENDATA Vault (D:\\MAXXENDATA)');
    const menu = Menu.buildFromTemplate([
      {
        label: 'Open MAXXENDATA',
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      { type: 'separator' },
      {
        label: 'Quit Vault & Server',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
    tray.on('double-click', () => {
      if (mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
    });
  } catch {
    // non-fatal if tray initialization unavailable
  }
}

function createWindow(port) {
  const icon = resolveIconImage();
  mainWindow = new BrowserWindow({
    title: 'MAXXENDATA Vault',
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    icon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.loadURL(`http://127.0.0.1:${port}`);
  createTray(icon);
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  if (httpServer) {
    try {
      httpServer.close();
    } catch {
      // ignore
    }
    httpServer = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && (!tray || isQuitting)) {
    app.quit();
  }
});

app.whenReady().then(async () => {
  const port = Number(process.env.PORT || 4800);
  try {
    await ensureBackendServer(port);
    createWindow(port);
  } catch (err) {
    dialog.showErrorBox(
      'MAXXENDATA Startup Error',
      err instanceof Error ? err.message : String(err)
    );
    isQuitting = true;
    app.quit();
  }
});
