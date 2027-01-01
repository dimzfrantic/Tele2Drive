'use strict';
// Encryption by default, with the real engine + WebDAV server and a fake Telegram:
// nothing goes up in plaintext unless the person opted out, what is stored is unreadable,
// and what is downloaded comes back identical.
// With --mount it also copies files through a real rclone/FUSE mount (Linux and macOS).
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Api } = require('telegram');
const { Engine } = require('../src/engine');

const MB = 1024 * 1024;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdpadrao-'));
const engines = [];

/** One "account" (messages in the channel) that several computers can share. */
function conta() { return { msgs: new Map(), n: 1, remoto: null }; }

async function computador(nome, acc, config = {}) {
  const dataDir = path.join(tmp, nome);
  fs.mkdirSync(dataDir, { recursive: true });
  const e = new Engine({ dataDir, rclonePath: path.join(__dirname, '..', 'vendor', 'rclone'), config: { apiId: '12345', apiHash: 'a'.repeat(32), ...config } });
  engines.push(e);
  e._newClient('');
  const tg = e.tg, partes = new Map();
  tg.peer = {};
  tg.client.getSender = async () => ({ send: async (r) => { const k = r.fileId.toString(); if (!partes.has(k)) partes.set(k, new Map()); partes.get(k).set(r.filePart, Buffer.from(r.bytes)); return true; } });
  tg.client.sendFile = async (_p, o) => {
    assert.ok(o.file instanceof Api.InputFile || o.file instanceof Api.InputFileBig);
    const ps = partes.get(o.file.id.toString()), id = acc.n++;
    acc.msgs.set(id, { nome: o.attributes[0].fileName, legenda: o.caption, dados: Buffer.concat([...Array(o.file.parts).keys()].map((i) => ps.get(i))) });
    return { id };
  };
  tg._getChunk = async (part, offset) => acc.msgs.get(part.msgId).dados.subarray(offset, offset + MB);
  tg.preaquecer = () => {};
  tg.deleteMessages = async () => {};
  tg.backupIndex = async () => 1;
  tg.findLatestIndex = async () => { if (acc.semRede) throw new Error('offline'); return acc.remoto; };
  await e._startServer();
  e.http = (method, p, body) => fetch(`http://127.0.0.1:${e.server.port}${p}`, { method, body, headers: { Authorization: `Bearer ${e.token}` } });
  e.baixar = async (p) => Buffer.from(await (await e.http('GET', p)).arrayBuffer());
  return e;
}

(async () => {
  const segredo = Buffer.concat([Buffer.from('TOP-SECRET-MARKER '), crypto.randomBytes(3 * MB + 7)]);
  const acc = conta();
  const a = await computador('a', acc);
  const avisos = []; a.onEnvioRecusado = (m) => avisos.push(m);

  // 1) no password yet: uploads and new folders (= channel titles) wait, nothing reaches Telegram
  assert.strictEqual(a.state().cifra.bloqueio, 'escolher');
  assert.strictEqual((await a.http('PUT', '/x.pdf', segredo)).status, 403);
  assert.strictEqual((await a.http('MKCOL', '/Private')).status, 403);
  assert.ok(acc.msgs.size === 0 && !a.index.get('/x.pdf') && !a.index.get('/Private'));
  assert.deepStrictEqual(avisos, ['escolher', 'escolher'], 'the app is told, so it can notify');
  console.log('OK: no password yet -> nothing is uploaded');

  // 2) the channel cannot be checked: a second key must not be created
  acc.semRede = true;
  await assert.rejects(() => a.ligarCifra('senha-secreta'), /existing encryption key/);
  assert.ok(!a.index.meta.cifra && !a.tg.chave);
  acc.semRede = false;
  console.log('OK: no new key while the channel cannot be checked');

  // 3) password created: encrypted on the way up, decrypted on the way down
  await a.ligarCifra('senha-secreta');
  assert.strictEqual(a.state().cifra.bloqueio, null);
  assert.strictEqual((await a.http('PUT', '/x.pdf', segredo)).status, 201);
  const m = [...acc.msgs.values()].at(-1);
  assert.ok(!m.dados.includes('TOP-SECRET-MARKER') && m.nome !== 'x.pdf' && m.legenda === '🔒', 'Telegram sees neither content, name nor path');
  assert.ok((await a.baixar('/x.pdf')).equals(segredo), 'download is decrypted');
  console.log('OK: encrypted before upload, decrypted on download');

  // 4) same computer, key unreadable after a restart (e.g. keyring still locked): no plaintext fallback
  const n4 = acc.msgs.size;
  a.config.chaveCifra = ''; a._carregarChave();
  assert.strictEqual(a.state().cifra.bloqueio, 'trancado');
  assert.ok(a.state().cifra.precisaSenha);
  assert.strictEqual((await a.http('PUT', '/y.pdf', segredo)).status, 403);
  assert.strictEqual((await a.http('GET', '/x.pdf')).status, 403);
  assert.strictEqual(acc.msgs.size, n4);
  assert.throws(() => a.desbloquearCifra('wrong-password'), /Wrong encryption password/);
  a.desbloquearCifra('senha-secreta');
  assert.ok((await a.baixar('/x.pdf')).equals(segredo));
  console.log('OK: unreadable key -> uploads refused until the password is entered');

  // 5) second computer: only the vault is known; after unlocking, its uploads are encrypted too
  acc.remoto = { msgId: 9, cifrado: true, vault: a.index.meta.cifra };
  const b = await computador('b', acc);
  await b.buscarMudancas();
  assert.strictEqual(b.state().cifra.bloqueio, 'trancado');
  acc.remoto = { msgId: 9, data: a.index.toJSON() };
  b.desbloquearCifra('senha-secreta');
  await b.buscarMudancas();
  assert.ok((await b.baixar('/x.pdf')).equals(segredo), 'the other computer opens the file');
  assert.strictEqual((await b.http('PUT', '/from-b.txt', segredo)).status, 201);
  assert.ok(![...acc.msgs.values()].at(-1).dados.includes('TOP-SECRET-MARKER'));
  console.log('OK: second computer unlocks, reads and uploads encrypted');

  // 6) a local key that is not the channel's: ask for the password instead of uploading
  b._cofreBloqueado = true;
  assert.ok(b.state().cifra.precisaSenha && b.state().cifra.bloqueio === 'trancado');

  // 7) explicit opt-out is respected, and survives
  const c = await computador('c', conta());
  c.desligarCifra();
  assert.strictEqual(c.state().cifra.bloqueio, null);
  assert.strictEqual((await c.http('PUT', '/open.txt', Buffer.from('plain'))).status, 201);
  assert.ok((await c.baixar('/open.txt')).equals(Buffer.from('plain')));
  assert.strictEqual(c.config.cifrar, false);
  console.log('OK: explicit opt-out uploads without encryption');

  if (process.argv.includes('--mount')) {
    // never sync fs calls on the mount: this process serves it
    const fsp = fs.promises, acc2 = conta(), d = await computador('d', acc2), dir = path.join(tmp, 'Tele2Drive');
    await d.mount(dir);
    await assert.rejects(() => fsp.writeFile(path.join(dir, 'early.bin'), segredo), 'copying before the password exists fails visibly');
    assert.strictEqual(acc2.msgs.size, 0);
    await d.ligarCifra('senha-secreta');
    await fsp.writeFile(path.join(dir, 'foto.bin'), segredo);
    for (let i = 0; i < 40 && !d.index.get('/foto.bin'); i++) await new Promise((r) => setTimeout(r, 250));
    assert.ok(!acc2.msgs.values().next().value.dados.includes('TOP-SECRET-MARKER'));
    assert.ok((await fsp.readFile(path.join(dir, 'foto.bin'))).equals(segredo));
    await d.unmount();
    console.log('OK: same through a real mount');
  }
  console.log('test-cifra-padrao: ALL OK');
})().then(() => 0, (e) => { console.error('FALHOU:', e.stack || e); return 1; }).then(async (code) => {
  for (const e of engines) { clearTimeout(e._backupTimer); e._backupTimer = null; await e.mounter.unmount().catch(() => {}); if (e.server) await e.server.close(); }
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(code);
});
