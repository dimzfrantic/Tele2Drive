'use strict';
// Orphan sweep: live chunks of the main channel (parts are stored WITHOUT chat, key 'tdc') and of folder
// channels survive the sweep; dead ones older than 3 days are deleted; fresh and protected
// dedup/snapshot — all survive. Plus the guard: empty/locked index — nothing is touched.
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { IndexStore } = require('../src/index-store');
const { Pastas } = require('../src/pastas');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-sweep-'));
const D = 86400;
const agora = Math.floor(Date.now() / 1000);

// id: 11 live main, 12 dead main, 13 freshly dead, 40 snapshot,
// channel 900: 21 live, 22 dead, 23 fresh, 31 live via dedup
class FakeTG {
  constructor() {
    this.apagadas = [];
    this.msgs = new Map([
      ['tdc', new Map([[11, { id: 11, date: agora - 10 * D }], [12, { id: 12, date: agora - 10 * D }], [13, { id: 13, date: agora - 1 * D }], [40, { id: 40, date: agora - 5 * D }]])],
      ['channel900', new Map([[21, { id: 21, date: agora - 10 * D }], [22, { id: 22, date: agora - 10 * D }], [23, { id: 23, date: agora - D }], [31, { id: 31, date: agora - 10 * D }]])],
    ]);
  }
  async *varrerMidia(ref) { const box = this.msgs.get(ref && String(ref.id) !== 'MAIN' ? `channel${ref.id}` : 'tdc'); for (const m of [...box.values()].reverse()) yield { msg: m, info: { name: 'x', size: 1, mime: '' } }; }
  async deleteMessages(ids, ref) { const k = ref && String(ref.id) !== 'MAIN' ? `channel${ref.id}` : 'tdc'; const box = this.msgs.get(k); ids.forEach((i) => { box.delete(i); this.apagadas.push(k + ':' + i); }); }
}

function mkEngine(tg, bloqueado) {
  const index = new IndexStore(path.join(tmp, 'ind-' + Math.random().toString(36).slice(2) + '.json'));

  index.mkdirp("/pasta", true);
  index.putFile('/do-muro.txt', { size: 1, parts: [{ msgId: 11, size: 1 }], mtime: Date.now() });
  index.putFile('/pasta/viv.txt', { size: 1, parts: [{ msgId: 21, size: 1, chat: { type: 'channel', id: '900', hash: 'h' } }], mtime: Date.now() });
  index.meta.dedup = { aa: { msgId: 31, size: 1, chat: { type: 'channel', id: '900', hash: 'h' } } };
  index.meta.pastas = { '/pasta': { title: 'pasta', ref: { type: 'channel', id: '900', hash: 'h' }, path: '/pasta' } };
  const e = {
    index, tg, log: () => {}, config: { channel: { id: 'MAIN', hash: 'hmain' }, lastBackupMsgId: 40 },
    _indexBloqueado: () => !!bloqueado,
  };
  return { e, index };
}

(async () => {
  // 1) main channel: parts live without chat, main key = 'tdc' (ref is still channel-shaped)
  const tg = new FakeTG();
  const { e, index } = mkEngine(tg, false);
  const pa = new Pastas(e);
  pa.log = () => {};
  // the sweep's main ref is built from cfg.channel{MAIN}; the fake varrerMidia expects 'tdc' — adjust cfg
  e.config.channel = null;
  e.config.channel = { id: 'MAIN', hash: 'hmain' };
  const n = await pa.svipOrfaos({ idadeDias: 3 });
  assert.ok(tg.apagadas.includes('tdc:12'), 'мёртвый старый главный огрызок удалён');
  assert.ok(!tg.apagadas.includes('tdc:11'), 'ЖИВОЙ главный кусок не удалён (ключ tdc)');
  assert.ok(!tg.apagadas.includes('tdc:40'), 'снимок индекса не удалён');
  assert.ok(!tg.apagadas.includes('tdc:13'), 'моложе порога — не трогаем');
  assert.ok(tg.apagadas.includes('channel900:22'), 'папочный огрызок удалён');
  assert.ok(!tg.apagadas.includes('channel900:21'), 'папочный живой не удалён');
  assert.ok(!tg.apagadas.includes('channel900:31'), 'живущий через dedup не удалён');
  assert.strictEqual(n, 2, 'ровно два огрызка');
  console.log('OK: свип бережёт живые куски главного канала');

  // 2) locked-index guard — zero deletions
  const tg2 = new FakeTG();
  const { e: e2 } = mkEngine(tg2, true);
  const pa2 = new Pastas(e2); pa2.log = () => {};
  assert.strictEqual(await pa2.svipOrfaos(), 0);
  assert.deepStrictEqual(tg2.apagadas, []);
  console.log('OK: запертый индекс — свип молчит');

  // 3) empty index (root only) — the sweep must not mow the archive
  const tg3 = new FakeTG();
  const empty = new IndexStore(path.join(tmp, 'ind-empty.json'));

  const pa3 = new Pastas({ index: empty, tg: tg3, log: () => {}, config: { channel: { id: 'MAIN', hash: 'hmain' }, lastBackupMsgId: 40 }, _indexBloqueado: () => false });
  pa3.log = () => {};
  assert.strictEqual(await pa3.svipOrfaos(), 0);
  assert.deepStrictEqual(tg3.apagadas, []);
  console.log('OK: пустой индекс — свип не сносит архив');
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL OK');
})().catch((e) => { console.error(e); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(1); });
