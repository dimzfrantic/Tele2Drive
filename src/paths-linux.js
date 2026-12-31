'use strict';
// Where Tele2Drive keeps its files on Linux (XDG base directories).
//   settings and login   $XDG_CONFIG_HOME/tele2drive   (~/.config/tele2drive)
//   index and log        $XDG_DATA_HOME/tele2drive     (~/.local/share/tele2drive)
//   caches               $XDG_CACHE_HOME/tele2drive    (~/.cache/tele2drive)
// Versions up to 0.11.3 kept everything in ~/.config/tele2drive/dados. An install that already
// has that folder keeps using it, so an update never loses the login, index or pending uploads.
// No Electron here: tools/cli.js uses the same rules from plain node.
const fs = require('fs');
const os = require('os');
const path = require('path');

const LEGACY_FILES = ['config.json', 'config.json.bak', 'indice.json'];

/** An XDG variable only counts when it is an absolute path (XDG base directory spec). */
function xdgBase(value, home, ...fallback) {
  return value && path.isAbsolute(value) ? value : path.join(home, ...fallback);
}

/**
 * @param {object} [o]
 * @param {string} [o.userData] Electron's userData folder; its name also names the other folders
 * @returns {{configDir: string, dataDir: string, cacheRoot: string, legacy: boolean}}
 */
function linuxDirs({ userData, env = process.env, home = os.homedir() } = {}) {
  const configDir = userData || path.join(xdgBase(env.XDG_CONFIG_HOME, home, '.config'), 'tele2drive');
  const legacyDir = path.join(configDir, 'dados');
  if (LEGACY_FILES.some((f) => fs.existsSync(path.join(legacyDir, f)))) {
    return { configDir: legacyDir, dataDir: legacyDir, cacheRoot: legacyDir, legacy: true };
  }
  const name = path.basename(configDir);
  return {
    configDir,
    dataDir: path.join(xdgBase(env.XDG_DATA_HOME, home, '.local', 'share'), name),
    cacheRoot: path.join(xdgBase(env.XDG_CACHE_HOME, home, '.cache'), name),
    legacy: false,
  };
}

module.exports = { linuxDirs };
