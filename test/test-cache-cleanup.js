'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { limparCacheAntigo } = require('../src/mount');

async function writeFile(root, relative, content) {
  const file = path.join(root, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}
async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}
async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tele2drive-cache-test-'));
  const cache = path.join(temp, 'cache');
  const data = path.join(cache, 'vfs');
  const meta = path.join(cache, 'vfsMeta');
  try {
    await writeFile(data, 'clean/old.bin', Buffer.from('clean data'));
    await writeFile(meta, 'clean/old.bin', JSON.stringify({ Dirty: false, Size: 10 }));
    await writeFile(data, 'dirty/pending.bin', Buffer.from('pending data'));
    await writeFile(meta, 'dirty/pending.bin', JSON.stringify({ Dirty: true, Size: 12 }));
    await writeFile(data, 'partial/known.bin', Buffer.from('known'));
    await writeFile(data, 'partial/orphan.bin', Buffer.from('orphan upload'));
    await writeFile(meta, 'partial/known.bin', JSON.stringify({ Dirty: false, Size: 5 }));
    await writeFile(meta, 'meta-only/leftover.bin', JSON.stringify({ Dirty: false, Size: 1 }));
    await writeFile(data, 'corrupt/bad.bin', Buffer.from('do not delete'));
    await writeFile(meta, 'corrupt/bad.bin', '{not-json');
    const result = await limparCacheAntigo(cache, null);
    assert.equal(result.apagados, 1, 'only fully paired clean namespace is removed');
    assert.equal(result.mantidas, 1, 'dirty namespace is retained');
    assert.ok(result.incertas >= 3, 'partial, metadata-only and corrupt namespaces are retained');
    assert.equal(await exists(path.join(data, 'clean')), false);
    assert.equal(await exists(path.join(data, 'dirty', 'pending.bin')), true);
    assert.equal(await exists(path.join(data, 'partial', 'known.bin')), true);
    assert.equal(await exists(path.join(data, 'partial', 'orphan.bin')), true);
    assert.equal(await exists(path.join(meta, 'meta-only', 'leftover.bin')), true);
    assert.equal(await exists(path.join(data, 'corrupt', 'bad.bin')), true);
    if (process.platform !== 'win32') {
      const linkedCache = path.join(temp, 'linked-cache');
      const externalData = path.join(temp, 'external-vfs');
      const externalMeta = path.join(temp, 'external-vfsMeta');
      await writeFile(externalData, 'ns/file.bin', Buffer.from('must survive'));
      await writeFile(externalMeta, 'ns/file.bin', JSON.stringify({ Dirty: false }));
      await fs.mkdir(linkedCache, { recursive: true });
      await fs.symlink(externalData, path.join(linkedCache, 'vfs'), 'dir');
      await fs.symlink(externalMeta, path.join(linkedCache, 'vfsMeta'), 'dir');
      const linked = await limparCacheAntigo(linkedCache, null);
      assert.equal(linked.apagados, 0, 'a symlinked cache root is never deleted');
      assert.ok(linked.incertas >= 1);
      assert.equal(await exists(path.join(externalData, 'ns/file.bin')), true);
    }
    console.log('PASS: VFS cache cleanup fails closed on missing, extra, corrupt metadata and symlinked roots');
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
