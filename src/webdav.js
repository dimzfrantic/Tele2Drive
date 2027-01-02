'use strict';
// Servidor WebDAV local (127.0.0.1) que expõe o índice + Telegram como sistema de arquivos.
// O rclone (com WinFsp) monta este servidor como letra de unidade no Windows.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm, keyOf, parentOf, baseOf, tagParte: tagMsg } = require('./index-store');

const PART_SIZE = (parseInt(process.env.TELEDRIVE_PART_MB, 10) || 1900) * 1024 * 1024; // fati o upload em mensagens do Telegram; ajustavel via env, default historico 1900 MB
const FAKE_TOTAL = 1024 ** 5; // 1 PB: o Windows mostra a unidade como "infinita"

const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const hrefOf = (p, isDir) => {
  const enc = p.split('/').map((s) => encodeURIComponent(s)).join('/');
  return isDir && !enc.endsWith('/') ? enc + '/' : enc;
};

const MIME = { '.txt': 'text/plain', '.html': 'text/html', '.json': 'application/json', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg', '.pdf': 'application/pdf', '.zip': 'application/zip' };

const MAC_JUNK = new Set(['.DS_Store', '.localized', '.Spotlight-V100', '.Trashes', '.fseventsd', '.TemporaryItems', '.DocumentRevisions-V100', '.apdisk']);
const ehMacMuell = (p) => {
  const b = baseOf(p);
  return MAC_JUNK.has(b) || b.startsWith('._');
};
const JUNK_DATEI_MAX = 256 * 1024;
const JUNK_SUMME_MAX = 1024 * 1024;

const tagParte = (x) => (x.chat ? `${x.chat.type[0]}${x.chat.id || ''}.${x.msgId}` : x.msgId);

class DriveServer {
  /**
   * @param {object} o
   * @param {import('./index-store').IndexStore} o.index
   * @param {object} o.storage  backend com uploadFile/readRange/deleteMessages
   * @param {string} [o.tmpDir] (não usado: o envio é direto, sem arquivo temporário)
   * @param {string} [o.token]  token Bearer exigido (rclone envia)
   * @param {number} [o.partSize] tamanho máximo de cada parte (padrão PART_SIZE; usado nos testes)
   */
  constructor({ index, storage, tmpDir, token, log, onActivity, ganchos, partSize }) {
    this.index = index;
    this.ganchos = ganchos || {}; // canalPara, aoCriarPasta, aoMover, antesDeApagar, pastaCanal (pastas = canais)
    this.storage = storage;
    this.token = token || null;
    this.log = log || (() => {});
    this.onActivity = onActivity || (() => {});
    this.partSize = Math.max(1, Number(partSize) || PART_SIZE);
    this.server = null;
    this.port = 0;
    this.carenciaApagar = 2 * 60 * 1000; // versão antiga de um arquivo substituído: apaga depois de 2 min
    this.carenciaPasta = 10 * 1000; // file deleted inside a folder-channel: wait this long for the folder's own DELETE
    this._adiados = new Map(); // folder key -> {parts, timer}: deletions waiting for carenciaPasta
    this.active = new Map(); // id -> {type, name, done, total}
    this.falhas = new Map(); // id -> {id, name, total, done, error, at} (uploads that failed, shown in Transfers)
    // Direct mode: after the user cancels from the app, rclone retries the same PUT. Remember the
    // path briefly so the retry is refused (403, not retried) instead of quietly uploading the file.
    this.cancelados = new Map(); // path -> expiry (ms)
    this.carenciaCancelado = 20000;
    this._junk = new Map(); // macOS helper files stay local and never go to Telegram
  }

  listen(port = 0) {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handle(req, res).catch((e) => this._fail(res, e)));
      this.server.requestTimeout = 0;
      this.server.headersTimeout = 60000;
      this.server.keepAliveTimeout = 30000;
      this.server.on('error', reject);
      this.server.listen(port, '127.0.0.1', () => { this.port = this.server.address().port; resolve(this.port); });
    });
  }

  close() {
    return new Promise((resolve) => {
      const s = this.server;
      if (!s) return resolve();
      this.server = null;
      let done = false;
      const fim = () => { if (!done) { done = true; clearTimeout(t); resolve(); } };
      // A client that gave up mid-upload can leave a half-open socket behind; never let that
      // block quitting the app (or a test) forever.
      const t = setTimeout(() => { try { if (typeof s.closeAllConnections === 'function') s.closeAllConnections(); } catch {} fim(); }, 1500);
      try { if (typeof s.closeIdleConnections === 'function') s.closeIdleConnections(); } catch {}
      try { s.close(fim); } catch { fim(); }
    });
  }

  _fail(res, e) {
    if (e && e.cancelado) {
      // Cancelled by the user (Transfers card) or by the client dropping the connection: the socket
      // is usually already gone, so there is nothing to answer.
      if (!res.destroyed && !res.writableEnded) { try { res.writeHead(499, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Upload cancelled'); } catch { /* socket gone */ } }
      return;
    }
    const map = { ENOENT: 404, EEXIST: 412, EISDIR: 405, ENOTDIR: 409, EPERM: 403, EACCES: 403, EINVAL: 400 };
    const code = map[e.code] || 500;
    if (code === 500) this.log('Error:', e.stack || e.message);
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); }
    res.end(String(e.message || e));
  }

  /** Keeps a failed upload visible in the Transfers card until the user dismisses it or copies the file again. */
  _registrarFalha(p, total, done, error) {
    const name = baseOf(p);
    const id = crypto.randomBytes(4).toString('hex');
    this.falhas.set(id, { id, name, total: total || 0, done: done || 0, error: String(error || 'Upload failed').slice(0, 300), at: Date.now() });
    while (this.falhas.size > 20) this.falhas.delete(this.falhas.keys().next().value);
    this.onActivity();
  }

  falhasLista() {
    const limite = Date.now() - 24 * 60 * 60 * 1000;
    for (const [id, f] of this.falhas) if (f.at < limite) this.falhas.delete(id);
    return [...this.falhas.values()].sort((a, b) => b.at - a.at);
  }

  descartarFalha(id) {
    const ok = this.falhas.delete(id);
    if (ok) this.onActivity();
    return ok;
  }

  _track(type, name, total) {
    const id = crypto.randomBytes(4).toString('hex');
    const t = { id, type, name, done: 0, total, started: Date.now() };
    this.active.set(id, t);
    this.onActivity();
    return t;
  }
  _untrack(t) { this.active.delete(t.id); this.onActivity(); }

  _pathOf(req) {
    const u = new URL(req.url, 'http://x');
    let p;
    try { p = decodeURIComponent(u.pathname); } catch { p = u.pathname; }
    return norm(p);
  }

  async _handle(req, res) {
    if (this.token) {
      const auth = req.headers.authorization || '';
      if (auth !== `Bearer ${this.token}`) { res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }); return res.end(); }
    }
    const p = this._pathOf(req);
    if (process.platform === 'darwin' && ehMacMuell(p)) return this._handleJunk(req, res, p);
    res.setHeader('DAV', '1,2');
    res.setHeader('MS-Author-Via', 'DAV');
    switch (req.method) {
      case 'OPTIONS':
        res.writeHead(200, { Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK' });
        return res.end();
      case 'PROPFIND': return this._propfind(req, res, p);
      case 'PROPPATCH': return this._proppatch(req, res, p);
      case 'GET': case 'HEAD': return this._get(req, res, p);
      case 'PUT': return this._put(req, res, p);
      case 'DELETE': return this._delete(req, res, p);
      case 'MKCOL': return this._mkcol(req, res, p);
      case 'MOVE': case 'COPY': return this._moveCopy(req, res, p);
      case 'LOCK': return this._lock(req, res, p);
      case 'UNLOCK': res.writeHead(204); return res.end();
      default: res.writeHead(405); return res.end();
    }
  }

  _readBody(req) {
    return new Promise((resolve) => { const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => resolve(Buffer.concat(ch).toString('utf8'))); });
  }

  _propXml(node) {
    const isDir = node.type === 'dir';
    const mtime = new Date(node.mtime || Date.now()).toUTCString();
    const ctime = new Date(node.ctime || node.mtime || Date.now()).toISOString();
    const name = node.path === '/' ? 'Tele2Drive' : baseOf(node.path);
    let props = `<D:displayname>${esc(name)}</D:displayname><D:getlastmodified>${mtime}</D:getlastmodified><D:creationdate>${ctime}</D:creationdate>`;
    if (isDir) {
      props += '<D:resourcetype><D:collection/></D:resourcetype>';
      if (node.path === '/') {
        const used = this.index.stats().bytes;
        props += `<D:quota-used-bytes>${used}</D:quota-used-bytes><D:quota-available-bytes>${FAKE_TOTAL - used}</D:quota-available-bytes>`;
      }
    } else {
      const ext = path.extname(node.path).toLowerCase();
      props += `<D:resourcetype/><D:getcontentlength>${node.size || 0}</D:getcontentlength><D:getcontenttype>${MIME[ext] || 'application/octet-stream'}</D:getcontenttype><D:getetag>"${(node.parts || []).map(tagParte).join('-')}-${node.size}"</D:getetag>`;
    }
    props += '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>';
    return `<D:response><D:href>${esc(hrefOf(node.path, isDir))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  }

  _junkSumme() {
    let n = 0;
    for (const item of this._junk.values()) n += item.data.length;
    return n;
  }

  _junkKuerzen() {
    while (this._junk.size > 64 || this._junkSumme() > JUNK_SUMME_MAX) {
      const first = this._junk.keys().next().value;
      if (first === undefined) break;
      this._junk.delete(first);
    }
  }

  async _handleJunk(req, res, p) {
    if (req.method === 'PUT') {
      let body = await new Promise((resolve) => { const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => resolve(Buffer.concat(ch))); });
      if (body.length > JUNK_DATEI_MAX) body = body.subarray(0, JUNK_DATEI_MAX);
      this._junk.delete(p);
      this._junk.set(p, { data: body, mtime: Date.now() });
      this._junkKuerzen();
      res.writeHead(201);
      return res.end();
    }
    if (req.method === 'DELETE') { this._junk.delete(p); res.writeHead(204); return res.end(); }
    if (req.method === 'PROPPATCH' || req.method === 'LOCK' || req.method === 'UNLOCK') {
      req.resume();
      res.writeHead(req.method === 'LOCK' ? 200 : 204);
      return res.end();
    }
    const item = this._junk.get(p);
    if (!item) { req.resume(); res.writeHead(404); return res.end(); }
    if (req.method === 'PROPFIND') {
      await this._readBody(req);
      const node = { path: p, type: 'file', size: item.data.length, mtime: item.mtime, parts: [] };
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      return res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${this._propXml(node)}</D:multistatus>`);
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': item.data.length, 'Last-Modified': new Date(item.mtime).toUTCString() });
      return res.end(req.method === 'HEAD' ? '' : item.data);
    }
    req.resume();
    res.writeHead(405);
    res.end();
  }

  async _propfind(req, res, p) {
    await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const depth = req.headers.depth === '0' ? 0 : 1;
    let xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
    xml += this._propXml(node);
    if (depth > 0 && node.type === 'dir') {
      const filhos = this.index.list(p).filter((c) => process.platform !== 'darwin' || !ehMacMuell(c.path));
      for (const c of filhos) xml += this._propXml(c);
      if (process.platform === 'darwin') {
        const prefix = p === '/' ? '/' : p + '/';
        for (const [jp, item] of this._junk) {
          if (jp.startsWith(prefix) && !jp.slice(prefix.length).includes('/')) {
            xml += this._propXml({ path: jp, type: 'file', size: item.data.length, mtime: item.mtime, parts: [] });
          }
        }
      }
      if (this.ganchos.aoListar) { try { this.ganchos.aoListar(filhos.filter((c) => c.type === 'file')); } catch {} }
    }
    xml += '</D:multistatus>';
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(xml);
  }

  async _proppatch(req, res, p) {
    const body = await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    // Aceita (e ignora) propriedades do Windows, respondendo OK para cada uma
    const names = [...body.matchAll(/<(?:[\w-]+:)?(Win32\w+|getlastmodified|[\w-]+)\s*(?:xmlns[^>]*)?>/g)].map((m) => m[1]).filter((n) => !['propertyupdate', 'set', 'prop', 'remove'].includes(n));
    const props = [...new Set(names)].map((n) => `<Z:${n} xmlns:Z="urn:schemas-microsoft-com:"/>`).join('');
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${esc(hrefOf(node.path, node.type === 'dir'))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
  }

  async _get(req, res, p) {
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    if (node.type === 'dir') {
      const items = this.index.list(p).map((c) => `<li><a href="${esc(hrefOf(c.path, c.type === 'dir'))}">${esc(baseOf(c.path))}${c.type === 'dir' ? '/' : ''}</a></li>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? '' : `<!doctype html><meta charset="utf-8"><h3>${esc(node.path)}</h3><ul>${items}</ul>`);
    }
    const size = node.size || 0;
    let start = 0, end = size - 1, status = 200;
    const range = req.headers.range;
    if (range && size > 0) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        if (m[1] === '') { start = Math.max(size - Number(m[2]), 0); }
        else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
        if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        status = 206;
      }
    }
    if ((node.parts || []).some((x) => x.cx) && this.ganchos.podeAbrirCifrado && !this.ganchos.podeAbrirCifrado()) {
      this.log('Encrypted file without the password on this PC:', node.path, '(enter the password in Options > Encryption)');
      res.writeHead(403); return res.end('Encrypted file: the encryption password is missing on this PC');
    }
    const ext = path.extname(node.path).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': size === 0 ? 0 : end - start + 1,
      'Accept-Ranges': 'bytes',
      'Last-Modified': new Date(node.mtime).toUTCString(),
      ETag: `"${(node.parts || []).map(tagParte).join('-')}-${size}"`,
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || size === 0) return res.end();

    const t = this._track('baixando', baseOf(node.path), end - start + 1);
    let aborted = false;
    res.on('close', () => { aborted = true; });
    try {
      let partStart = 0;
      for (const part of node.parts) {
        const partEnd = partStart + part.size - 1;
        if (partEnd >= start && partStart <= end) {
          const s = Math.max(start, partStart) - partStart;
          const e = Math.min(end, partEnd) - partStart;
          for await (const buf of this.storage.readRange(part, s, e)) {
            if (aborted) break;
            t.done += buf.length;
            if (Date.now() - (t.aviso || 0) > 1000) { t.aviso = Date.now(); this.onActivity(); }
            if (!res.write(buf)) await new Promise((r) => { const ok = () => { res.off('drain', ok); res.off('close', ok); r(); }; res.on('drain', ok); res.on('close', ok); });
          }
        }
        if (aborted) break;
        partStart += part.size;
      }
      res.end();
    } catch (e) {
      this.log('Failed to read', node.path, e.message);
      if (e && e.code === 'ENOENT' && !aborted && this.index.get(node.path)) {
        try {
          const manter = this.ganchos.antesDeApagar ? this.ganchos.antesDeApagar(node.path) : false;
          const removed = this.index.remove(node.path);
          this.log(`Removed missing file from index (deleted on Telegram): ${node.path}`);
          if (!manter && removed.length > 1) this._deleteOrphans(removed).catch(() => {});
        } catch {}
      }
      res.destroy(e);
    } finally { this._untrack(t); }
  }

  async _put(req, res, p) {
    if (p === '/') { res.writeHead(405); return res.end(); }
    // Retry of an upload the user just cancelled: refuse with 403 (rclone treats 4xx as permanent and
    // stops retrying). One-shot: the next copy of the same path is accepted again.
    const exp = this.cancelados.get(p);
    if (exp) {
      this.cancelados.delete(p);
      if (exp > Date.now()) {
        this.log('Upload cancelled (retry refused):', p);
        req.resume();
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
        return res.end('Upload cancelled');
      }
    }
    let parent = this.index.get(parentOf(p));
    if (!parent || parent.type !== 'dir') {
      // Some clients (rclone in direct mode) can send the file before the folder's MKCOL lands.
      // Create the missing parents instead of failing: a 409 here loses the whole upload.
      try { this.index.mkdirp(parentOf(p)); parent = this.index.get(parentOf(p)); } catch { parent = null; }
      if (parent && parent.type === 'dir') this.log('Created missing folder for upload:', parentOf(p));
    }
    if (!parent || parent.type !== 'dir') { await this._readBody(req); res.writeHead(409); return res.end('Parent folder does not exist'); }
    const existing = this.index.get(p);
    if (existing && existing.type === 'dir') { await this._readBody(req); res.writeHead(405); return res.end(); }

    // Envio direto: o que chega da unidade vai na hora para o Telegram, sem passar por arquivo no disco.
    // Arquivos acima de 1,9 GB viram várias mensagens (limite de 2 GB por arquivo do Telegram).
    const name = baseOf(p);
    const cl = req.headers['content-length'];
    const total = cl !== undefined && /^\d+$/.test(cl) ? Number(cl) : null;
    const nPartes = total !== null ? Math.max(1, Math.ceil(total / this.partSize)) : null;
    const chave = this.ganchos.chaveCifra ? this.ganchos.chaveCifra() : null;
    // o cofre existe no indice, mas a chave nao esta nesta maquina: um PUT em texto
    // aberto entregaria nome E conteudo -- melhor um 403 honesto, como ja acontece na leitura
    if (this.ganchos.cofreBloqueado && this.ganchos.cofreBloqueado()) {
      this.log('Upload refused (vault locked):', p);
      req.resume();
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      return res.end('Vault locked: enter the encryption password to upload');
    }
    // A new copy of a file that failed before: drop the old failure entry from Transfers.
    for (const [fid, f] of this.falhas) if (f.name === name) this.falhas.delete(fid);
    let parts = [];
    const t = this._track('enviando', name, total || 0);
    t.path = p;
    let ref = null, envio = null, noEnvio = 0, enviadoAntes = 0;
    let parteInicio = 0;
    let fim = false, cancelado = false, canceladoUsuario = false;
    // Cancel from the Transfers card in the app: stop sending, drop the parts already finalized and
    // close the request so the copy client (rclone/Windows) fails right away instead of waiting.
    t.cancelar = () => {
      if (cancelado) return;
      cancelado = true; canceladoUsuario = true; fim = true;
      if (envio) envio.cancelar();
      try { req.destroy(); } catch { /* already closed */ }
    };
    try {
      ref = this.ganchos.canalPara ? await this.ganchos.canalPara(p) : null;
      const abrir = () => {
        const i = parts.length;
        const tam = total !== null ? Math.min(this.partSize, total - i * this.partSize) : null;
        const multi = nPartes === null ? null : nPartes > 1;
        const EXT = ['jpg', 'png', 'webp', 'mp4', 'webm', 'm4a', 'pdf', 'zip', 'dat', 'bin'];
        const nomeTg = chave ? `${crypto.randomBytes(8).toString('hex')}.${EXT[crypto.randomBytes(1)[0] % EXT.length]}` : (multi || (multi === null && i > 0) ? `${name}.parte${String(i + 1).padStart(3, '0')}` : name);
        envio = this.storage.novoEnvio({ nome: nomeTg, tamanho: tam, ref, cifrar: chave, onProgress: (n) => { t.done = enviadoAntes + n; if (Date.now() - (t.aviso || 0) > 1000) { t.aviso = Date.now(); this.onActivity(); } } });
        noEnvio = 0;
        parteInicio = Date.now();
      };
      const fechar = async () => {
        const i = parts.length;
        // encrypted: bare 🔒 caption marker (no path, no product name). The import watcher
        // (pastas.js) skips these; without the marker there is a race — chunks reach the
        // channel before the index entry exists, and the watcher would import them as orphans.
        const caption = chave ? '🔒' : `📁 ${p}${nPartes > 1 || (nPartes === null && i > 0) ? ` (part ${i + 1}${nPartes ? '/' + nPartes : ''})` : ''}`;
        const r = await envio.concluir(caption);
        enviadoAntes += r.size;
        const x = ref ? { msgId: r.msgId, size: r.size, chat: ref, dono: true } : { msgId: r.msgId, size: r.size };
        if (r.cx) x.cx = r.cx;
        parts.push(x);
        envio = null;
        if ((nPartes || 0) > 1 || i > 0) {
          const seg = Math.max((Date.now() - parteInicio) / 1000, 0.1);
          this.log(`Sent part ${i + 1}${nPartes ? '/' + nPartes : ''} of ${p} (${(r.size / 1048576).toFixed(1)} MB in ${Math.round(seg)} s)`);
        }
      };
      req.on('aborted', () => { fim = true; });
      // Some resets fire 'close' without 'aborted'; req.complete tells a fully received body apart.
      req.on('close', () => { if (!req.complete) fim = true; });
      for await (let chunk of req) {
        if (fim) break;
        while (chunk.length) {
          if (!envio) abrir();
          const take = Math.min(chunk.length, this.partSize - noEnvio);
          await envio.escrever(chunk.subarray(0, take));
          noEnvio += take;
          chunk = chunk.subarray(take);
          if (noEnvio >= this.partSize) await fechar();
        }
      }
      if (fim || req.aborted) { const e = new Error('Upload cancelled'); e.cancelado = true; throw e; }
      if (envio && noEnvio > 0) await fechar();
      const recebido = parts.reduce((a, x) => a + x.size, 0);
      if (total !== null && recebido !== total) throw new Error(`Incomplete upload (${recebido} of ${total} bytes)`);
    } catch (e) {
      // Only an explicit user cancel counts as cancelled. A socket that closes after a real
      // failure (client gives up, request destroyed) must still be reported as a failed upload.
      if (cancelado) e.cancelado = true;
      if (envio) envio.cancelar();
      // desfaz o que já subiu
      if (parts.length) this.storage.deleteMessages(parts.map((x) => x.msgId), ref).catch(() => {});
      this._untrack(t);
      if (canceladoUsuario) {
        const agora = Date.now();
        for (const [k, v] of this.cancelados) if (v <= agora) this.cancelados.delete(k);
        this.cancelados.set(p, agora + this.carenciaCancelado);
      }
      if (e.cancelado) this.log('Upload cancelled:', p);
      else {
        const onde = parts.length ? ` (after part ${parts.length}${nPartes ? '/' + nPartes : ''})` : '';
        this.log(`Upload failed: ${p}${onde}: ${e.message}`);
        this._registrarFalha(p, total, enviadoAntes, e.message);
      }
      throw e;
    }
    this._untrack(t);

    // grava no índice e apaga a versão antiga (se ninguém mais usa)
    const size = parts.reduce((a, x) => a + x.size, 0);
    const old = this.index.putFile(p, { size, parts });
    const seg = Math.max((Date.now() - t.started) / 1000, 0.1);
    this.log(`Sent to Telegram: ${p} (${(size / 1048576).toFixed(1)} MB in ${Math.round(seg)} s${chave ? ', encrypted' : ''})`);
    await this._deleteOrphans(old, this.carenciaApagar);
    res.writeHead(existing ? 204 : 201);
    res.end();
  }

  /**
   * Apaga do Telegram as mensagens que nenhum arquivo usa mais. Com 'carencia' (ms), espera antes:
   * se alguém ainda está lendo a versão antiga (ou dois envios do mesmo arquivo se cruzaram), nada quebra.
   */
  async _deleteOrphans(parts, carencia) {
    if (!parts || !parts.length) return;
    if (carencia) { const t = setTimeout(() => this._deleteOrphans(parts).catch(() => {}), carencia); if (t.unref) t.unref(); return; }
    const used = this.index.usedTags();
    // apaga só mensagens dos canais do TeleDisco (principal e pastas); conversas importadas nunca são apagadas
    const grupos = new Map();
    for (const x of parts) {
      if (x.chat && !x.dono) continue;
      if (used.has(tagMsg(x))) continue;
      const k = x.chat ? JSON.stringify(x.chat) : '';
      if (!grupos.has(k)) grupos.set(k, new Set());
      grupos.get(k).add(x.msgId);
    }
    for (const [k, ids] of grupos) {
      try { await this.storage.deleteMessages([...ids], k ? JSON.parse(k) : null); } catch (e) { this.log('Could not delete old messages', e.message); }
    }
  }

  async _delete(req, res, p) {
    const manter = this.ganchos.antesDeApagar ? this.ganchos.antesDeApagar(p) : false;
    const pasta = !manter && this.ganchos.pastaCanal ? this.ganchos.pastaCanal(p) : null;
    const removed = this.index.remove(p);
    if (manter) this._descartarAdiados(keyOf(p));
    else if (pasta) this._adiarApagar(pasta, removed);
    else await this._deleteOrphans(removed);
    res.writeHead(204);
    res.end();
  }

  /**
   * File managers delete a folder one file at a time and send the DELETE of the folder last. Hold the
   * messages until the deletes in that folder go quiet: if the folder itself goes too, its channel
   * must stay intact (#72). Every new delete restarts the wait, so big folders are covered.
   */
  _adiarApagar(pasta, parts) {
    const a = this._adiados.get(pasta) || { parts: [], timer: null };
    a.parts.push(...parts);
    clearTimeout(a.timer);
    a.timer = setTimeout(() => this._apagarAdiados(pasta).catch(() => {}), this.carenciaPasta);
    if (a.timer.unref) a.timer.unref();
    this._adiados.set(pasta, a);
  }

  _descartarAdiados(pasta) {
    const a = this._adiados.get(pasta);
    if (!a) return [];
    clearTimeout(a.timer);
    this._adiados.delete(pasta);
    return a.parts;
  }

  async _apagarAdiados(pasta) { await this._deleteOrphans(this._descartarAdiados(pasta)); }

  /** Sends the held deletions right now (the app is closing). */
  async apagarTodosAdiados() { for (const pasta of [...this._adiados.keys()]) await this._apagarAdiados(pasta); }

  async _mkcol(req, res, p) {
    await this._readBody(req);
    if (this.index.get(p)) { res.writeHead(405); return res.end(); }
    const parent = this.index.get(parentOf(p));
    if (!parent) { res.writeHead(409); return res.end(); }
    this.index.mkdir(p);
    if (this.ganchos.aoCriarPasta) this.ganchos.aoCriarPasta(p);
    res.writeHead(201);
    res.end();
  }

  async _moveCopy(req, res, p) {
    const destHeader = req.headers.destination;
    if (!destHeader) { res.writeHead(400); return res.end('Missing Destination'); }
    let dest;
    try { dest = norm(decodeURIComponent(new URL(destHeader, 'http://x').pathname)); } catch { res.writeHead(400); return res.end(); }
    const overwrite = (req.headers.overwrite || 'T').toUpperCase() !== 'F';
    const existed = !!this.index.get(dest);
    const removed = req.method === 'MOVE' ? this.index.move(p, dest, overwrite) : this.index.copy(p, dest, overwrite);
    await this._deleteOrphans(removed);
    if (this.ganchos.aoMover) this.ganchos.aoMover(p, dest, req.method === 'COPY');
    res.writeHead(existed ? 204 : 201);
    res.end();
  }

  async _lock(req, res, p) {
    await this._readBody(req);
    const token = 'opaquelocktoken:' + crypto.randomUUID();
    if (!this.index.get(p)) {
      // Windows cria arquivo vazio com LOCK antes do PUT
      const parent = this.index.get(parentOf(p));
      if (parent && parent.type === 'dir') this.index.putFile(p, { size: 0, parts: [] });
    }
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': `<${token}>` });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`);
  }
}

module.exports = { DriveServer, PART_SIZE };
