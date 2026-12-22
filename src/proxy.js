'use strict';

function sauberHost(host) {
  return String(host || '').trim().replace(/^\[|\]$/g, '');
}

function normalisiereProxy(roh) {
  if (!roh || !roh.an) return { an: false, art: 'socks5', host: '', port: 1080, user: '', pass: '', secret: '' };
  const art = roh.art === 'mtproxy' ? 'mtproxy' : roh.art === 'socks4' ? 'socks4' : 'socks5';
  const host = sauberHost(roh.host);
  const port = Number(roh.port);
  if (!host) throw new Error('Enter the proxy host.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Proxy port must be between 1 and 65535.');
  if (art === 'mtproxy') {
    const secret = String(roh.secret || '').trim();
    if (!secret) throw new Error('Enter the MTProxy secret.');
    return { an: true, art, host, port, user: '', pass: '', secret };
  }
  return {
    an: true,
    art,
    host,
    port,
    user: String(roh.user || '').trim(),
    pass: String(roh.pass || ''),
    secret: '',
  };
}

function gramProxy(roh) {
  if (!roh || !roh.an) return undefined;
  const p = normalisiereProxy(roh);
  if (p.art === 'mtproxy') return { ip: p.host, port: p.port, secret: p.secret, MTProxy: true };
  return {
    ip: p.host,
    port: p.port,
    socksType: p.art === 'socks4' ? 4 : 5,
    username: p.user || undefined,
    password: p.pass || undefined,
  };
}

function proxyFuerUi(roh) {
  const p = roh && roh.an ? roh : { an: false, art: 'socks5', host: '', port: 1080, user: '', pass: '', secret: '' };
  return {
    an: !!p.an,
    art: p.art === 'mtproxy' ? 'mtproxy' : p.art === 'socks4' ? 'socks4' : 'socks5',
    host: p.host || '',
    port: p.port || 1080,
    user: p.user || '',
    passGesetzt: !!p.pass,
    secretGesetzt: !!p.secret,
  };
}

module.exports = { normalisiereProxy, gramProxy, proxyFuerUi };
