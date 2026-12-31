'use strict';
// The index uploaded to the channel must travel encrypted with the master key
// (AES-256-GCM), with the vault header (password-openable) in clear inside the
// envelope so a fresh device can ask for the password before decrypting.
// Without the key, findLatestIndex returns { cifrado, vault } and no raw data.
const assert = require('assert');
const crypto = require('crypto');
const { TelegramStorage, INDEX_FILE_NAME, INDEX_FILE_CIFRADO } = require('../src/telegram');

const CHAVE = crypto.randomBytes(32);
const JSON_INDICE = {
  app: 'xerife-teledisco', version: 1, rev: 7, savedAt: 1,
  nodes: [{ path: '/', type: 'dir' }, { path: '/backups/ultimos.tar.zst', type: 'file', size: 123 }],
  meta: { cifre: {}, cifra: { v: 1, id: 'aa', sal: 'c2FsdA==', iv: 'aXY=', chave: 'Y2g=', tag: 'dGc=', at: 1 } },
};

async function main() {
  const tg = Object.create(TelegramStorage.prototype);
  tg.peer = 'main';
  tg.chave = CHAVE;
  tg.log = () => {};
  tg.floodWait = { run: async (_op, fn) => fn() };
  let uploaded = null;
  tg.novoEnvio = ({ nome, tamanho }) => {
    const parts = [];
    return {
      nome, tamanho,
      async escrever(b) { parts.push(Buffer.from(b)); },
      async concluir(caption) { uploaded = { nome, caption, buf: Buffer.concat(parts) }; return { msgId: 42 }; },
    };
  };
  tg.client = { async invoke() {}, async getMessages() { return []; }, async downloadMedia() { return uploaded.buf; } };

  // 1) com chave: o índice vai cifrado, em nome binário, e o cofre continua legível no envelope
  const msgId = await tg.backupIndex(JSON_INDICE);
  assert.strictEqual(msgId, 42);
  assert.strictEqual(uploaded.nome, INDEX_FILE_CIFRADO, 'encrypted index has a generic hex-ish name (no brand, no .tdc)');
  assert.ok(!INDEX_FILE_CIFRADO.includes('teledisco') && !INDEX_FILE_CIFRADO.endsWith('.tdc'));
  const env0 = JSON.parse(uploaded.buf.toString('utf8'));
  assert.ok(env0.pad && env0.pad.length > 1000, 'index envelope carries size-foiling padding');
  assert.strictEqual(uploaded.caption, '', 'encrypted index carries no caption (no rev, no brand)');
  const env = JSON.parse(uploaded.buf.toString('utf8'));
  assert.strictEqual(env.v, 2);
  assert.ok(env.blob && !uploaded.buf.includes('"nodes"'), 'tree is not visible in the upload');
  assert.ok(!uploaded.buf.includes('/backups/ultimos'), 'paths do not leak to Telegram');
  assert.deepStrictEqual(env.vault, JSON_INDICE.meta.cifra, 'vault stays in the envelope header');

  // 2) reler com a mesma chave: dados voltam idênticos
  tg.client.getMessages = async () => [{ id: 42, media: { document: { attributes: [{ fileName: INDEX_FILE_CIFRADO }] } } }];
  const lido = await tg.findLatestIndex(null);
  assert.strictEqual(lido.msgId, 42);
  assert.deepStrictEqual(lido.data, JSON_INDICE, 'same key round-trips the index');

  // 3) without key: returns only the flag + vault (so the UI can ask for the
  // password), never raw data
  tg.chave = null;
  const bloqueado = await tg.findLatestIndex(null);
  assert.strictEqual(bloqueado.cifrado, true);
  assert.strictEqual(bloqueado.data, undefined);
  assert.deepStrictEqual(bloqueado.vault, JSON_INDICE.meta.cifra);

  // 4) wrong key: treated as locked, does not crash
  tg.chave = crypto.randomBytes(32);
  const chaveErrada = await tg.findLatestIndex(null);
  assert.strictEqual(chaveErrada.cifrado, true, 'wrong key falls back to locked state');

  // 5) compatibility: the legacy plaintext index is still readable
  const tgPlano = Object.create(TelegramStorage.prototype);
  tgPlano.peer = 'main';
  tgPlano.log = () => {};
  tgPlano.floodWait = { run: async (_op, fn) => fn() };
  tgPlano.client = {
    async invoke() {},
    async getMessages() { return [{ id: 40, media: { document: { attributes: [{ fileName: INDEX_FILE_NAME }] } } }]; },
    async downloadMedia() { return Buffer.from(JSON.stringify(JSON_INDICE)); },
  };
  const plano = await tgPlano.findLatestIndex(null);
  assert.deepStrictEqual(plano.data, JSON_INDICE, 'legacy plaintext index still parses');

  console.log('OK: encrypted index round-trips, locks without key, stays compatible');
}

main().catch((e) => { console.error(e); process.exit(1); });
