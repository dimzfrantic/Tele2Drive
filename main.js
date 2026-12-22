'use strict';
const { app, BrowserWindow, ipcMain, Tray, Menu, shell, safeStorage, nativeImage, dialog } = require('electron');
const { genehmigen } = require('./src/auth-mac');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { Engine } = require('./src/engine');
const { validarChave } = require('./src/telegram');
const atualizacao = require('./src/atualizacao');
const { idiomaDe, formatLogTime, traduzLog, traduzErro, tMain } = require('./src/i18n');
const { HAUPT_ID, kontoDataDir, kontoLogDatei, sauberName, defaultMount, defaultVolumeLabel, volumeOrdnerName, neueKontoId, ladeKonten, speichereKonten, belegterMount } = require('./src/konten');
const { normalisiereProxy, proxyFuerUi } = require('./src/proxy');

// The public build ships without an app key, so it keeps its own data folder: it can sit next
// to the personal build without sharing settings, login or index. This must run BEFORE the
// single-instance lock, because that lock is keyed on the userData path.
const VARIANTE = require('./package.json').variant;
if (VARIANTE === 'public') app.setPath('userData', app.getPath('userData') + '-public');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

// Versão portátil: guarda tudo ao lado do .exe
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
const dataDir = portableDir ? path.join(portableDir, 'Tele2Drive-dados') : path.join(app.getPath('userData'), 'dados');
fs.mkdirSync(dataDir, { recursive: true });
const rcloneName = process.platform === 'win32' ? 'rclone.exe' : 'rclone';
const rclonePath = app.isPackaged ? path.join(process.resourcesPath, 'vendor', rcloneName) : path.join(__dirname, 'vendor', rcloneName);
const iconPath = path.join(__dirname, 'assets', 'icon.png');
const trayIconPath = path.join(__dirname, 'assets', 'tray.png');

function trayImage() {
  if (fs.existsSync(trayIconPath)) return nativeImage.createFromPath(trayIconPath);
  return nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18, quality: 'best' });
}

// ---------- Config with secrets encrypted (safeStorage / macOS Keychain) ----------
const SECRET_KEYS = ['apiHash', 'session', 'chaveCifra'];
let idiomaAktuell = 'en';
let konten = ladeKonten(dataDir);
const laufwerke = new Map();
let aktivId = konten.aktiv;
let win = null;
let tray = null;
let engine = null;
let config = {};
let quitting = false;
const PROXY_AUS = { an: false, art: 'socks5', host: '', port: 1080, user: '', pass: '', secret: '' };
const finderNamen = new Map();

function proxyAusRoh(raw) {
  if (!raw || !raw.an) return { ...PROXY_AUS };
  const p = { an: true, art: raw.art || 'socks5', host: raw.host || '', port: raw.port || 1080, user: raw.user || '', pass: raw.pass || '', secret: raw.secret || '' };
  try { if (raw.passEnc) p.pass = decifrarSegredo(raw.passEnc); } catch {}
  try { if (raw.secretEnc) p.secret = decifrarSegredo(raw.secretEnc); } catch {}
  return p;
}
function proxyVon(k) {
  return proxyAusRoh(k && k.config && k.config.proxy);
}
function proxyVonAktiv() {
  return proxyVon(aktivKonto());
}

function kontoVon(id) { return laufwerke.get(id || aktivId); }
function aktivKonto() { return kontoVon(aktivId); }

function registrarIn(datei, line) {
  try {
    const st = fs.statSync(datei);
    if (st.size > 1024 * 1024) fs.renameSync(datei, datei + '.1');
  } catch {}
  const roh = String(line);
  const stamped = /^\[[^\]]+\]/.test(roh) || roh.startsWith('---')
    ? roh
    : `[${formatLogTime(new Date(), idiomaAktuell)}] ${traduzLog(roh, idiomaAktuell)}`;
  try { fs.appendFileSync(datei, stamped + '\r\n'); } catch {}
}
function registrar(line) {
  const k = aktivKonto();
  registrarIn(k ? kontoLogDatei(dataDir, k.meta) : path.join(dataDir, 'registro.log'), line);
}
function leseLogDatei(datei) {
  let txt = '';
  for (const f of [datei + '.1', datei]) {
    try { txt += fs.readFileSync(f, 'utf8'); } catch {}
  }
  return txt.split(/\r?\n/).filter(Boolean);
}
function lerRegistro() {
  const mehrere = konten.liste.length > 1;
  const zeilen = [];
  for (const meta of konten.liste) {
    const prefix = mehrere ? `[${meta.name}] ` : '';
    for (const z of leseLogDatei(kontoLogDatei(dataDir, meta))) zeilen.push(prefix + z);
  }
  return { datei: dataDir, zeilen: zeilen.slice(-500) };
}

function chaveLocal() {
  const p = path.join(dataDir, 'chave-local.bin');
  try { const k = fs.readFileSync(p); if (k.length === 32) return k; } catch {}
  const k = crypto.randomBytes(32);
  fs.writeFileSync(p, k);
  return k;
}
function cifrarSegredo(v) {
  if (safeStorage.isEncryptionAvailable()) return safeStorage.encryptString(v).toString('base64');
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', chaveLocal(), iv);
  const d = Buffer.concat([c.update(v, 'utf8'), c.final()]);
  return 'l1:' + Buffer.concat([iv, c.getAuthTag(), d]).toString('base64');
}
function decifrarSegredo(enc) {
  if (enc.startsWith('l1:')) {
    const b = Buffer.from(enc.slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', chaveLocal(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  }
  return safeStorage.decryptString(Buffer.from(enc, 'base64'));
}

function lerArquivoConfig(configFile, log) {
  for (const f of [configFile, configFile + '.bak']) {
    try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (f !== configFile) log('config.json unreadable: using the backup copy'); return j; }
    catch (e) { if (e.code !== 'ENOENT') log(`${path.basename(f)} unreadable: ${e.message}`); }
  }
  return {};
}

function loadKontoConfig(k) {
  const raw = lerArquivoConfig(k.configFile, (line) => registrarIn(kontoLogDatei(dataDir, k.meta), line));
  const cfg = { ...raw };
  registrarIn(kontoLogDatei(dataDir, k.meta), `--- Starting v${app.getVersion()} (${app.isPackaged ? 'installed' : 'dev'}) data=${k.ordner} encryption=${safeStorage.isEncryptionAvailable()}`);
  for (const key of SECRET_KEYS) {
    if (raw[key + 'Enc']) {
      try { cfg[key] = decifrarSegredo(raw[key + 'Enc']); registrarIn(kontoLogDatei(dataDir, k.meta), `${key}: read (${cfg[key].length})`); }
      catch (e) { cfg[key] = ''; k.naoLidos[key] = raw[key + 'Enc']; registrarIn(kontoLogDatei(dataDir, k.meta), `${key}: could NOT decrypt (kept in the file): ${e.message}`); }
      delete cfg[key + 'Enc'];
    } else if (raw[key]) registrarIn(kontoLogDatei(dataDir, k.meta), `${key}: in plain text (will be encrypted)`);
  }
  cfg.idioma = idiomaAktuell;
  cfg.kontoName = k.meta.name;
  if (raw.proxy) cfg.proxy = proxyAusRoh(raw.proxy);
  else if (konten.proxy) cfg.proxy = proxyAusRoh(konten.proxy);
  else cfg.proxy = { ...PROXY_AUS };
  return cfg;
}
function saveKontoConfig(k, cfg) {
  const out = { ...cfg };
  const proxy = proxyAusRoh(cfg.proxy);
  out.proxy = proxy.an ? {
    an: true,
    art: proxy.art,
    host: proxy.host,
    port: proxy.port,
    user: proxy.user || '',
    passEnc: proxy.pass ? cifrarSegredo(proxy.pass) : undefined,
    secretEnc: proxy.secret ? cifrarSegredo(proxy.secret) : undefined,
  } : { an: false };
  for (const key of SECRET_KEYS) {
    if (out[key]) { out[key + 'Enc'] = cifrarSegredo(out[key]); delete k.naoLidos[key]; }
    else if (k.naoLidos[key]) out[key + 'Enc'] = k.naoLidos[key];
    delete out[key];
  }
  const txt = JSON.stringify(out, null, 2);
  fs.mkdirSync(path.dirname(k.configFile), { recursive: true });
  const tmp = k.configFile + '.tmp';
  fs.writeFileSync(tmp, txt);
  fs.renameSync(tmp, k.configFile);
  try { fs.writeFileSync(k.configFile + '.bak', txt); } catch {}
}
function saveConfig(cfg) {
  const k = aktivKonto();
  if (!k) return;
  k.config = cfg;
  config = cfg;
  saveKontoConfig(k, cfg);
}

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

function laufwerksName(k, index) {
  const mounted = k && k.engine && k.engine.mounter.mountPoint;
  if (mounted) return finderNamen.get(k.meta.id) || path.basename(mounted);
  const gespeichert = volumeOrdnerName(k && k.config && k.config.volumeLabel);
  if (gespeichert) return gespeichert;
  if (k && k.config && k.config.mountPoint) return path.basename(k.config.mountPoint);
  return defaultVolumeLabel(index);
}

function finderVolumeName(mountPath) {
  return new Promise((resolve) => {
    if (!mountPath || process.platform !== 'darwin') return resolve('');
    const script = `tell application "Finder" to get name of disk of (POSIX file ${JSON.stringify(mountPath)} as alias)`;
    execFile('osascript', ['-e', script], { timeout: 4000 }, (err, stdout) => {
      resolve(err ? '' : String(stdout || '').trim());
    });
  });
}

async function merkeFinderNamen() {
  for (const [id, k] of laufwerke) {
    const p = k.engine && k.engine.mounter.mountPoint;
    if (!p) { finderNamen.delete(id); continue; }
    const name = await finderVolumeName(p);
    finderNamen.set(id, name || path.basename(p));
  }
}

async function ordnerFreiFuerMount(ziel, aktuell) {
  if (aktuell && path.resolve(aktuell) === path.resolve(ziel)) return;
  try {
    const st = await fs.promises.stat(ziel);
    if (!st.isDirectory()) throw new Error('That path is not a folder.');
    const namen = await fs.promises.readdir(ziel);
    if (namen.length) throw new Error('That folder already exists and is not empty.');
  } catch (e) {
    if (e && e.code === 'ENOENT') return;
    throw e;
  }
}

function kontenStand() {
  return konten.liste.map((meta, index) => {
    const k = laufwerke.get(meta.id);
    const s = k && k.engine ? k.engine.state() : null;
    return {
      id: meta.id,
      name: meta.name,
      aktiv: meta.id === aktivId,
      status: s ? s.status : 'desconectado',
      user: s && s.user ? (s.user.name || s.user.phone) : '',
      mounted: s && s.mounted ? s.mounted.path : '',
      mountPoint: (s && s.mountPoint) || defaultMount({ volumeLabel: k && k.config && k.config.volumeLabel }, index),
      volumeLabel: laufwerksName(k, index),
      apiId: s && s.apiKey ? s.apiKey.apiId : null,
    };
  });
}

function standFuerUi(s) {
  const aktiv = aktivKonto();
  const index = aktiv ? konten.liste.indexOf(aktiv.meta) : 0;
  return { ...s, variante: VARIANTE || 'personal', versao: app.getVersion(), konten: kontenStand(), kontoAktiv: aktivId, kontoName: (aktiv && aktiv.meta.name) || '', volumeLabel: laufwerksName(aktiv, index), proxy: proxyFuerUi(proxyVonAktiv()), logDatei: dataDir };
}

function setAktiv(id) {
  if (!laufwerke.has(id)) throw new Error('Account not found.');
  aktivId = id;
  konten.aktiv = id;
  speichereKonten(dataDir, { ...konten, idioma: idiomaAktuell });
  const k = laufwerke.get(id);
  engine = k.engine;
  config = k.config;
  if (engine) { engine._emit(); updateTray(); }
  return standFuerUi(engine.state());
}

function createWindow() {
  win = new BrowserWindow({
    width: 1040, height: 700, minWidth: 760, minHeight: 540,
    backgroundColor: '#070b12',
    title: 'Tele2Drive',
    icon: iconPath,
    autoHideMenuBar: true,
    show: !process.argv.includes('--oculto'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.TELEDISCO_SHOT && !app.isPackaged) {
    win.webContents.on('did-finish-load', () => setTimeout(async () => {
      if (process.env.TELEDISCO_SHOT_TAB) {
        await win.webContents.executeJavaScript(
          `(() => { const b = document.querySelector('.nav[data-tela="${process.env.TELEDISCO_SHOT_TAB}"]'); if (b) b.click(); })()`
        ).catch(() => {});
        await new Promise((r) => setTimeout(r, 700));
      }
      fs.writeFileSync(process.env.TELEDISCO_SHOT, (await win.webContents.capturePage()).toPNG());
      quitting = true; app.exit(0);
    }, 2500));
  }
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!config.trayHintShown && tray) {
      if (typeof tray.displayBalloon === 'function') {
        tray.displayBalloon({ title: 'Tele2Drive', content: tMain(idiomaAktuell, 'trayHint'), iconType: 'info' });
      }
      config.trayHintShown = true; saveConfig(config);
    }
  });
}

function updateTray() {
  if (!tray) return;
  const montiert = [...laufwerke.values()].filter((k) => k.engine && k.engine.mounter.mountPoint);
  tray.setToolTip(montiert.length ? tMain(idiomaAktuell, 'trayMounted', montiert.map((k) => k.engine.mounter.mountPoint).join(', ')) : 'Tele2Drive');
  const items = [{ label: tMain(idiomaAktuell, 'trayOpen'), click: () => { win.show(); win.focus(); } }];
  for (const k of laufwerke.values()) {
    const m = k.engine && k.engine.mounter.mountPoint;
    const name = `${k.meta.name} · ${laufwerksName(k, konten.liste.indexOf(k.meta))}`;
    if (m) {
      items.push({ label: `${tMain(idiomaAktuell, 'trayFinder')}: ${name}`, click: () => shell.openPath(m) });
      items.push({ label: `${tMain(idiomaAktuell, 'trayUnmount')}: ${name}`, click: () => k.engine.unmount() });
    } else if (k.engine && k.engine.status === 'conectado') {
      items.push({ label: `${tMain(idiomaAktuell, 'trayMount')}: ${name}`, click: () => doMount(null, k.meta.id) });
    }
  }
  items.push({ type: 'separator' }, { label: tMain(idiomaAktuell, 'trayQuit'), click: () => quitApp() });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function andereMounts(ausserId) {
  return [...laufwerke.values()].filter((k) => k.meta.id !== ausserId).map((k) => (k.engine && (k.engine.mounter.mountPoint || k.config.mountPoint)) || '').filter(Boolean);
}

async function doMount(mountPoint, kontoId) {
  const k = kontoVon(kontoId);
  if (!k || !k.engine) throw new Error('Account not found.');
  if (k.engine.mounter.mountPoint) return k.engine.state();
  const ziel = mountPoint || k.config.mountPoint || defaultMount({ volumeLabel: k.config.volumeLabel }, konten.liste.indexOf(k.meta));
  if (belegterMount(ziel, andereMounts(k.meta.id))) throw new Error('Another account already uses this folder.');
  try {
    const s = await k.engine.mount(ziel);
    await merkeFinderNamen();
    return s;
  } catch (e) { k.engine.log('Error mounting:', e.message); throw e; }
}

async function quitApp() {
  const busy = [...laufwerke.values()].some((k) => k.engine && k.engine.server && [...k.engine.server.active.values()].some((a) => a.type === 'enviando' || a.type === 'recebendo'));
  if (busy) {
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: [tMain(idiomaAktuell, 'wait'), tMain(idiomaAktuell, 'quitAnyway')], defaultId: 0, cancelId: 0, title: tMain(idiomaAktuell, 'uploadTitle'), message: tMain(idiomaAktuell, 'uploadMsg') });
    if (r.response === 0) return;
  }
  quitting = true;
  for (const k of laufwerke.values()) {
    try { await k.engine.shutdown(); } catch {}
  }
  app.quit();
}

function starteKonto(meta, index, vorlage) {
  const ordner = kontoDataDir(dataDir, meta);
  fs.mkdirSync(ordner, { recursive: true });
  const k = {
    meta,
    ordner,
    configFile: path.join(ordner, 'config.json'),
    naoLidos: {},
    config: {},
    engine: null,
  };
  k.config = loadKontoConfig(k);
  if (vorlage) {
    if (!k.config.apiId && vorlage.apiId) k.config.apiId = vorlage.apiId;
    if (!k.config.apiHash && vorlage.apiHash) k.config.apiHash = vorlage.apiHash;
  }
  k.config.defaultVolumeLabel = defaultVolumeLabel(index);
  if (!k.config.mountPoint) k.config.mountPoint = defaultMount({ volumeLabel: k.config.volumeLabel }, index);
  k.config.kontoName = meta.name;
  k.config.proxy = proxyAusRoh(k.config.proxy);
  k.config.idioma = idiomaAktuell;
  saveKontoConfig(k, k.config);
  k.engine = new Engine({
    dataDir: ordner, rclonePath, config: k.config,
    saveConfig: (c) => { k.config = c; if (aktivId === meta.id) config = c; saveKontoConfig(k, c); },
    log: (line) => { console.log(`[${meta.name}] ${line}`); registrarIn(kontoLogDatei(dataDir, meta), line); },
    onState: (s) => { if (meta.id === aktivId) send('estado', standFuerUi(s)); updateTray(); },
  });
  k.engine.onLoggedIn = () => { if (k.config.autoMount !== false) doMount(null, meta.id).then(() => k.engine.refreshLetters()).catch(() => {}); };
  laufwerke.set(meta.id, k);
  return k;
}

async function kontoHinzufuegen(name) {
  const titel = sauberName(name) || (idiomaAktuell === 'de' ? `Konto ${konten.liste.length + 1}` : `Account ${konten.liste.length + 1}`);
  const id = neueKontoId(konten.liste);
  const meta = { id, name: titel };
  konten.liste.push(meta);
  speichereKonten(dataDir, { ...konten, idioma: idiomaAktuell });
  const vorlage = aktivKonto() && aktivKonto().config;
  starteKonto(meta, konten.liste.length - 1, vorlage);
  return setAktiv(id);
}

async function kontoEntfernen(id) {
  if (konten.liste.length < 2) throw new Error('The last account stays.');
  if (id === HAUPT_ID) throw new Error('The first account stays.');
  const k = kontoVon(id);
  if (!k) throw new Error('Account not found.');
  await k.engine.logout().catch(() => {});
  await k.engine.shutdown().catch(() => {});
  laufwerke.delete(id);
  konten.liste = konten.liste.filter((x) => x.id !== id);
  if (id !== HAUPT_ID) {
    try { fs.rmSync(k.ordner, { recursive: true, force: true }); } catch {}
  }
  if (aktivId === id) aktivId = konten.liste[0].id;
  konten.aktiv = aktivId;
  speichereKonten(dataDir, { ...konten, idioma: idiomaAktuell });
  return setAktiv(aktivId);
}

app.whenReady().then(async () => {
  if (process.platform === 'win32') app.setAppUserModelId('local.tele2drive.mac');
  if (process.platform === 'darwin' && app.dock) app.dock.setIcon(iconPath);
  const erste = ladeKonten(dataDir);
  konten = erste;
  const hauptCfg = lerArquivoConfig(path.join(dataDir, 'config.json'), () => {});
  idiomaAktuell = idiomaDe(konten.idioma || hauptCfg.idioma);
  konten.idioma = idiomaAktuell;
  speichereKonten(dataDir, konten);
  konten.liste.forEach((meta, i) => starteKonto(meta, i));
  if (konten.proxy) {
    delete konten.proxy;
    speichereKonten(dataDir, { ...konten, idioma: idiomaAktuell });
  }
  aktivId = laufwerke.has(konten.aktiv) ? konten.aktiv : HAUPT_ID;
  engine = laufwerke.get(aktivId).engine;
  config = laufwerke.get(aktivId).config;
  createWindow();
  tray = new Tray(trayImage());
  tray.on('click', () => { win.show(); win.focus(); });
  updateTray();
  for (const k of laufwerke.values()) {
    k.engine.refreshLetters();
    try { await k.engine.resume(); }
    catch (e) { k.engine.log('Did not reconnect:', e.message); }
    k.engine.refreshLetters();
  }
  await merkeFinderNamen();
  if (engine) send('estado', standFuerUi(engine.state()));
});

app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
app.on('before-quit', (e) => { if (!quitting) { e.preventDefault(); quitApp(); } });

const wrap = (fn) => async (_e, ...args) => {
  try { return { ok: true, data: await fn(...args) }; }
  catch (e) { const m = traduz(e); if (engine) engine.log('Error:', m); return { ok: false, error: m }; }
};
function traduz(e) {
  const m = e.errorMessage || e.message || String(e);
  const map = {
    PHONE_NUMBER_INVALID: 'Invalid phone number. Include the country code, e.g. +1 555 000 0000',
    PHONE_CODE_INVALID: 'Wrong code.',
    PHONE_CODE_EXPIRED: 'The code expired. Request another one.',
    PASSWORD_HASH_INVALID: 'Wrong two-step verification password.',
    API_ID_INVALID: 'This Telegram app key is not valid. Check the api_id and api_hash in Options.',
    FLOOD_WAIT: 'Too many attempts. Wait a few minutes.',
    PHONE_NUMBER_BANNED: 'This number is banned by Telegram.',
  };
  for (const k of Object.keys(map)) if (m.includes(k)) return traduzErro(map[k], idiomaAktuell);
  return traduzErro(m, idiomaAktuell);
}

ipcMain.handle('estado', wrap(async () => { await merkeFinderNamen(); return standFuerUi(engine.state()); }));
ipcMain.handle('enviarCodigo', wrap((phone) => engine.sendCode(phone)));
ipcMain.handle('entrar', wrap((code) => engine.signIn(code)));
ipcMain.handle('senha', wrap((pw) => engine.checkPassword(pw)));
ipcMain.handle('qrIniciar', wrap(() => { engine.startQr().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('qrCancelar', wrap(() => engine.cancelQr()));
ipcMain.handle('pararReconexao', wrap(() => engine.pararReconexao()));
ipcMain.handle('limparPrevias', wrap(() => engine.limparPrevias()));
ipcMain.handle('montar', wrap((mountPoint) => doMount(mountPoint)));
ipcMain.handle('volumeLabel', wrap(async (_kontoId, label) => {
  const k = aktivKonto();
  if (!k) throw new Error('Account not found.');
  const index = konten.liste.indexOf(k.meta);
  const titel = volumeOrdnerName(label) || defaultVolumeLabel(index);
  const neu = path.join(os.homedir(), titel);
  if (belegterMount(neu, andereMounts(k.meta.id))) throw new Error('Another account already uses this folder.');
  const vorher = k.engine.mounter.mountPoint;
  await ordnerFreiFuerMount(neu, vorher);
  k.engine.setVolumeLabel(titel);
  k.config.mountPoint = neu;
  k.engine.config.mountPoint = neu;
  saveKontoConfig(k, k.engine.config);
  if (vorher) {
    await k.engine.unmount();
    try { await doMount(neu, k.meta.id); }
    catch (e) {
      await doMount(vorher, k.meta.id).catch(() => {});
      throw e;
    }
    if (path.resolve(vorher) !== path.resolve(neu)) {
      try {
        const rest = await fs.promises.readdir(vorher);
        if (!rest.length) await fs.promises.rmdir(vorher);
      } catch {}
    }
  }
  await merkeFinderNamen();
  return standFuerUi(engine.state());
}));
ipcMain.handle('proxyLesen', wrap(() => proxyFuerUi(proxyVonAktiv())));
ipcMain.handle('proxySpeichern', wrap(async (roh) => {
  const k = aktivKonto();
  if (!k) throw new Error('Account not found.');
  const vorher = proxyVon(k);
  let next;
  if (!roh || !roh.an) next = { ...PROXY_AUS };
  else {
    next = normalisiereProxy({
      ...roh,
      pass: roh.pass ? roh.pass : vorher.pass,
      secret: roh.secret ? roh.secret : vorher.secret,
    });
  }
  k.engine.setProxy(next);
  await k.engine.neuVerbindenNachProxy();
  return proxyFuerUi(proxyVon(k));
}));
ipcMain.handle('desmontar', wrap(async () => { const s = await engine.unmount(); await merkeFinderNamen(); return s; }));
ipcMain.handle('instalarWinfsp', wrap(async () => true));
ipcMain.handle('abrirUnidade', wrap((p) => { const ziel = p || (engine.mounter.mountPoint); if (ziel) shell.openPath(ziel); }));
ipcMain.handle('dateiWaehlen', wrap(async () => {
  const start = engine.mounter.mountPoint || engine.config.mountPoint;
  if (!engine.mounter.mountPoint) throw new Error('Mount the drive first.');
  const r = await dialog.showOpenDialog(win, {
    title: tMain(idiomaAktuell, 'sharePickTitle'),
    defaultPath: start,
    properties: ['openFile'],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  return r.filePaths[0];
}));
ipcMain.handle('teilen', wrap((pfad, ziel) => engine.teilen(pfad, ziel)));
ipcMain.handle('letras', wrap(() => engine.refreshLetters()));
ipcMain.handle('backup', wrap(() => engine.backupNow()));
ipcMain.handle('conversas', wrap(() => engine.listarConversas()));
ipcMain.handle('salvarSync', wrap((o) => engine.salvarSync(o)));
ipcMain.handle('sincronizar', wrap(() => { engine.sincronizar().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('buscarMudancas', wrap(() => engine.buscarMudancas()));
ipcMain.handle('reativarPasta', wrap((k) => engine.reativarPasta(k)));
ipcMain.handle('esquecerPasta', wrap((k) => engine.esquecerPasta(k)));
ipcMain.handle('sair', wrap(async () => { await engine.logout(); }));
ipcMain.handle('abrirDados', wrap(() => shell.openPath(dataDir)));
ipcMain.handle('lerRegistro', wrap(() => lerRegistro()));
ipcMain.handle('kontoWechseln', wrap((id) => setAktiv(id)));
ipcMain.handle('kontoHinzufuegen', wrap((name) => kontoHinzufuegen(name)));
ipcMain.handle('kontoEntfernen', wrap((id) => kontoEntfernen(id)));
ipcMain.handle('kontoUmbenennen', wrap(async (id, name) => {
  const k = kontoVon(id);
  if (!k) throw new Error('Account not found.');
  const titel = sauberName(name);
  if (!titel) throw new Error('Account name is empty.');
  k.meta.name = titel;
  k.config.kontoName = titel;
  saveKontoConfig(k, k.config);
  speichereKonten(dataDir, { ...konten, idioma: idiomaAktuell });
  updateTray();
  return standFuerUi(engine.state());
}));
ipcMain.handle('setIdioma', wrap((lang) => {
  idiomaAktuell = idiomaDe(lang);
  konten.idioma = idiomaAktuell;
  speichereKonten(dataDir, konten);
  for (const k of laufwerke.values()) {
    k.config.idioma = idiomaAktuell;
    k.engine.config.idioma = idiomaAktuell;
    saveKontoConfig(k, k.config);
  }
  config.idioma = idiomaAktuell;
  if (engine) { engine._emit(); updateTray(); }
  return idiomaAktuell;
}));
ipcMain.handle('validarChaveApi', wrap((id, hash) => validarChave(id, hash, proxyVonAktiv())));
ipcMain.handle('salvarChaveApi', wrap((id, hash) => engine.setApiKey(id, hash)));
ipcMain.handle('limparChaveApi', wrap(() => engine.clearApiKey()));
ipcMain.handle('apiHashZeigen', wrap(async () => {
  await genehmigen(tMain(idiomaAktuell, 'authRevealHash'));
  const hash = engine.apiHashKlar();
  if (!hash) throw new Error('App key not configured.');
  return { apiHash: hash };
}));
const LOGIN_ITEM = { path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: ['--oculto'] };
ipcMain.handle('opcoes', wrap(() => ({
  autoMount: config.autoMount !== false,
  autoStart: app.getLoginItemSettings(LOGIN_ITEM).openAtLogin,
  cacheSizeGB: config.cacheSizeGB || 10,
  miniaturas: config.miniaturas === true,
  modoEnvio: config.modoEnvio === 'cache' ? 'cache' : 'direto',
  cachePreviasMB: engine._limitePrevias(),
  pastaCache: engine._pastaCache(),
  pastaCachePadrao: !config.pastaCache,
  portable: !!portableDir,
})));
ipcMain.handle('salvarOpcoes', wrap(async (o) => {
  if ('autoMount' in o) config.autoMount = !!o.autoMount;
  if ('cacheSizeGB' in o) engine.setCacheSize(o.cacheSizeGB);
  if ('miniaturas' in o) engine.setMiniaturas(o.miniaturas);
  if ('autoStart' in o) app.setLoginItemSettings({ openAtLogin: !!o.autoStart, ...LOGIN_ITEM });
  saveConfig(config);
  const remontar = engine.setOpcoesCache({ modoEnvio: o.modoEnvio, cachePreviasMB: o.cachePreviasMB, pastaCache: o.pastaCache });
  if (remontar) {
    const ocupado = engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando');
    if (ocupado) return { remontar: 'depois' };
    const L = engine.mounter.mountPoint;
    await engine.unmount();
    await doMount(L);
    return { remontar: 'feito' };
  }
  return true;
}));
ipcMain.handle('escolherPastaCache', wrap(async () => {
  const r = await dialog.showOpenDialog(win, { title: tMain(idiomaAktuell, 'cacheDialog'), properties: ['openDirectory', 'createDirectory'], defaultPath: engine._pastaCache() });
  if (r.canceled || !r.filePaths[0]) return null;
  const p = r.filePaths[0];
  const mounts = [...laufwerke.values()].map((k) => k.engine && k.engine.mounter.mountPoint).filter(Boolean);
  if (mounts.some((m) => p === m || p.startsWith(m + path.sep))) throw new Error('The cache cannot live inside the Tele2Drive volume itself.');
  return path.join(p, 'Tele2Drive-cache');
}));
ipcMain.handle('cifraLigar', wrap((senha) => engine.ligarCifra(senha)));
ipcMain.handle('cifraDesligar', wrap(() => engine.desligarCifra()));
ipcMain.handle('cifraDesbloquear', wrap((senha) => engine.desbloquearCifra(senha)));
ipcMain.handle('cifraTrocar', wrap((atual, nova) => engine.trocarSenhaCifra(atual, nova)));

ipcMain.handle('verificarAtualizacao', wrap(async (forcar) => {
  const atual = app.getVersion();
  if (process.platform === 'darwin') return { disponivel: false, atual };
  if (forcar || atualizacao.precisaChecar(config.atualizacao)) {
    try {
      const r = await atualizacao.buscarRelease();
      config.atualizacao = { checadoEm: Date.now(), tag: r.tag, url: r.url };
    } catch (e) {
      registrar(`update check failed: ${e.message}`);
      config.atualizacao = { ...(config.atualizacao || {}), checadoEm: Date.now() };
      saveConfig(config);
      if (forcar) throw e;
    }
    saveConfig(config);
  }
  const nova = atualizacao.avaliar({
    atual,
    cache: config.atualizacao,
    ignorada: forcar ? null : config.atualizacaoIgnorada,
  });
  return nova ? { disponivel: true, atual, ...nova } : { disponivel: false, atual };
}));

ipcMain.handle('ignorarAtualizacao', wrap(async (versao) => {
  if (!atualizacao.parseVersao(versao)) throw new Error('Unknown version.');
  config.atualizacaoIgnorada = String(versao);
  saveConfig(config);
  return true;
}));

ipcMain.handle('abrirAtualizacao', wrap(async () => {
  const url = (config.atualizacao && config.atualizacao.url) || '';
  if (!url.startsWith(`https://github.com/${atualizacao.REPO}/releases/`)) throw new Error('No release page to open yet.');
  await shell.openExternal(url);
  return true;
}));
