'use strict';
// Linux-specific unit tests (runs on any OS for pure helpers; exercises Linux mount checks on Linux).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  Mounter,
  fuseInstalled,
  winfspInstalled,
  findRclone,
  defaultMountPoint,
  isMountPointMounted,
  freeLetters,
} = require('../src/mount');
const autostart = require('../src/autostart');
const { Engine } = require('../src/engine');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdlinux-'));

(async () => {
  // 1) /proc/mounts parsing including octal escapes for spaces
  const fakeMounts = path.join(tmp, 'mounts');
  fs.writeFileSync(fakeMounts, [
    'tmpfs /run tmpfs rw,nosuid 0 0',
    'tele2drive: /home/test/My\\040Drive fuse.rclone rw,nosuid,nodev 0 0',
    'tele2drive: /tmp/plain-mount fuse.rclone rw 0 0',
    '',
  ].join('\n'));
  assert.strictEqual(await isMountPointMounted('/home/test/My Drive', fakeMounts), true);
  assert.strictEqual(await isMountPointMounted('/tmp/plain-mount/', fakeMounts), true);
  assert.strictEqual(await isMountPointMounted('/tmp/not-mounted', fakeMounts), false);
  assert.strictEqual(await isMountPointMounted('/tmp/plain', fakeMounts), false, 'prefix must not false-match');
  console.log('OK: isMountPointMounted parses /proc/mounts and escaped spaces accurately');

  // 2) defaultMountPoint and freeLetters
  assert.strictEqual(defaultMountPoint(), path.join(os.homedir(), 'Tele2Drive'));
  if (process.platform !== 'win32') {
    assert.strictEqual(winfspInstalled(), false);
    assert.deepStrictEqual(await freeLetters(), []);
  }
  console.log('OK: defaultMountPoint and platform guards');

  // 3) rclone config file written with 0600 permissions and removed on unmount
  const cacheDir = path.join(tmp, 'cache');
  const mounter = new Mounter({ rclonePath: path.join(__dirname, '..', 'vendor', 'rclone'), cacheDir });
  const confPath = mounter._writeMountConf({ port: 12345, token: 'secret-token-xyz' });
  const content = fs.readFileSync(confPath, 'utf8');
  assert.ok(content.includes('url = http://127.0.0.1:12345/'));
  assert.ok(content.includes('bearer_token = secret-token-xyz'));
  assert.ok(content.includes('[tele2drive]'));
  if (process.platform !== 'win32') {
    const mode = fs.statSync(confPath).mode & 0o777;
    assert.strictEqual(mode, 0o600, `rclone conf mode should be 0600, got ${mode.toString(8)}`);
    const dirMode = fs.statSync(cacheDir).mode & 0o777;
    assert.strictEqual(dirMode, 0o700, `cache dir mode should be 0700, got ${dirMode.toString(8)}`);
  }
  mounter._removeMountConf();
  assert.strictEqual(fs.existsSync(confPath), false, 'config file must be cleaned up');
  console.log('OK: rclone config uses 0600 mode and is removed on cleanup');

  // 4) cancelarPendente uses POSIX paths and blocks traversal
  if (process.platform !== 'win32') {
    const mp = path.join(tmp, 'fake-mount');
    fs.mkdirSync(path.join(mp, 'Folder'), { recursive: true });
    const f = path.join(mp, 'Folder', 'item.bin');
    fs.writeFileSync(f, 'abc');
    mounter.mountPoint = mp;
    assert.strictEqual(await mounter.cancelarPendente('Folder/item.bin'), true);
    assert.strictEqual(fs.existsSync(f), false, 'cancelarPendente should unlink POSIX path');
    assert.strictEqual(await mounter.cancelarPendente('Folder/missing.bin'), true, 'ENOENT is treated as cancelled');
    await assert.rejects(() => mounter.cancelarPendente('../outside.bin'), /Invalid upload path/);
    mounter.mountPoint = null;
    console.log('OK: cancelarPendente handles POSIX paths and rejects traversal');
  }

  // 5) Non-empty mount folder is refused on Linux
  if (process.platform === 'linux') {
    const nonEmpty = path.join(tmp, 'non-empty');
    fs.mkdirSync(nonEmpty);
    fs.writeFileSync(path.join(nonEmpty, 'keep.txt'), 'do not hide');
    await assert.rejects(
      () => mounter.mount({ mountPoint: nonEmpty, port: 12345, token: 't' }),
      /not empty/i
    );
    assert.strictEqual(fs.existsSync(path.join(nonEmpty, 'keep.txt')), true);
    console.log('OK: non-empty mount directory is refused without hiding user files');
  }

  // 6) findRclone finds bundled binary or PATH binary
  if (process.platform === 'linux') {
    const bundled = path.join(__dirname, '..', 'vendor', 'rclone');
    if (fs.existsSync(bundled)) {
      assert.strictEqual(findRclone(bundled), bundled);
    }
    assert.strictEqual(typeof fuseInstalled(), 'boolean');
    console.log('OK: findRclone and fuseInstalled checks (fuse:', fuseInstalled(), ')');
  }

  // 7) XDG autostart .desktop management
  const fakeEnv = { XDG_CONFIG_HOME: path.join(tmp, 'xdg-config') };
  assert.strictEqual(autostart.isAutostartEnabled({ env: fakeEnv }), false);
  const quoteTest = autostart.quoteExecArg('/opt/My App/tele2drive');
  assert.strictEqual(quoteTest, '"/opt/My App/tele2drive"');
  assert.strictEqual(autostart.quoteExecArg('/usr/bin/tele2drive'), '/usr/bin/tele2drive');
  autostart.setAutostart(true, {
    execPath: '/opt/My App/tele2drive',
    args: ['--oculto'],
    icon: '/opt/My App/icon.png',
    env: fakeEnv,
  });
  assert.strictEqual(autostart.isAutostartEnabled({ env: fakeEnv }), true);
  const desktopFile = autostart.desktopFilePath(undefined, fakeEnv);
  const desktopTxt = fs.readFileSync(desktopFile, 'utf8');
  assert.ok(desktopTxt.includes('Exec="/opt/My App/tele2drive" --oculto'));
  assert.ok(desktopTxt.includes('X-GNOME-Autostart-enabled=true'));
  assert.strictEqual(autostart.isAutostartEnabled({ variant: 'public', env: fakeEnv }), false, 'public variant uses separate .desktop file');
  autostart.setAutostart(false, { env: fakeEnv });
  assert.strictEqual(autostart.isAutostartEnabled({ env: fakeEnv }), false);
  console.log('OK: XDG autostart .desktop creation, quoting, variant separation, removal');

  // 8) Engine exposes Linux state fields cleanly
  const e = new Engine({ dataDir: path.join(tmp, 'data'), rclonePath: path.join(__dirname, '..', 'vendor', 'rclone'), config: {} });
  const st = e.state();
  assert.strictEqual(st.platform, process.platform);
  assert.strictEqual(st.mountPoint, defaultMountPoint());
  assert.strictEqual(st.defaultMountPoint, defaultMountPoint());
  assert.strictEqual(typeof st.fuse, 'boolean');
  assert.strictEqual(st.mounted, null);
  console.log('OK: Engine state exposes Linux mount fields');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL LINUX TESTS OK');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
