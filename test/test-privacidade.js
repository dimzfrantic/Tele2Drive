'use strict';
// Privacy by default: no real name and no open content ever reaches Telegram,
// and while the vault is locked PUT itself is closed (fail-closed) -- an open
// upload path only exists for accounts where encryption was never turned on.
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');

let tmp, srv;
class FakeTG {
  constructor() { this.msgs = new Map(); this.n = 1; }
  novoEnvio({ nome }) {
    const ch = [];
    return {
      escrever: async (b) => { ch.push(Buffer.from(b)); },
      concluir: async (caption) => { const d = Buffer.concat(ch); const id = this.n++; this.msgs.set(id, { nome, legenda: caption || '', dados: d }); return { msgId: id, size: d.length }; },
      cancelar() {},
    };
  }
  async deleteMessages() {}
  async encaminhar() { return []; }
  async mensagensExistem() { return []; }
}

const req = (port, method, p, body) => new Promise((resolve, reject) => {
  const r = http.request({
    host: '127.0.0.1', port, method,
    path: p.split('/').map(encodeURIComponent).join('/'),
    headers: { Authorization: 'Bearer t', 'Content-Length': body ? body.length : 0 },
  }, (res) => {
    const ch = []; res.on('data', (c) => ch.push(c));
    res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(ch).toString() }));
  });
  r.on('error', reject);
  if (body) r.write(body);
  r.end();
});

(async () => {
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdpriv-'));
    const estado = { chave: null, temCofre: false };
    const index = new IndexStore(path.join(tmp, 'i.json'));
    const tg = new FakeTG();
    srv = new DriveServer({
      index, storage: tg, tmpDir: path.join(tmp, 't'), token: 't', log: () => {},
      ganchos: {
        chaveCifra: () => estado.chave,
        podeAbrirCifrado: () => !!estado.chave,
        cofreBloqueado: () => estado.temCofre && !estado.chave,
      },
    });
    const port = await srv.listen(0);
    assert.strictEqual((await req(port, 'MKCOL', '/Pasta')).status, 201);

    // 1) a vault exists but the key does not -> PUT is closed, NOT A SINGLE message sent
    estado.temCofre = true;
    index.meta.cifra = { id: 'fake', sal: 'AA==', iv: 'AA==', tag: 'AA==', ct: 'AA==' };
    const nAntes = tg.n;
    const r1 = await req(port, 'PUT', '/Pasta/x.txt', Buffer.from('conteudo'));
    assert.strictEqual(r1.status, 403, 'PUT with a locked vault must be 403');
    assert.strictEqual(tg.n, nAntes, 'a refused PUT sends no message to Telegram');

    // 2) key present -> name is hex16.random-extension, caption is exactly the lock marker
    estado.chave = crypto.randomBytes(32);
    const r2 = await req(port, 'PUT', '/Pasta/секреты.png', Buffer.from('conteudo'));
    assert.strictEqual(r2.status, 201, 'PUT with the key passes');
    const m = [...tg.msgs.values()].at(-1);
    assert.ok(/^[0-9a-f]{16}\.[a-z0-9]{2,4}$/.test(m.nome), `the name in Telegram must not give the file away: ${m.nome}`);
    assert.strictEqual(m.legenda, '🔒', `the caption must not carry the path, got: ${JSON.stringify(m.legenda)}`);
    assert.ok(!m.nome.includes('png') || m.nome !== 'секреты.png', 'the extension may match by chance, but the name is not the original');

    // 3) encryption was never turned on (no vault) -> the plaintext branch is legal
    estado.temCofre = false; estado.chave = null; delete index.meta.cifra;
    const r3 = await req(port, 'PUT', '/Pasta/open.txt', Buffer.from('plain'));
    assert.strictEqual(r3.status, 201, 'without a vault the plaintext PUT works');
    const m3 = [...tg.msgs.values()].at(-1);
    assert.ok(m3.nome === 'open.txt' || m3.legenda.startsWith('📁'), 'the plaintext branch stays recognizable: name or caption with the path');

    console.log('privacidade: OK');
  } finally {
    if (srv) await srv.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => { console.error('privacidade FALHOU:', e.stack || e); process.exit(1); });
