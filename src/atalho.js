'use strict';
// Desktop shortcut. When running from source, "npm start" ties the app to the terminal window (closing it
// closes the app); the shortcut opens Electron directly, with no terminal.
const path = require('path');

/** What the shortcut opens: the installed/portable .exe, or Electron plus the project folder. */
function alvo({ empacotado, execPath, portatil, raiz }) {
  if (empacotado) return { target: portatil || execPath, args: '', cwd: path.dirname(portatil || execPath) };
  return { target: execPath, args: `"${raiz}"`, cwd: raiz };
}

/** Creates (or updates) the shortcut. Returns its path. */
function criarAtalho({ app, shell }, raiz) {
  const a = alvo({ empacotado: app.isPackaged, execPath: process.execPath, portatil: process.env.PORTABLE_EXECUTABLE_FILE, raiz });
  const destino = path.join(app.getPath('desktop'), 'Tele2Drive.lnk');
  const icone = app.isPackaged ? a.target : path.join(raiz, 'assets', 'icon.ico');
  const ok = shell.writeShortcutLink(destino, 'create', { ...a, description: 'Tele2Drive', icon: icone, iconIndex: 0, appUserModelId: 'com.dimzfrantic.tele2drive' });
  if (!ok) throw new Error('Windows did not let the shortcut be created.');
  return destino;
}

/**
 * Arguments of the "Start with Windows" entry. From source, Electron needs the project folder.
 * No quotes here: Electron adds them itself (unlike writeShortcutLink), and doubled quotes break the path.
 */
const argsInicio = (empacotado, raiz) => (empacotado ? ['--oculto'] : [raiz, '--oculto']);

module.exports = { alvo, criarAtalho, argsInicio };
