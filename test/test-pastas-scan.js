'use strict';

const assert = require('node:assert/strict');
const { Pastas } = require('../src/pastas');
const { keyOf } = require('../src/index-store');

function file(path, parts) { return { path, type: 'file', parts }; }
function dir(path) { return { path, type: 'dir' }; }

async function main() {
  const refs = {
    '2022': { type: 'channel', id: '22', hash: '2200' },
    '2023': { type: 'channel', id: '23', hash: '2300' },
  };
  const items = [
    dir('/2022'), dir('/2023'), dir('/2022/nested'),
    file('/2022/nested/in-folder.jpg', [{ msgId: 1, chat: { type: 'channel', id: '22' } }]),
    file('/2022/nested/outside.jpg', [{ msgId: 2 }]),
    file('/2023/in-folder.jpg', [{ msgId: 3, chat: { type: 'channel', id: '23' } }]),
    file('/2023/outside.jpg', [{ msgId: 4 }]),
  ];
  const nodes = new Map(items.map((node) => [keyOf(node.path), node]));
  let valuesCalls = 0;
  const originalValues = nodes.values.bind(nodes);
  nodes.values = () => { valuesCalls++; return originalValues(); };
  const index = {
    nodes,
    meta: { pastas: {} },
    get(path) { return nodes.get(keyOf(path)) || null; },
  };
  index.meta.pastas[keyOf('/2022')] = { path: '/2022', ref: refs['2022'], off: false };
  index.meta.pastas[keyOf('/2023')] = { path: '/2023', ref: refs['2023'], off: false };
  const pastas = new Pastas({ index, log() {} });
  const candidates = Object.values(index.meta.pastas);
  const outside = pastas._pastasComPartesFora(candidates);
  assert.deepEqual(outside.map((entry) => entry.path).sort(), ['/2022', '/2023']);
  assert.equal(valuesCalls, 1, 'the file index is iterated exactly once for all folders');
  console.log('PASS: pending folder discovery scans the index once and includes nested files');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
