'use strict';

const assert = require('node:assert/strict');
const { Pastas } = require('../src/pastas');
const { keyOf } = require('../src/index-store');

async function main() {
  const top = '/2022';
  const filePath = '/2022/photo.jpg';
  const topKey = keyOf(top);
  const fileKey = keyOf(filePath);
  const folderRef = { type: 'channel', id: '22', hash: '2200' };
  const fileNode = { path: filePath, type: 'file', size: 4, parts: [{ msgId: 11, size: 4 }] };
  const index = {
    nodes: new Map([[topKey, { path: top, type: 'dir' }], [fileKey, fileNode]]),
    children: new Map([[topKey, new Set([fileKey])]]),
    meta: { pastas: {} },
    changedCount: 0,
    savedCount: 0,
    get(p) { return this.nodes.get(keyOf(p)) || null; },
    changed() { this.changedCount++; },
    saveNow() { this.savedCount++; },
  };
  index.meta.pastas[topKey] = { path: top, title: '2022', ref: folderRef, lastId: 0 };
  let forwardCalls = 0;
  const deleted = [];
  const engine = {
    index,
    tg: {
      async encaminhar(_from, ids, to) {
        assert.equal(to.id, folderRef.id);
        assert.deepEqual(ids, [11]);
        forwardCalls++;
        if (forwardCalls === 1) throw new Error('temporary Telegram failure');
        return [99];
      },
    },
    async apagarOrfas(parts) { deleted.push(...parts); },
    log() {},
  };
  const pastas = new Pastas(engine);
  let retryScheduled = 0;
  pastas._agendar = () => { retryScheduled++; };
  await pastas.processarPendentes();
  assert.equal(fileNode.parts[0].msgId, 11);
  assert.equal(fileNode.parts[0].chat, undefined);
  assert.ok(pastas.pendentes.has(top));
  assert.equal(retryScheduled, 1);
  const afterRestart = new Pastas(engine);
  afterRestart._agendar = () => {};
  await afterRestart.processarPendentes();
  assert.equal(forwardCalls, 2);
  assert.equal(fileNode.parts[0].msgId, 99);
  assert.equal(fileNode.parts[0].chat.id, folderRef.id);
  assert.equal(fileNode.parts[0].dono, true);
  assert.equal(index.savedCount, 1);
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0].msgId, 11);
  assert.equal(afterRestart.pendentes.size, 0);
  console.log('PASS: failed folder-channel relocation is retried and survives app restart');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
