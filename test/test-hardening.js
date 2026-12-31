'use strict';
// Local-hardening tests: no network, no Telegram.
// Covers the safety fixes shipped without touching the app flow:
//   1. empty index is restored from indice-base.json (folder names do not exist on Telegram);
//   2. the systemd TPM credential is never silently replaced by a fresh local key;
//   3. the index file is written with mode 0600;
//   4. (POSIX) the rclone mount passes the bearer token and the rc password via the
//      environment, never via argv (argv is world-readable through /proc/<pid>/cmdline);
//   5. (POSIX) chave-local.bin is written 0600, and an older 0644 file is repaired on read;
//   6. the WebDAV bearer check is constant time and survives odd Authorization headers.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Engine } = require('../src/engine');
const { IndexStore } = require('../src/index-store');
const { chaveLocal, protegerArquivo } = require('../src/chave-local');
const { DriveServer } = require('../src/webdav');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-hardening-'));

(async () => {
  try {
    // ---- 1) empty index is recovered from the local base snapshot ----
    const dir1 = path.join(tmp, 'base');
    fs.mkdirSync(dir1);
    const eng = Object.create(Engine.prototype);
    eng.dataDir = dir1;
    eng.config = {};
    eng.log = (line) => { (eng._lines || (eng._lines = [])).push(String(line)); };
    eng.index = new IndexStore(path.join(dir1, 'indice.json'));
    const now = Date.now();
    const base = {
      app: 'xerife-teledisco', version: 1, rev: 7, savedAt: now, meta: {},
      nodes: [
        { path: '/', type: 'dir', mtime: now, ctime: now },
        { path: '/photos', type: 'dir', mtime: now, ctime: now },
        { path: '/photos/a.txt', type: 'file', mtime: now, ctime: now, size: 3, parts: [] },
      ],
    };
    eng.index.saveNow(); // an empty index on disk = after a crash/reset
    fs.writeFileSync(eng._arqBase(), JSON.stringify(base));
    await eng._loadIndex(true);
    assert.ok(eng.index.stats().dirs >= 1 && eng.index.stats().files >= 1, 'index was not restored from base');
    assert.ok(eng._lines.some((l) => l.includes('restored from the local backup')), 'recovery was not logged');

    // ---- 2) TPM credential present but unreadable => refuse to mint a new key ----
    const dir2 = path.join(tmp, 'tpm');
    fs.mkdirSync(dir2);
    const saved = process.env.CREDENTIALS_DIRECTORY;
    process.env.CREDENTIALS_DIRECTORY = path.join(tmp, 'no-such-cred-dir');
    assert.throws(() => chaveLocal(dir2), /credential present but unreadable/);
    // an existing key is used even when the credential env is set (normal service case)
    fs.writeFileSync(path.join(dir2, 'chave-local.bin'), Buffer.alloc(32, 7));
    assert.deepStrictEqual(chaveLocal(dir2), Buffer.alloc(32, 7));
    if (saved === undefined) delete process.env.CREDENTIALS_DIRECTORY; else process.env.CREDENTIALS_DIRECTORY = saved;
    // no credential at all => generate once and reuse
    const dir3 = path.join(tmp, 'plain');
    fs.mkdirSync(dir3);
    const k1 = chaveLocal(dir3);
    assert.strictEqual(k1.length, 32);
    assert.deepStrictEqual(chaveLocal(dir3), k1, 'the generated key must be stable');

    // ---- 3) the index file is written 0600, even when it already existed 0644 ----
    const f3 = path.join(tmp, 'modo', 'indice.json');
    fs.mkdirSync(path.dirname(f3));
    const store = new IndexStore(f3);
    fs.writeFileSync(f3, '{}');
    fs.chmodSync(f3, 0o644);
    store.load();
    store.saveNow();
    if (process.platform !== 'win32') {
      // On Windows fs.chmodSync(0o600) does not map onto stat.mode (it reports 0o666)
      // and the real permissions live in NTFS ACLs this assertion cannot see — found by
      // the maintainer running npm test on Windows. The write itself stays verified above.
      assert.strictEqual(fs.statSync(f3).mode & 0o777, 0o600, 'indice.json must be 0600');
    }

    // ---- 4) rclone secrets travel via the environment, not argv ----
    if (process.platform !== 'win32') {
      const { Mounter } = require('../src/mount-linux');
      const dump = path.join(tmp, 'rclone-argv.txt');
      const fakeRclone = path.join(tmp, 'fake-rclone');
      fs.writeFileSync(fakeRclone,
        '#!/bin/sh\n{ echo ARGV; for a in "$@"; do echo "$a"; done; echo ENV; env | grep "^RCLONE_"; } > "$DUMP"\nexit 1\n');
      fs.chmodSync(fakeRclone, 0o755);
      process.env.DUMP = dump;
      const m = new Mounter({ rclonePath: fakeRclone, cacheDir: path.join(tmp, 'cache-h'), timeoutMs: 5000 });
      const token = 'tok-' + 'SEGREDO';
      await assert.rejects(
        () => m._mountFuse({ mountPoint: path.join(tmp, 'mnt-h'), rcloneBin: fakeRclone, port: 12345, token, comCache: true }),
        /could not mount|rclone/
      );
      const dumpTxt = fs.readFileSync(dump, 'utf8');
      const [argvPart, envPart = ''] = dumpTxt.split('ENV');
      assert.ok(!argvPart.includes(token), 'bearer token leaked into rclone argv');
      assert.ok(!/rc-pass=/.test(argvPart), 'rc password leaked into rclone argv');
      assert.ok(envPart.includes('RCLONE_WEBDAV_BEARER_TOKEN=' + token), 'token not passed via environment');
      assert.ok(/RCLONE_RC_PASS=[0-9a-f]{32}/.test(envPart), 'rc password not passed via environment');
      delete process.env.DUMP;
    }

    // ---- 5) the local key is owner-only, and an older world-readable file is repaired ----
    if (process.platform !== 'win32') {
      const dir5 = path.join(tmp, 'modo-chave');
      fs.mkdirSync(dir5);
      chaveLocal(dir5); // fresh key
      const arqChave = path.join(dir5, 'chave-local.bin');
      assert.strictEqual(fs.statSync(arqChave).mode & 0o777, 0o600, 'chave-local.bin must be created 0600');

      // a key left behind 0644 by an older version is tightened the next time it is read
      fs.chmodSync(arqChave, 0o644);
      chaveLocal(dir5);
      assert.strictEqual(fs.statSync(arqChave).mode & 0o777, 0o600, 'an existing 0644 key must be repaired');

      // the shared helper used for config.json does the same job
      const solto = path.join(dir5, 'config.json');
      fs.writeFileSync(solto, '{}');
      fs.chmodSync(solto, 0o644);
      protegerArquivo(solto);
      assert.strictEqual(fs.statSync(solto).mode & 0o777, 0o600, 'protegerArquivo must make a file 0600');
    }

    // ---- 6) the bearer check is constant time and refuses everything but the exact token ----
    {
      const token = 'a'.repeat(48);
      const srv = new DriveServer({ index: new IndexStore(path.join(tmp, 'wd.json')), storage: {}, token });
      const porta = await srv.listen(0);
      const bater = (headers) => fetch(`http://127.0.0.1:${porta}/`, { method: 'PROPFIND', headers })
        .then((r) => r.status);

      // An empty or short header must not throw: crypto.timingSafeEqual rejects buffers of
      // different lengths, so the length guard has to run before it.
      assert.strictEqual(await bater({}), 401, 'a missing Authorization header must be refused');
      assert.strictEqual(await bater({ Authorization: '' }), 401, 'an empty Authorization must be refused');
      assert.strictEqual(await bater({ Authorization: 'Bearer' }), 401, 'a short header must be refused');
      assert.strictEqual(await bater({ Authorization: 'Bearer ' + 'b'.repeat(48) }), 401, 'a wrong token must be refused');
      assert.strictEqual(await bater({ Authorization: 'Basic ' + token }), 401, 'the wrong scheme must be refused');
      assert.notStrictEqual(await bater({ Authorization: `Bearer ${token}`, Depth: '1' }), 401, 'the right token must be accepted');
      await srv.close();
    }

    console.log('test-hardening: OK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error('FALHOU:', e);
  process.exit(1);
});
