'use strict';
// Multi-part uploads (> part size): splitting, range reads across part boundaries, and
// failed uploads staying visible (with the parts already sent cleaned up).
// Uses a small part size (4 MiB) so the test runs fast without a 2 GB file.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { IndexStore } = require('../src/index-store');
// The default must be asserted without an ambient TELEDRIVE_PART_MB (the knob
// added in a423914), so the env is cleared before webdav is loaded.
delete process.env.TELEDRIVE_PART_MB;
const { DriveServer, PART_SIZE } = require('../src/webdav');

class FakeStorage {
  constructor({ failOn = 0 } = {}) { this.n = 1; this.blobs = new Map(); this.deleted = []; this.calls = 0; this.failOn = failOn; }
  novoEnvio({ nome }) {
    const ch = [];
    const idx = ++this.calls;
    return {
      escrever: async (b) => { ch.push(Buffer.from(b)); },
      concluir: async () => {
        if (this.failOn && idx === this.failOn) throw new Error('telegram said no');
        const d = Buffer.concat(ch);
        const id = this.n++;
        this.blobs.set(id, { data: d, nome });
        return { msgId: id, size: d.length };
      },
      cancelar: () => {},
    };
  }
  async deleteMessages(ids) { for (const id of ids) { this.blobs.delete(id); this.deleted.push(id); } }
  async *readRange(part, s, e) { yield this.blobs.get(part.msgId).data.subarray(s, e + 1); }
}

const MiB = 1024 * 1024;
const PART = 4 * MiB;

async function start(storage, partSize) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't2d-bigfile-'));
  const index = new IndexStore(path.join(dir, 'indice.json'));
  index.load();
  index.mkdirp('/');
  const logs = [];
  const token = 'tok' + Date.now();
  const server = new DriveServer({ index, storage, token, partSize, log: (...a) => logs.push(a.join(' ')) });
  const port = await server.listen(0);
  const H = { Authorization: `Bearer ${token}` };
  return { dir, index, server, port, H, logs };
}

(async () => {
  assert.ok(PART_SIZE > 1024 * MiB, 'default part size stays ~1900 MiB');

  // 1) 10 MiB file with 4 MiB parts -> 4 + 4 + 2 MiB
  {
    const storage = new FakeStorage();
    const { dir, index, server, port, H, logs } = await start(storage, PART);
    const data = crypto.randomBytes(10 * MiB);
    let r = await fetch(`http://127.0.0.1:${port}/big.bin`, { method: 'PUT', headers: { ...H, 'Content-Length': String(data.length) }, body: data });
    assert.strictEqual(r.status, 201, 'PUT should succeed: ' + await r.text());
    const n = index.get('/big.bin');
    assert.ok(n, 'file in index');
    assert.strictEqual(n.size, data.length, 'total size');
    assert.deepStrictEqual(n.parts.map((p) => p.size), [4 * MiB, 4 * MiB, 2 * MiB], 'part sizes');
    assert.strictEqual(storage.calls, 3, 'three part uploads');
    assert.deepStrictEqual([...storage.blobs.values()].map((b) => b.nome), ['big.bin.parte001', 'big.bin.parte002', 'big.bin.parte003']);
    assert.ok(logs.some((l) => /Sent part 1\/3 of \/big\.bin \(4\.0 MB/.test(l)), 'part 1 logged: ' + logs.join(' | '));
    assert.ok(logs.some((l) => /Sent part 3\/3 of \/big\.bin \(2\.0 MB/.test(l)), 'part 3 logged');

    // range reads across the part boundaries
    const get = async (a, b) => {
      const res = await fetch(`http://127.0.0.1:${port}/big.bin`, { headers: { ...H, Range: `bytes=${a}-${b}` } });
      assert.strictEqual(res.status, 206);
      assert.strictEqual(res.headers.get('content-range'), `bytes ${a}-${b}/${data.length}`);
      return Buffer.from(await res.arrayBuffer());
    };
    for (const [a, b] of [[4 * MiB - 500, 4 * MiB + 500], [8 * MiB - 1000, 8 * MiB + 1000], [data.length - 777, data.length - 1], [0, 1023]]) {
      const got = await get(a, b);
      assert.ok(got.equals(data.subarray(a, b + 1)), `range ${a}-${b} matches`);
    }
    // whole file through a plain GET (no Range)
    r = await fetch(`http://127.0.0.1:${port}/big.bin`, { headers: H });
    assert.strictEqual(r.status, 200);
    const whole = Buffer.from(await r.arrayBuffer());
    assert.ok(whole.equals(data), 'full GET reassembles the parts');
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('OK: multi-part split, per-part logs and range reads');
  }

  // 2) failure on part 2: 500, nothing in the index, part 1 deleted, failure visible and dismissible
  {
    const storage = new FakeStorage({ failOn: 2 });
    const { dir, index, server, port, H, logs } = await start(storage, PART);
    const data = crypto.randomBytes(10 * MiB);
    const r = await fetch(`http://127.0.0.1:${port}/fail.bin`, { method: 'PUT', headers: { ...H, 'Content-Length': String(data.length) }, body: data });
    assert.strictEqual(r.status, 500, 'failed PUT answers 500');
    assert.ok(!index.get('/fail.bin'), 'incomplete file is not in the index');
    assert.strictEqual(storage.blobs.size, 0, 'part 1 already sent was deleted');
    assert.deepStrictEqual(storage.deleted, [1]);
    assert.ok(logs.some((l) => /Upload failed: \/fail\.bin \(after part 1\/3\): telegram said no/.test(l)), 'failure logged with part number: ' + logs.join(' | '));
    const f = server.falhasLista();
    assert.strictEqual(f.length, 1, 'failure kept for the Transfers card');
    assert.strictEqual(f[0].name, 'fail.bin');
    assert.ok(/telegram said no/.test(f[0].error));
    assert.strictEqual(f[0].done, 4 * MiB, 'shows how much had been sent');
    assert.strictEqual(server.descartarFalha(f[0].id), true, 'dismiss works');
    assert.strictEqual(server.falhasLista().length, 0);

    // copying again clears an old failure and succeeds once Telegram accepts it
    storage.failOn = 0;
    await fetch(`http://127.0.0.1:${port}/fail.bin`, { method: 'PUT', headers: { ...H, 'Content-Length': '10' }, body: Buffer.alloc(10) });
    assert.strictEqual(server.falhasLista().length, 0, 'no failure after a successful copy');
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('OK: failed multi-part upload is reported, cleaned up and dismissible');
  }

  console.log('test-bigfile: ALL OK');
})().catch((e) => { console.error('test-bigfile: FAIL', e); process.exit(1); });
