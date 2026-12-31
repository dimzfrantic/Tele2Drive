'use strict';
const { app, BrowserWindow, ipcMain, Tray, Menu, shell, safeStorage, nativeImage, dialog, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Engine } = require('./src/engine');
const { validarChave } = require('./src/telegram');
const { spawn } = require('child_process');
const mac = process.platform === 'darwin';
const linux = process.platform === 'linux';
const pasta = mac || linux;
const { winfspInstalled } = require(mac ? './src/mount-mac' : linux ? './src/mount-linux' : './src/mount');
const { chaveLocal } = require('./src/chave-local');
const atualizacao = require('./src/atualizacao');

if (linux) {
  // Electron 45's Wayland backend fails to render with Vulkan enabled (black window).
  app.commandLine.appendSwitch('disable-features', 'Vulkan');
}

// The public build ships without an app key, so it keeps its own data folder: it can sit next
// to the personal build without sharing settings, login or index. This must run BEFORE the
// single-instance lock, because that lock is keyed on the userData path.
const VARIANTE = require('./package.json').variant;
if (VARIANTE === 'public') app.setPath('userData', app.getPath('userData') + '-public');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

// Versão portátil: guarda tudo ao lado do .exe
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
const dirs = linux ? require('./src/paths-linux').linuxDirs({ userData: app.getPath('userData') }) : null;
const dataDir = dirs ? dirs.dataDir : portableDir ? path.join(portableDir, 'Tele2Drive-dados') : path.join(app.getPath('userData'), 'dados');
const configDir = dirs ? dirs.configDir : dataDir;
// 0700 only matters on Linux and macOS; Windows ignores the mode.
for (const d of new Set([dataDir, configDir])) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
const configFile = path.join(configDir, 'config.json');
const rcloneName = pasta ? 'rclone' : 'rclone.exe';
const rclonePath = app.isPackaged ? path.join(process.resourcesPath, 'vendor', rcloneName) : path.join(__dirname, 'vendor', rcloneName);
const iconPath = path.join(__dirname, 'assets', (mac || linux) ? 'icon.png' : 'icon.ico');
const winfspMsi = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'winfsp.msi') : path.join(__dirname, 'vendor', 'winfsp.msi');

// ---------- Config com segredos cifrados (safeStorage / DPAPI do Windows) ----------
// Login salvo à prova de falhas:
//  - segredos cifrados pelo Windows (DPAPI, só este usuário deste PC abre);
//  - se o DPAPI não estiver disponível, cifra com uma chave local (AES-256-GCM) em vez de texto puro;
//  - se a decifragem falhar uma vez, o valor original é mantido no arquivo (o login não se perde);
//  - cópia de segurança (config.json.bak) usada se o config.json corromper (ex.: queda de energia).
const SECRET_KEYS = ['apiHash', 'session', 'chaveCifra'];
let segredoAberto = false; // a secret was found in plain text: encrypt it right away
const naoLidos = {}; // segredos que não consegui decifrar: preservados como estavam
// Registro em arquivo (dados\registro.log) — ajuda a entender problemas sem precisar de console.
const arqRegistro = path.join(dataDir, 'registro.log');
function registrar(line) {
  try {
    const st = fs.statSync(arqRegistro);
    if (st.size > 1024 * 1024) fs.renameSync(arqRegistro, arqRegistro + '.1');
  } catch {}
  try { fs.appendFileSync(arqRegistro, line + '\r\n'); } catch {}
}

function cifrarSegredo(v) {
  if (safeStorage.isEncryptionAvailable()) return safeStorage.encryptString(v).toString('base64');
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', chaveLocal(configDir), iv);
  const d = Buffer.concat([c.update(v, 'utf8'), c.final()]);
  return 'l1:' + Buffer.concat([iv, c.getAuthTag(), d]).toString('base64');
}
function decifrarSegredo(enc) {
  if (enc.startsWith('l1:')) {
    const b = Buffer.from(enc.slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', chaveLocal(configDir), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  }
  return safeStorage.decryptString(Buffer.from(enc, 'base64'));
}

function lerArquivoConfig() {
  // Older versions left these readable by other users of the computer.
  if (process.platform !== 'win32') for (const f of [configFile, configFile + '.bak']) { try { fs.chmodSync(f, 0o600); } catch {} }
  for (const f of [configFile, configFile + '.bak']) {
    try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (f !== configFile) registrar('config.json unreadable: using the backup copy'); return j; }
    catch (e) { if (e.code !== 'ENOENT') registrar(`${path.basename(f)} unreadable: ${e.message}`); }
  }
  return {};
}

function loadConfig() {
  const raw = lerArquivoConfig();
  const cfg = { ...raw };
  registrar(`--- Starting v${app.getVersion()} (${app.isPackaged ? 'installed' : 'dev'}) data=${dataDir} encryption=${safeStorage.isEncryptionAvailable()}`);
  for (const k of SECRET_KEYS) {
    if (raw[k + 'Enc']) {
      try { cfg[k] = decifrarSegredo(raw[k + 'Enc']); registrar(`${k}: read (${cfg[k].length})`); }
      catch (e) { cfg[k] = ''; naoLidos[k] = raw[k + 'Enc']; registrar(`${k}: could NOT decrypt (kept in the file): ${e.message}`); }
      delete cfg[k + 'Enc'];
    } else if (raw[k]) { segredoAberto = true; registrar(`${k}: in plain text (will be encrypted)`); }
  }
  return cfg;
}
/** Holds the login: readable by this user only, also when an older version created the file as 0644. */
function gravarPrivado(f, txt) {
  fs.writeFileSync(f, txt, { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(f, 0o600);
}
function saveConfig(cfg) {
  const out = { ...cfg };
  for (const k of SECRET_KEYS) {
    if (out[k]) { out[k + 'Enc'] = cifrarSegredo(out[k]); delete naoLidos[k]; }
    else if (naoLidos[k]) out[k + 'Enc'] = naoLidos[k]; // não apaga o que não consegui ler
    delete out[k];
  }
  const txt = JSON.stringify(out, null, 2);
  const tmp = configFile + '.tmp';
  gravarPrivado(tmp, txt);
  fs.renameSync(tmp, configFile);
  try { gravarPrivado(configFile + '.bak', txt); } catch {}
  registrarPastaCache(cfg);
}

// Uninstall cleanup support: the NSIS uninstaller reads dados\pasta-cache.txt and only removes a
// custom cache folder that carries our marker file (so a stray path in config can't wipe a drive).
function registrarPastaCache(cfg) {
  try {
    const f = path.join(dataDir, 'pasta-cache.txt');
    const p = cfg && cfg.pastaCache ? String(cfg.pastaCache) : '';
    if (!p) { try { fs.rmSync(f, { force: true }); } catch {} return; }
    fs.mkdirSync(p, { recursive: true });
    const mk = path.join(p, '.tele2drive-cache');
    if (!fs.existsSync(mk)) fs.writeFileSync(mk, 'Tele2Drive cache folder\n');
    fs.writeFileSync(f, p); // no trailing newline: NSIS FileRead gets the whole path
  } catch { /* uninstall helper only; never break saving */ }
}

let win = null;
let tray = null;
let engine = null;
let quitting = false;
let config = {};

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

/** Short message outside the window: tray balloon on Windows, desktop notification elsewhere. */
function avisar(content, iconType = 'info') {
  if (process.platform === 'win32') { if (tray && tray.displayBalloon) tray.displayBalloon({ title: 'Tele2Drive', content, iconType }); }
  else if (Notification.isSupported()) new Notification({ title: 'Tele2Drive', body: content, icon: iconPath }).show();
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
  if (process.env.TELEDISCO_SHOT && !app.isPackaged) { // dev only: save a screenshot and exit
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
      // Some Linux desktops (plain GNOME) have no tray: starting the app again shows the window.
      avisar(linux ? 'Still running in the background. The drive stays mounted. Open Tele2Drive again to bring the window back.' : 'Still running here in the tray. The drive stays mounted.');
      config.trayHintShown = true; saveConfig(config);
    }
  });
}

function updateTray(state) {
  if (!tray) return;
  const m = state && state.mounted;
  tray.setToolTip(m ? (pasta ? `Tele2Drive — ${m.path || m.letter}` : `Tele2Drive — drive ${m.letter}: mounted`) : 'Tele2Drive');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Tele2Drive', click: () => { win.show(); win.focus(); } },
    m ? { label: pasta ? 'Open Tele2Drive folder' : `Open drive ${m.letter}:`, click: () => shell.openPath(pasta ? (m.path || m.letter) : `${m.letter}:\\`) } : { label: 'Mount drive', enabled: state && state.status === 'conectado', click: () => doMount().catch(() => {}) },
    m ? { label: 'Unmount', click: () => engine.unmount() } : { type: 'separator' },
    { type: 'separator' },
    { label: 'Quit', click: () => quitApp() },
  ]));
}

// ---------- WinFsp (vem junto no app): sem ele a unidade fica limitada a arquivos de 50 MB ----------
let instalandoWinfsp = null;
function instalarWinfsp() {
  if (winfspInstalled()) return Promise.resolve(true);
  if (!fs.existsSync(winfspMsi)) return Promise.resolve(false);
  if (instalandoWinfsp) return instalandoWinfsp;
  engine.log('Installing WinFsp (drive component). Confirm the Windows prompt...');
  instalandoWinfsp = new Promise((resolve) => {
    const p = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe'), ['/i', winfspMsi, '/passive', '/norestart'], { windowsHide: false });
    p.on('error', () => resolve(-1));
    p.on('exit', (code) => resolve(code));
  }).then((code) => {
    const ok = winfspInstalled();
    engine.log(ok ? 'WinFsp installed: the drive has no size limit.' : `WinFsp was not installed (code ${code}). The drive will run in limited mode.`);
    instalandoWinfsp = null;
    engine._emit();
    return ok;
  });
  return instalandoWinfsp;
}

let montando = null;
function doMount(letter) {
  // One mount at a time: the tray, the UI button and the automatic mount can ask together.
  if (montando) return montando;
  montando = _doMount(letter).finally(() => { montando = null; });
  return montando;
}

async function _doMount(letter) {
  if (engine.mounter.letter) return engine.state();
  if (pasta) {
    try { return await engine.mount(letter); }
    catch (e) { engine.log('Error mounting:', e.message); throw e; }
  }
  // primeira montagem sem WinFsp: instala sozinho (uma vez; depois só pelo botão)
  if (!winfspInstalled() && !config.winfspPerguntado) {
    config.winfspPerguntado = true; saveConfig(config);
    await instalarWinfsp();
  }
  try { return await engine.mount(letter); }
  catch (e) { engine.log('Error mounting:', e.message); throw e; }
}

// No boot, rclone can take longer than the old 30 s timeout to come up. Retry a few times
// before giving up, and tell the user (tray balloon) instead of failing silently.
const AUTO_MOUNT_TENTATIVAS = 3;
async function autoMount() {
  for (let i = 1; i <= AUTO_MOUNT_TENTATIVAS; i++) {
    if (config.autoMount === false || engine.mounter.letter || engine.status === 'desconectado') return;
    try {
      await doMount();
      await engine.refreshLetters();
      return;
    } catch (e) {
      if (i === AUTO_MOUNT_TENTATIVAS) {
        engine.log(`Automatic mount failed after ${i} attempts: ${e.message}`);
        avisar(pasta ? 'Could not mount the Tele2Drive folder. Open Tele2Drive and click Mount.' : `Could not mount drive ${config.letter || 'T'}:. Open Tele2Drive and click Mount.`, 'warning');
        return;
      }
      const espera = i === 1 ? 5 : 15;
      engine.log(`Mount attempt ${i} failed (${e.message}). Retrying in ${espera}s...`);
      await new Promise((r) => setTimeout(r, espera * 1000));
    }
  }
}

async function quitApp() {
  const busy = engine && engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando' || a.type === 'recebendo');
  if (busy) {
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Wait', 'Quit anyway'], defaultId: 0, cancelId: 0, title: 'Upload in progress', message: 'Files are being sent to Telegram right now. If you quit, those copies are interrupted' + (pasta ? '' : ' and Windows will warn that they did not finish') + ': just copy them again later.' });
    if (r.response === 0) return;
  }
  quitting = true;
  try { await engine.shutdown(); } catch {}
  app.quit();
}

app.whenReady().then(async () => {
  app.setAppUserModelId('com.dimzfrantic.tele2drive');
  config = loadConfig();
  if (segredoAberto) saveConfig(config);
  registrarPastaCache(config);
  engine = new Engine({
    dataDir, rclonePath, config, cacheRoot: dirs ? dirs.cacheRoot : dataDir,
    saveConfig: (c) => { config = c; saveConfig(c); },
    log: (line) => { console.log(line); registrar(line); },
    onState: (s) => { send('estado', s); updateTray(s); },
  });
  // depois de qualquer login (QR, telefone ou reconexão) monta a unidade sozinho
  engine.onLoggedIn = () => { if (config.autoMount !== false) autoMount(); };
  createWindow();
  const trayIcon = pasta ? nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png')) : nativeImage.createFromPath(iconPath);
  if (mac) trayIcon.setTemplateImage(false);
  tray = new Tray(trayIcon);
  tray.on('click', () => { win.show(); win.focus(); });
  updateTray(engine.state());
  engine.refreshLetters();
  if (linux) avisarCofre();
  if (linux && app.isPackaged) atualizarAutoStart();

  // reconecta sozinho e monta se estava configurado
  try {
    await engine.resume();
  } catch (e) { engine.log('Did not reconnect:', e.message); }
  engine.refreshLetters();
});

/** Says so when the desktop keyring is missing, instead of quietly using something weaker. */
function avisarCofre() {
  if (Object.keys(naoLidos).length) {
    engine.log('The saved login is locked: it was encrypted with a desktop keyring (GNOME Keyring or KWallet) that is not available now. Unlock the keyring and start Tele2Drive again, or sign in again.');
    avisar('Your saved login is locked because the desktop keyring is not available. Unlock it and start Tele2Drive again, or sign in again.', 'warning');
  } else if (!safeStorage.isEncryptionAvailable()) {
    engine.log(`No desktop keyring found (GNOME Keyring or KWallet). The login is encrypted with a key file only your user can read: ${path.join(configDir, 'chave-local.bin')}. Anyone who copies both that file and config.json can use your login.`);
  }
}

app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
app.on('before-quit', (e) => { if (!quitting) { e.preventDefault(); quitApp(); } });

// ---------- IPC (só invoke; o renderer não tem Node) ----------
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
  for (const k of Object.keys(map)) if (m.includes(k)) return map[k];
  return m;
}

ipcMain.handle('estado', wrap(async () => ({ ...(await engine.state()), variante: VARIANTE || 'personal', versao: app.getVersion() })));
ipcMain.handle('enviarCodigo', wrap((phone) => engine.sendCode(phone)));
ipcMain.handle('entrar', wrap((code) => engine.signIn(code)));
ipcMain.handle('senha', wrap((pw) => engine.checkPassword(pw)));
ipcMain.handle('qrIniciar', wrap(() => { engine.startQr().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('qrCancelar', wrap(() => engine.cancelQr()));
ipcMain.handle('pararReconexao', wrap(() => engine.pararReconexao()));
ipcMain.handle('limparPrevias', wrap(() => engine.limparPrevias()));
ipcMain.handle('limparCacheDisco', wrap(() => engine.limparCacheDisco()));
ipcMain.handle('cancelarTransferencia', wrap((id) => engine.cancelarTransferencia(id)));
ipcMain.handle('descartarFalha', wrap((id) => engine.descartarFalha(id)));
ipcMain.handle('montar', wrap((letter) => doMount(letter)));
ipcMain.handle('desmontar', wrap(() => engine.unmount()));
ipcMain.handle('instalarWinfsp', wrap(async () => {
  const ok = await instalarWinfsp();
  if (!ok) throw new Error('WinFsp was not installed. Try again and click "Yes" when Windows asks for permission.');
  // estava no modo limitado: remonta no modo completo
  if (engine.mounter.letter && engine.mounter.mode !== 'rclone') { const L = engine.mounter.letter; await engine.unmount(); await doMount(L); }
  return true;
}));
ipcMain.handle('abrirUnidade', wrap(() => {
  if (!engine.mounter.letter) return;
  shell.openPath(pasta ? (engine.mounter.mountPoint || engine.mounter.letter) : `${engine.mounter.letter}:\\`);
}));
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
ipcMain.handle('validarChaveApi', wrap((id, hash) => validarChave(id, hash)));
ipcMain.handle('salvarChaveApi', wrap((id, hash) => engine.setApiKey(id, hash)));
ipcMain.handle('limparChaveApi', wrap(() => engine.clearApiKey()));
const LOGIN_ITEM = { path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: ['--oculto'] };
function linuxAutostartFile() {
  const name = VARIANTE === 'public' ? 'tele2drive-public.desktop' : 'tele2drive.desktop';
  return path.join(app.getPath('appData'), 'autostart', name);
}
/** Quotes a path for Exec= (desktop entry spec): shell characters, then the file's own escaping, then %. */
function desktopQuote(p) {
  return `"${p.replace(/(["`$\\])/g, '\\$1').replace(/\\/g, '\\\\').replace(/%/g, '%%')}"`;
}
const linuxExecLine = () => `Exec=${desktopQuote(process.env.APPIMAGE || process.execPath)} --oculto`;
/** The AppImage may have been moved or replaced by a newer one: point the autostart entry at this one. */
function atualizarAutoStart() {
  const f = linuxAutostartFile();
  try {
    const txt = fs.readFileSync(f, 'utf8');
    const novo = txt.replace(/^Exec=.*$/m, () => linuxExecLine());
    if (novo !== txt) fs.writeFileSync(f, novo);
  } catch (e) { if (e.code !== 'ENOENT') registrar(`autostart entry not updated: ${e.message}`); }
}
function getAutoStart() {
  if (linux) return fs.existsSync(linuxAutostartFile());
  return app.getLoginItemSettings(LOGIN_ITEM).openAtLogin;
}
function setAutoStart(enabled) {
  if (!linux) {
    app.setLoginItemSettings({ openAtLogin: !!enabled, ...LOGIN_ITEM });
    return;
  }
  const f = linuxAutostartFile();
  if (!enabled) {
    try { fs.unlinkSync(f); } catch {}
    return;
  }
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const label = VARIANTE === 'public' ? 'Tele2Drive Public' : 'Tele2Drive';
  fs.writeFileSync(
    f,
    `[Desktop Entry]\nType=Application\nName=${label}\n${linuxExecLine()}\nHidden=false\nNoDisplay=false\nX-GNOME-Autostart-enabled=true\n`
  );
}
ipcMain.handle('opcoes', wrap(() => ({
  autoMount: config.autoMount !== false,
  autoStart: getAutoStart(),
  cacheSizeGB: config.cacheSizeGB || 10,
  driveName: config.driveName || 'Tele2Drive',
  miniaturas: config.miniaturas !== false,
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
  if ('autoStart' in o) setAutoStart(o.autoStart);
  const renamed = 'driveName' in o && engine.setDriveName(o.driveName);
  saveConfig(config);
  let remontar = engine.setOpcoesCache({ modoEnvio: o.modoEnvio, cachePreviasMB: o.cachePreviasMB, pastaCache: o.pastaCache });
  remontar = remontar || renamed;
  if (remontar) {
    const ocupado = engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando');
    if (ocupado) return { remontar: 'depois' };
    const L = engine.mounter.letter;
    await engine.unmount();
    await doMount(L);
    return { remontar: 'feito' };
  }
  return true;
}));
ipcMain.handle('escolherPastaCache', wrap(async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Tele2Drive cache folder', properties: ['openDirectory', 'createDirectory'], defaultPath: engine._pastaCache() });
  if (r.canceled || !r.filePaths[0]) return null;
  const p = r.filePaths[0];
  if (engine.mounter.letter && (pasta ? p.startsWith(engine.mounter.mountPoint || engine.mounter.letter) : p.toUpperCase().startsWith(engine.mounter.letter + ':'))) throw new Error('The cache cannot live inside the Tele2Drive drive itself.');
  return path.join(p, 'Tele2Drive-cache');
}));
ipcMain.handle('cifraLigar', wrap((senha) => engine.ligarCifra(senha)));
ipcMain.handle('cifraDesligar', wrap(() => engine.desligarCifra()));
ipcMain.handle('cifraDesbloquear', wrap((senha) => engine.desbloquearCifra(senha)));
ipcMain.handle('cifraTrocar', wrap((atual, nova) => engine.trocarSenhaCifra(atual, nova)));

// --- update check (logic lives in src/atualizacao.js) ----------------------------------------
// Ask GitHub at most once an hour; a failed background attempt still counts as an attempt so
// a machine that is offline or rate limited does not hammer the API.
ipcMain.handle('verificarAtualizacao', wrap(async (forcar) => {
  const atual = app.getVersion();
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
  // never open anything but this project's own release pages
  if (!url.startsWith(`https://github.com/${atualizacao.REPO}/releases/`)) throw new Error('No release page to open yet.');
  await shell.openExternal(url);
  return true;
}));
