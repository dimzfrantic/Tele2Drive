'use strict';
// Monta o servidor WebDAV local como letra de unidade.
// Modo principal: rclone + WinFsp (rápido, com cache, sem limite de tamanho).
// Modo reserva: cliente WebDAV nativo do Windows (net use) — limite de 50 MB por arquivo.
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');

/** Free loopback port for the rclone remote control (cache mode only). */
function portaLivre() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function winfspInstalled() {
  const candidates = [
    'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
    'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

// IMPORTANTE: nunca usar fs.*Sync em letras de unidade — este mesmo processo serve
// os arquivos da unidade montada e uma chamada síncrona trava tudo (deadlock).
const driveExists = (L) => new Promise((resolve) => {
  let done = false;
  const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
  const t = setTimeout(() => finish(true), 3000); // sem resposta = considera ocupada
  fs.promises.access(`${L}:\\`).then(() => finish(true), (e) => finish(e.code !== 'ENOENT'));
});

async function freeLetters(skip) {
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
async function limparCacheAntigo(cacheDir, manter, opts = {}) {
  const ignoreJunk = !!opts.ignoreJunk;
  const isJunk = (rel) => {
    const base = path.posix.basename(rel);
    return base === '.DS_Store' || base === '.localized' || base.startsWith('._');
  };
  const fsp = fs.promises;
  const r = { apagados: 0, bytes: 0, mantidas: 0, incertas: 0 };
  const dataRoot = path.join(cacheDir, 'vfs');
  const metaRoot = path.join(cacheDir, 'vfsMeta');

  try {
    const st = await fsp.lstat(dataRoot);
    if (!st.isDirectory() || st.isSymbolicLink()) { r.incertas++; return r; }
  } catch (error) {
    if (error.code === 'ENOENT') return r;
    r.incertas++; return r;
  }
  try {
    const st = await fsp.lstat(metaRoot);
    if (!st.isDirectory() || st.isSymbolicLink()) { r.incertas++; return r; }
  } catch {
    r.incertas++;
    return r;
  }

  // A cache namespace is only disposable when every data file has a matching,
  // readable metadata record, every metadata record has a data file, and all
  // records explicitly say Dirty:false. Any uncertainty keeps the whole namespace.
  async function scanFiles(root) {
    let entries;
    try {
      const rootStat = await fsp.lstat(root);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        return { ok: false, reason: 'root-is-not-a-real-directory', files: new Map() };
      }
      entries = await fsp.readdir(root, { withFileTypes: true, recursive: true });
    } catch (error) {
      return { ok: false, reason: 'cannot-read-root: ' + (error.code || error.message), files: new Map() };
    }

    const files = new Map();
    for (const entry of entries) {
      const parent = entry.parentPath || entry.path || root;
      const full = path.join(parent, entry.name);
      if (entry.isSymbolicLink()) {
        return { ok: false, reason: 'symbolic-link', files };
      }
      if (entry.isFile()) {
        const relative = path.relative(root, full).split(path.sep).join('/');
        files.set(relative, full);
      } else if (!entry.isDirectory()) {
        return { ok: false, reason: 'special-file', files };
      }
    }
    return { ok: true, files };
  }

  let namespaces;
  try {
    namespaces = await fsp.readdir(dataRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return r;
    r.incertas++;
    return r;
  }

  const dataNamespaceNames = new Set(namespaces.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  try {
    const metadataNamespaces = await fsp.readdir(metaRoot, { withFileTypes: true });
    for (const entry of metadataNamespaces) {
      if (!entry.isDirectory() || !dataNamespaceNames.has(entry.name)) r.incertas++;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') r.incertas++;
  }

  for (const namespace of namespaces) {
    const name = namespace.name;
    if (manter && name === manter) continue;
    if (!namespace.isDirectory()) {
      r.incertas++;
      continue;
    }

    const dataDir = path.join(dataRoot, name);
    const metaDir = path.join(metaRoot, name);
    const data = await scanFiles(dataDir);
    const metadata = await scanFiles(metaDir);
    if (!data.ok || !metadata.ok) {
      r.incertas++;
      continue;
    }

    let mismatch = false;
    for (const relative of data.files.keys()) {
      if (!metadata.files.has(relative)) { mismatch = true; break; }
    }
    if (!mismatch) {
      for (const relative of metadata.files.keys()) {
        if (!data.files.has(relative)) { mismatch = true; break; }
      }
    }
    if (mismatch) {
      r.incertas++;
      continue;
    }

    let dirty = false;
    let invalid = false;
    for (const [relative, metaFile] of metadata.files) {
      // Finder writes these locally on macOS; they never finish uploading, so they must not pin an old cache folder.
      if (ignoreJunk && isJunk(relative)) continue;
      try {
        const parsed = JSON.parse(await fsp.readFile(metaFile, 'utf8'));
        if (!parsed || typeof parsed.Dirty !== 'boolean') {
          invalid = true;
          break;
        }
        if (parsed.Dirty) dirty = true;
      } catch {
        invalid = true;
        break;
      }
      if (dirty) break;
    }
    if (invalid) {
      r.incertas++;
      continue;
    }
    if (dirty) {
      r.mantidas++;
      continue;
    }

    let bytes = 0;
    try {
      for (const file of data.files.values()) {
        const st = await fsp.lstat(file);
        if (!st.isFile() || st.isSymbolicLink()) throw new Error('cache entry changed during verification');
        bytes += st.size;
      }
    } catch {
      r.incertas++;
      continue;
    }

    try {
      await fsp.rm(dataDir, { recursive: true, force: false });
      await fsp.rm(metaDir, { recursive: true, force: true });
      r.bytes += bytes;
      r.apagados++;
    } catch {
      // A failed deletion is not counted as a successful cleanup.
      r.incertas++;
    }
  }
  return r;
}

class Mounter {
  constructor({ rclonePath, cacheDir, log, timeoutMs }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    // At login on a cold boot the 85 MB rclone.exe can take well over 30 s to start
    // (mechanical disk + antivirus scan), so wait up to 2 minutes before giving up.
    this.mountTimeoutMs = timeoutMs || 120000;
    this.proc = null;
    this.mode = null;
    this.letter = null;
    this.rc = null; // { url, auth } remote control of the rclone mount (cache mode only)
  }

  _emptyConf() { const p = path.join(this.cacheDir, 'rclone-vazio.conf'); if (!fs.existsSync(p)) fs.writeFileSync(p, ''); return p; }

  hasRclone() { return fs.existsSync(this.rclonePath); }

  async mount({ letter, port, token, label, cacheSizeGB, comCache }) {
    letter = String(letter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
    if (await driveExists(letter)) throw new Error(`Drive ${letter}: is already in use. Pick another one.`);
    if (this.hasRclone() && winfspInstalled()) return this._mountRclone({ letter, port, token, label, cacheSizeGB, comCache });
    if (!winfspInstalled()) this.log('WinFsp not found — using the native Windows mode (50 MB limit per file).');
    return this._mountNetUse({ letter, port });
  }

  async _mountRclone({ letter, port, token, label, cacheSizeGB, comCache }) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    // rclone buffers uploads in a temp folder. Without --temp-dir it uses the Windows temp
    // folder on C:, which can hold gigabytes during large copies. Keep it next to the cache.
    const tmpRclone = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmpRclone, { recursive: true });
    const args = [
      'mount', ':webdav:', `${letter}:`,
      `--webdav-url=http://127.0.0.1:${port}/`,
      // The token travels via the environment (RCLONE_WEBDAV_BEARER_TOKEN): the command line is
      // readable by any process of the same user through /proc/<pid>/cmdline, the environment
      // only by its owner.
      '--webdav-vendor=other',
      `--temp-dir=${tmpRclone}`,
      // Default: direct upload. "minimal" keeps a short cache only for files opened for read and write.
      // Without that, those writes fail and empty files can remain on the drive.
      // Cache mode stores copies on disk and lets programs edit files on the drive.
      ...(comCache ? ['--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=3s'] : ['--vfs-cache-mode=minimal', '--vfs-write-back=3s', '--vfs-cache-max-age=1m', '--vfs-cache-poll-interval=15s']),
      '--vfs-read-chunk-size=16M',
      '--vfs-read-chunk-size-limit=256M',
      '--buffer-size=1M', // ícones/miniaturas leem pouco: não puxar 16 MB adiantados de cada arquivo
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      '--transfers=2',
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label || 'Tele2Drive'}`,
      '-o', 'FileSystemName=Tele2Drive',
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];
    // Remote control on loopback, cache mode only: lets the app list the pending upload queue
    // (vfs/queue) and cancel an item by removing it from the mount. Random password per mount.
    let rc = null;
    const rcArgs = [];
    let rcEnv = {};
    if (comCache) {
      const rcPort = await portaLivre();
      const rcUser = 'tele2drive';
      const rcPass = crypto.randomBytes(16).toString('hex');
      rc = { url: `http://127.0.0.1:${rcPort}`, auth: 'Basic ' + Buffer.from(`${rcUser}:${rcPass}`).toString('base64') };
      rcArgs.push('--rc', `--rc-addr=127.0.0.1:${rcPort}`);
      rcEnv = { RCLONE_RC_USER: rcUser, RCLONE_RC_PASS: rcPass };
    }
    args.push(...rcArgs);
    this.log('Mounting with rclone at', `${letter}:`, comCache ? '(with disk cache)' : '(direct upload, short cache only for read/write opens)');
    const startedAt = Date.now();
    const proc = spawn(this.rclonePath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Belt and braces: some rclone code paths use os.TempDir() instead of --temp-dir.
      // Secrets (bearer token, rc password) travel via the environment, never through argv.
      env: { ...process.env, TMPDIR: tmpRclone, TEMP: tmpRclone, TMP: tmpRclone, RCLONE_WEBDAV_BEARER_TOKEN: token, ...rcEnv },
    });
    this.proc = proc;
    this.rc = rc;
    let lastErr = '';
    // avisos normais do modo direto (o Windows tenta reservar o tamanho do arquivo antes de copiar)
    const RUIDO = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common/i;
    const onData = (d) => { for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) { if (RUIDO.test(s)) continue; lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    let spawnErr = null;
    proc.on('error', (e) => { spawnErr = e; exited = true; this.log('rclone failed to start:', e.message); });
    proc.on('exit', (code) => { exited = true; this.log('rclone exited with code', code); if (this.proc === proc) { this.proc = null; this.mode = null; this.letter = null; this.rc = null; if (this.onUnexpectedExit) this.onUnexpectedExit(code); } });
    const deadline = Date.now() + this.mountTimeoutMs;
    while (Date.now() < deadline) {
      if (exited) throw new Error('rclone could not mount: ' + (spawnErr ? spawnErr.message : lastErr));
      if (await driveExists(letter)) {
        this.mode = 'rclone'; this.letter = letter;
        this.log(`rclone ready in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
        return { mode: 'rclone', letter };
      }
      await sleep(500);
    }
    this.unmount();
    throw new Error(`Timed out waiting for the drive to appear after ${Math.round(this.mountTimeoutMs / 1000)}s. ${lastErr}`.trim());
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
    if (!this.letter) return false;
    const win = `${this.letter}:\\` + String(name).split('/').join('\\');
    try { await fs.promises.unlink(win); return true; }
    catch (e) { if (e.code === 'ENOENT') return true; throw e; }
  }

  async _mountNetUse({ letter, port }) {
    await this._run('sc', ['start', 'WebClient']);
    const r = await this._run('net', ['use', `${letter}:`, `http://127.0.0.1:${port}/`, '/persistent:no']);
    if (!r.ok) throw new Error('Native mode failed (net use): ' + r.out.trim() + '\nInstall WinFsp (winfsp.dev) for full mode.');
    this.mode = 'netuse'; this.letter = letter;
    return { mode: 'netuse', letter };
  }

  async unmount() {
    const letter = this.letter;
    if (this.mode === 'netuse' && letter) await this._run('net', ['use', `${letter}:`, '/delete', '/y']);
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try { p.kill(); } catch {}
      // garante que o processo saiu (o WinFsp desmonta junto)
      await this._run('taskkill', ['/PID', String(p.pid), '/T', '/F']);
    }
    this.mode = null; this.letter = null; this.rc = null;
  }
}

const DEFAULT_DRIVE_NAME = 'Tele2Drive';

/** Volume label shown in File Explorer: no path characters, at most 32 characters. */
function cleanDriveName(name) {
  const n = String(name || '').replace(/[\u0000-\u001f\\/:*?"<>|]/g, '').trim().slice(0, 32).trim();
  return n || DEFAULT_DRIVE_NAME;
}

module.exports = { cleanDriveName, Mounter, winfspInstalled, freeLetters, driveExists, limparCacheAntigo };
