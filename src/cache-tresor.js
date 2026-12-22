'use strict';
// rclone keeps the VFS write cache as ordinary files. When the drive encryption key is
// unlocked, that cache lives on an encrypted sparsebundle so a finished upload does not
// leave a readable copy next to the account data. The password is derived from the
// encryption key and is passed on stdin, never on the command line.
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function passwortAusSchluessel(schluessel) {
  const key = Buffer.isBuffer(schluessel) ? schluessel : Buffer.from(String(schluessel || ''), 'base64');
  if (!key.length) throw new Error('The encrypted cache needs the encryption key.');
  return crypto.createHmac('sha256', key).update('tele2drive-cache-v1').digest('base64');
}

function bildPfad(wurzel) { return path.join(wurzel, 'cache-tresor.sparsebundle'); }
function mountPunkt(wurzel) { return path.join(wurzel, 'cache-tresor'); }

function groesseGB(cacheSizeGB) {
  const n = Math.max(1, Number(cacheSizeGB) || 10);
  return Math.max(64, n * 2 + 8);
}

function lauf(cmd, args, pass, timeout) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, timeout || 120000);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(String(out).trim() || `${cmd} failed`));
    });
    if (pass) p.stdin.end(pass);
    else p.stdin.end();
  });
}

function mountTabelle() {
  return new Promise((resolve) => {
    execFile('mount', [], { timeout: 15000 }, (err, stdout) => resolve(String(stdout || '')));
  });
}

async function istEingehaengt(punkt) {
  const table = await mountTabelle();
  const kandidaten = new Set([punkt, path.resolve(punkt)]);
  try { kandidaten.add(await fs.promises.realpath(punkt)); } catch {}
  for (const p of [...kandidaten]) {
    if (p.startsWith('/var/')) kandidaten.add('/private' + p);
    if (p.startsWith('/private/var/')) kandidaten.add(p.slice('/private'.length));
  }
  for (const p of kandidaten) {
    const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(` on ${escaped}(?: |\\n|$)`).test(table)) return true;
  }
  return false;
}

async function oeffnen(wurzel, schluessel, cacheSizeGB) {
  const pass = passwortAusSchluessel(schluessel);
  const bild = bildPfad(wurzel);
  const punkt = mountPunkt(wurzel);
  await fs.promises.mkdir(wurzel, { recursive: true, mode: 0o700 });
  if (await istEingehaengt(punkt)) return punkt;
  if (!fs.existsSync(bild)) {
    await lauf('hdiutil', [
      'create', '-size', `${groesseGB(cacheSizeGB)}g`, '-fs', 'APFS', '-volname', 'Tele2DriveCache',
      '-encryption', 'AES-256', '-stdinpass', '-type', 'SPARSEBUNDLE', '-nospotlight', bild.replace(/\.sparsebundle$/, ''),
    ], pass, 180000);
  }
  await fs.promises.mkdir(punkt, { recursive: true, mode: 0o700 });
  try {
    await lauf('hdiutil', ['attach', '-stdinpass', '-nobrowse', '-mountpoint', punkt, bild], pass, 60000);
  } catch (e) {
    throw new Error('The encrypted cache could not be opened.');
  }
  if (!(await istEingehaengt(punkt))) throw new Error('The encrypted cache could not be opened.');
  return punkt;
}

async function schliessen(wurzel) {
  const punkt = mountPunkt(wurzel);
  if (!(await istEingehaengt(punkt))) return;
  try { await lauf('hdiutil', ['detach', punkt], null, 30000); } catch {}
  if (await istEingehaengt(punkt)) {
    await new Promise((resolve) => execFile('diskutil', ['unmount', 'force', punkt], { timeout: 20000 }, () => resolve()));
  }
  if (await istEingehaengt(punkt)) throw new Error('The encrypted cache could not be closed.');
}

module.exports = { passwortAusSchluessel, bildPfad, mountPunkt, groesseGB, oeffnen, schliessen, istEingehaengt };
