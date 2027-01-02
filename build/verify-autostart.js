// Loads the real renderer in a hidden window and checks the "Start with Windows" box (#24):
// ticking it must be applied right away, survive leaving the Options tab without clicking Save,
// and go back to the real state (with an error) when the system does not keep the change.
// Run: node_modules/electron/dist/electron.exe build/verify-autostart.js
'use strict';
const path = require('path');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();

const PROBE = `(async () => {
  const { render } = await import('./app.js');
  const el = (id) => document.getElementById(id);
  const tab = (t) => document.querySelector('.nav[data-tela="' + t + '"]').click();
  const wait = () => new Promise((r) => setTimeout(r, 120));
  const calls = (c) => window.api.__chamadas().filter((x) => x.canal === c);
  const out = {};
  const options = { autoMount: true, autoStart: false, cacheSizeGB: 10, driveName: 'Tele2Drive', miniaturas: true, modoEnvio: 'direto', cachePreviasMB: 512, pastaCache: 'C:/cache' };
  const setSystem = (on) => window.api.__setResposta('opcoes', { ok: true, data: { ...options, autoStart: on } });
  render({ status: 'conectado', hasApi: true, variante: 'public', user: { name: 'Tester' }, qr: null, sync: { pastas: [] }, stats: { bytes: 0, files: 0, dirs: 0 }, freeLetters: ['T', 'U'], letter: 'T', miniaturas: null, previas: null, cifra: null, apiKey: null, winfsp: true, channel: null, activity: [], log: [] });

  // 1) tick the box, leave the tab without Save and come back
  setSystem(false);
  tab('opcoes'); await wait();
  el('optDriveName').value = 'Not saved yet';
  window.api.__limparChamadas();
  window.api.__setResposta('definirAutoStart', { ok: true, data: true });
  el('optAutoStart').click(); await wait();
  const sent = calls('definirAutoStart');
  out.tick = { applied: sent.length === 1 && sent[0].args[0] === true, checked: el('optAutoStart').checked, otherEditsKept: el('optDriveName').value === 'Not saved yet' };
  if (sent.length) setSystem(true); // only a call to the main process changes the system
  tab('unidade'); await wait(); tab('opcoes'); await wait();
  out.reopen = { checked: el('optAutoStart').checked };

  // 2) untick
  el('optAutoStart').checked = true;
  window.api.__limparChamadas();
  window.api.__setResposta('definirAutoStart', { ok: true, data: false });
  el('optAutoStart').click(); await wait();
  const off = calls('definirAutoStart');
  out.untick = { applied: off.length === 1 && off[0].args[0] === false, checked: el('optAutoStart').checked, error: el('toast').classList.contains('erro') };

  // 3) the system did not keep the change (e.g. an antivirus removed the entry)
  el('optAutoStart').click(); await wait();
  out.refused = { checked: el('optAutoStart').checked, error: el('toast').classList.contains('erro') };

  // 4) the call itself fails
  window.api.__setResposta('definirAutoStart', { ok: false, error: 'boom' });
  el('optAutoStart').click(); await wait();
  out.failed = { checked: el('optAutoStart').checked, error: el('toast').textContent === 'boom', enabled: !el('optAutoStart').disabled };

  // 5) Save leaves the startup entry alone
  window.api.__limparChamadas();
  el('btSalvarOpc').click(); await wait();
  const save = calls('salvarOpcoes');
  out.save = { called: save.length === 1, withoutAutoStart: save.length === 1 && !('autoStart' in save[0].args[0]) };
  return out;
})().catch((e) => ({ erro: String((e && e.stack) || e) }))`;

const EXPECTED = {
  tick: { applied: true, checked: true, otherEditsKept: true },
  reopen: { checked: true },
  untick: { applied: true, checked: false, error: false },
  refused: { checked: false, error: true },
  failed: { checked: false, error: true, enabled: true },
  save: { called: true, withoutAutoStart: true },
};

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 800,
    webPreferences: { preload: path.join(__dirname, 'stub-preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  await win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  const out = await win.webContents.executeJavaScript(PROBE, true).catch((e) => ({ erro: e.message }));
  if (out.erro) { console.log('PROBE FAILED:', out.erro); app.exit(1); return; }

  let failures = 0;
  for (const [name, fields] of Object.entries(EXPECTED)) {
    for (const [field, value] of Object.entries(fields)) {
      const real = out[name] && out[name][field];
      if (real !== value) { failures++; console.log(`FAIL ${name}.${field}: expected ${value}, got ${real}`); }
    }
  }
  console.log(failures ? `${failures} check(s) failed` : 'ALL OK: "Start with Windows" is applied on click and never lies about the real state');
  app.exit(failures ? 1 : 0);
});
