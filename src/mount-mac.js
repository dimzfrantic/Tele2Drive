'use strict';
// Mounts the local WebDAV server as a folder in Finder.
// macOS: rclone nfsmount (built-in NFS client, no macFUSE / kernel extension).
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

async function mountTable() {
  const r = await run('mount', []);
  return r.out;
}

async function candidatosPfad(mountPoint) {
  const set = new Set();
  const add = (p) => { if (p) set.add(p); };
  add(mountPoint);
  add(path.resolve(mountPoint));
  try { add(await fs.promises.realpath(mountPoint)); } catch {}
  for (const p of [...set]) {
    if (p.startsWith('/var/')) add('/private' + p);
    if (p.startsWith('/private/var/')) add(p.slice('/private'.length));
    if (p.startsWith('/tmp/')) add('/private' + p);
    if (p.startsWith('/private/tmp/')) add(p.slice('/private'.length));
  }
  return [...set];
}

async function isMounted(mountPoint) {
  if (!mountPoint) return false;
  const table = await mountTable();
  for (const p of await candidatosPfad(mountPoint)) {
    const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(` on ${escaped}(?: |\\n|$)`).test(table)) return true;
  }
  return false;
}

async function dirIsEmpty(mountPoint) {
  try {
    const names = await fs.promises.readdir(mountPoint);
    return names.filter((n) => n !== '.DS_Store' && n !== '.localized').length === 0;
  } catch (e) {
    if (e.code === 'ENOENT') return true;
    throw e;
  }
}

/**
 * rclone creates a cache folder per mount (the address changes every time) and old ones
 * were never reused. Deletes old folders that have no pending upload ("Dirty").
 */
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
        // Finder writes these locally. They never finish uploading, so they must not pin an old cache folder.
        if (e.name === '.DS_Store' || e.name === '.localized' || e.name.startsWith('._')) continue;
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
    this.letter = null; // kept so older call sites that check "is mounted" still work
    this.rc = null;
  }

  async filaRclone() { return []; }

  /** Drops a cached file from the mounted folder. Async only: this process serves the mount. */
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
    if (!this.hasRclone()) throw new Error('rclone is missing. Put the macOS binary at vendor/rclone.');
    return this._mountNfs({ mountPoint: alvo, port, token, label, cacheSizeGB, comCache });
  }

  async _mountNfs({ mountPoint, port, token, label, cacheSizeGB, comCache }) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const tmpRclone = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmpRclone, { recursive: true });
    // On macOS, rclone nfsmount is read-only unless a VFS cache mode is set.
    // "writes" is the closest match to the Windows direct-upload mode: Finder can copy
    // files in, rclone uploads them, and reads still stream from Telegram.
    const cacheFlags = comCache
      ? ['--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=3s']
      // writes mode keeps a finished file until --vfs-cache-max-age (rclone default: 1 hour).
      // One minute is long enough for Finder to finish the copy and short enough that the plaintext copy does not sit around.
      : ['--vfs-cache-mode=writes', '--vfs-write-back=3s', '--vfs-cache-max-age=1m', '--vfs-cache-poll-interval=15s'];
    const args = [
      'nfsmount', ':webdav:', mountPoint,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      `--temp-dir=${tmpRclone}`,
      ...cacheFlags,
      // Finder opens many files just to draw icons. 16 MB first-reads made folders sit on
      // "loading" and large videos time out the NFS connection. 1 MB matches Telegram chunks.
      '--vfs-read-chunk-size=1M',
      '--vfs-read-chunk-size-limit=8M',
      '--vfs-read-ahead=0',
      '--buffer-size=1M',
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      '--transfers=2',
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label || 'Tele2Drive'}`,
      // macOS caches "this name does not exist" and directory attributes for up to a minute.
      // After a folder is deleted and comes back, Finder then lists it but clicks do nothing.
      '-o', 'nonegnamecache',
      '-o', 'actimeo=1',
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];
    this.log('Mounting with rclone nfsmount at', mountPoint, comCache ? '(with disk cache)' : '(write cache, reads stream from Telegram)');
    const proc = spawn(this.rclonePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TMPDIR: tmpRclone, TEMP: tmpRclone, TMP: tmpRclone },
    });
    this.proc = proc;
    this._pendingMount = mountPoint;
    let lastErr = '';
    const RUIDO = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common|failing create to indicate lack of support for 'exclusive' mode/i;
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
        this.proc = null; this.mode = null; this.mountPoint = null; this.letter = null;
        if (this.onUnexpectedExit) this.onUnexpectedExit(code);
      }
    });
    for (let i = 0; i < 60; i++) {
      if (exited) throw new Error('rclone could not mount: ' + lastErr);
      if (await isMounted(mountPoint)) {
        this.mode = 'nfs';
        this.mountPoint = mountPoint;
        this.letter = mountPoint;
        return { mode: 'nfs', mountPoint, letter: mountPoint };
      }
      await sleep(500);
    }
    this.mountPoint = mountPoint;
    await this.unmount();
    throw new Error('Timed out waiting for the volume to appear in Finder. ' + lastErr);
  }

  async _forceUnmount(mountPoint) {
    for (const p of await candidatosPfad(mountPoint)) {
      await run('umount', [p], { timeout: 8000 });
      if (!(await isMounted(mountPoint))) return;
    }
    if (await isMounted(mountPoint)) {
      for (const p of await candidatosPfad(mountPoint)) {
        await run('diskutil', ['unmount', 'force', p], { timeout: 15000 });
        if (!(await isMounted(mountPoint))) return;
      }
    }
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
  }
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
