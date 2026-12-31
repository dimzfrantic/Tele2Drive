'use strict';
// Opens the finished Linux packages and checks what a user would get.
//   node build/verify-linux.js [--public] [--launch]
// Contents, CPU, permissions, menu entry, dependencies and shared libraries of the AppImage, deb
// and tar.gz. Then the code and the rclone inside each package serve WebDAV and mount a real FUSE
// folder. --launch also starts each app (needs a display, e.g. xvfb-run), checks its first-run
// screen and stops it.
// Needs: Node 22, dpkg-deb, tar, readelf, ldd and FUSE.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');
const { ARCH, VERSION, elfArch } = require('./rclone-linux');

const root = path.join(__dirname, '..');
const pub = process.argv.includes('--public');
const dist = path.join(root, pub ? 'dist-public' : 'dist');
const name = pub ? 'tele2drive-public' : 'tele2drive';
const arch = ARCH[process.arch];
const out = (cmd, args, opts) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26, ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath || e.path, e.name));

function open(file, to) {
  if (file.endsWith('.deb')) {
    out('dpkg-deb', ['-x', file, to]);
    assert.strictEqual(out('dpkg-deb', ['-f', file, 'Package']).trim(), name);
    const depends = out('dpkg-deb', ['-f', file, 'Depends']);
    for (const lib of ['fuse3', 'libgtk-3-0', 'libnss3', 'libasound2', 'libgbm1', 'libsecret-1-0']) assert.ok(depends.includes(lib), `the deb does not depend on ${lib}`);
  } else if (file.endsWith('.AppImage')) {
    assert.ok(fs.statSync(file).mode & 0o100, 'the AppImage is not executable');
    assert.strictEqual(elfArch(file), arch);
    // The old dynamic runtime needs FUSE 2 (libfuse.so.2), which current distributions do not install.
    assert.ok(!out('readelf', ['-d', file]).includes('NEEDED'), 'the AppImage runtime is not static');
    out(file, ['--appimage-extract'], { cwd: to });
  } else out('tar', ['-xzf', file, '-C', to]);
}

/** Asks the running window, over DevTools, whether the first-run screen works. */
async function checkWindow(port) {
  let page = null;
  for (let i = 0; i < 50 && !page; i++) {
    try { page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'); } catch {}
    if (!page) await sleep(200);
  }
  assert.ok(page, 'the app opened no window');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('DevTools refused the connection')); });
  const expression = `(async () => {
    const r = await window.api.estado();
    const seen = (id) => document.getElementById(id).offsetParent !== null;
    return { ok: r.ok, platform: r.data.platform, fuse: r.data.winfsp, rclone: r.data.rclone, keyForm: seen('passoChave'), login: seen('telaLogin') };
  })()`;
  let got = null;
  for (let i = 0; i < 25; i++) {
    got = await new Promise((ok) => {
      ws.onmessage = (e) => ok(JSON.parse(e.data).result);
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
    got = got && got.exceptionDetails ? got.exceptionDetails.exception.description : got && got.result.value;
    if (got && got.keyForm) break;
    await sleep(200);
  }
  ws.close();
  assert.deepStrictEqual(got, { ok: true, platform: 'linux', fuse: true, rclone: true, keyForm: true, login: true }, 'the first-run screen does not work');
}

async function launch(exe, tmp) {
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const env = { ...process.env, HOME: home };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']) delete env[k];
  // Containers and CI machines have no setuid sandbox helper; T2D_NO_SANDBOX is for them only.
  const app = spawn(exe, ['--remote-debugging-port=0', ...(process.env.T2D_NO_SANDBOX ? ['--no-sandbox'] : [])], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  app.stdout.on('data', (d) => { text += d; });
  app.stderr.on('data', (d) => { text += d; });
  const ended = new Promise((r) => app.on('exit', (code, signal) => r({ code, signal })));
  const config = path.join(home, '.config', name);
  const log = path.join(home, '.local', 'share', name, 'registro.log');
  try {
    for (let i = 0; i < 100 && !(fs.existsSync(log) && /Starting v/.test(fs.readFileSync(log, 'utf8'))); i++) await sleep(200);
    assert.ok(fs.existsSync(log), `no log file after 20 s. Output:\n${text}`);
    for (let i = 0; i < 50 && !/DevTools listening on/.test(text); i++) await sleep(200);
    const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(text);
    assert.ok(port, `no DevTools address. Output:\n${text}`);
    if (pub) await checkWindow(port[1]); // the personal build has a key inside and would contact Telegram's login
    await sleep(2000);
    assert.strictEqual(app.exitCode, null, `the app closed by itself. Output:\n${text}`);
    assert.strictEqual(fs.statSync(config).mode & 0o077, 0, 'the settings folder is open to other users');
    app.kill('SIGTERM');
    const r = await Promise.race([ended, sleep(15000).then(() => null)]);
    assert.ok(r, 'the app ignored SIGTERM');
    assert.strictEqual(r.code, 0, `exit after SIGTERM: ${JSON.stringify(r)}\n${text}`);
  } finally { if (app.exitCode === null) app.kill('SIGKILL'); }
}

async function check(file) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-pkg-'));
  try {
    const dir = path.join(tmp, 'x');
    fs.mkdirSync(dir);
    open(file, dir);
    const files = walk(dir);
    const one = (end) => { const f = files.filter((x) => x.endsWith(end)); assert.strictEqual(f.length, 1, `${end}: found ${f.length}`); return f[0]; };

    const asar = one('/resources/app.asar');
    const appDir = path.dirname(path.dirname(asar));
    const exe = path.join(appDir, name);
    assert.ok(fs.existsSync(exe), `${exe} not found`);
    const rclone = one('/resources/vendor/rclone');
    for (const f of [exe, rclone]) {
      assert.strictEqual(elfArch(f), arch, `${f} is not a Linux ${arch} executable`);
      assert.strictEqual(fs.statSync(f).mode & 0o555, 0o555, `${f} is not executable by everyone`);
    }
    assert.match(out(rclone, ['version', '--config', '/dev/null']), new RegExp(`^rclone ${VERSION}\\n`));
    assert.deepStrictEqual(files.filter((f) => /\.(exe|dll|msi)$/i.test(f)), [], 'Windows files in a Linux package');
    if (pub) assert.ok(!out(process.execPath, [require.resolve('@electron/asar/bin/asar.js'), 'list', asar]).includes('chave-api.dat'), 'app key inside the public build');
    const missing = out('ldd', [exe]).split('\n').filter((l) => l.includes('not found'));
    assert.deepStrictEqual(missing, [], 'missing shared libraries');
    if (!file.endsWith('.tar.gz')) {
      const entry = files.find((f) => f.endsWith('.desktop'));
      if (file.endsWith('.deb')) assert.strictEqual(path.basename(entry), pub ? 'Tele2Drive-Public.desktop' : 'Tele2Drive.desktop');
      const desktop = fs.readFileSync(entry, 'utf8');
      for (const re of [/^Exec=.+/m, /^Icon=.+/m, /^Categories=Utility;/m, /^Name=Tele2Drive/m]) assert.match(desktop, re);
      assert.ok(files.some((f) => /icons\/hicolor\/.*\.png$/.test(f)), 'no application icon');
    }

    const t = spawnSync(exe, [path.join(root, 'test', 'test-mount-linux-fuse.js')], {
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', T2D_REQUIRE_FUSE: '1', T2D_SRC: path.join(asar, 'src'), T2D_RCLONE: rclone },
    });
    assert.strictEqual(t.status, 0, `FUSE test inside the package failed:\n${t.stdout}${t.stderr}`);
    if (process.argv.includes('--launch')) await launch(file.endsWith('.AppImage') ? file : exe, tmp);
    return path.basename(file);
  } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
}

(async () => {
  const files = ['.AppImage', '.deb', '.tar.gz'].map((end) => {
    const f = fs.readdirSync(dist).filter((n) => n.endsWith(end));
    assert.strictEqual(f.length, 1, `expected one ${end} in ${dist}, found ${f.length}`);
    return path.join(dist, f[0]);
  });
  const results = await Promise.allSettled(files.map(check));
  results.forEach((r, i) => console.log(r.status === 'fulfilled' ? `OK: ${r.value}` : `FAILED: ${path.basename(files[i])}\n${r.reason.message}`));
  process.exit(results.every((r) => r.status === 'fulfilled') ? 0 : 1);
})().catch((e) => { console.error(e.message); process.exit(1); });
