'use strict';
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { helperPfad } = require('../src/auth-mac');
const { Engine } = require('../src/engine');

const bin = helperPfad();
assert.ok(fs.existsSync(bin), 'auth helper missing; run node build/bauen-auth.js');
assert.strictEqual(execFileSync(bin, ['--probe'], { encoding: 'utf8' }).trim(), 'ok');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdauth-'));
const hash = 'ab'.repeat(16);
const e = new Engine({
  dataDir: tmp,
  rclonePath: 'x',
  config: { apiId: '12345', apiHash: hash },
  saveConfig: () => {},
});
const stand = e.apiKeySource();
assert.strictEqual(stand.hashEnde, hash.slice(-4));
assert.ok(!JSON.stringify(stand).includes(hash), 'state must not carry the full api_hash');
assert.strictEqual(e.apiHashKlar(), hash);
console.log('OK: auth helper probe, api_hash stays hidden until requested');
