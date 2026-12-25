'use strict';
// Auto-upload folder: real files on disk, real local server, fake Telegram.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Engine } = require('../src/engine');
const { DriveServer } = require('../src/webdav');
const { PastaAuto } = require('../src/pasta-auto');

const MB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const base = fs.mkdtempSync(path.join(os.tmpdir(), 't2d-auto-'));
fs.mkdirSync(path.join(base, 'data'));
const W = path.join(base, 'finished');
const w = (rel, data) => { const p = path.join(W, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };

(async () => {
  const tgFiles = new Map();
  let id = 0, offline = false, lento = 0;
  const storage = {
    novoEnvio() { const c = []; let morto = false; return { escrever: async (b) => { if (lento) await sleep(lento); if (morto) throw new Error('cancelled'); c.push(Buffer.from(b)); }, concluir: async () => { if (offline) throw new Error('offline'); const b = Buffer.concat(c); tgFiles.set(++id, b); return { msgId: id, size: b.length }; }, cancelar() { morto = true; } }; },
    deleteMessages: async (ids) => ids.forEach((i) => tgFiles.delete(i)),
    mensagensExistem: async (r, ids) => ids.map((i) => tgFiles.has(i)),
  };
  const e = new Engine({ dataDir: path.join(base, 'data'), rclonePath: 'none', config: {}, log: () => {} });
  e.index.saveNow = () => {}; e._scheduleBackup = () => {};
  e.tg = storage; e.token = 'tok';
  e.server = new DriveServer({ index: e.index, token: 'tok', storage });
  await e.server.listen(0);
  const criar = () => { const a = new PastaAuto(e, { cadaMs: 1e9, estavelMs: 60, esperaErroMs: 100 }); e.auto = a; return a; };
  let a = criar();
  const rodar = async () => { await a.ciclo(); await sleep(80); await a.ciclo(); };
  const noDrive = (p) => { const n = e.index.get(p); return n && n.type === 'file' ? Buffer.concat(n.parts.map((x) => tgFiles.get(x.msgId))) : null; };

  for (const o of ['', 'relative', 'C:\\', 'T:\\x', base, path.join(base, 'data', 'x')]) await assert.rejects(a.ligar({ origem: o }), undefined, 'refused: ' + o);
  w('old.mkv', 'was here before');
  await a.ligar({ origem: W, destino: ' Down:loads\\TV/ ', apagar: false });
  assert.strictEqual(e.config.pastaAuto.destino, 'Downloads/TV');
  await rodar();
  assert.strictEqual(tgFiles.size, 0, 'what was already there is left alone');
  assert.strictEqual(a.info().ignorados, 1);

  const ep = Buffer.alloc(3 * MB, 7);
  w("Show S01/E 01 100% #1 [x] é.mkv", ep); w('Show S01/desktop.ini', 'x'); w('zero.txt', '');
  await a.ciclo();
  assert.strictEqual(tgFiles.size, 0, 'a file that just arrived waits');
  await rodar();
  assert.ok(noDrive("/Downloads/TV/Show S01/E 01 100% #1 [x] é.mkv").equals(ep));
  assert.ok(e.index.get('/Downloads/TV/zero.txt') && !e.index.get('/Downloads/TV/Show S01/desktop.ini'));
  assert.ok(fs.existsSync(path.join(W, 'Show S01')), 'originals stay by default');
  console.log('OK: finished files go up with their folders; old ones and system files do not');

  let n = tgFiles.size;
  await rodar(); a = criar(); a._parado = false; await rodar();
  assert.strictEqual(tgFiles.size, n, 'nothing is sent twice, not even after reopening the app');
  e.index.remove('/Downloads/TV/zero.txt'); await rodar();
  assert.ok(!e.index.get('/Downloads/TV/zero.txt'), 'deleted on the drive: does not come back');
  console.log('OK: sent only once, also after reopening');

  w('a.mkv.!qB', 'half'); w('b.crdownload', 'half');
  const sp = path.join(W, 'sparse.mkv'); fs.writeFileSync(sp, ''); execFileSync('fsutil', ['sparse', 'setflag', sp]); fs.truncateSync(sp, 50 * MB);
  const lk = w('locked.mkv', 'being copied');
  const ps = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${lk}','Open','ReadWrite','Read'); 'held'; [void][Console]::In.ReadLine(); $f.Close()`]);
  await new Promise((r) => ps.stdout.once('data', r));
  n = tgFiles.size;
  await rodar(); await rodar();
  assert.strictEqual(tgFiles.size, n, 'no half download is sent');
  assert.strictEqual(a.info().baixando, 4);
  ps.stdin.write('\n'); await new Promise((r) => ps.on('exit', r));
  fs.renameSync(path.join(W, 'a.mkv.!qB'), path.join(W, 'a.mkv')); fs.writeFileSync(sp, Buffer.alloc(2 * MB, 1));
  await rodar();
  assert.ok(noDrive('/Downloads/TV/a.mkv') && noDrive('/Downloads/TV/locked.mkv') && noDrive('/Downloads/TV/sparse.mkv').length === 2 * MB);
  console.log('OK: unfinished, reserved and in-use files wait until they are complete');

  offline = true; w('retry.mkv', 'r'); await rodar();
  assert.ok(!e.index.get('/Downloads/TV/retry.mkv') && /retry\.mkv/.test(a.info().erro));
  offline = false; await sleep(120); await a.ciclo();
  assert.ok(noDrive('/Downloads/TV/retry.mkv')); await a.ciclo(); assert.strictEqual(a.info().erro, null);
  e.index.putFile('/Downloads/TV/same.mkv', { size: 1, parts: [] }); w('same.mkv', 'other');
  await rodar();
  assert.strictEqual(String(noDrive('/Downloads/TV/same (2).mkv')), 'other', 'never overwrites a file of the drive');
  fs.writeFileSync(path.join(W, 'a.mkv'), 'new version'); await rodar();
  assert.strictEqual(String(noDrive('/Downloads/TV/a.mkv')), 'new version'); assert.ok(!e.index.get('/Downloads/TV/a (2).mkv'));
  console.log('OK: retries after a failure, keeps files with the same name, updates its own');

  lento = 40; w('big.bin', Buffer.alloc(8 * MB)); await a.ciclo(); await sleep(80);
  const c = a.ciclo(); let t;
  for (let i = 0; i < 100 && !t; i++) { await sleep(10); t = [...e.server.active.values()].find((x) => x.path.endsWith('big.bin') && x._auto); }
  t.cancelar(); await c; lento = 0;
  await rodar(); await rodar();
  assert.ok(!e.index.get('/Downloads/TV/big.bin'), 'cancelled: does not insist');
  await a.enviarIgnorados(); await a.ciclo(); await sleep(80); await a.ciclo(); await sleep(130); await a.ciclo();
  assert.ok(noDrive('/Downloads/TV/old.mkv') && noDrive('/Downloads/TV/big.bin'), 'skipped files go up on request');
  console.log('OK: Cancel is respected, and skipped files go up on request');

  await a.ligar({ origem: W, destino: 'Downloads', apagar: true }); a.parar(); a._parado = false;
  await rodar();
  assert.ok(fs.existsSync(path.join(W, 'old.mkv')), 'files sent before the option are not deleted');
  const del = w('Movie/film.mkv', 'film'); await rodar();
  assert.ok(!fs.existsSync(path.dirname(del)) && fs.existsSync(W) && String(noDrive('/Downloads/Movie/film.mkv')) === 'film');
  const real = storage.mensagensExistem; storage.mensagensExistem = async (r, ids) => ids.map(() => false);
  const keep = w('keep.mkv', 'k'); await rodar(); await a.ciclo();
  assert.ok(fs.existsSync(keep), 'not confirmed on Telegram: the original stays');
  storage.mensagensExistem = real; await a.ciclo();
  assert.ok(!fs.existsSync(keep));
  console.log('OK: the original is deleted only after Telegram confirms the file');

  a.desligar(); w('off.mkv', 'o'); await rodar();
  assert.ok(!e.index.get('/Downloads/off.mkv'));
  await e.server.close(); fs.rmSync(base, { recursive: true, force: true });
  console.log('ALL OK'); process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
