'use strict';
const assert = require('assert');
const path = require('path');
const { laufwerkRelativ } = require('../src/engine');
const { traduzErro, traduzLog } = require('../src/i18n');

const mount = '/Users/basti/Tele2Drive';
assert.strictEqual(laufwerkRelativ(path.join(mount, 'Fotos', 'a.jpg'), mount), '/Fotos/a.jpg');
assert.throws(() => laufwerkRelativ('/Users/basti/Documents/a.jpg', mount), /Tele2Drive volume/);
assert.throws(() => laufwerkRelativ(mount, mount), /not a folder/);
assert.throws(() => laufwerkRelativ(path.join(mount, 'a.jpg'), ''), /Mount the drive first/);

assert.strictEqual(traduzErro('Mount the drive first.', 'de'), 'Bitte zuerst das Laufwerk einbinden.');
assert.strictEqual(traduzLog('Shared file notes.txt with Ada.', 'de'), 'Datei notes.txt mit Ada geteilt.');
assert.strictEqual(traduzLog('Sharing file notes.txt...', 'de'), 'Datei notes.txt wird geteilt...');

console.log('OK: share path mapping and German share messages');
