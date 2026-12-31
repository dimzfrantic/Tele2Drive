'use strict';
// Device tag: folder channels created while the vault key is active carry a stable
// ~xxxx creator suffix; the mount never shows it and a tagless title is left alone.
// Offline: fake Telegram, no network.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { IndexStore } = require('../src/index-store');
const { Pastas } = require('../src/pastas');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-devtag-'));

function harness(chave) {
  const criados = [];
  const tg = { chave, criarCanal: async (t) => { criados.push(t); return { type: 'channel', id: '100', hash: 'h' }; },
    meusCanais: async () => [], renomearCanal: async () => {} };
  const index = new IndexStore(path.join(tmp, 'i-' + (chave ? 'k' : 'p') + '.json'));
  const pa = new Pastas({ index, tg, log: () => {} });
  pa._agendar = () => {};
  return { tg, index, pa, criados };
}

(async () => {
  // keyed: creation gets a stable creator tag; under #41 the keyed title is a
  // random token, so the tag rides on the token — machine identity without the name
  const a = harness(Buffer.alloc(32, 1));
  await a.pa._criar('/Fotos');
  const t1 = a.criados[0];
  assert.match(t1, /^[0-9a-f]{12}~[0-9a-f]{4}$/, 'keyed creation carries a hex creator tag');
  await a.pa._criar('/Filmes');
  assert.strictEqual(a.criados[1].split('~')[1], t1.split('~')[1], 'the tag is stable per index');
  assert.strictEqual(a.index.meta.device.tag, t1.split('~')[1]);

  // plain (no key): untouched titles
  const b = harness(null);
  await b.pa._criar('/Fotos');
  assert.strictEqual(b.criados[0], 'Fotos', 'no key, no tag');

  // detect: a tagged channel title lands as the clean folder name
  const c = harness(Buffer.alloc(32, 1));
  c.tg.meusCanais = async () => [{ id: 501, title: 'Trabalho~beef', hash: 'h', mine: true }];
  await c.pa.detectar();
  const e = c.pa.mapa()[require('../src/index-store').keyOf('/Trabalho')];
  assert.ok(e && e.path === '/Trabalho', 'tagged title maps to the clean folder');
  assert.strictEqual(e.title, 'Trabalho~beef', 'the registry keeps the full title for renames');

  // a foreign channel whose name legitimately ends in ~xxxx is only stripped if it
  // matches the tag shape; the folder name just loses 5 characters — documented cost.
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('test-device-tag: OK');
})().catch((e) => { console.error('FALHOU:', e); process.exit(1); });
