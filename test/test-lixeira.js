'use strict';
// Recycle bin, and bringing back a folder with encrypted and split files.
const assert = require('assert');
const os = require('os');
const path = require('path');
const { IndexStore } = require('../src/index-store');
const { Pastas } = require('../src/pastas');
const { Lixeira } = require('../src/lixeira');
const { DriveServer } = require('../src/webdav');
const { mesclarIndices } = require('../src/sync');

const ch = { type: 'channel', id: '7', hash: '1' };
const res = () => ({ writeHead() {}, end() {} });

(async () => {
  const index = new IndexStore(path.join(os.tmpdir(), 'unused.json'));
  index.saveNow = () => {};
  const apagadas = [];
  const vivas = new Set([1, 2, 3, 4, 5, 6]);
  const tg = {
    mensagensExistem: async (r, ids) => ids.map((i) => vivas.has(i)),
    deleteMessages: async (ids) => { apagadas.push(...ids); ids.forEach((i) => vivas.delete(i)); },
    async *varrerCanal() {
      yield { msg: { id: 4, date: 1, message: '🔒 Tele2Drive (encrypted file)' }, info: { name: 'ab.tdc', size: 5 } };
      yield { msg: { id: 5, date: 1, message: '📁 /Films/big.mkv (part 1/2)' }, info: { name: 'big.mkv.parte001', size: 9 } };
      yield { msg: { id: 6, date: 1, message: '📁 /Films/big.mkv (part 2/2)' }, info: { name: 'big.mkv.parte002', size: 9 } };
    },
  };
  const e = { index, tg, log() {}, apagarOrfas: (p) => srv._deleteOrphans(p) };
  e.pastas = new Pastas(e); e.pastas._agendar = () => {};
  e.lixeira = new Lixeira(e);
  const srv = new DriveServer({ index, storage: tg, ganchos: { aoApagar: (p) => e.lixeira.guardar(p), antesDeApagar: (p) => e.pastas.antesDeApagar(p) } });
  const del = (p) => srv._delete({}, res(), p);

  index.putFile('/a.txt', { size: 1, parts: [{ msgId: 1, size: 1 }] });
  index.putFile('/~$doc.docx', { size: 1, parts: [{ msgId: 2, size: 1 }] });
  await del('/a.txt'); await del('/~$doc.docx');
  assert.deepStrictEqual(apagadas, [2], 'only the temporary file is deleted from Telegram');
  assert.ok(!index.get('/a.txt'));
  const [it] = e.lixeira.lista();
  assert.strictEqual(it.path, '/a.txt');
  index.putFile('/a.txt', { size: 1, parts: [{ msgId: 3, size: 1 }] });
  assert.strictEqual(await e.lixeira.restaurar(it.id), '/a (2).txt', 'does not overwrite the new file');
  assert.strictEqual(index.get('/a (2).txt').parts[0].msgId, 1);
  assert.strictEqual(e.lixeira.lista().length, 0);
  console.log('OK: deleted file goes to the recycle bin and comes back');

  await del('/a.txt');
  assert.strictEqual(await e.lixeira.esvaziar(true), 0, 'recent files are kept');
  index.meta.lixeira[0].at -= 31 * 24 * 3600 * 1000;
  assert.strictEqual(await e.lixeira.esvaziar(true), 1);
  assert.deepStrictEqual(apagadas, [2, 3]);
  await del('/a (2).txt'); vivas.delete(1);
  await assert.rejects(e.lixeira.restaurar(e.lixeira.lista()[0].id), /already deleted/);
  console.log('OK: emptied after 30 days; a file gone from Telegram is reported');

  // deleting just one: the others stay, and a message still used by a copy is not deleted
  for (const [n, id] of [['x', 11], ['y', 12], ['z', 13]]) { vivas.add(id); index.putFile(`/${n}.txt`, { size: 1, parts: [{ msgId: id, size: 1 }] }); }
  index.putFile('/copy of z.txt', { size: 1, parts: [{ msgId: 13, size: 1 }] });
  for (const n of ['x', 'y', 'z']) await del(`/${n}.txt`);
  const idDe = (p) => e.lixeira.lista().find((y) => y.path === p).id;
  const idX = idDe('/x.txt');
  await e.lixeira.apagar(idX);
  await e.lixeira.apagar(idDe('/z.txt'));
  assert.ok(!vivas.has(11) && vivas.has(12) && vivas.has(13));
  assert.deepStrictEqual(e.lixeira.lista().map((y) => y.path), ['/y.txt']);
  await assert.rejects(e.lixeira.apagar(idX), /no longer/);
  index.meta.lixeira = []; index.remove('/copy of z.txt');
  console.log('OK: a single file can be deleted from the recycle bin');

  const J = (nodes, lixeira) => ({ rev: 1, nodes, meta: { lixeira } });
  const x = (id) => ({ id, path: '/' + id, parts: [], at: 1 });
  const m = mesclarIndices(J([], [x('p'), x('q')]), J([], [x('p'), x('new')]), J([], [x('p'), x('q')])).json.meta.lixeira.map((y) => y.id);
  assert.deepStrictEqual(m.sort(), ['new', 'p'], 'what one computer took out stays out');
  console.log('OK: recycle bins of two computers are merged');

  index.mkdirp('/Films', true);
  e.pastas.mapa()['/films'] = { path: '/Films', title: 'Films', ref: ch, lastId: 9, at: 1 };
  const enc = [{ msgId: 4, size: 5, cx: 'IV', chat: ch, dono: true }];
  const big = [{ msgId: 5, size: 9, chat: ch, dono: true }, { msgId: 6, size: 9, chat: ch, dono: true }];
  index.putFile('/Films/secret.mkv', { size: 5, parts: enc });
  index.putFile('/Films/big.mkv', { size: 18, parts: big });
  await del('/Films');
  assert.ok(!index.get('/Films') && vivas.has(4) && vivas.has(5));
  assert.strictEqual(e.lixeira.lista().filter((y) => y.path.startsWith('/Films')).length, 0);
  e.pastas.reativar('/films');
  await e.pastas.importar();
  assert.deepStrictEqual(index.list('/Films').map((n) => n.path).sort(), ['/Films/big.mkv', '/Films/secret.mkv'], 'no loose pieces');
  assert.deepStrictEqual(index.get('/Films/secret.mkv').parts, enc, 'encryption data is back');
  assert.deepStrictEqual(index.get('/Films/big.mkv').parts, big, 'both pieces are back');
  assert.strictEqual(e.pastas.lista()[0].arquivos, 2);
  console.log('OK: folder comes back with encrypted and split files intact');

  // moving files into a folder forwards them: the new ids must be read from what GramJS really returns
  const { TelegramStorage } = require('../src/telegram');
  const { forwardMessages } = require('telegram/client/messages');
  const { Api } = require('telegram');
  const real = new TelegramStorage({ apiId: 1, apiHash: 'a'.repeat(32), session: '' });
  real.peer = new Api.InputPeerSelf();
  const c = { getInputEntity: async (x) => x, getPeerId: async () => '1', invoke: async () => ({}), _getResponseMessage: () => [{ id: 21 }, { id: 22 }] };
  real.client.forwardMessages = (to, o) => forwardMessages(c, to, o);
  assert.deepStrictEqual(await real.encaminhar(null, [1, 2], ch), [21, 22]);
  console.log('OK: moved files get their new message ids (no duplicates later)');
  console.log('ALL OK');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
