'use strict';
// Monta o servidor WebDAV local como unidade (letra no Windows, pasta FUSE no Linux).
// Modo principal: rclone + WinFsp (Windows) / FUSE (Linux).
// Modo reserva no Windows: cliente WebDAV nativo (net use) — limite de 50 MB por arquivo.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const isWin = process.platform === 'win32';
const isLinux = process.platform === 'linux';

function findInPath(bin) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, bin);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {}
  }
  return null;
}

function findFusermount() {
  return findInPath('fusermount3') || findInPath('fusermount');
}

function winfspInstalled() {
  if (isLinux) {
    return fs.existsSync('/dev/fuse') && !!findFusermount();
  }
  const candidates = [
    'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
    'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

function defaultMountTarget() {
  return isWin ? 'T' : path.join(os.homedir(), 'Tele2Drive');
}

function resolveMountTarget(target) {
  if (isWin) {
    return String(target || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
  }
  const s = String(target || '').trim();
  if (!s || /^[A-Za-z]:?$/.test(s)) return defaultMountTarget();
  return path.resolve(s);
}

function unescapeMountField(s) {
  return s
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');
}

async function isLinuxMounted(mountPath) {
  try {
    const resolved = path.resolve(mountPath);
    const raw = await fs.promises.readFile('/proc/mounts', 'utf8');
    for (const line of raw.split('\n')) {
      if (!line) continue;
      const parts = line.split(' ');
      if (parts.length >= 2 && unescapeMountField(parts[1]) === resolved) return true;
    }
  } catch {}
  return false;
}

// IMPORTANTE: nunca usar fs.*Sync em letras de unidade — este mesmo processo serve
// os arquivos da unidade montada e uma chamada síncrona trava tudo (deadlock).
const driveExists = (L) => {
  if (!isWin) return isLinuxMounted(resolveMountTarget(L));
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
    const t = setTimeout(() => finish(true), 3000); // sem resposta = considera ocupada
    fs.promises.access(`${L}:\\`).then(() => finish(true), (e) => finish(e.code !== 'ENOENT'));
  });
};

async function freeLetters(skip) {
  if (!isWin) return [];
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
  }

  _emptyConf() { const p = path.join(this.cacheDir, 'rclone-vazio.conf'); if (!fs.existsSync(p)) fs.writeFileSync(p, ''); return p; }

  _resolveRclone() {
    if (this.rclonePath && fs.existsSync(this.rclonePath)) return this.rclonePath;
    if (!isWin) return findInPath('rclone');
    return null;
  }

  hasRclone() { return !!this._resolveRclone(); }

  async _prepareLinuxMountPoint(target) {
    const fm = findFusermount();
    try {
      const st = await fs.promises.lstat(target);
      if (!st.isDirectory()) throw new Error(`Mount path ${target} exists and is not a folder.`);
    } catch (e) {
      if (e.code === 'ENOTCONN' && fm) {
        await this._run(fm, ['-u', '-z', target]);
      } else if (e.code !== 'ENOENT') {
        throw e;
      }
    }
    await fs.promises.mkdir(target, { recursive: true });
    const entries = await fs.promises.readdir(target);
    if (entries.length > 0) {
      throw new Error(`Mount folder ${target} is not empty. Choose an empty folder.`);
    }
  }

  async mount({ letter, port, token, label, cacheSizeGB, comCache }) {
    letter = resolveMountTarget(letter);
    if (await driveExists(letter)) {
      throw new Error(isWin ? `Drive ${letter}: is already in use. Pick another one.` : `Mount point ${letter} is already in use.`);
    }
    if (isLinux) {
      if (!this.hasRclone()) throw new Error('rclone binary not found. Install rclone or bundle vendor/rclone.');
      if (!winfspInstalled()) throw new Error('FUSE is not available (/dev/fuse or fusermount missing). Install fuse3 (e.g. sudo apt install fuse3).');
      await this._prepareLinuxMountPoint(letter);
      return this._mountRclone({ letter, port, token, label, cacheSizeGB, comCache });
    }
    if (this.hasRclone() && winfspInstalled()) return this._mountRclone({ letter, port, token, label, cacheSizeGB, comCache });
    if (!winfspInstalled()) this.log('WinFsp not found — using the native Windows mode (50 MB limit per file).');
    return this._mountNetUse({ letter, port });
  }

  async _mountRclone({ letter, port, token, label, cacheSizeGB, comCache }) {
    const rcloneBin = this._resolveRclone();
    if (!rcloneBin) throw new Error('rclone binary not found.');
    fs.mkdirSync(this.cacheDir, { recursive: true });
    // rclone buffers uploads in a temp folder. Without --temp-dir it uses the system temp
    // folder, which can hold gigabytes during large copies. Keep it next to the cache.
    const tmpRclone = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmpRclone, { recursive: true });
    const mountDest = isWin ? `${letter}:` : letter;
    const args = [
      'mount', ':webdav:', mountDest,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      `--temp-dir=${tmpRclone}`,
      // Padrão: envio direto (cache desligado). A cópia vai direto para o Telegram, sem gravar
      // nada no disco local. "Com cache" (opção) guarda cópias no disco e permite editar arquivos na unidade.
      ...(comCache ? ['--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=3s'] : ['--vfs-cache-mode=off']),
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
      ...(isWin ? [`--volname=${label || 'Tele2Drive'}`, '-o', 'FileSystemName=Tele2Drive'] : []),
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];
    this.log('Mounting with rclone at', mountDest, comCache ? '(with disk cache)' : '(direct upload, no disk cache)');
    const proc = spawn(rcloneBin, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Belt and braces: some rclone code paths use os.TempDir() instead of --temp-dir.
      env: { ...process.env, TMPDIR: tmpRclone, TEMP: tmpRclone, TMP: tmpRclone },
    });
    this.proc = proc;
    let lastErr = '';
    // avisos normais do modo direto (o sistema tenta reservar o tamanho do arquivo antes de copiar)
    const RUIDO = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common/i;
    const onData = (d) => { for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) { if (RUIDO.test(s)) continue; lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    proc.on('exit', (code) => { exited = true; this.log('rclone exited with code', code); if (this.proc === proc) { this.proc = null; this.mode = null; this.letter = null; if (this.onUnexpectedExit) this.onUnexpectedExit(code); } });
    for (let i = 0; i < 60; i++) {
      if (exited) throw new Error('rclone could not mount: ' + lastErr);
      if (await driveExists(letter)) { this.mode = 'rclone'; this.letter = letter; return { mode: 'rclone', letter }; }
      await sleep(500);
    }
    await this.unmount();
    throw new Error('Timed out waiting for the drive to appear. ' + lastErr);
  }

  _run(cmd, args) {
    return new Promise((resolve) => execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout) + String(stderr) })));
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
    if (isLinux && letter) {
      const fm = findFusermount();
      if (fm) await this._run(fm, ['-u', letter]);
      else await this._run('umount', [letter]);
    }
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try { p.kill(isWin ? undefined : 'SIGTERM'); } catch {}
      if (isWin) {
        // garante que o processo saiu (o WinFsp desmonta junto)
        await this._run('taskkill', ['/PID', String(p.pid), '/T', '/F']);
      } else {
        await sleep(300);
        try { process.kill(p.pid, 0); p.kill('SIGKILL'); } catch {}
      }
    }
    this.mode = null; this.letter = null;
  }
}

module.exports = {
  Mounter,
  winfspInstalled,
  freeLetters,
  driveExists,
  limparCacheAntigo,
  defaultMountTarget,
  resolveMountTarget,
  findInPath,
};
