'use strict';
// Mounts the local WebDAV server as a folder with rclone and FUSE.
// Linux Mint and other desktops can open ~/Tele2Drive like a normal folder.
// Never use fs.*Sync on the mount path in this process: it serves the files itself
// and a synchronous call deadlocks the whole app.
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

// The strict cleanup (keeps anything it cannot prove is already uploaded) is the same everywhere.
const { limparCacheAntigo } = require('./mount');

const DEFAULT_MOUNT = path.join(os.homedir(), 'Tele2Drive');
const EXIT_WAIT_MS = 5000; // how long rclone gets to finish on its own before the next, harder step
const DRAIN_WAIT_MS = 15000; // how long an unmount waits for uploads still in rclone's queue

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

/**
 * The path as the kernel lists it (symlinks resolved). The folder itself may be a dead mount or
 * not exist yet, so fall back to resolving only its parent.
 */
async function realMountPath(mountPoint) {
  const full = path.resolve(mountPoint);
  try { return await fs.promises.realpath(full); } catch {}
  try { return path.join(await fs.promises.realpath(path.dirname(full)), path.basename(full)); } catch {}
  return full;
}

/** What is mounted exactly at this folder: { type, source }, or null. The last line wins (mounts stack). */
async function mountEntry(mountPoint) {
  if (!mountPoint) return null;
  const alvo = await realMountPath(mountPoint);
  let text = '';
  try { text = await fs.promises.readFile('/proc/self/mounts', 'utf8'); } catch { return null; }
  let found = null;
  for (const line of text.split('\n')) {
    const [source, dir, type] = line.split(' ');
    if (type && decodeMountPath(dir) === alvo) found = { source: decodeMountPath(source), type };
  }
  return found;
}

async function isMounted(mountPoint) { return !!(await mountEntry(mountPoint)); }

/** True when the FUSE process behind the mount is gone ("Transport endpoint is not connected"). */
async function isDeadMount(mountPoint) {
  try { await fs.promises.stat(mountPoint); return false; } catch (e) { return e.code === 'ENOTCONN'; }
}

/**
 * rclone processes this app started for this folder in an earlier run and that outlived it (the
 * app crashed or was killed). Matched on user, mount folder and cache folder, so an rclone started
 * by hand or by another Tele2Drive build is never touched.
 */
async function leftoverRclones(mountPoint, cacheDir) {
  const found = [];
  let pids = [];
  try { pids = (await fs.promises.readdir('/proc')).filter((n) => /^\d+$/.test(n)); } catch { return found; }
  for (const pid of pids) {
    try {
      const args = (await fs.promises.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
      if (args[1] !== 'mount' || args[2] !== ':webdav:' || args[3] !== mountPoint) continue;
      if (!args.includes(`--cache-dir=${cacheDir}`)) continue;
      if ((await fs.promises.stat(`/proc/${pid}`)).uid !== process.getuid()) continue;
      found.push(Number(pid));
    } catch {} // the process ended while we were looking
  }
  return found;
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Reads one metadata file of rclone's cache. Half-written JSON counts as unsent: look again. */
async function isUnsent(metaFile) {
  try { return JSON.parse(await fs.promises.readFile(metaFile, 'utf8')).Dirty === true; } catch (e) { return e.code !== 'ENOENT'; }
}

async function waitUntil(done, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await done()) return true;
    await sleep(100);
  }
  return !!(await done());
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
    this.rc = null; // remote control, cache mode only: the engine shows its queue in Transfers
    this._queueRc = null; // the same remote control in both modes, used to finish uploads before unmounting
  }

  /** Calls rclone's remote control; null when it does not answer. */
  async _rc(rc, command) {
    if (!rc) return null;
    try {
      const r = await fetch(`${rc.url}/${command}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: rc.auth }, body: '{}', signal: AbortSignal.timeout(5000),
      });
      return r.ok ? await r.json() : null;
    } catch { return null; }
  }

  async filaRclone() {
    const j = await this._rc(this.rc, 'vfs/queue');
    if (!j || !Array.isArray(j.queue)) return [];
    return j.queue.map((q) => ({ id: q.id, name: String(q.name), size: Number(q.size) || 0, uploading: !!q.uploading, tries: Number(q.tries) || 0 }));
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

  async mount({ mountPoint, letter, port, token, cacheSizeGB, comCache }) {
    const pedido = path.resolve(String(mountPoint || letter || DEFAULT_MOUNT));
    const semFuse = fuseProblem();
    if (semFuse) throw new Error(`FUSE is not available: ${semFuse}`);
    let alvo = await realMountPath(pedido);
    await this._recoverMount(alvo);
    await fs.promises.mkdir(alvo, { recursive: true });
    alvo = await realMountPath(alvo);
    if (!(await dirIsEmpty(alvo))) {
      throw new Error(`The folder ${alvo} is not empty. Move those files away or pick another mount folder.`);
    }
    const rcloneBin = this._resolveRclone();
    if (!rcloneBin) {
      throw new Error('rclone is missing. Install rclone or run "node build/fetch-rclone-linux.js" to put it at vendor/rclone.');
    }
    return this._mountFuse({ mountPoint: alvo, rcloneBin, port, token, cacheSizeGB, comCache });
  }

  /** Clears what an earlier run left at the folder. Refuses to touch a mount that is not ours. */
  async _recoverMount(alvo) {
    const entry = await mountEntry(alvo);
    const pids = await leftoverRclones(alvo, this.cacheDir);
    if (!entry && !pids.length) return;
    if (entry && !pids.length && !(entry.type === 'fuse.rclone' && await isDeadMount(alvo))) {
      throw new Error(`The folder ${alvo} is already in use by another mount (${entry.type}). Unmount it first, or close the other program that uses it.`);
    }
    this.log('Mount left by an earlier run found at', alvo, '- cleaning it up first.');
    if (entry) await this._detach(alvo);
    for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch {} }
    if (!await waitUntil(() => !pids.some(processAlive), EXIT_WAIT_MS)) {
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      await waitUntil(() => !pids.some(processAlive), EXIT_WAIT_MS);
    }
    if (await isMounted(alvo)) await this._detach(alvo);
    if (await isMounted(alvo)) throw new Error(`Could not clean up the old mount at ${alvo}. Run: fusermount3 -uz "${alvo}"`);
  }

  async _mountFuse({ mountPoint, rcloneBin, port, token, cacheSizeGB, comCache }) {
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
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];
    const rcPort = await portaLivre();
    const rcUser = 'tele2drive';
    const rcPass = crypto.randomBytes(16).toString('hex');
    args.push('--rc', `--rc-addr=127.0.0.1:${rcPort}`);
    const rcEnv = { RCLONE_RC_USER: rcUser, RCLONE_RC_PASS: rcPass };
    const rc = { url: `http://127.0.0.1:${rcPort}`, auth: 'Basic ' + Buffer.from(`${rcUser}:${rcPass}`).toString('base64') };
    this.log('Mounting with rclone at', mountPoint, comCache ? '(with disk cache)' : '(direct upload, short cache only for read/write opens)');
    const proc = spawn(rcloneBin || this._resolveRclone(), args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Secrets (bearer token, rc password) travel via the environment, never via argv.
      env: { ...process.env, TMPDIR: tmpRclone, TEMP: tmpRclone, TMP: tmpRclone, RCLONE_WEBDAV_BEARER_TOKEN: token, ...rcEnv },
    });
    this.proc = proc;
    this.rc = comCache ? rc : null;
    this._queueRc = rc;
    let lastErr = '';
    const RUIDO = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common|Serving remote control on/i;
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
    const ended = (why) => {
      if (exited) return;
      exited = true;
      this.log(why);
      if (this.proc !== proc) return; // unmount() is already taking care of it
      const wasMounted = !!this.mountPoint;
      this._clear();
      if (!wasMounted) return;
      // A crashed rclone leaves a dead mount behind, and every program that opens it gets an error.
      isDeadMount(mountPoint)
        .then((dead) => (dead ? this._detach(mountPoint) : null))
        .finally(() => { if (this.onUnexpectedExit) this.onUnexpectedExit(); });
    };
    // Without an 'error' listener a binary that cannot start would take the whole app down.
    proc.on('error', (e) => { lastErr = e.message; ended(`rclone failed to start: ${e.message}`); });
    proc.on('exit', (code, signal) => ended(`rclone exited with ${signal ? `signal ${signal}` : `code ${code}`}`));
    const deadline = Date.now() + this.mountTimeoutMs;
    while (Date.now() < deadline) {
      if (exited) throw new Error('rclone could not mount: ' + lastErr);
      if (await isMounted(mountPoint) && !exited) {
        this.mode = 'rclone';
        this.mountPoint = mountPoint;
        this.letter = mountPoint;
        return { mode: 'rclone', mountPoint, letter: mountPoint };
      }
      await sleep(250);
    }
    this.mountPoint = mountPoint;
    await this.unmount();
    throw new Error(`Timed out waiting for the folder to appear after ${Math.round(this.mountTimeoutMs / 1000)}s. ${lastErr}`.trim());
  }

  _clear() { this.proc = null; this.mode = null; this.mountPoint = null; this.letter = null; this.rc = null; this._queueRc = null; }

  /**
   * Unmounts the folder. When a program still has it open the normal unmount is refused; then it
   * is detached (-z): it disappears now and the kernel frees it when that program lets go.
   */
  async _detach(mountPoint) {
    const fusermount = findFusermount();
    if (!fusermount) return;
    const r = await run(fusermount, ['-u', mountPoint], { timeout: 8000 });
    if (r.ok || !await isMounted(mountPoint)) return;
    this.log('The folder is still open in another program; detaching it.', r.out.trim());
    await run(fusermount, ['-uz', mountPoint], { timeout: 8000 });
  }

  /**
   * Files saved a moment ago wait a few seconds in rclone before they are sent: let them finish.
   * rclone's own queue is not enough to tell, because the kernel hands a file over some time after
   * the program closed it. Its metadata is: a file is "Dirty" there from the first write until it
   * was sent.
   */
  async _drain() {
    const stats = this.mountPoint && await this._rc(this._queueRc, 'vfs/stats');
    const metaDir = stats && stats.diskCache && stats.diskCache.pathMeta;
    if (!metaDir) return;
    let pending = [];
    try {
      pending = (await fs.promises.readdir(metaDir, { withFileTypes: true, recursive: true }))
        .filter((e) => e.isFile()).map((e) => path.join(e.parentPath || e.path, e.name));
    } catch (e) { if (e.code !== 'ENOENT') this.log('Could not check for unsent files:', e.message); }
    const sent = async () => {
      const left = [];
      for (const f of pending) if (await isUnsent(f)) left.push(f);
      pending = left;
      return !this.proc || !pending.length;
    };
    if (await sent()) return;
    this.log(`Waiting for ${pending.length} file(s) to be sent before unmounting...`);
    if (!await waitUntil(sent, DRAIN_WAIT_MS)) this.log(`${pending.length} file(s) were not sent in time. They are not on Telegram: copy them again.`);
  }

  async unmount() {
    await this._drain();
    const proc = this.proc;
    const mountPoint = this.mountPoint;
    this._clear(); // from here on the exit of rclone is expected
    if (mountPoint && await isMounted(mountPoint)) await this._detach(mountPoint);
    if (proc && proc.pid) {
      const gone = () => proc.exitCode !== null || proc.signalCode !== null;
      for (const signal of ['SIGTERM', 'SIGKILL']) {
        if (gone()) break;
        try { proc.kill(signal); } catch {}
        await waitUntil(gone, EXIT_WAIT_MS);
      }
    }
    if (mountPoint && await isMounted(mountPoint)) await this._detach(mountPoint);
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

/** Why FUSE cannot be used here, in words the user can act on; null when it can. */
function fuseProblem() {
  if (!fs.existsSync('/dev/fuse')) return '/dev/fuse does not exist. Install fuse3 (e.g. sudo apt install fuse3) and load the kernel module (sudo modprobe fuse).';
  try { fs.accessSync('/dev/fuse', fs.constants.R_OK | fs.constants.W_OK); }
  catch { return 'your user cannot open /dev/fuse. Check its permissions (ls -l /dev/fuse).'; }
  if (!findFusermount()) return 'fusermount3 was not found. Install fuse3 (e.g. sudo apt install fuse3).';
  return null;
}

function winfspInstalled() { return !fuseProblem(); }
async function freeLetters() { return []; }
async function driveExists(mountPoint) { return isMounted(mountPoint || DEFAULT_MOUNT); }

module.exports = {
  Mounter,
  winfspInstalled,
  freeLetters,
  driveExists,
  limparCacheAntigo,
  isMounted,
  mountEntry,
  fuseProblem,
  findInPath,
  findFusermount,
  DEFAULT_MOUNT,
};
