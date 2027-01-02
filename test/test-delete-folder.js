'use strict';
// Deleting a whole folder from the drive must keep its channel intact (#72). File managers do not send
// one DELETE for the folder: they delete every file first and the folder last. Uses the real Engine
// wiring and the real local server, with a fake Telegram.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Engine } = require('../src/engine');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't2d-delete-folder-'));
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GRACE = 300;

class FakeTelegram {
  constructor() { this.channels = new Map(); this.peer = 'main'; }
  channel(title, files) {
    const id = String(100 + this.channels.size);
    const date = Math.floor(Date.now() / 1000) - 3600;
    const msgs = new Map(files.map((name, i) => [i + 1, { id: i + 1, date, message: '', info: { name, size: 4 } }]));
    this.channels.set(id, { id, hash: 'h' + id, title, msgs });
    return id;
  }
  left(id) { return [...this.channels.get(id).msgs.values()].map((m) => m.info.name).sort(); }
  async meusCanais() { return [...this.channels.values()].map(({ id, hash, title }) => ({ id, hash, title })); }
  async canalExiste(ref) { return this.channels.has(String(ref.id)); }
  async *varrerCanal(ref, minId) { for (const m of this.channels.get(String(ref.id)).msgs.values()) if (m.id > minId) yield { msg: m, info: m.info }; }
  async deleteMessages(ids, ref) { for (const i of ids) this.channels.get(String(ref.id)).msgs.delete(i); }
}

let pc = 0;
async function computer(tg) {
  const e = new Engine({ dataDir: path.join(tmp, 'pc' + (++pc)), rclonePath: 'x', config: {}, saveConfig: () => {} });
  e.tg = tg;
  e.log = () => {};
  e._scheduleBackup = () => {}; // snapshots are applied by hand below
  e.pastas._agendar = () => {};
  await e._startServer();
  e.server.carenciaPasta = GRACE;
  e.del = (p) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: e.server.port, method: 'DELETE', path: p.split('/').map(encodeURIComponent).join('/'), headers: { Authorization: `Bearer ${e.token}` } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject);
    r.end();
  });
  e.scan = async () => { await e.pastas.detectar(); await e.pastas.importar(); };
  return e;
}

const FILES = ['a.txt', 'b.txt', 'c.txt'];
const cases = {
  'deleting a folder file by file keeps every message': async () => {
    const tg = new FakeTelegram();
    const id = tg.channel('Notes', FILES);
    const e = await computer(tg);
    await e.scan();
    for (const f of FILES) assert.strictEqual(await e.del('/Notes/' + f), 204);
    assert.strictEqual(await e.del('/Notes'), 204);
    await sleep(GRACE * 2);
    assert.deepStrictEqual(tg.left(id), FILES);
    // the Sync tab promises that the folder can be brought back, with its files
    e.pastas.reativar('/notes');
    await e.pastas.importar();
    assert.deepStrictEqual(e.index.list('/Notes').map((n) => path.posix.basename(n.path)).sort(), FILES);
    await e.shutdown();
  },
  'a slow delete of a big folder is still recognised': async () => {
    const tg = new FakeTelegram();
    const id = tg.channel('Notes', FILES);
    const e = await computer(tg);
    await e.scan();
    for (const f of FILES) { await e.del('/Notes/' + f); await sleep(GRACE * 0.6); } // longer than the grace period in total
    await e.del('/Notes');
    await sleep(GRACE * 2);
    assert.deepStrictEqual(tg.left(id), FILES);
    await e.shutdown();
  },
  'deleting single files still deletes their messages': async () => {
    const tg = new FakeTelegram();
    const notes = tg.channel('Notes', FILES), other = tg.channel('Other', FILES);
    const e = await computer(tg);
    await e.scan();
    await e.del('/Notes/a.txt');
    for (const f of FILES) await e.del('/Other/' + f);
    await e.del('/Other'); // another folder must not cancel the delete in Notes
    await sleep(GRACE * 2);
    assert.deepStrictEqual(tg.left(notes), ['b.txt', 'c.txt']);
    assert.deepStrictEqual(tg.left(other), FILES);
    await e.shutdown();
  },
  'quitting during the grace period does not lose the delete': async () => {
    const tg = new FakeTelegram();
    const id = tg.channel('Notes', FILES);
    const e = await computer(tg);
    e.server.carenciaPasta = 60000;
    await e.scan();
    await e.del('/Notes/a.txt');
    await e.shutdown();
    assert.deepStrictEqual(tg.left(id), ['b.txt', 'c.txt']);
  },
  'another computer does not delete the messages either': async () => {
    const tg = new FakeTelegram();
    const notes = tg.channel('Notes', FILES), other = tg.channel('Other', FILES);
    const one = await computer(tg), two = await computer(tg);
    await one.scan();
    two._aplicarRemoto({ msgId: 1, data: JSON.parse(JSON.stringify(one.index.toJSON())) });
    assert.strictEqual(two.index.list('/Notes').length, 3);
    for (const f of FILES) await one.del('/Notes/' + f);
    await one.del('/Notes');
    await one.del('/Other/a.txt');
    await sleep(GRACE * 2);
    two._aplicarRemoto({ msgId: 2, data: JSON.parse(JSON.stringify(one.index.toJSON())) });
    await sleep(50);
    assert.ok(!two.index.get('/Notes'), 'the folder leaves the drive on the other computer');
    assert.deepStrictEqual(tg.left(notes), FILES);
    assert.deepStrictEqual(tg.left(other), ['b.txt', 'c.txt']);
    await one.shutdown(); await two.shutdown();
  },
};

(async () => {
  let failures = 0;
  for (const [name, run] of Object.entries(cases)) {
    try { await run(); console.log('OK:', name); } catch (err) { failures++; console.error('FAIL:', name, '\n ', err.message.split('\n').slice(0, 12).join('\n  ')); }
  }
  console.log(failures ? `test-delete-folder: ${failures} failed` : 'test-delete-folder: ALL OK');
  process.exit(failures ? 1 : 0);
})();
