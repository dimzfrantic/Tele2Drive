'use strict';
// PUT against a failing storage: the server must call onEscritaFalhou (notify the human),
// not just log a line. User-cancelled uploads don't count.
const assert = require('assert');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { DriveServer } = require('../src/webdav');
const { IndexStore } = require('../src/index-store');

class FakeBroken {
  async uploadFile() { throw new Error('Telegram: sem resposta'); }
  novoEnvio() {
    return {
      escrever: async () => {},
      concluir: async () => { throw new Error('Telegram: sem resposta em 30s'); },
      cancelar() {},
    };
  }
  async temMensagem() { return false; }
  async deleteMessages() {}
  async *readRange() {}
  preaquecer() {}
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'td-falha-'));
const idx = new IndexStore(path.join(base, 'indice.json'));
let falhas = [];
const srv = new DriveServer({
  index: idx, storage: new FakeBroken(), token: 'tk', log: () => {},
  ganchos: { cofreBloqueado: () => false },
  onEscritaFalhou: (p) => falhas.push(p),
});

srv.listen(0).then(() => new Promise((res, rej) => {
  const req = http.request({
    host: '127.0.0.1', port: srv.port, method: 'PUT', path: '/boltano.txt',
    headers: { 'Authorization': 'Bearer tk', 'Content-Length': 6 },
  }, (r) => { r.resume(); r.on('end', () => res(r.statusCode)); });
  req.on('error', rej);
  req.end('olá!!');
})).then((code) => {
  assert.strictEqual(code, 500, `PUT должен честно отдавать 500, получил ${code}`);
  assert.deepStrictEqual(falhas, ['/boltano.txt'], 'onEscritaFalhou вызван с путём');
  console.log('OK: сбойный PUT signalит наверх');
  try { srv.close(); } catch {}
  fs.rmSync(base, { recursive: true, force: true });
  console.log('ALL OK');
  process.exit(0);
}).catch((e) => { console.error(e); fs.rmSync(base, { recursive: true, force: true }); process.exit(1); });
