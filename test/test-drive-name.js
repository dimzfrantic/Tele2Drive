'use strict';
// Custom drive name: cleaning rules and when a remount is needed.
const assert = require('assert');
const { cleanDriveName } = require('../src/mount');
const { Engine } = require('../src/engine');

assert.strictEqual(cleanDriveName(undefined), 'Tele2Drive');
assert.strictEqual(cleanDriveName('   '), 'Tele2Drive');
assert.strictEqual(cleanDriveName(' MaheshVideos '), 'MaheshVideos');
assert.strictEqual(cleanDriveName('My:Vid/eos*?'), 'MyVideos');
assert.strictEqual(cleanDriveName('x'.repeat(50)).length, 32);

let saved = 0;
const e = { config: {}, mounter: { letter: 'T', mode: 'rclone' }, saveConfig: () => { saved++; }, _emit: () => {} };
const set = (n) => Engine.prototype.setDriveName.call(e, n);
assert.strictEqual(set('Tele2Drive'), false);
assert.strictEqual(set('MaheshVideos'), true);
assert.strictEqual(e.config.driveName, 'MaheshVideos');
assert.strictEqual(set('MaheshVideos'), false);
assert.strictEqual(saved, 1);
e.mounter.letter = null;
assert.strictEqual(set('Other'), false);
console.log('test-drive-name: OK');
