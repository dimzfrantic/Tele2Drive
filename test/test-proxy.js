'use strict';
const assert = require('assert');
const { normalisiereProxy, gramProxy, proxyFuerUi } = require('../src/proxy');

assert.deepStrictEqual(gramProxy({ an: false }), undefined);
assert.deepStrictEqual(gramProxy(normalisiereProxy({ an: true, art: 'socks5', host: '127.0.0.1', port: 9050, user: 'a', pass: 'b' })), {
  ip: '127.0.0.1', port: 9050, socksType: 5, username: 'a', password: 'b',
});
assert.deepStrictEqual(gramProxy(normalisiereProxy({ an: true, art: 'mtproxy', host: 'proxy.example', port: 443, secret: 'abcd' })), {
  ip: 'proxy.example', port: 443, secret: 'abcd', MTProxy: true,
});
assert.throws(() => normalisiereProxy({ an: true, host: '', port: 1080 }), /proxy host/);
assert.throws(() => normalisiereProxy({ an: true, art: 'mtproxy', host: 'x', port: 443, secret: '' }), /MTProxy secret/);
const ui = proxyFuerUi({ an: true, art: 'socks5', host: 'h', port: 1080, user: 'u', pass: 'geheim', secret: '' });
assert.strictEqual(ui.passGesetzt, true);
assert.strictEqual(ui.pass, undefined);
console.log('OK: proxy parse, GramJS mapping, UI without secrets');
