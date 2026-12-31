'use strict';
// Teste de ponta a ponta SEM Telegram: armazenamento falso em pasta local,
// servidor WebDAV real e montagem real com rclone + WinFsp.
// Uso: node test/test-drive.js
const fs = require('fs');
const fsp = fs.promises; // na unidade montada use SEMPRE async: o mesmo processo serve os arquivos
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const mac = process.platform === 'darwin';
const linux = process.platform === 'linux';
const pasta = mac || linux;
const { Mounter, freeLetters } = require(mac ? '../src/mount-mac' : linux ? '../src/mount-linux' : '../src/mount');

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
  const mntLixo = path.join(os.tmpdir()); // also clean up leftover mount points on exit
  process.on('exit', () => {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
    try { for (const d of fs.readdirSync(mntLixo)) if (/^(tele2drive-mnt|tdsync|tdpastas|tdparent|tdcancel|tdlogin|tdenvio|tdicones|tdpriv)-/.test(d)) fs.rmSync(path.join(mntLixo, d), { recursive: true, force: true }); } catch {}
  });
  const index = new IndexStore(path.join(base, 'indice.json'));
  const storage = new FakeStorage(path.join(base, 'fake-telegram'));
  const token = 'tok' + Date.now();
  const server = new DriveServer({ index, storage, tmpDir: path.join(base, 'temp'), token, log: console.log });
  const port = await server.listen(0);
  console.log('servidor na porta', port);

  // 1) testes HTTP diretos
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

  // 2) montagem real
  const letter = pasta ? path.join(base, 'volume') : (await freeLetters()).reverse()[0];
  const rcloneName = pasta ? 'rclone' : 'rclone.exe';
  const mounter = new Mounter({ rclonePath: path.join(__dirname, '..', 'vendor', rcloneName), cacheDir: path.join(base, 'cache'), log: (...a) => console.log(...a) });
  const m = await mounter.mount(pasta ? { mountPoint: letter, port, token, label: 'TeleDiscoTeste', cacheSizeGB: 1 } : { letter, port, token, label: 'TeleDiscoTeste', cacheSizeGB: 1 });
  console.log('montado', m);
  try {
    const root = pasta ? letter : `${letter}:\\`;
    const ls = await fsp.readdir(root);
    assert.deepStrictEqual(ls, ['Pasta A']);
    const got = await fsp.readFile(path.join(root, 'Pasta A', 'renomeado.bin'));
    assert.strictEqual(sha(got), sha(data), 'leitura pela unidade difere');
    console.log('OK: leitura pela unidade', letter);

    await fsp.mkdir(path.join(root, 'Nova Pasta', 'Sub'), { recursive: true });
    const big = crypto.randomBytes(12 * 1024 * 1024);
    await fsp.writeFile(path.join(root, 'Nova Pasta', 'Sub', 'grande.dat'), big);
    await fsp.writeFile(path.join(root, 'nota.txt'), 'olá TeleDisco');
    const rwPath = path.join(root, 'rw.txt');
    await fsp.writeFile(rwPath, 'abc');
    const rw = await fsp.open(rwPath, 'r+');
    await rw.write(Buffer.from('XYZ'), 0, 3, 0);
    await rw.close();
    await fsp.rename(path.join(root, 'nota.txt'), path.join(root, 'Nova Pasta', 'nota-movida.txt'));
    // espera o write-back do rclone enviar
    for (let i = 0; i < 60; i++) {
      const n = index.get('/Nova Pasta/Sub/grande.dat');
      const t = index.get('/Nova Pasta/nota-movida.txt');
      const rwNode = index.get('/rw.txt');
      let rwUploaded = '';
      if (rwNode && rwNode.size === 3) {
        const chunks = [];
        for (const p of rwNode.parts) for await (const b of storage.readRange(p, 0, p.size - 1)) chunks.push(b);
        rwUploaded = Buffer.concat(chunks).toString();
      }
      if (n && n.size === big.length && t && t.size > 0 && rwUploaded === 'XYZ' && !index.get('/nota.txt')) break;
      await sleep(500);
    }
    const n = index.get('/Nova Pasta/Sub/grande.dat');
    assert.ok(n && n.size === big.length, 'arquivo grande não chegou ao índice');
    const chunks = [];
    for (const p of n.parts) for await (const b of storage.readRange(p, 0, p.size - 1)) chunks.push(b);
    assert.strictEqual(sha(Buffer.concat(chunks)), sha(big), 'conteúdo enviado difere');
    assert.ok(index.get('/Nova Pasta/nota-movida.txt'), 'renomear entre pastas falhou');
    const rwGot = await fsp.readFile(rwPath);
    assert.strictEqual(rwGot.toString(), 'XYZ', 'leitura e escrita no mesmo arquivo falhou');
    const rwNode = index.get('/rw.txt');
    assert.ok(rwNode && rwNode.size === 3, 'arquivo r+ não chegou ao índice');
    const rwChunks = [];
    for (const p of rwNode.parts) for await (const b of storage.readRange(p, 0, p.size - 1)) rwChunks.push(b);
    assert.strictEqual(Buffer.concat(rwChunks).toString(), 'XYZ', 'conteúdo r+ enviado difere');
    console.log('OK: escrita, pastas, mover e abrir para leitura e escrita');

    await fsp.rm(path.join(root, 'Nova Pasta'), { recursive: true, force: true });
    for (let i = 0; i < 40 && index.get('/Nova Pasta'); i++) await sleep(500);
    assert.ok(!index.get('/Nova Pasta'), 'apagar pasta falhou');
    console.log('OK: apagar pasta; mensagens apagadas:', storage.deleted.length);
    if (!mac) {
      assert.ok(!fs.existsSync(path.join(base, 'temp')), 'envio direto não pode criar pasta temporária');
      console.log('OK: envio direto sem pasta temporária de upload');
    } else {
      console.log('OK: macOS write cache is expected for the Finder mount');
    }
  } finally {
    await mounter.unmount();
    await server.close();
  }
  console.log('\nTODOS OS TESTES PASSARAM');
  process.exit(0);
})().catch((e) => { console.error('FALHOU:', e); process.exit(1); });
