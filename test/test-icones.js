'use strict';
// Thumbnails: lazy reads, PE icon region (when a Windows binary is available), Mac preloader.
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { TelegramStorage, regiaoIconesPE } = require('../src/telegram');
const { Miniaturas } = require('../src/miniaturas');

const MB = 1024 * 1024;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdicones-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'a'.repeat(32), session: '' });
  let pedidos = [], simult = 0, maxSimult = 0;
  tg._getChunk = async (part, o) => { pedidos.push(o); simult++; maxSimult = Math.max(maxSimult, simult); await sleep(30); simult--; return Buffer.alloc(MB, 1); };
  const part = { msgId: 1, size: 64 * MB };
  for await (const b of tg.readRange(part, 0, 16 * MB - 1)) { assert.ok(b.length); break; }
  await sleep(100);
  assert.ok(pedidos.length <= 2, `miniatura baixou ${pedidos.length} pedaços (esperado <= 2)`);
  pedidos = []; maxSimult = 0;
  let total = 0;
  for await (const b of tg.readRange(part, 0, 16 * MB - 1)) total += b.length;
  assert.strictEqual(total, 16 * MB);
  assert.strictEqual(maxSimult, 4, 'leitura contínua (cópia) acelera para 4 em paralelo');
  console.log('OK: ler o começo baixa 1-2 pedaços; cópia continua em 4 paralelos');

  assert.strictEqual(regiaoIconesPE(Buffer.from('não é exe')), null);
  console.log('OK: PE icon region rejects non-exe data');

  const pasta = path.join(tmp, 'unidade');
  fs.mkdirSync(pasta);
  // Minimal JPEG header so the extension filter accepts the file.
  fs.writeFileSync(path.join(pasta, 'foto.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0, 1, 2, 3, 4, 5]));
  fs.writeFileSync(path.join(pasta, 'nota.txt'), 'x');
  const nodes = new Map();
  for (const a of ['foto.jpg', 'nota.txt']) nodes.set(a, { type: 'file', path: `/${a}`, size: 10, mtime: 1 });
  const m = new Miniaturas({ dir: tmp, index: { nodes }, raiz: () => pasta });
  m.iniciar(0);
  for (let i = 0; i < 100 && (m.info().feitos < 1); i++) await sleep(100);
  const inf = m.info();
  m.parar();
  assert.strictEqual(inf.total, 1, 'só arquivos com ícone/miniatura entram');
  assert.strictEqual(inf.feitos, 1, 'leu o começo da foto');
  const m2 = new Miniaturas({ dir: tmp, index: { nodes }, raiz: () => pasta });
  assert.strictEqual(m2._candidatos().length, 0, 'não refaz depois de reiniciar');
  console.log(`OK: pré-carregador leu ${inf.feitos} arquivo(s)`);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('TUDO OK');
  process.exit(0);
})().catch((e) => { console.error('FALHOU:', e); process.exit(1); });
