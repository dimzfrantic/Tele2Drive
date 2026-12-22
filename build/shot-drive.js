'use strict';
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1040,
    height: 700,
    webPreferences: { preload: path.join(__dirname, 'stub-preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  await win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  await win.webContents.executeJavaScript(`
    (async () => {
      const { render } = await import('./app.js');
      render({
        status: 'montado', hasApi: true, variante: 'public',
        user: { name: 'Mac Tester' }, qr: null,
        mounted: { path: '/Users/basti/Tele2Drive', letter: '/Users/basti/Tele2Drive', mode: 'nfs' },
        mountPoint: '/Users/basti/Tele2Drive', letter: '/Users/basti/Tele2Drive',
        stats: { bytes: 1288490188, files: 42, dirs: 7 },
        rclone: true, winfsp: true, channel: { title: 'Tele2Drive' },
        activity: [], log: ['Volume mounted'], versao: '0.11.1',
        miniaturas: { ligado: true, feitos: 10, total: 12, ativo: true },
        previas: { bytes: 1048576, limite: 1073741824, arquivos: 8 },
        pastaCache: '/tmp', cachePreviasMB: 1024,
        cifra: { ligado: false, existe: false, desbloqueada: false, precisaSenha: false },
        apiKey: { source: 'user', apiId: '1234567' },
        sync: { pastas: [] }, freeLetters: [],
      });
    })()
  `);
  await new Promise((r) => setTimeout(r, 400));
  fs.writeFileSync('/tmp/tele2drive-mac-drive.png', (await win.webContents.capturePage()).toPNG());
  app.exit(0);
});
