'use strict';
// Targeted regression tests for critical bugs fixed in this branch (offline, no Telegram):
//   1. Engine.backupNow() keeps lastBackupMsgId and old backup when vault is locked (backupIndex -> null)
//   2. TelegramStorage.findLatestIndex() searches encrypted index filenames when outside last 30 msgs
//   3. Linux & macOS limparCacheAntigo() fail closed on corrupt/partial metadata; macOS ignores Finder junk
//   4. chaveLocal() writes chave-local.bin with mode 0600 on POSIX
//   5. IndexStore.copy() refuses copying a folder into itself
//   6. DriveServer cancelados map matches case-insensitively on retry
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { Engine } = require('../src/engine');
const { IndexStore } = require('../src/index-store');
const { chaveLocal } = require('../src/chave-local');
const { TelegramStorage, INDEX_FILE_NAME, INDEX_FILE_CIFRADO } = require('../src/telegram');
const { DriveServer } = require('../src/webdav');
const { limparCacheAntigo: limparLinux } = require('../src/mount-linux');
const { limparCacheAntigo: limparMac } = require('../src/mount-mac');

async function writeFile(root, relative, content) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't2d-bugfixes-'));
  try {
    // 1) Engine.backupNow() must not clobber lastBackupMsgId or delete old backup when backupIndex returns null
    {
      const dataDir = path.join(tmp, 'backup-locked');
      fs.mkdirSync(dataDir);
      let deleted = [];
      let savedCfg = null;
      const eng = Object.create(Engine.prototype);
      eng.dataDir = dataDir;
      eng.config = { lastBackupMsgId: 99 };
      eng.saveConfig = (c) => { savedCfg = { ...c }; };
      eng.log = () => {};
      eng.index = new IndexStore(path.join(dataDir, 'indice.json'));
      eng._backingUp = false;
      eng._backupTimer = null;
      eng._fila = Promise.resolve();
      eng.tg = {
        peer: 'main',
        findLatestIndex: async () => null,
        backupIndex: async () => null, // vault locked
        deleteMessages: async (ids) => { deleted.push(...ids); },
      };
      await eng.backupNow();
      assert.strictEqual(eng.config.lastBackupMsgId, 99, 'lastBackupMsgId must stay intact when backupIndex returns null');
      assert.strictEqual(savedCfg, null, 'saveConfig should not overwrite config with null msgId');
      assert.deepStrictEqual(deleted, [], 'old backup message must NOT be deleted when vault is locked');
      assert.strictEqual(fs.existsSync(eng._arqBase()), false, 'indice-base.json should not be rewritten on skipped backup');
      console.log('OK: backupNow() preserves snapshot when vault is locked');
    }

    // 2) findLatestIndex() searches encrypted index filenames when absent from last 30 messages
    {
      const key = crypto.randomBytes(32);
      const sample = { app: 'xerife-teledisco', version: 1, rev: 12, nodes: [{ path: '/', type: 'dir' }], meta: {} };
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const blob = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(sample))), cipher.final()]);
      const envelope = Buffer.from(JSON.stringify({
        v: 2, vault: null, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), blob: blob.toString('base64'),
      }));

      const searched = [];
      const tg = Object.create(TelegramStorage.prototype);
      tg.peer = 'main';
      tg.chave = key;
      tg.log = () => {};
      tg.floodWait = { run: async (_op, fn) => fn() };
      tg.client = {
        async getMessages(_peer, opts) {
          if (!opts.search) return []; // simulate >30 newer messages in channel
          searched.push(opts.search);
          if (opts.search === INDEX_FILE_CIFRADO) {
            return [{ id: 500, media: { document: { attributes: [{ fileName: INDEX_FILE_CIFRADO }] } } }];
          }
          if (opts.search === INDEX_FILE_NAME) {
            return [{ id: 120, media: { document: { attributes: [{ fileName: INDEX_FILE_NAME }] } } }];
          }
          return [];
        },
        async downloadMedia() { return envelope; },
      };

      const found = await tg.findLatestIndex(100);
      assert.ok(searched.includes(INDEX_FILE_CIFRADO), 'must search encrypted v2 filename');
      assert.strictEqual(found.msgId, 500, 'must pick newest matching index across plaintext & encrypted searches');
      assert.deepStrictEqual(found.data, sample);
      console.log('OK: findLatestIndex() falls back to encrypted index filenames');
    }

    // 3) Linux & macOS limparCacheAntigo() fail closed on corrupt/partial metadata
    {
      const cacheLinux = path.join(tmp, 'cache-linux');
      await writeFile(path.join(cacheLinux, 'vfs'), 'clean/ok.bin', 'ok');
      await writeFile(path.join(cacheLinux, 'vfsMeta'), 'clean/ok.bin', JSON.stringify({ Dirty: false }));
      await writeFile(path.join(cacheLinux, 'vfs'), 'corrupt/bad.bin', 'keep');
      await writeFile(path.join(cacheLinux, 'vfsMeta'), 'corrupt/bad.bin', '{bad');
      await writeFile(path.join(cacheLinux, 'vfs'), 'orphan/data.bin', 'keep');
      const rL = await limparLinux(cacheLinux, null);
      assert.strictEqual(rL.apagados, 1);
      assert.ok(rL.incertas >= 2);
      assert.strictEqual(fs.existsSync(path.join(cacheLinux, 'vfs', 'corrupt', 'bad.bin')), true);
      assert.strictEqual(fs.existsSync(path.join(cacheLinux, 'vfs', 'orphan', 'data.bin')), true);

      const cacheMac = path.join(tmp, 'cache-mac');
      await writeFile(path.join(cacheMac, 'vfs'), 'finder/data.bin', 'ok');
      await writeFile(path.join(cacheMac, 'vfsMeta'), 'finder/data.bin', JSON.stringify({ Dirty: false }));
      await writeFile(path.join(cacheMac, 'vfs'), 'finder/.DS_Store', 'junk');
      await writeFile(path.join(cacheMac, 'vfsMeta'), 'finder/.DS_Store', JSON.stringify({ Dirty: true }));
      const rM = await limparMac(cacheMac, null);
      assert.strictEqual(rM.apagados, 1, 'macOS cleanup should still clean namespaces whose only dirty file is Finder junk');
      console.log('OK: Linux & macOS limparCacheAntigo() fail closed safely');
    }

    // 4) chaveLocal() writes chave-local.bin with mode 0600 on POSIX
    if (process.platform !== 'win32') {
      const kdir = path.join(tmp, 'key-perms');
      fs.mkdirSync(kdir);
      const savedCred = process.env.CREDENTIALS_DIRECTORY;
      delete process.env.CREDENTIALS_DIRECTORY;
      try {
        chaveLocal(kdir);
        const mode = fs.statSync(path.join(kdir, 'chave-local.bin')).mode & 0o777;
        assert.strictEqual(mode, 0o600, `expected chave-local.bin mode 0600, got ${mode.toString(8)}`);
      } finally {
        if (savedCred !== undefined) process.env.CREDENTIALS_DIRECTORY = savedCred;
      }
      console.log('OK: chaveLocal() enforces 0600 permissions');
    }

    // 5) IndexStore.copy() refuses copying a folder into itself
    {
      const idx = new IndexStore(path.join(tmp, 'idx-copy.json'));
      idx.mkdir('/A');
      idx.putFile('/A/file.txt', { size: 4, parts: [] });
      assert.throws(() => idx.copy('/A', '/A/sub', false), (e) => e.code === 'EINVAL');
      console.log('OK: IndexStore.copy() rejects copying a folder into itself');
    }

    // 6) DriveServer cancelados map matches case-insensitively on retry
    {
      const idx = new IndexStore(path.join(tmp, 'idx-cancel.json'));
      const srv = new DriveServer({ index: idx, storage: {} });
      await srv.listen(0);
      try {
        srv.cancelados.set(require('../src/index-store').keyOf('/Movie.MKV'), Date.now() + 20000);
        const status = await new Promise((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port: srv.port, method: 'PUT', path: '/movie.mkv' }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          });
          req.on('error', reject);
          req.end('data');
        });
        assert.strictEqual(status, 403, 'case-variant retry of cancelled upload must be refused with 403');
      } finally {
        await srv.close();
      }
      console.log('OK: DriveServer cancelados guard is case-insensitive');
    }

    console.log('test-bugfixes: ALL OK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
