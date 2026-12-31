'use strict';
// The checks between a downloaded file and a packaged rclone (no network).
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { elfArch, SHA256 } = require('../build/rclone-linux');
const { manifestHash, checkHash } = require('../build/fetch-rclone-linux');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-rclone-'));
const file = (name, data) => { const p = path.join(tmp, name); fs.writeFileSync(p, data); return p; };
const elf = (machine) => { const b = Buffer.alloc(64); b.write('\x7fELF', 'latin1'); b[4] = 2; b.writeUInt16LE(machine, 18); return b; };
try {
  assert.strictEqual(elfArch(file('amd', elf(0x3e))), 'amd64');
  assert.strictEqual(elfArch(file('arm', elf(0xb7))), 'arm64');
  assert.strictEqual(elfArch(file('exe', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]))), null, 'Windows binary accepted');
  assert.strictEqual(elfArch(file('macho', Buffer.concat([Buffer.from('cffaedfe', 'hex'), Buffer.alloc(64)]))), null, 'macOS binary accepted');
  assert.strictEqual(elfArch(file('short', '')), null);

  const data = Buffer.from('zip');
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  const sums = `${'0'.repeat(64)}  other-r.zip\n${hash}  r.zip\n`;
  assert.strictEqual(manifestHash(sums, 'r.zip'), hash, 'matched the wrong line');
  assert.throws(() => manifestHash(sums, 'missing.zip'), /not listed/);
  assert.strictEqual(checkHash(data, 'r.zip', hash, hash), hash);
  assert.throws(() => checkHash(Buffer.from('tampered'), 'r.zip', hash, hash), /SHA-256 mismatch/);
  assert.throws(() => checkHash(data, 'r.zip', SHA256.amd64, hash), /pins/);
  console.log('test-rclone-linux: OK');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
