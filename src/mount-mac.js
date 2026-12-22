'use strict';
// macOS: monta o servidor WebDAV local numa pasta (padrão ~/Tele2Drive) com `rclone nfsmount`.
// O rclone serve NFS em 127.0.0.1 e chama o mount_nfs do próprio macOS: não precisa de macFUSE,
// de extensão de kernel nem de senha de administrador.
//
// Mesma interface do Mounter do Windows (src/mount.js): mount(), unmount(), letter, mode, proc.
// Aqui "letter" é só o nome mostrado (Tele2Drive); o caminho real fica em `caminho`.
//
// Diferença importante: pelo NFS o rclone só aceita gravação com cache em disco. O modo
// "envio direto" do Windows vira --vfs-cache-mode=writes: o arquivo é gravado no cache local e
// enviado ao Telegram em seguida; o modo "com cache" continua sendo --vfs-cache-mode=full.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Nunca usar fs.*Sync dentro da pasta montada: este mesmo processo serve os arquivos dela.
function montadoEm(caminho) {
  return new Promise((resolve) => execFile('/sbin/mount', [], (err, out) => {
    if (err) return resolve(false);
    resolve(String(out).split('\n').some((l) => l.includes(` on ${caminho} (`)));
  }));
}

function run(cmd, args) {
  return new Promise((resolve) => execFile(cmd, args, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout) + String(stderr) })));
}

// Desmonta à força uma montagem que ficou para trás (o app caiu com a pasta montada).
async function desmontarResto(caminho) {
  if (!(await montadoEm(caminho))) return true;
  await run('/sbin/umount', [caminho]);
  if (await montadoEm(caminho)) await run('/usr/sbin/diskutil', ['unmount', 'force', caminho]);
  return !(await montadoEm(caminho));
}

class MounterMac {
  constructor({ rclonePath, cacheDir, log, pasta }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.pasta = pasta || path.join(os.homedir(), 'Tele2Drive');
    this.proc = null;
    this.mode = null;
    this.letter = null;
    this.caminho = null;
  }

  _emptyConf() { const p = path.join(this.cacheDir, 'rclone-vazio.conf'); if (!fs.existsSync(p)) fs.writeFileSync(p, ''); return p; }

  hasRclone() { return fs.existsSync(this.rclonePath); }

  async mount({ port, token, label, cacheSizeGB, comCache }) {
    if (!this.hasRclone()) throw new Error(`rclone not found at ${this.rclonePath}.`);
    fs.mkdirSync(this.pasta, { recursive: true });
    // o `mount` mostra o caminho real (/var é link para /private/var)
    const caminho = fs.realpathSync(this.pasta);
    if (!(await desmontarResto(caminho))) throw new Error(`${caminho} is still mounted by something else. Eject it in Finder and try again.`);
    const sobra = fs.readdirSync(caminho).filter((n) => n !== '.DS_Store' && n !== '.localized');
    if (sobra.length) throw new Error(`The folder ${caminho} is not empty. Move its contents elsewhere; Tele2Drive mounts the drive there.`);

    fs.mkdirSync(this.cacheDir, { recursive: true });
    const tmpRclone = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmpRclone, { recursive: true });
    const args = [
      'nfsmount', ':webdav:', caminho,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      `--temp-dir=${tmpRclone}`,
      ...(comCache
        ? ['--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=3s']
        // envio direto: o arquivo sai do cache local logo depois de enviado (só itens já enviados são apagados)
        : ['--vfs-cache-mode=writes', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=10s', '--vfs-cache-poll-interval=20s', '--vfs-write-back=1s']),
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
    this.log('Mounting with rclone (NFS) at', caminho, comCache ? '(with disk cache)' : '(upload through a small local cache)');
    const proc = spawn(this.rclonePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TMPDIR: tmpRclone },
    });
    this.proc = proc;
    let lastErr = '';
    const RUIDO = /is recommended for this remote|symlinks not supported|have no hashes in common|NFS Server running/i;
    const onData = (d) => { for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) { if (RUIDO.test(s)) continue; lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    proc.on('exit', (code) => {
      exited = true;
      this.log('rclone exited with code', code);
      if (this.proc === proc) { this.proc = null; this.mode = null; this.letter = null; this.caminho = null; if (this.onUnexpectedExit) this.onUnexpectedExit(code); }
    });
    for (let i = 0; i < 60; i++) {
      if (exited) throw new Error('rclone could not mount: ' + lastErr);
      if (await montadoEm(caminho)) {
        this.mode = 'rclone'; this.letter = label || 'Tele2Drive'; this.caminho = caminho;
        return { mode: 'rclone', letter: this.letter, caminho };
      }
      await sleep(500);
    }
    await this.unmount();
    throw new Error('Timed out waiting for the drive to appear. ' + lastErr);
  }

  async unmount() {
    const caminho = this.caminho || this.pasta;
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      // no SIGTERM o rclone desmonta sozinho; espera até 15 s antes de forçar
      try { p.kill('SIGTERM'); } catch {}
      for (let i = 0; i < 30 && p.exitCode === null && p.signalCode === null; i++) await sleep(500);
      if (p.exitCode === null && p.signalCode === null) { try { p.kill('SIGKILL'); } catch {} }
    }
    await desmontarResto(caminho);
    this.mode = null; this.letter = null; this.caminho = null;
  }
}

module.exports = { MounterMac, montadoEm };
