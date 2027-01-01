'use strict';
// Mounts the local WebDAV server as a folder with rclone and FUSE.
// Linux Mint and other desktops can open ~/Tele2Drive like a normal folder.
// Never use fs.*Sync on the mount path in this process: it serves the files itself
// and a synchronous call deadlocks the whole app.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_MOUNT = path.join(os.homedir(), 'Tele2Drive');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findInPath(bin) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, bin);
    try {
      if (fs.statSync(full).isFile()) {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      }
    } catch {}
  }
  return null;
}

function findFusermount() {
  return findInPath('fusermount3') || findInPath('fusermount');
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeout || 15000, ...opts }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || '') + String(stderr || ''), code: err && err.code });
    });
  });
}

function decodeMountPath(p) {
  return String(p || '').replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

async function isMounted(mountPoint) {
  if (!mountPoint) return false;
  const alvo = path.resolve(mountPoint);
  let text = '';
  try { text = await fs.promises.readFile('/proc/mounts', 'utf8'); } catch { return false; }
  for (const line of text.split('\n')) {
    const parts = line.split(' ');
    if (parts.length < 2) continue;
    if (path.resolve(decodeMountPath(parts[1])) === alvo) return true;
  }
  return false;
}

async function dirIsEmpty(mountPoint) {
  try {
    const names = await fs.promises.readdir(mountPoint);
    return names.length === 0;
  } catch (e) {
    if (e.code === 'ENOENT') return true;
    throw e;
  }
}

/** Same fail-closed cache cleanup as Windows: drop old rclone folders only when verified clean. */
const { limparCacheAntigo } = require('./mount');

class Mounter {
  constructor({ rclonePath, cacheDir, log, timeoutMs }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    // Same boot wait as Windows: rclone can take longer than 30 s to come up after login.
    this.mountTimeoutMs = timeoutMs || 120000;
    this.proc = null;
    this.mode = null;
    this.mountPoint = null;
    this.letter = null;
    this.rc = null;
  }

  async filaRclone() {
    if (!this.rc) return [];
    try {
      const r = await fetch(`${this.rc.url}/vfs/queue`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: this.rc.auth }, body: '{}',
      });
      if (!r.ok) return [];
      const j = await r.json();
      if (!Array.isArray(j.queue)) return [];
      return j.queue.map((q) => ({ id: q.id, name: String(q.name), size: Number(q.size) || 0, uploading: !!q.uploading, tries: Number(q.tries) || 0 }));
    } catch { return []; }
  }

  async cancelarPendente(name) {
    if (!this.mountPoint) return false;
    const alvo = path.join(this.mountPoint, String(name).split('/').join(path.sep));
    try { await fs.promises.unlink(alvo); return true; }
    catch (e) { if (e.code === 'ENOENT') return true; throw e; }
  }

  _emptyConf() {
    const p = path.join(this.cacheDir, 'rclone-vazio.conf');
    if (!fs.existsSync(p)) fs.writeFileSync(p, '');
    return p;
  }

  _resolveRclone() {
    if (this.rclonePath && fs.existsSync(this.rclonePath)) return this.rclonePath;
    return findInPath('rclone');
  }

  hasRclone() { return !!this._resolveRclone(); }

  async mount({ mountPoint, letter, port, token, label, cacheSizeGB, comCache }) {
    const alvo = path.resolve(String(mountPoint || letter || DEFAULT_MOUNT));
    let staleEnol = false;
    try { await fs.promises.lstat(alvo); } catch (e) { staleEnol = e.code === 'ENOTCONN'; }
    if (staleEnol || await isMounted(alvo)) {
      this.log('Stale mount found at', alvo, '— unmounting first.');
      await this._forceUnmount(alvo);
    }
    await fs.promises.mkdir(alvo, { recursive: true });
    if (!(await dirIsEmpty(alvo))) {
      throw new Error(`The folder ${alvo} is not empty. Move those files away or pick another mount folder.`);
    }
    if (!winfspInstalled()) {
      throw new Error('FUSE is not available (/dev/fuse or fusermount3/fusermount missing). Install fuse3 (e.g. sudo apt install fuse3).');
    }
    const rcloneBin = this._resolveRclone();
    if (!rcloneBin) {
      throw new Error('rclone is missing. Install rclone or run "node build/fetch-rclone-linux.js" to put it at vendor/rclone.');
    }
    return this._mountFuse({ mountPoint: alvo, rcloneBin, port, token, label, cacheSizeGB, comCache });
  }

  async _mountFuse({ mountPoint, rcloneBin, port, token, label, cacheSizeGB, comCache }) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const tmpRclone = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmpRclone, { recursive: true });
    const args = [
      'mount', ':webdav:', mountPoint,
      `--webdav-url=http://127.0.0.1:${port}/`,
      // The token travels via the environment (RCLONE_WEBDAV_BEARER_TOKEN): the command line is
      // readable by any process of the user via /proc/<pid>/cmdline; the environment, only by its owner.
      '--webdav-vendor=other',
      `--temp-dir=${tmpRclone}`,
      ...(comCache ? ['--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=3s'] : ['--vfs-cache-mode=minimal', '--vfs-write-back=3s', '--vfs-cache-max-age=1m', '--vfs-cache-poll-interval=15s']),
      '--vfs-read-chunk-size=16M',
      '--vfs-read-chunk-size-limit=256M',
      '--buffer-size=1M',
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      '--transfers=2',
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label || 'Tele2Drive'}`,
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];
    let rc = null;
    const rcEnv = {};
    if (comCache) {
      const rcPort = await portaLivre();
      const rcUser = 'tele2drive';
      const rcPass = require('crypto').randomBytes(16).toString('hex');
      args.push('--rc', `--rc-addr=127.0.0.1:${rcPort}`);
      rcEnv.RCLONE_RC_USER = rcUser; rcEnv.RCLONE_RC_PASS = rcPass;
      rc = { url: `http://127.0.0.1:${rcPort}`, auth: 'Basic ' + Buffer.from(`${rcUser}:${rcPass}`).toString('base64') };
    }
    this.log('Mounting with rclone at', mountPoint, comCache ? '(with disk cache)' : '(direct upload, short cache only for read/write opens)');
    const proc = spawn(rcloneBin || this._resolveRclone(), args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Secrets (bearer token, rc password) travel via the environment, never via argv.
      env: { ...process.env, TMPDIR: tmpRclone, TEMP: tmpRclone, TMP: tmpRclone, RCLONE_WEBDAV_BEARER_TOKEN: token, ...rcEnv },
    });
    this.proc = proc;
    this.rc = rc;
    this._pendingMount = mountPoint;
    let lastErr = '';
    const RUIDO = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common/i;
    const onData = (d) => {
      for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
        if (RUIDO.test(s)) continue;
        lastErr = s;
        this.log('[rclone]', s);
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    proc.on('exit', (code) => {
      exited = true;
      this.log('rclone exited with code', code);
      if (this.proc === proc) {
        this.proc = null; this.mode = null; this.mountPoint = null; this.letter = null; this.rc = null;
        if (this.onUnexpectedExit) this.onUnexpectedExit(code);
      }
    });
    const deadline = Date.now() + this.mountTimeoutMs;
    while (Date.now() < deadline) {
      if (exited) throw new Error('rclone could not mount: ' + lastErr);
      if (await isMounted(mountPoint)) {
        this.mode = 'rclone';
        this.mountPoint = mountPoint;
        this.letter = mountPoint;
        return { mode: 'rclone', mountPoint, letter: mountPoint };
      }
      await sleep(500);
    }
    this.mountPoint = mountPoint;
    await this.unmount();
    throw new Error(`Timed out waiting for the folder to appear after ${Math.round(this.mountTimeoutMs / 1000)}s. ${lastErr}`.trim());
  }

  async _forceUnmount(mountPoint) {
    await run('fusermount3', ['-u', mountPoint], { timeout: 8000 });
    if (await isMounted(mountPoint)) await run('fusermount', ['-u', mountPoint], { timeout: 8000 });
    if (await isMounted(mountPoint)) await run('umount', [mountPoint], { timeout: 8000 });
  }

  async unmount() {
    const mountPoint = this.mountPoint || this._pendingMount;
    this._pendingMount = null;
    if (mountPoint) await this._forceUnmount(mountPoint);
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try { p.kill('SIGTERM'); } catch {}
      await sleep(400);
      try { p.kill('SIGKILL'); } catch {}
    }
    if (mountPoint && await isMounted(mountPoint)) await this._forceUnmount(mountPoint);
    this.mode = null;
    this.mountPoint = null;
    this.letter = null;
    this.rc = null;
  }
}

function portaLivre() {
  const net = require('net');
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function winfspInstalled() {
  return fs.existsSync('/dev/fuse') && !!findFusermount();
}
async function freeLetters() { return []; }
async function driveExists(mountPoint) { return isMounted(mountPoint || DEFAULT_MOUNT); }

module.exports = {
  Mounter,
  winfspInstalled,
  freeLetters,
  driveExists,
  limparCacheAntigo,
  isMounted,
  findInPath,
  findFusermount,
  DEFAULT_MOUNT,
};
