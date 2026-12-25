'use strict';
// Real drive (rclone + WinFsp) with disk cache and a fake Telegram: uploads interrupted by closing the
// app continue on the next mount, and blocks written out of order arrive intact.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { Engine } = require('../src/engine');
const { DriveServer } = require('../src/webdav');
const { freeLetters, nomeUnidade } = require('../src/mount');

const MB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const base = fs.mkdtempSync(path.join(os.tmpdir(), 't2d-cache-'));
// writes 6 MB with two blocks swapped, from another process (this one serves the drive)
const COPY = 'const fs=require("fs"),B=1048576,d=fs.readFileSync(process.argv[1]),h=fs.openSync(process.argv[2],"w");for(const i of [0,1,3,2,4,5])fs.writeSync(h,d,i*B,B,i*B);fs.closeSync(h)';

const volume = (L) => new Promise((r) => execFile('cmd.exe', ['/d', '/c', `vol ${L}:`], (er, out) => r(String(out))));

(async () => {
  assert.strictEqual(nomeUnidade('  My: "Movies" / TV  '), 'My Movies TV');
  assert.strictEqual(nomeUnidade('***'), 'Tele2Drive');
  assert.strictEqual(nomeUnidade('x'.repeat(50)).length, 32);
  let offline = true, saved = null, visible = null;
  const storage = {
    novoEnvio() { const c = []; return { escrever: async (b) => { c.push(Buffer.from(b)); }, concluir: async () => { if (offline) throw new Error('offline'); saved = Buffer.concat(c); return { msgId: 1, size: saved.length }; }, cancelar() {} }; },
    deleteMessages: async () => {},
  };
  const e = new Engine({ dataDir: base, rclonePath: path.join(__dirname, '..', 'vendor', 'rclone.exe'), config: {}, log: () => {} });
  const L = (await freeLetters()).reverse()[0];
  const stop = setTimeout(() => { console.error('FAILED: timed out'); e.mounter.unmount().then(() => process.exit(1)); }, 55000);
  const mount = async (token) => {
    e.server = new DriveServer({ index: e.index, token, storage });
    await e.server.listen(0);
    await e.mounter.mount({ letter: L, port: e.server.port, token, comCache: e._modoEnvio() === 'cache', cacheSizeGB: 1, conta: '42', label: e.config.nomeUnidade });
    visible = visible || e.mounter.proc.spawnargs.some((a) => a.includes(token) || /rc-pass/.test(a));
  };
  try {
    await mount('first-token');
    const data = Buffer.concat([...Array(6).keys()].map((i) => Buffer.alloc(MB, i + 1)));
    fs.writeFileSync(path.join(base, 'a.bin'), data);
    await new Promise((r) => spawn(process.execPath, ['-e', COPY, path.join(base, 'a.bin'), `${L}:\\a.bin`], { stdio: 'ignore' }).on('exit', r));
    for (let i = 0; i < 40 && !(await e.mounter.filaRclone()).length; i++) await sleep(100);
    assert.ok((await e.mounter.filaRclone()).length, 'the upload is waiting');
    await sleep(4000);
    await e.mounter.unmount(); await e.server.close();
    assert.ok(!e.index.get('/a.bin'));
    offline = false;
    assert.strictEqual(e.setOpcoesCache({ nomeUnidade: 'Tele2Drive' }), false, 'same name: nothing to do');
    e.mounter.letter = L;
    assert.strictEqual(e.setOpcoesCache({ nomeUnidade: 'My Movies & TV' }), true, 'a new name needs a remount');
    e.mounter.letter = null;
    await mount('second-token');
    for (let i = 0; i < 100 && !saved; i++) await sleep(200);
    assert.ok(saved && saved.equals(data), 'uploaded after reopening, with the right content');
    assert.ok((await volume(L)).includes('My Movies & TV'), 'the new name is the drive label');
    assert.strictEqual(visible, false, 'no token or password in the command line');
    console.log('OK: the drive takes the chosen name, and pending uploads survive the change');
    console.log('OK: interrupted upload continues after reopening, out-of-order blocks are intact');
  } finally { clearTimeout(stop); await e.mounter.unmount(); fs.rmSync(base, { recursive: true, force: true }); }
  console.log('ALL OK');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
