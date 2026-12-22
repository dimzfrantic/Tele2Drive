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

/** Same cache cleanup as the other platforms: drop old rclone folders without a pending upload. */
async function limparCacheAntigo(cacheDir, manter) {
  const fsp = fs.promises;
  const r = { apagados: 0, bytes: 0, mantidas: 0 };
  const meta = path.join(cacheDir, 'vfsMeta'), dados = path.join(cacheDir, 'vfs');
  let pastas = [];
  try { pastas = await fsp.readdir(dados); } catch { return r; }
  const tamanho = async (d) => { let t = 0; try { for (const e of await fsp.readdir(d, { withFileTypes: true, recursive: true })) if (e.isFile()) { try { t += (await fsp.stat(path.join(e.parentPath || e.path, e.name))).size; } catch {} } } catch {} return t; };
  const temPendente = async (d) => {
    try {
      for (const e of await fsp.readdir(d, { withFileTypes: true, recursive: true })) {
        if (!e.isFile()) continue;
        const txt = await fsp.readFile(path.join(e.parentPath || e.path, e.name), 'utf8').catch(() => '');
        if (/"Dirty":\s*true/.test(txt)) return true;
      }
    } catch {}
    return false;
  };
  for (const p of pastas) {
    if (manter && p === manter) continue;
    if (await temPendente(path.join(meta, p))) { r.mantidas++; continue; }
    r.bytes += await tamanho(path.join(dados, p));
    await fsp.rm(path.join(dados, p), { recursive: true, force: true }).catch(() => {});
    await fsp.rm(path.join(meta, p), { recursive: true, force: true }).catch(() => {});
    r.apagados++;
  }
  return r;
}

class Mounter {
  constructor({ rclonePath, cacheDir, log }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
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

  hasRclone() { return fs.existsSync(this.rclonePath); }

  async mount({ mountPoint, letter, port, token, label, cacheSizeGB, comCache }) {
    const alvo = path.resolve(String(mountPoint || letter || DEFAULT_MOUNT));
    if (await isMounted(alvo)) {
      this.log('Stale mount found at', alvo, '— unmounting first.');
      await this._forceUnmount(alvo);
    }
    await fs.promises.mkdir(alvo, { recursive: true });
    if (!(await dirIsEmpty(alvo))) {
      throw new Error(`The folder ${alvo} is not empty. Move those files away or pick another mount folder.`);
    }
    if (!this.hasRclone()) throw new Error('rclone is missing. Put the Linux binary at vendor/rclone.');
    return this._mountFuse({ mountPoint: alvo, port, token, label, cacheSizeGB, comCache });
  }

  async _mountFuse({ mountPoint, port, token, label, cacheSizeGB, comCache }) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const tmpRclone = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmpRclone, { recursive: true });
    const args = [
      'mount', ':webdav:', mountPoint,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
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
    if (comCache) {
      const rcPort = await portaLivre();
      const rcUser = 'tele2drive';
      const rcPass = require('crypto').randomBytes(16).toString('hex');
      args.push('--rc', `--rc-addr=127.0.0.1:${rcPort}`, `--rc-user=${rcUser}`, `--rc-pass=${rcPass}`);
      rc = { url: `http://127.0.0.1:${rcPort}`, auth: 'Basic ' + Buffer.from(`${rcUser}:${rcPass}`).toString('base64') };
    }
    this.log('Mounting with rclone at', mountPoint, comCache ? '(with disk cache)' : '(direct upload, short cache only for read/write opens)');
    const proc = spawn(this.rclonePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TMPDIR: tmpRclone, TEMP: tmpRclone, TMP: tmpRclone },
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
    for (let i = 0; i < 60; i++) {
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
    throw new Error('Timed out waiting for the folder to appear. ' + lastErr);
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

function winfspInstalled() { return true; }
async function freeLetters() { return []; }
async function driveExists(mountPoint) { return isMounted(mountPoint || DEFAULT_MOUNT); }

module.exports = {
  Mounter,
  winfspInstalled,
  freeLetters,
  driveExists,
  limparCacheAntigo,
  isMounted,
  DEFAULT_MOUNT,
};
