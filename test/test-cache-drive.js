'use strict';
// End to end: HTTP Range reads through DriveServer with the Smart Cache, using a fake cloud.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DriveServer } = require('../src/webdav');
const { SmartCache } = require('../src/smart-cache');

(async () => {
  const data = Buffer.from('0123456789abcdefghij');
  let calls = 0;
  const storage = { async *readRange(part, s, e) { calls++; yield data.subarray(part.off + s, part.off + e + 1); } };
  const node = { path: '/a.bin', type: 'file', size: 20, mtime: 0, parts: [{ msgId: 1, size: 12, off: 0 }, { msgId: 2, size: 8, off: 12 }] };
  const cache = new SmartCache({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'scd-')), chunkSize: 8, config: { smallFileMB: 0 } });
  const server = new DriveServer({ index: { get: () => node }, storage, ganchos: { cache: () => cache, chaveCache: () => 'k' } });
  await server.listen(0);
  const url = `http://127.0.0.1:${server.port}/a.bin`;
  const get = async (range) => (await fetch(url, range ? { headers: { Range: range } } : {})).text();
  assert.strictEqual(await get('bytes=10-13'), 'abcd');
  assert.strictEqual(await get(), data.toString());
  const before = calls;
  assert.strictEqual(await get(), data.toString());
  assert.strictEqual(calls, before, 'second read must come from the cache');
  assert.strictEqual(cache.info('k').state, 'temporary');
  await server.close(); cache.close();
  console.log('ok range reads through the Smart Cache');
})().catch((e) => { console.error(e); process.exit(1); });
