'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SmartCache } = require('../src/smart-cache');

let clock = 0, calls = 0;
const HOUR = 3600000;
const data = Buffer.from(Array.from({ length: 40 }, (_, i) => i));
const cloud = (ms = 0, fail = 0) => async function* (s, e) {
  calls++; clock += ms;
  if (fail-- > 0) throw new Error('network');
  yield data.subarray(s, e + 1);
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
const make = (dir = tmp(), config = {}) => new SmartCache({ dir, config: { smallFileMB: 0, idleGraceSec: 0, ...config }, now: () => clock, chunkSize: 10, retryMs: 1 });
async function readAll(c, key, f, start = 0, end = 39) {
  const out = [];
  for await (const b of c.read(key, 40, start, end, f)) out.push(b);
  await Promise.allSettled([...c.pending.values()]);
  return Buffer.concat(out);
}
async function get(c, key, f) {
  const release = c.open(key, { path: '/' + key, size: 40 });
  const b = await readAll(c, key, f);
  release();
  return b;
}
const tests = {
  async 'temporary file is deleted after the last reader closes'() {
    const c = make();
    const a = c.open('k', { path: '/k', size: 40 }), b = c.open('k', { path: '/k', size: 40 });
    assert.deepStrictEqual(await readAll(c, 'k', cloud(1000)), data);
    a(); assert.strictEqual(c.info('k').cachedBytes, 40);
    c.cleanup(); assert.strictEqual(c.info('k').cachedBytes, 40);
    b(); assert.strictEqual(c.info('k').state, 'cloud'); c.close();
  },
  async 'slow download persists, expiry slides on access'() {
    const c = make();
    await get(c, 'k', cloud(20000));
    assert.strictEqual(c.info('k').state, 'smart');
    clock += 24 * HOUR;
    await get(c, 'k', cloud());
    assert.strictEqual(c.info('k').expiresAt, clock + 48 * HOUR);
    clock += 47 * HOUR; c.cleanup(); assert.strictEqual(c.info('k').cachedBytes, 40);
    clock += 2 * HOUR; c.cleanup(); assert.strictEqual(c.info('k').cachedBytes, 0); c.close();
  },
  async 'expired file stays while in use'() {
    const c = make();
    await get(c, 'k', cloud(20000));
    const r = c.open('k', { path: '/k', size: 40 });
    clock += 100 * HOUR; c.cleanup(); c.clear();
    assert.strictEqual(c.info('k').cachedBytes, 40); r(); c.close();
  },
  async 'partial reads fetch only what is needed and never persist'() {
    const c = make(); calls = 0;
    const r = c.open('k', { path: '/k', size: 40 });
    assert.deepStrictEqual(await readAll(c, 'k', cloud(90000), 12, 17), data.subarray(12, 18));
    assert.strictEqual(calls, 1); r();
    assert.strictEqual(c.info('k').state, 'temporary');
    calls = 0; await get(c, 'k', cloud()); assert.strictEqual(calls, 3); c.close();
  },
  async 'simultaneous readers share downloads'() {
    const c = make(); calls = 0;
    await Promise.all([get(c, 'k', cloud()), get(c, 'k', cloud())]);
    assert.strictEqual(calls, 4); c.close();
  },
  async 'size limit evicts least recently used'() {
    const c = make(tmp(), { thresholdSec: 1 });
    c.cfg.maxGB = 100 / 1073741824;
    for (const k of ['a', 'b']) { clock += 10; await get(c, k, cloud(2000)); }
    clock += 10; await get(c, 'a', cloud());
    clock += 10; await get(c, 'c', cloud(2000));
    assert.deepStrictEqual(['a', 'b', 'c'].map((k) => c.info(k).cachedBytes), [40, 0, 40]); c.close();
  },
  async 'retries count towards time; a failed download does not promote'() {
    const c = make();
    await get(c, 'k', cloud(11000, 2));
    assert.strictEqual(c.info('k').downloadMs, 66000);
    assert.strictEqual(c.info('k').state, 'smart');
    const r = c.open('x', { path: '/x', size: 40 });
    await assert.rejects(readAll(c, 'x', cloud(90000, 99)), /network/);
    r(); assert.strictEqual(c.info('x').state, 'cloud'); c.close();
  },
  async 'restart keeps smart files, removes junk and repairs corruption'() {
    const dir = tmp(); let c = make(dir);
    await get(c, 'k', cloud(20000)); c.close();
    fs.writeFileSync(path.join(dir, 'smart-cache', 'k', '9.tmp'), 'x');
    fs.writeFileSync(path.join(dir, 'smart-cache', 'k', '1'), 'XXXXXXXXXX');
    c = make(dir); calls = 0;
    assert.ok(!fs.existsSync(path.join(dir, 'smart-cache', 'k', '9.tmp')));
    assert.deepStrictEqual(await get(c, 'k', cloud()), data);
    assert.strictEqual(calls, 1); c.close();
  },
  async 'small temporary files are dropped at once, larger ones linger'() {
    const c = make(tmp(), { smallFileMB: 2, idleGraceSec: 15 });
    await get(c, 'k', cloud(5)); assert.strictEqual(c.info('k').cachedBytes, 0);
    c.configure({ smallFileMB: 0, idleGraceSec: 15 });
    await get(c, 'k', cloud(5)); assert.strictEqual(c.info('k').cachedBytes, 40);
    clock += 16000; c.cleanup(); assert.strictEqual(c.info('k').cachedBytes, 0); c.close();
  },
  async 'disabling persistence and custom directory'() {
    const dir = tmp(); const c = make(dir, { persistent: false });
    assert.ok(fs.existsSync(path.join(dir, 'smart-cache', 'cache.db')));
    await get(c, 'k', cloud(90000)); assert.strictEqual(c.info('k').cachedBytes, 0); c.close();
  },
};
(async () => {
  for (const [name, fn] of Object.entries(tests)) { await fn(); console.log('ok', name); }
})().catch((e) => { console.error(e); process.exit(1); });
