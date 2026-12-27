'use strict';
// Mounts the local WebDAV server into the OS filesystem.
// Windows: rclone + WinFsp (full mode), or native WebDAV (net use, 50 MB limit).
// Linux:   rclone + FUSE (fusermount3 / fusermount) on a local folder (default ~/Tele2Drive).
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';

/** Free loopback port for the rclone remote control (cache mode only). */
function portaLivre() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function findInPath(names) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const d of dirs) {
      const p = path.join(d, name);
      try {
        const st = fs.statSync(p);
        if (st.isFile()) {
          if (!IS_WIN) fs.accessSync(p, fs.constants.X_OK);
          return p;
        }
      } catch {}
    }
  }
  return null;
}

function findRclone(preferred) {
  if (preferred) {
    try {
      const st = fs.statSync(preferred);
      if (st.isFile()) {
        if (!IS_WIN) fs.accessSync(preferred, fs.constants.X_OK);
        return preferred;
      }
    } catch {}
  }
  if (!IS_WIN) {
    const found = findInPath(['rclone']);
    if (found) return found;
  }
  return preferred || '';
}

function findFusermount() {
  if (!IS_LINUX) return null;
  const fromPath = findInPath(['fusermount3', 'fusermount']);
  if (fromPath) return fromPath;
  for (const p of ['/usr/bin/fusermount3', '/usr/bin/fusermount', '/bin/fusermount3', '/bin/fusermount']) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return null;
}

function winfspInstalled() {
  if (!IS_WIN) return false;
  const candidates = [
    'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
    'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

function fuseInstalled() {
  return IS_LINUX && !!findFusermount();
}

function mountBackendInstalled() {
  return IS_WIN ? winfspInstalled() : fuseInstalled();
}

function defaultMountPoint() {
  return path.join(os.homedir(), 'Tele2Drive');
}

function unescapeMountField(s) {
  return String(s).replace(/\\([0-7]{3})/g, (_m, oct) => String.fromCharCode(parseInt(oct, 8)));
}

function normalizePosixPath(p) {
  const resolved = path.resolve(String(p));
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

/**
 * Checks /proc/mounts without touching the FUSE mountpoint itself (no risk of blocking/deadlock
 * and no false positives from an unmounted empty directory).
 */
async function isMountPointMounted(mountPoint, procMountsPath = '/proc/mounts') {
  if (!mountPoint) return false;
  const target = normalizePosixPath(mountPoint);
  try {
    const txt = await fs.promises.readFile(procMountsPath, 'utf8');
    for (const line of txt.split('\n')) {
      if (!line) continue;
      const parts = line.split(' ');
      if (parts.length < 2) continue;
      const mp = normalizePosixPath(unescapeMountField(parts[1]));
      if (mp === target) return true;
    }
  } catch {}
  return false;
}

// IMPORTANTE: nunca usar fs.*Sync em letras de unidade — este mesmo processo serve
// os arquivos da unidade montada e uma chamada síncrona trava tudo (deadlock).
const driveExists = (L) => {
  if (!IS_WIN) return isMountPointMounted(L);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
    const t = setTimeout(() => finish(true), 3000); // sem resposta = considera ocupada
    fs.promises.access(`${L}:\\`).then(() => finish(true), (e) => finish(e.code !== 'ENOENT'));
  });
};

async function freeLetters(skip) {
  if (!IS_WIN) return [];
  const letters = [];
  for (let c = 68; c <= 90; c++) letters.push(String.fromCharCode(c));
  const used = await Promise.all(letters.map((L) => (L === skip ? true : driveExists(L))));
  return letters.filter((L, i) => !used[i]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * O rclone cria uma pasta de cache por montagem (o endereço muda a cada vez), e as antigas nunca eram
 * reaproveitadas: em versões anteriores isso enchia o disco C:. Apaga as pastas antigas que não têm
 * nenhum envio pendente ("Dirty"). Devolve {apagados, bytes, mantidas}.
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
    this.letter = null;
    this.mountPoint = null;
    this.confPath = null;
    this.rc = null; // { url, auth } remote control of the rclone mount (cache mode only)
  }

  _resolvedRclone() { return findRclone(this.rclonePath); }

  hasRclone() { return !!this._resolvedRclone() && fs.existsSync(this._resolvedRclone()); }

  isMounted() { return IS_WIN ? !!this.letter : !!this.mountPoint; }

  _writeMountConf({ port, token }) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    if (!IS_WIN) { try { fs.chmodSync(this.cacheDir, 0o700); } catch {} }
    const p = path.join(this.cacheDir, 'rclone-mount.conf');
    // Keep the WebDAV bearer token in a 0600 config file instead of argv so it is not exposed
    // in /proc/<pid>/cmdline or process listings.
    const body = [
      '[tele2drive]',
      'type = webdav',
      `url = http://127.0.0.1:${port}/`,
      'vendor = other',
      `bearer_token = ${token}`,
      '',
    ].join('\n');
    fs.writeFileSync(p, body, { mode: 0o600 });
    if (!IS_WIN) { try { fs.chmodSync(p, 0o600); } catch {} }
    this.confPath = p;
    return p;
  }

  _removeMountConf() {
    if (!this.confPath) return;
    const p = this.confPath;
    this.confPath = null;
    try { fs.rmSync(p, { force: true }); } catch {}
  }

  async mount({ letter, mountPoint, port, token, label, cacheSizeGB, comCache }) {
    if (IS_LINUX) {
      const target = normalizePosixPath(mountPoint || defaultMountPoint());
      if (await isMountPointMounted(target)) throw new Error(`Folder ${target} is already mounted. Pick another one or unmount it first.`);
      await fs.promises.mkdir(target, { recursive: true });
      const st = await fs.promises.stat(target);
      if (!st.isDirectory()) throw new Error(`Mount target ${target} is not a folder.`);
      const entries = await fs.promises.readdir(target);
      if (entries.length) throw new Error(`Mount folder ${target} is not empty. Choose an empty folder.`);
      if (!this.hasRclone()) throw new Error('rclone was not found. Install rclone (or bundle vendor/rclone) to mount on Linux.');
      if (!fuseInstalled()) throw new Error('FUSE (fusermount3/fusermount) was not found. Install the fuse3 package to mount on Linux.');
      return this._mountRclone({ target, port, token, label, cacheSizeGB, comCache });
    }
    if (!IS_WIN) {
      throw new Error(`Mounting is not supported on ${process.platform} yet.`);
    }
    letter = String(letter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
    if (await driveExists(letter)) throw new Error(`Drive ${letter}: is already in use. Pick another one.`);
    if (this.hasRclone() && winfspInstalled()) return this._mountRclone({ letter, target: `${letter}:`, port, token, label, cacheSizeGB, comCache });
    if (!winfspInstalled()) this.log('WinFsp not found — using the native Windows mode (50 MB limit per file).');
    return this._mountNetUse({ letter, port });
  }

  async _mountRclone({ letter, target, port, token, label, cacheSizeGB, comCache }) {
    const rcloneBin = this._resolvedRclone();
    fs.mkdirSync(this.cacheDir, { recursive: true });
    if (!IS_WIN) { try { fs.chmodSync(this.cacheDir, 0o700); } catch {} }
    // rclone buffers uploads in a temp folder. Without --temp-dir it uses the OS temp
    // folder, which can hold gigabytes during large copies. Keep it next to the cache.
    const tmpRclone = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmpRclone, { recursive: true });
    const confPath = this._writeMountConf({ port, token });
    const args = [
      'mount', 'tele2drive:', target,
      `--temp-dir=${tmpRclone}`,
      // Default: direct upload (cache off). Copies go straight to Telegram without storing
      // anything on the local disk. "With cache" keeps local copies and allows editing in place.
      ...(comCache ? ['--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=3s'] : ['--vfs-cache-mode=off']),
      '--vfs-read-chunk-size=16M',
      '--vfs-read-chunk-size-limit=256M',
      '--buffer-size=1M', // thumbnails/icons read small ranges: do not prefetch 16 MB per file
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      '--transfers=2',
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label || 'Tele2Drive'}`,
      ...(IS_WIN ? ['-o', 'FileSystemName=Tele2Drive'] : []),
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${confPath}`,
    ];
    // Remote control on loopback, cache mode only: lets the app list the pending upload queue
    // (vfs/queue) and cancel an item by removing it from the mount. Random password per mount.
    let rc = null;
    const extraEnv = {};
    if (comCache) {
      const rcPort = await portaLivre();
      const rcUser = 'tele2drive';
      const rcPass = crypto.randomBytes(16).toString('hex');
      args.push('--rc', `--rc-addr=127.0.0.1:${rcPort}`, `--rc-user=${rcUser}`);
      extraEnv.RCLONE_RC_PASS = rcPass;
      rc = { url: `http://127.0.0.1:${rcPort}`, auth: 'Basic ' + Buffer.from(`${rcUser}:${rcPass}`).toString('base64') };
    }
    this.log('Mounting with rclone at', target, comCache ? '(with disk cache)' : '(direct upload, no disk cache)');
    const proc = spawn(rcloneBin, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Belt and braces: some rclone code paths use os.TempDir() instead of --temp-dir.
      env: { ...process.env, TMPDIR: tmpRclone, TEMP: tmpRclone, TMP: tmpRclone, ...extraEnv },
    });
    this.proc = proc;
    this.rc = rc;
    let lastErr = '';
    // Harmless notices in direct mode (OS tries to pre-allocate file size before copying)
    const RUIDO = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common/i;
    const onData = (d) => { for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) { if (RUIDO.test(s)) continue; lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    let spawnErr = null;
    proc.on('error', (err) => { spawnErr = err; exited = true; lastErr = err.message; });
    proc.on('exit', (code) => {
      exited = true;
      this.log('rclone exited with code', code);
      if (this.proc === proc) {
        this.proc = null;
        this.mode = null;
        this.letter = null;
        this.mountPoint = null;
        this.rc = null;
        this._removeMountConf();
        if (this.onUnexpectedExit) this.onUnexpectedExit(code);
      }
    });
    const checkMounted = () => (IS_WIN ? driveExists(letter) : isMountPointMounted(target));
    for (let i = 0; i < 60; i++) {
      if (spawnErr || exited) {
        this._removeMountConf();
        if (this.proc === proc) { this.proc = null; this.rc = null; }
        throw new Error('rclone could not mount: ' + lastErr);
      }
      if (await checkMounted()) {
        this.mode = 'rclone';
        this.letter = IS_WIN ? letter : null;
        this.mountPoint = IS_WIN ? `${letter}:\\` : target;
        return IS_WIN ? { mode: 'rclone', letter, mountPoint: this.mountPoint } : { mode: 'rclone', letter: null, mountPoint: target };
      }
      await sleep(500);
    }
    await this.unmount();
    throw new Error('Timed out waiting for the drive to appear. ' + lastErr);
  }

  _run(cmd, args) {
    return new Promise((resolve) => execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout) + String(stderr) })));
  }

  /**
   * Uploads still waiting in rclone's disk cache (queued for write-back or retrying). Empty when
   * the mount is not in cache mode. Only names/sizes leave rclone; nothing is modified here.
   */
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

  /** Cancels a pending cache upload by removing the file from the mount (rclone drops the cache entry). */
  async cancelarPendente(name) {
    const parts = String(name || '').split('/').filter((seg) => seg && seg !== '.');
    if (parts.some((seg) => seg === '..')) throw new Error('Invalid upload path.');
    if (IS_WIN) {
      if (!this.letter) return false;
      const win = `${this.letter}:\\` + parts.join('\\');
      try { await fs.promises.unlink(win); return true; }
      catch (e) { if (e.code === 'ENOENT') return true; throw e; }
    }
    if (!this.mountPoint) return false;
    const full = path.join(this.mountPoint, ...parts);
    try { await fs.promises.unlink(full); return true; }
    catch (e) { if (e.code === 'ENOENT') return true; throw e; }
  }

  async _mountNetUse({ letter, port }) {
    await this._run('sc', ['start', 'WebClient']);
    const r = await this._run('net', ['use', `${letter}:`, `http://127.0.0.1:${port}/`, '/persistent:no']);
    if (!r.ok) throw new Error('Native mode failed (net use): ' + r.out.trim() + '\nInstall WinFsp (winfsp.dev) for full mode.');
    this.mode = 'netuse'; this.letter = letter; this.mountPoint = `${letter}:\\`;
    return { mode: 'netuse', letter, mountPoint: this.mountPoint };
  }

  async unmount() {
    const letter = this.letter;
    const mountPoint = this.mountPoint;
    if (IS_WIN && this.mode === 'netuse' && letter) await this._run('net', ['use', `${letter}:`, '/delete', '/y']);
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      if (IS_WIN) {
        try { p.kill(); } catch {}
        await this._run('taskkill', ['/PID', String(p.pid), '/T', '/F']);
      } else {
        const exited = new Promise((resolve) => {
          if (p.exitCode !== null || p.signalCode !== null) return resolve();
          p.once('exit', () => resolve());
        });
        try { p.kill('SIGTERM'); } catch {}
        await Promise.race([exited, sleep(4000)]);
        if (p.exitCode === null && p.signalCode === null) {
          try { p.kill('SIGKILL'); } catch {}
          await Promise.race([exited, sleep(1500)]);
        }
      }
    }
    if (IS_LINUX && mountPoint && await isMountPointMounted(mountPoint)) {
      const fusermount = findFusermount();
      if (fusermount) {
        const r = await this._run(fusermount, ['-u', mountPoint]);
        if (!r.ok && await isMountPointMounted(mountPoint)) {
          await this._run(fusermount, ['-uz', mountPoint]);
        }
      }
    }
    this._removeMountConf();
    this.mode = null; this.letter = null; this.mountPoint = null; this.rc = null;
  }
}

module.exports = {
  Mounter,
  winfspInstalled,
  fuseInstalled,
  mountBackendInstalled,
  findRclone,
  defaultMountPoint,
  isMountPointMounted,
  freeLetters,
  driveExists,
  limparCacheAntigo,
};
