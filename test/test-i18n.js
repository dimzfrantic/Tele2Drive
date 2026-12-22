'use strict';
const assert = require('assert');
const { idiomaDe, formatLogTime, traduzLog, traduzErro } = require('../src/i18n');

assert.strictEqual(idiomaDe(undefined), 'en');
assert.strictEqual(idiomaDe('de'), 'de');
assert.strictEqual(idiomaDe('fr'), 'en');

const d = new Date(2026, 11, 22, 15, 5, 9);
assert.strictEqual(formatLogTime(d, 'de'), '22.12.2026, 15:05:09');
assert.match(formatLogTime(d, 'en'), /12\/22\/2026/);
assert.match(formatLogTime(d, 'en'), /PM|AM/);

assert.strictEqual(traduzLog('Drive unmounted.', 'en'), 'Drive unmounted.');
assert.strictEqual(traduzLog('Drive unmounted.', 'de'), 'Laufwerk getrennt.');
assert.strictEqual(traduzLog('Volume mounted at /Users/basti/Tele2Drive (nfs).', 'de'), 'Volume eingebunden unter /Users/basti/Tele2Drive (nfs).');
assert.strictEqual(traduzErro('Wrong code.', 'de'), 'Falscher Code.');
assert.strictEqual(traduzLog('Folder "Fotos" deleted. Channel "Fotos" was deleted on Telegram.', 'de'), 'Ordner "Fotos" gelöscht. Kanal "Fotos" wurde auf Telegram gelöscht.');

console.log('OK: language default, German 24h log time, translated log lines');
