'use strict';
// Downloads that Telegram stops answering must time out, reconnect and retry instead of hanging.
const assert = require('assert');
const { TelegramStorage } = require('../src/telegram');
const { DriveServer } = require('../src/webdav');
const { Engine } = require('../src/engine');

const MB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise(() => {});
const msg = { media: { document: { id: 1, accessHash: 1, fileReference: Buffer.alloc(1), dcId: 4 } } };

// answer(connectionNumber, sender) decides how each fake connection behaves
function setup(answer) {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'a'.repeat(32), session: '' });
  tg.semDadosMs = 200; tg.tetoTrechoMs = 3000;
  tg._message = async () => msg;
  const c = tg.client, conns = [];
  c.getSender = (dc) => {
    if (!c._exportedSenderPromises.get(dc)) {
      const s = { n: conns.length + 1, closed: false, rejected: 0, _sendQueue: { _pendingStates: [] }, _connection: { socket: { client: { bytesRead: 0 } } }, disconnect: async () => { s.closed = true; } };
      s._sendQueue._pendingStates.push({ reject: () => { s.rejected++; } });
      conns.push(s);
      c._exportedSenderPromises.set(dc, Promise.resolve(s));
    }
    return c._exportedSenderPromises.get(dc);
  };
  c.invokeWithSender = (req, s) => answer(s.n, s);
  return { tg, conns };
}
const ok = async () => ({ bytes: Buffer.alloc(MB, 7) });
const read = async (tg, n) => { let t = 0; for await (const b of tg.readRange({ msgId: 1, size: n * MB }, 0, n * MB - 1)) t += b.length; return t; };

(async () => {
  let { tg, conns } = setup((n) => (n === 1 ? never() : ok()));
  assert.strictEqual(await read(tg, 1), MB);
  await sleep(20);
  assert.strictEqual(conns.length, 2);
  assert.ok(conns[0].closed && conns[0].rejected === 1, 'old connection closed, its requests released');
  assert.ok(!conns[1].closed);
  console.log('OK: a stalled download reconnects and finishes');

  let calls = 0;
  ({ tg, conns } = setup((n) => (n === 1 && ++calls > 2 ? never() : ok())));
  assert.strictEqual(await read(tg, 12), 12 * MB);
  assert.strictEqual(conns.length, 2, 'parallel reads replace the connection only once');
  console.log('OK: parallel reads share one reconnect');

  ({ tg, conns } = setup(async (n, s) => { for (let i = 0; i < 8; i++) { await sleep(100); s._connection.socket.client.bytesRead += 1000; } return ok(); }));
  assert.strictEqual(await read(tg, 1), MB);
  assert.strictEqual(conns.length, 1);
  console.log('OK: a slow but moving download is left alone');

  ({ tg, conns } = setup(never));
  const t0 = Date.now();
  await assert.rejects(read(tg, 1), /stopped answering/);
  assert.ok(Date.now() - t0 < 2500);
  console.log('OK: no answer at all ends in an error, not a freeze');

  ({ tg, conns } = setup(ok));
  let looks = 0;
  tg._message = () => (++looks === 1 ? never() : Promise.resolve(msg));
  assert.strictEqual(await read(tg, 1), MB);
  assert.strictEqual(conns.length, 1);
  console.log('OK: a stalled message lookup is retried');

  // ---------- uploads ----------
  const upload = async (answer, final, mb = 3) => {
    const x = setup(() => ok());
    x.tg.upSemRespostaMs = 200; x.tg.upFinalMs = 300; x.tg.upInsistirMs = 500;
    x.tg.client.session.setDC(4, '127.0.0.1', 80);
    x.tg._novoRemetente = async () => {
      const s = { n: x.conns.length + 1, closed: false, _sendQueue: { _pendingStates: [] }, disconnect: async () => { s.closed = true; }, send: () => answer(s.n, s) };
      x.conns.push(s); return s;
    };
    x.tg.client.sendFile = final || (async () => ({ id: 9 }));
    const up = x.tg.novoEnvio({ nome: 'a.bin', tamanho: mb * MB });
    const r = await (async () => { await up.escrever(Buffer.alloc(mb * MB, 1)); return up.concluir('x'); })();
    x.tg._envio.fechar(); await sleep(20);
    return { r, conns: x.conns };
  };
  const up1 = await upload((n) => (n === 1 ? never() : Promise.resolve(true)));
  assert.deepStrictEqual([up1.r.msgId, up1.r.size, up1.conns.length], [9, 3 * MB, 4]); // the stalled piece moves to a free connection
  assert.ok(up1.conns.every((c) => c.closed), 'no upload connection is left open');
  await assert.rejects(upload(never), /stopped answering/);
  await assert.rejects(upload(async () => true, never), /stopped answering/);
  console.log('OK: a stalled upload reconnects, and fails instead of hanging when nothing answers');

  // each fake connection confirms one piece at a time, every 20 ms
  const fila = new Map(), usos = new Map(), inicioUp = Date.now();
  const up2 = await upload((n) => {
    usos.set(n, (usos.get(n) || 0) + 1);
    const p = (fila.get(n) || Promise.resolve()).then(() => sleep(20)).then(() => true);
    fila.set(n, p); return p;
  }, undefined, 40);
  assert.strictEqual(up2.r.size, 40 * MB);
  assert.strictEqual(up2.conns.length, 4);
  assert.ok([...usos.values()].every((v) => v >= 15), 'work is shared evenly: ' + [...usos.values()]);
  assert.ok(Date.now() - inicioUp < 80 * 20 * 0.6, 'faster than one connection could be');
  console.log('OK: uploads share 4 connections, and all are closed afterwards');

  // ---------- downloads from the account's own data center ----------
  const dl = setup(() => never());
  dl.tg.client.session.setDC(4, '127.0.0.1', 80);
  const abertas = [], uso = new Map();
  dl.tg._novoRemetente = async () => { const s = { n: abertas.length + 1, closed: false, disconnect: async () => { s.closed = true; } }; abertas.push(s); return s; };
  dl.tg.client.invokeWithSender = async (req, s) => { uso.set(s.n, (uso.get(s.n) || 0) + 1); if (s.n === 2) return never(); await sleep(10); return ok(); };
  assert.strictEqual(await read(dl.tg, 60), 60 * MB);
  assert.ok(abertas.length >= 4 && abertas.length <= 6, 'several connections: ' + abertas.length);
  assert.ok(abertas[1].closed, 'only the stalled one is replaced');
  assert.ok(!abertas[0].closed);
  dl.tg._baixa.fechar(); await sleep(10);
  assert.ok(abertas.every((s) => s.closed));
  console.log('OK: downloads share 4 connections and survive one of them stalling');

  // ---------- index backup: big ones are compressed, small ones stay readable by older versions ----------
  const { TelegramStorage: TS } = require('../src/telegram');
  for (const n of [3, 20000]) {
    const ix = new TS({ apiId: 1, apiHash: 'a'.repeat(32), session: '' });
    let sent = [];
    ix.novoEnvio = () => ({ escrever: async (b) => { sent.push(Buffer.from(b)); }, concluir: async () => ({ msgId: 1 }) });
    ix.client.invoke = async () => {};
    const json = { rev: 1, nodes: Array.from({ length: n }, (_, i) => ({ path: '/Folder/Some.File.' + i, type: 'file', size: i })) };
    await ix.backupIndex(json);
    const data = Buffer.concat(sent);
    assert.strictEqual(data[0] === 0x1f, n > 100);
    const { INDEX_FILE_NAME } = require('../src/telegram');
    ix.client.getMessages = async () => [{ id: 5, media: { document: { attributes: [{ fileName: INDEX_FILE_NAME }] } } }];
    ix.client.downloadMedia = async () => data;
    assert.deepStrictEqual((await ix.findLatestIndex(null)).data, json);
  }
  console.log('OK: index backup is compressed only when big, and both kinds are read back');

  // ---------- safety disconnect ----------
  const srv = new DriveServer({ index: null, storage: null });
  srv.folgaEspera = 100;
  assert.strictEqual(srv.paradoHa(), 0);
  let end = srv._esperar(); await sleep(60);
  assert.ok(srv.paradoHa() >= 50);
  end(false); end = srv._esperar(); await sleep(30);
  assert.ok(srv.paradoHa() >= 80, 'a failed read and its retry are one stall');
  end(true); assert.strictEqual(srv.paradoHa(), 0, 'data arrived');
  end = srv._esperar(); end(false); await sleep(150);
  assert.strictEqual(srv.paradoHa(), 0, 'nobody waiting any more');
  end = srv._esperar(); await sleep(20);
  assert.ok(srv.paradoHa() < 80, 'an old failure does not count against a new read');
  end(true);

  const eng = { limiteTravada: 1000, log() {}, unmounts: 0, warned: 0, mounter: { letter: 'T' }, _filaRclone: [], server: { paradoHa: () => 2000, active: new Map() }, unmount: async () => { eng.unmounts++; }, onTravada: () => { eng.warned++; } };
  const check = () => Engine.prototype._vigiar.call(eng);
  eng.server.active.set('u', { type: 'enviando', mudou: Date.now() });
  assert.strictEqual(await check(), false, 'moving upload is not cut');
  eng.server.active.get('u').mudou = Date.now() - 5000;
  eng._filaRclone = [{ name: 'x' }];
  assert.strictEqual(await check(), true, 'files waiting in the disk cache continue later, so they do not block it');
  assert.deepStrictEqual([eng.unmounts, eng.warned], [1, 1]);
  eng.server.paradoHa = () => 500;
  assert.strictEqual(await check(), false);
  console.log('OK: safety disconnect triggers only on a real stall and never cuts pending uploads');

  assert.ok(['_connectSender', '_createExportedSender'].every((k) => typeof setup(ok).tg.client[k] === 'function'), 'GramJS internals for upload connections');
  // the internals used to replace a connection must exist in the installed GramJS
  const real = new TelegramStorage({ apiId: 1, apiHash: 'a'.repeat(32), session: '' }).client;
  assert.ok(real._exportedSenderPromises instanceof Map && real._exportedSenderReleaseTimeouts instanceof Map);
  assert.ok(Array.isArray(real._createExportedSender(2)._sendQueue._pendingStates));
  console.log('ALL OK');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
