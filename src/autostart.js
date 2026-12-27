'use strict';
// XDG autostart (.desktop file) helper for Linux.
const fs = require('fs');
const os = require('os');
const path = require('path');

function autostartDir(env = process.env) {
  const configHome = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : path.join(os.homedir(), '.config');
  return path.join(configHome, 'autostart');
}

function desktopFilePath(variant, env = process.env) {
  const name = variant === 'public' ? 'tele2drive-public.desktop' : 'tele2drive.desktop';
  return path.join(autostartDir(env), name);
}

/** Quotes an executable path for the Desktop Entry Exec= key. */
function quoteExecArg(arg) {
  const s = String(arg);
  if (!/[\s"'\\$`]/.test(s)) return s;
  return '"' + s.replace(/([\\"$`])/g, '\\$1') + '"';
}

function buildDesktopEntry({ execPath, args = [], name = 'Tele2Drive', icon = '' }) {
  const execLine = [execPath, ...args].map(quoteExecArg).join(' ');
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${name}`,
    'Comment=Mount Telegram as a local drive',
    `Exec=${execLine}`,
    ...(icon ? [`Icon=${icon}`] : []),
    'Terminal=false',
    'Categories=Utility;Network;',
    'X-GNOME-Autostart-enabled=true',
    '',
  ];
  return lines.join('\n');
}

function isAutostartEnabled({ variant, env } = {}) {
  return fs.existsSync(desktopFilePath(variant, env));
}

function setAutostart(enabled, { variant, execPath, args = ['--oculto'], name, icon, env } = {}) {
  const file = desktopFilePath(variant, env);
  if (!enabled) {
    try { fs.rmSync(file, { force: true }); } catch {}
    return false;
  }
  const appName = name || (variant === 'public' ? 'Tele2Drive Public' : 'Tele2Drive');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buildDesktopEntry({ execPath, args, name: appName, icon }), { mode: 0o644 });
  return true;
}

module.exports = {
  autostartDir,
  desktopFilePath,
  quoteExecArg,
  buildDesktopEntry,
  isAutostartEnabled,
  setAutostart,
};
