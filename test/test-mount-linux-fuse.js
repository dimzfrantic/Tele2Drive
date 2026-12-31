'use strict';
// Real rclone + FUSE mounts on Linux, with a fake Telegram: the situations that leave users with a
// broken folder (crashes, busy folders, somebody else's mount) or lose a file just saved.
// Without Linux, /dev/fuse or vendor/rclone it is SKIPPED, and says so. T2D_REQUIRE_FUSE=1 (CI)
// turns a skip into a failure.
const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises; // on the mount ALWAYS async: this same process serves the files
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
// build/verify-linux.js points these two at the code and the rclone inside a finished package.
const src = process.env.T2D_SRC || path.join(__dirname, '..', 'src');
const rclonePath = process.env.T2D_RCLONE || path.join(__dirname, '..', 'vendor', 'rclone');
const { IndexStore } = require(path.join(src, 'index-store'));
const { DriveServer } = require(path.join(src, 'webdav'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Child mode: mount and stay alive until the parent kills this process, like an app that crashes.
if (process.argv[2] === 'crash-child') {
  const { Mounter } = require(path.join(src, 'mount-linux'));
  const [mountPoint, cacheDir, port, token] = process.argv.slice(3);
  new Mounter({ rclonePath, cacheDir }).mount({ mountPoint, port, token }).then(() => console.log('MOUNTED'));
  setInterval(() => {}, 1000);
} else {
  main().then(() => process.exit(0), (e) => { console.error('FALHOU:', e); process.exit(1); });
}

function memoryStorage() {
  const msgs = new Map();
  let n = 1;
  return {
    msgs,
    novoEnvio() {
      const ch = [];
      return { escrever: async (b) => { ch.push(Buffer.from(b)); }, concluir: async () => { const d = Buffer.concat(ch); msgs.set(n, d); return { msgId: n++, size: d.length }; }, cancelar() {} };
    },
    async deleteMessages(ids) { for (const id of ids) msgs.delete(id); },
    async *readRange(part, s, e) { yield msgs.get(part.msgId).subarray(s, e + 1); },
  };
}

async function main() {
  if (process.platform !== 'linux') return skip('this is not Linux');
  const { Mounter, isMounted, mountEntry, fuseProblem } = require(path.join(src, 'mount-linux'));
  if (fuseProblem()) return skip(fuseProblem());
  if (!fs.existsSync(rclonePath)) return skip(`${rclonePath} is missing (node build/fetch-rclone-linux.js)`);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'td-fuse-'));
  const index = new IndexStore(path.join(base, 'indice.json'));
  const storage = memoryStorage();
  const token = 'test-token';
  const server = new DriveServer({ index, storage, token });
  const port = await server.listen(0);
  const cacheDir = path.join(base, 'cache');
  const log = [];
  const novo = (o = {}) => new Mounter({ rclonePath, cacheDir, log: (...a) => log.push(a.join(' ')), timeoutMs: 20000, ...o });
  const content = (p) => { const node = index.get(p); return node && Buffer.concat(node.parts.map((x) => storage.msgs.get(x.msgId))).toString(); };
  const rclones = (dir) => execFileSync('ps', ['-eo', 'args']).toString().split('\n').filter((l) => l.includes(' mount :webdav:') && l.includes(dir)).length;
  const mounted = new Set();
  const step = async (name, fn) => { const t = Date.now(); await fn(path.join(base, `m${mounted.size}`), (d) => mounted.add(d)); console.log(`OK: ${name} (${Date.now() - t} ms)`); };

  try {
    await step('mount, use and unmount cleanly', async (dir, use) => {
      use(dir);
      const m = novo();
      let unexpected = 0;
      m.onUnexpectedExit = () => { unexpected++; };
      await m.mount({ mountPoint: dir, port, token });
      assert.strictEqual((await mountEntry(dir)).type, 'fuse.rclone');
      assert.strictEqual((await fsp.stat(dir)).uid, process.getuid(), 'the files must belong to the user');
      await fsp.mkdir(path.join(dir, 'Folder'));
      await fsp.writeFile(path.join(dir, 'Folder', 'ação 1.txt'), 'hello');
      assert.strictEqual(await fsp.readFile(path.join(dir, 'Folder', 'ação 1.txt'), 'utf8'), 'hello');
      await m.unmount();
      assert.strictEqual(await isMounted(dir), false);
      assert.strictEqual(rclones(dir), 0, 'rclone is still running');
      assert.strictEqual(unexpected, 0, 'a normal unmount was reported as unexpected');
      assert.deepStrictEqual(await fsp.readdir(dir), []);
      assert.strictEqual(content('/Folder/ação 1.txt'), 'hello');
    });

    await step('unmount while another program is inside the folder', async (dir, use) => {
      use(dir);
      const m = novo();
      await m.mount({ mountPoint: dir, port, token });
      const other = spawn('sleep', ['60'], { cwd: dir });
      await sleep(200);
      try {
        await m.unmount();
        assert.strictEqual(await isMounted(dir), false);
        assert.strictEqual(rclones(dir), 0);
      } finally { other.kill('SIGKILL'); }
    });

    await step('rclone crashes: folder is freed and mounts again', async (dir, use) => {
      use(dir);
      const m = novo();
      let unexpected = 0;
      m.onUnexpectedExit = () => { unexpected++; };
      await m.mount({ mountPoint: dir, port, token });
      m.proc.kill('SIGKILL');
      for (let i = 0; i < 50 && !unexpected; i++) await sleep(100);
      assert.strictEqual(unexpected, 1);
      assert.strictEqual(await isMounted(dir), false, 'a dead mount was left behind');
      assert.strictEqual(m.letter, null);
      await m.mount({ mountPoint: dir, port, token });
      assert.deepStrictEqual(await fsp.readdir(dir), ['Folder']);
      await m.unmount();
    });

    for (const deadRclone of [false, true]) {
      await step(`app crashes ${deadRclone ? 'together with rclone (dead mount)' : 'and rclone keeps running'}: next start recovers`, async (dir, use) => {
        use(dir);
        const child = spawn(process.execPath, [__filename, 'crash-child', dir, cacheDir, port, token], { stdio: ['ignore', 'pipe', 'inherit'] });
        await new Promise((ok, no) => { child.stdout.on('data', (d) => String(d).includes('MOUNTED') && ok()); child.on('exit', () => no(new Error('child ended early'))); });
        child.kill('SIGKILL');
        await sleep(300);
        assert.strictEqual(rclones(dir), 1, 'expected a leftover rclone');
        if (deadRclone) {
          execFileSync('pkill', ['-KILL', '-f', `mount :webdav: ${dir} `]);
          await sleep(300);
          await assert.rejects(fsp.stat(dir), { code: 'ENOTCONN' });
        }
        const m = novo();
        await m.mount({ mountPoint: dir, port, token });
        assert.strictEqual(rclones(dir), 1);
        assert.deepStrictEqual(await fsp.readdir(dir), ['Folder']);
        await m.unmount();
        assert.strictEqual(await isMounted(dir), false);
      });
    }

    await step('a live mount that is not ours is left alone', async (dir, use) => {
      use(dir);
      const owner = novo({ cacheDir: path.join(base, 'cache-other') });
      await owner.mount({ mountPoint: dir, port, token });
      await assert.rejects(novo().mount({ mountPoint: dir, port, token }), /already in use by another mount \(fuse\.rclone\)/);
      assert.deepStrictEqual(await fsp.readdir(dir), ['Folder']);
      await owner.unmount();
      await assert.rejects(novo().mount({ mountPoint: '/proc', port, token }), /already in use by another mount \(proc\)/);
    });

    await step('mount folder reached through a symlink', async (dir, use) => {
      use(dir);
      const real = path.join(base, 'real folder');
      fs.mkdirSync(real);
      fs.symlinkSync(real, dir);
      const m = novo();
      await m.mount({ mountPoint: dir, port, token });
      assert.deepStrictEqual(await fsp.readdir(dir), ['Folder']);
      await m.unmount();
      assert.strictEqual(await isMounted(real), false);
    });

    await step('files saved just before unmounting are sent', async (dir, use) => {
      use(dir);
      for (const [i, comCache] of [true, false, false].entries()) {
        const m = novo();
        const p = `/just-saved-${i}-${comCache ? 'cache' : 'direct'}.txt`;
        await m.mount({ mountPoint: dir, port, token, comCache, cacheSizeGB: 1 });
        await fsp.writeFile(path.join(dir, p), 'before');
        const h = await fsp.open(path.join(dir, p), 'r+'); // how editors save in place
        await h.write(Buffer.from('AFTER!'), 0, 6, 0);
        await h.close();
        await m.unmount();
        assert.strictEqual(content(p), 'AFTER!', `${p} did not reach the server`);
      }
    });

    await step('clear errors: files in the folder, rclone that cannot start', async (dir, use) => {
      use(dir);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'mine.txt'), 'x');
      await assert.rejects(novo().mount({ mountPoint: dir, port, token }), /is not empty/);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'mine.txt'), 'utf8'), 'x');
      fs.rmSync(path.join(dir, 'mine.txt'));
      const bad = path.join(base, 'not-executable');
      fs.writeFileSync(bad, 'x', { mode: 0o644 });
      await assert.rejects(novo({ rclonePath: bad }).mount({ mountPoint: dir, port, token }), /could not mount.*EACCES/);
    });
    console.log('test-mount-linux-fuse: OK (real FUSE mounts)');
  } catch (e) {
    console.error(log.slice(-30).join('\n'));
    throw e;
  } finally {
    for (const d of mounted) { try { execFileSync('fusermount3', ['-uz', d], { stdio: 'ignore' }); } catch {} }
    await server.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function skip(why) {
  if (process.env.T2D_REQUIRE_FUSE) throw new Error(`FUSE test required but not possible: ${why}`);
  console.log(`test-mount-linux-fuse: SKIPPED, no real mount was tested (${why})`);
}
