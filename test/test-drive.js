'use strict';
// End-to-end test WITHOUT Telegram: fake local storage, real WebDAV server,
// and a real mount with rclone nfsmount on macOS.
const fs = require('fs');
const fsp = fs.promises; // on the mounted volume always use async: this process serves the files
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { Mounter } = require('../src/mount');

class FakeStorage {
  constructor(dir) { this.dir = dir; this.n = 1; this.uploads = 0; this.deleted = []; fs.mkdirSync(dir, { recursive: true }); }
  async uploadFile(local, name, caption, onP) { const id = this.n++; fs.copyFileSync(local, path.join(this.dir, String(id))); this.uploads++; onP && onP(1); return { msgId: id, size: fs.statSync(local).size }; }
  novoEnvio() { const ch = []; return { escrever: async (b) => { ch.push(Buffer.from(b)); }, concluir: async () => { const id = this.n++; const d = Buffer.concat(ch); fs.writeFileSync(path.join(this.dir, String(id)), d); this.uploads++; return { msgId: id, size: d.length }; }, cancelar() {} }; }
  async deleteMessages(ids) { for (const id of ids) { fs.rmSync(path.join(this.dir, String(id)), { force: true }); this.deleted.push(id); } }
  async *readRange(pt, s, e) { const id = typeof pt === 'object' ? pt.msgId : pt; const fd = fs.openSync(path.join(this.dir, String(id)), 'r'); try { let pos = s; while (pos <= e) { const len = Math.min(1 << 20, e - pos + 1); const b = Buffer.alloc(len); const r = fs.readSync(fd, b, 0, len, pos); if (!r) break; yield b.subarray(0, r); pos += r; } } finally { fs.closeSync(fd); } }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => crypto.createHash('sha1').update(b).digest('hex');

(async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'teledisco-test-'));
  const index = new IndexStore(path.join(base, 'indice.json'));
  const storage = new FakeStorage(path.join(base, 'fake-telegram'));
  const token = 'tok' + Date.now();
  const server = new DriveServer({ index, storage, tmpDir: path.join(base, 'temp'), token, log: console.log });
  const port = await server.listen(0);
  console.log('servidor na porta', port);

  const H = { Authorization: `Bearer ${token}` };
  let r = await fetch(`http://127.0.0.1:${port}/`, { method: 'PROPFIND', headers: { ...H, Depth: '1' } });
  assert.strictEqual(r.status, 207);
  r = await fetch(`http://127.0.0.1:${port}/`, { method: 'PROPFIND' });
  assert.strictEqual(r.status, 401, 'sem token deve recusar');
  r = await fetch(`http://127.0.0.1:${port}/Pasta%20A`, { method: 'MKCOL', headers: H });
  assert.strictEqual(r.status, 201);
  const data = crypto.randomBytes(3 * 1024 * 1024 + 123);
  r = await fetch(`http://127.0.0.1:${port}/Pasta%20A/arquivo%20%C3%A7.bin`, { method: 'PUT', headers: H, body: data });
  assert.strictEqual(r.status, 201);
  r = await fetch(`http://127.0.0.1:${port}/Pasta%20A/arquivo%20%C3%A7.bin`, { headers: { ...H, Range: 'bytes=1048570-2097160' } });
  assert.strictEqual(r.status, 206);
  const part = Buffer.from(await r.arrayBuffer());
  assert.ok(part.equals(data.subarray(1048570, 2097161)), 'range incorreto');
  r = await fetch(`http://127.0.0.1:${port}/Pasta%20A/arquivo%20%C3%A7.bin`, { method: 'MOVE', headers: { ...H, Destination: `http://127.0.0.1:${port}/Pasta%20A/renomeado.bin` } });
  assert.strictEqual(r.status, 201);
  assert.ok(index.get('/Pasta A/renomeado.bin') && !index.get('/Pasta A/arquivo ç.bin'));
  assert.strictEqual(storage.uploads, 1, 'mover não pode reenviar');
  console.log('OK: HTTP (PROPFIND, MKCOL, PUT, Range, MOVE, token)');

  const mountPoint = path.join(base, 'volume');
  const rclonePath = path.join(__dirname, '..', 'vendor', 'rclone');
  const mounter = new Mounter({ rclonePath, cacheDir: path.join(base, 'cache'), log: (...a) => console.log(...a) });
  const m = await mounter.mount({ mountPoint, port, token, label: 'Tele2DriveTeste', cacheSizeGB: 1, comCache: true });
  console.log('montado', m);
  try {
    const root = mountPoint;
    const ls = await fsp.readdir(root);
    assert.deepStrictEqual(ls.filter((n) => n !== '.DS_Store'), ['Pasta A']);
    const got = await fsp.readFile(path.join(root, 'Pasta A', 'renomeado.bin'));
    assert.strictEqual(sha(got), sha(data), 'leitura pelo volume difere');
    console.log('OK: leitura pelo volume', mountPoint);

    await fsp.mkdir(path.join(root, 'Nova Pasta', 'Sub'), { recursive: true });
    const big = crypto.randomBytes(12 * 1024 * 1024);
    await fsp.writeFile(path.join(root, 'Nova Pasta', 'Sub', 'grande.dat'), big);
    await fsp.writeFile(path.join(root, 'nota.txt'), 'olá Tele2Drive');
    await fsp.rename(path.join(root, 'nota.txt'), path.join(root, 'Nova Pasta', 'nota-movida.txt'));
    for (let i = 0; i < 60; i++) {
      const n = index.get('/Nova Pasta/Sub/grande.dat');
      const t = index.get('/Nova Pasta/nota-movida.txt');
      if (n && n.size === big.length && t && t.size > 0 && !index.get('/nota.txt')) break;
      await sleep(500);
    }
    const n = index.get('/Nova Pasta/Sub/grande.dat');
    assert.ok(n && n.size === big.length, 'arquivo grande não chegou ao índice');
    const chunks = [];
    for (const p of n.parts) for await (const b of storage.readRange(p, 0, p.size - 1)) chunks.push(b);
    assert.strictEqual(sha(Buffer.concat(chunks)), sha(big), 'conteúdo enviado difere');
    assert.ok(index.get('/Nova Pasta/nota-movida.txt'), 'renomear entre pastas falhou');
    console.log('OK: escrita, pastas e mover pelo volume');

    await fsp.rm(path.join(root, 'Nova Pasta'), { recursive: true, force: true });
    for (let i = 0; i < 40 && index.get('/Nova Pasta'); i++) await sleep(500);
    assert.ok(!index.get('/Nova Pasta'), 'apagar pasta falhou');
    await fsp.mkdir(path.join(root, 'Nova Pasta'));
    const wieder = await fsp.stat(path.join(root, 'Nova Pasta'));
    assert.ok(wieder.isDirectory(), 'recreated folder must open immediately');
    assert.ok((await fsp.readdir(root)).includes('Nova Pasta'), 'recreated folder must show up in the listing');
    console.log('OK: apagar pasta; mensagens apagadas:', storage.deleted.length);
  } finally {
    await mounter.unmount();
    await server.close();
  }
  console.log('\nTODOS OS TESTES PASSARAM');
  process.exit(0);
})().catch((e) => { console.error('FALHOU:', e); process.exit(1); });
