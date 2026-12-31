'use strict';
// Locked vault, end to end through the real Engine: the vault is in the index but the master key
// is not available on this machine (the stored key cannot be decrypted, or a new PC where the
// password was not typed yet). No network: only the Telegram client is faked.
//   1. an upload is refused instead of travelling in plaintext;
//   2. a postponed index backup never deletes the last snapshot in the channel, and the changes
//      made meanwhile are uploaded after the password is entered;
//   3. files imported while locked survive the merge that follows the unlock.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Engine } = require('../src/engine');
const { TelegramStorage } = require('../src/telegram');
const cifra = require('../src/cifra');

const SENHA = 'correct horse battery';
const { chave, cofre } = cifra.criarCofre(SENHA);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdcofre-'));
const abertos = [];

const indice = () => ({
  app: 'xerife-teledisco', version: 1, rev: 5, meta: { cifra: cofre },
  nodes: [
    { path: '/', type: 'dir', mtime: 1000, ctime: 1000 },
    { path: '/old.bin', type: 'file', size: 3, parts: [{ msgId: 7, size: 3, cx: 'AAAA' }], mtime: 1000, ctime: 1000 },
  ],
});

/** The main channel: messages survive across the storages (= computers) that use it. */
const novoCanal = () => ({ prox: 100, msgs: [] });

/** Real TelegramStorage index code on top of a fake client and a fake upload. */
function novoTg(canal) {
  const tg = Object.create(TelegramStorage.prototype);
  Object.assign(tg, { peer: { channelId: 1 }, chave: null, previas: null, _msgCache: new Map(), log: () => {}, enviados: [], apagados: [] });
  tg.floodWait = { run: async (_op, fn) => fn() };
  tg.novoEnvio = ({ nome, cifrar }) => {
    const partes = [];
    return {
      async escrever(b) { partes.push(Buffer.from(b)); },
      async concluir(legenda) {
        const buf = Buffer.concat(partes), id = ++canal.prox;
        canal.msgs.push({ id, nome, buf });
        tg.enviados.push({ id, nome, legenda, cifrado: !!cifrar });
        return cifrar ? { msgId: id, size: buf.length, cx: 'AAAA' } : { msgId: id, size: buf.length };
      },
      cancelar() {},
    };
  };
  tg.deleteMessages = async (ids, ref) => {
    for (const id of ids) tg.apagados.push(ref ? `c${ref.id}:${id}` : `tdc:${id}`);
    if (!ref) canal.msgs = canal.msgs.filter((m) => !ids.includes(m.id));
  };
  tg.client = {
    async invoke() { return {}; },
    async getMessages() { return canal.msgs.map((m) => ({ id: m.id, buf: m.buf, media: { document: { attributes: [{ fileName: m.nome }] } } })); },
    async downloadMedia(m) { return m.buf; },
  };
  return tg;
}

/** Another computer, with the key, saves the encrypted index in the channel. */
async function salvarSnapshot(canal) { const tg = novoTg(canal); tg.chave = chave; return tg.backupIndex(indice()); }

/** An engine right after login. indiceLocal=false is a new computer. */
async function novoEngine(canal, config, indiceLocal) {
  const dataDir = fs.mkdtempSync(path.join(tmp, 'pc-'));
  if (indiceLocal) fs.writeFileSync(path.join(dataDir, 'indice.json'), JSON.stringify(indice()));
  const e = new Engine({ dataDir, rclonePath: 'none', config, saveConfig: () => {} });
  e.agendados = 0;
  e._scheduleBackup = () => { e.agendados++; }; // the tests decide when a backup runs
  e.tg = novoTg(canal);
  await e._loadIndex(false);
  e._carregarChave();
  await e._startServer();
  abertos.push(e);
  return e;
}

const put = (e, p, texto) => new Promise((resolve, reject) => {
  const r = http.request({
    host: '127.0.0.1', port: e.server.port, method: 'PUT', path: p,
    headers: { Authorization: `Bearer ${e.token}`, 'Content-Length': Buffer.byteLength(texto) },
  }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  r.on('error', reject);
  r.end(texto);
});

const temSnapshot = (canal, id) => canal.msgs.some((m) => m.id === id);

async function testeControle() {
  const canal = novoCanal();
  const snap = await salvarSnapshot(canal);
  const e = await novoEngine(canal, { cifrar: true, chaveCifra: chave.toString('base64'), lastBackupMsgId: snap }, true);
  assert.strictEqual(await put(e, '/a.txt', 'secret'), 201, 'with the key the upload goes through');
  assert.strictEqual(e.tg.enviados[0].cifrado, true, 'and it is encrypted');
  await e.backupNow();
  assert.ok(e.config.lastBackupMsgId > snap && temSnapshot(canal, e.config.lastBackupMsgId), 'a new snapshot is in the channel');
  assert.ok(!temSnapshot(canal, snap), 'and it replaces the old one');
  console.log('OK: with the key, uploads are encrypted and backups rotate as before');
}

async function testeChaveIlegivel() {
  // Encryption is on, but main.js could not decrypt chaveCifraEnc: the engine gets an empty key.
  const canal = novoCanal();
  const snap = await salvarSnapshot(canal);
  const e = await novoEngine(canal, { cifrar: true, chaveCifra: '', lastBackupMsgId: snap }, true);

  assert.strictEqual(await put(e, '/tax-return.txt', 'secret'), 403, 'a locked vault must refuse the upload');
  assert.deepStrictEqual(e.tg.enviados, [], 'nothing may reach Telegram');
  assert.strictEqual(e.index.get('/tax-return.txt'), null, 'and the file is not in the index');
  console.log('OK: key missing -> the upload is refused, not sent in plaintext');

  e.index.mkdir('/made-while-locked');
  await e.backupNow();
  assert.deepStrictEqual(e.tg.apagados, [], 'a postponed backup must not delete anything');
  assert.ok(temSnapshot(canal, snap), 'the only snapshot stays in the channel');
  assert.strictEqual(e.config.lastBackupMsgId, snap, 'and the app still points at it');
  console.log('OK: key missing -> the postponed backup keeps the last snapshot');

  e.agendados = 0;
  e.desbloquearCifra(SENHA);
  await e._serial(async () => {});
  await new Promise((r) => setImmediate(r));
  assert.ok(e.agendados > 0, 'unlocking schedules the postponed backup');
  await e.backupNow();
  const lido = await e.tg.findLatestIndex(null);
  assert.ok(lido.data.nodes.some((n) => n.path === '/made-while-locked'), 'changes made while locked reach the channel');
  assert.strictEqual(await put(e, '/tax-return.txt', 'secret'), 201, 'uploads work again');
  assert.strictEqual(e.tg.enviados.at(-1).cifrado, true, 'and they are encrypted');
  console.log('OK: after the password, the backup is sent and uploads are encrypted');
}

async function testePcNovo() {
  // New computer: a photo sent from the phone is imported and a backup tick runs before the password.
  const canal = novoCanal();
  await salvarSnapshot(canal);
  const e = await novoEngine(canal, {}, false);
  const ref = { type: 'channel', id: '555', hash: '1' };
  e.index.mkdirp('/a1b2c3', true);
  e.pastas.mapa()['/a1b2c3'] = { path: '/a1b2c3', title: 'a1b2c3', ref, lastId: 0, at: Date.now() };
  e.tg.varrerCanal = async function* () {
    yield { msg: { id: 42, message: '', date: Math.floor(Date.now() / 1000) }, info: { name: 'phone.jpg', size: 9 } };
  };
  await e.pastas.importar();
  assert.ok(e.index.get('/a1b2c3/phone.jpg'), 'the phone upload was imported');

  await e.backupNow();
  e.desbloquearCifra(SENHA);
  await e._serial(async () => {});
  await new Promise((r) => setTimeout(r, 50)); // orphan deletion runs in the background after the merge
  assert.ok(e.index.get('/old.bin'), 'the index of the other computer was restored');
  assert.ok(e.index.get('/a1b2c3/phone.jpg'), 'the phone upload is still in the drive');
  assert.deepStrictEqual(e.tg.apagados, [], 'and its message was not deleted from Telegram');
  console.log('OK: new computer -> files imported before the password survive the unlock');
}

(async () => {
  const falhas = [];
  for (const t of [testeControle, testeChaveIlegivel, testePcNovo]) {
    try { await t(); } catch (e) { falhas.push(t.name); console.error(`FAILED ${t.name}:`, e.message); }
  }
  for (const e of abertos) { clearTimeout(e.index._saveTimer); await e.server.close(); }
  fs.rmSync(tmp, { recursive: true, force: true });
  if (falhas.length) process.exit(1);
  console.log('cofre-bloqueado: OK');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
