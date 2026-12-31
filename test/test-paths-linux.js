'use strict';
// XDG folders on Linux, and installs from before them staying where they are.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { linuxDirs } = require('../src/paths-linux');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-paths-'));
const abs = path.join(home, 'xdg');
try {
  // defaults
  assert.deepStrictEqual(linuxDirs({ env: {}, home }), {
    configDir: path.join(home, '.config', 'tele2drive'),
    dataDir: path.join(home, '.local', 'share', 'tele2drive'),
    cacheRoot: path.join(home, '.cache', 'tele2drive'),
    legacy: false,
  });
  // XDG variables count, relative ones are ignored, and the public build stays separate
  const env = { XDG_CONFIG_HOME: path.join(abs, 'c'), XDG_DATA_HOME: path.join(abs, 'd'), XDG_CACHE_HOME: 'relative' };
  assert.strictEqual(linuxDirs({ env, home }).configDir, path.join(abs, 'c', 'tele2drive'));
  const pub = linuxDirs({ env, home, userData: path.join(abs, 'c', 'tele2drive-public') });
  assert.strictEqual(pub.dataDir, path.join(abs, 'd', 'tele2drive-public'));
  assert.strictEqual(pub.cacheRoot, path.join(home, '.cache', 'tele2drive-public'));
  // an empty old folder is not an install; one with a config (or only its backup) is
  const old = path.join(home, '.config', 'tele2drive', 'dados');
  fs.mkdirSync(old, { recursive: true });
  assert.strictEqual(linuxDirs({ env: {}, home }).legacy, false);
  fs.writeFileSync(path.join(old, 'config.json.bak'), '{}');
  assert.deepStrictEqual(linuxDirs({ env: {}, home }), { configDir: old, dataDir: old, cacheRoot: old, legacy: true });
  console.log('test-paths-linux: OK');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
