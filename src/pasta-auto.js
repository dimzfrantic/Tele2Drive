'use strict';
// Auto-upload folder: every file that lands in a folder of this PC goes to the drive by itself.
// Made for finished downloads. Files are sent from where they are (no copy in the disk cache), one at a
// time, through the local server, so encryption, folder channels and Cancel work as in any other upload.
const fs = require('fs');
const fsp = fs.promises;
const http = require('http');
const path = require('path');
const { norm } = require('./index-store');

const INCOMPLETO = /\.(!qb|!ut|bc!|part|partial|crdownload|opdownload|download|aria2|tmp|td|xltd)$/i;
const IGNORAR = /^(desktop\.ini|thumbs\.db|\.ds_store|~\$.*|\..*\.parts)$/i;
const MB = 1024 * 1024;

const dentro = (a, b) => { const r = path.relative(b, a); return !r || (!r.startsWith('..') && !path.isAbsolute(r)); };

class PastaAuto {
  constructor(engine, { cadaMs = 10 * 1000, estavelMs = 20 * 1000, esperaErroMs = 60 * 1000 } = {}) {
    this.e = engine;
    this.cadaMs = cadaMs; this.estavelMs = estavelMs; this.esperaErroMs = esperaErroMs;
    this.arq = path.join(engine.dataDir, 'auto-envio.json');
    this.sugestao = '';
    this._reg = null;          // { origem, arquivos: { rel: { k, s: 'antes'|'ok'|'cancelado', dest, size, apagar } } }
    this._vistos = new Map();  // rel -> { k, desde }: unchanged since when
    this._falhas = new Map();  // rel -> { n, ate }
    this._info = { pendentes: 0, baixando: 0, ignorados: 0, enviando: null, erro: null, ultimo: null };
  }

  get cfg() { return this.e.config.pastaAuto || {}; }

  info() { const c = this.cfg; return { ativa: !!c.ativa, origem: c.origem || '', destino: c.destino || 'Downloads', apagar: !!c.apagar, sugestao: this.sugestao, ...this._info }; }

  iniciar() {
    this.parar();
    if (!this.cfg.ativa) return;
    this._parado = false;
    this._t = setInterval(() => this.ciclo().catch(() => {}), this.cadaMs);
    if (this._t.unref) this._t.unref();
  }

  parar() {
    clearInterval(this._t); this._t = null; this._parado = true;
    if (this._req) this._req.destroy(new Error('Stopped'));
  }

  // ---------- settings ----------
  _validar(origem) {
    const o = String(origem || '').trim();
    if (!o || !path.isAbsolute(o)) throw new Error('Choose a folder first.');
    const p = path.resolve(o);
    if (path.parse(p).root === p) throw new Error('Choose a folder, not a whole drive.');
    const letra = this.e.mounter.letter || this.e.config.letter || 'T';
    if (p.toUpperCase().startsWith(letra.toUpperCase() + ':')) throw new Error('The folder must be on this PC, not in the Tele2Drive drive.');
    for (const d of [this.e.dataDir, this.e._pastaCache()]) if (dentro(p, d) || dentro(d, p)) throw new Error('That folder holds Tele2Drive\'s own files. Choose another one.');
    return p;
  }

  /** Turns it on (or changes it). What is already in the folder is left alone. */
  async ligar({ origem, destino, apagar }) {
    const p = this._validar(origem);
    const limpo = String(destino || '').split(/[\\/]+/).map((x) => x.replace(/[\x00-\x1f<>:"|?*]/g, '').replace(/[. ]+$/, '').trim()).filter(Boolean).join('/');
    const novo = !this.cfg.ativa || this.cfg.origem !== p;
    await fsp.mkdir(p, { recursive: true });
    this.parar();
    await this._fim;
    if (novo) {
      const arquivos = {};
      for (const f of await this._listar(p)) arquivos[f.rel] = { k: f.k, s: 'antes' };
      this._reg = { origem: p, arquivos };
      await this._gravar();
      this._vistos.clear();
    }
    this._falhas.clear();
    this._info.erro = null;
    this.e.config.pastaAuto = { ativa: true, origem: p, destino: limpo || 'Downloads', apagar: !!apagar };
    this.e.saveConfig(this.e.config);
    this._info.ignorados = Object.values((await this._registro()).arquivos).filter((x) => x.s !== 'ok').length;
    this.e.log(`Auto-upload on: ${p} -> /${limpo || 'Downloads'}${apagar ? ' (deleted from this PC after the upload)' : ''}`);
    this.iniciar();
    this.e._emit();
    return true;
  }

  desligar() {
    this.parar();
    this.e.config.pastaAuto = { ...this.cfg, ativa: false };
    this.e.saveConfig(this.e.config);
    Object.assign(this._info, { pendentes: 0, baixando: 0, ignorados: 0, erro: null });
    this.e.log('Auto-upload off.');
    this.e._emit();
    return true;
  }

  /** Also sends what was skipped: files that were there before, and cancelled ones. */
  async enviarIgnorados() {
    const reg = await this._registro();
    for (const [r, x] of Object.entries(reg.arquivos)) if (x.s !== 'ok') delete reg.arquivos[r];
    this._info.ignorados = 0;
    await this._gravar();
    this.ciclo().catch(() => {});
    return true;
  }

  // ---------- record of what was already sent ----------
  async _registro() {
    if (!this._reg || this._reg.origem !== this.cfg.origem) {
      let lido = null;
      try { lido = JSON.parse(await fsp.readFile(this.arq, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') this.e.log('Auto-upload: record unreadable:', e.message); }
      if (lido && lido.origem === this.cfg.origem && lido.arquivos) this._reg = lido;
      else { // record lost: sending everything again would duplicate files, so start from what is there now
        const arquivos = {};
        for (const f of await this._listar(this.cfg.origem)) arquivos[f.rel] = { k: f.k, s: 'antes' };
        this._reg = { origem: this.cfg.origem, arquivos };
        await this._gravar();
      }
    }
    return this._reg;
  }

  async _gravar() {
    const tmp = this.arq + '.novo';
    await fsp.writeFile(tmp, JSON.stringify(this._reg));
    await fsp.rename(tmp, this.arq);
  }

  // ---------- cycle ----------
  async _listar(raiz) {
    const out = [];
    const walk = async (dir, rel) => {
      for (const d of await fsp.readdir(dir, { withFileTypes: true })) {
        if (IGNORAR.test(d.name)) continue;
        const abs = path.join(dir, d.name), r = rel ? rel + '/' + d.name : d.name;
        if (d.isDirectory()) { try { await walk(abs, r); } catch (e) { if (e.code !== 'ENOENT') throw e; } } // moved away meanwhile
        else if (d.isFile()) {
          try { const st = await fsp.stat(abs); out.push({ abs, rel: r, size: st.size, alocado: st.blocks * 512, k: `${st.size}|${Math.round(st.mtimeMs)}` }); } catch {}
        }
      }
    };
    await walk(raiz, '');
    return out;
  }

  /** Is the file complete? Never send half a download. */
  async _pronto(f) {
    if (INCOMPLETO.test(f.rel)) return false;
    const v = this._vistos.get(f.rel);
    if (!v || v.k !== f.k) { this._vistos.set(f.rel, { k: f.k, desde: Date.now() }); return false; }
    if (Date.now() - v.desde < this.estavelMs) return false;
    if (f.size > MB && f.alocado < f.size - MB) return false; // space reserved but not filled yet: still downloading
    try { await (await fsp.open(f.abs, 'r+')).close(); } catch (e) { if (e.code === 'EBUSY' || e.code === 'ENOENT') return false; } // another program is still writing it
    return true;
  }

  ciclo() {
    if (this._fim) return this._fim;
    this._fim = this._ciclo().catch((e) => {
      const m = e.code === 'ENOENT' ? 'The folder was not found.' : e.message;
      if (this._info.erro !== m) { this._info.erro = m; this.e.log('Auto-upload:', m); this.e._emit(); }
    }).finally(() => { this._fim = null; });
    return this._fim;
  }

  async _ciclo() {
    const { origem, ativa } = this.cfg;
    if (!ativa || this._parado) return;
    const reg = await this._registro();
    const lista = await this._listar(origem);
    // forget what left the folder: if the file comes back one day, it is sent again
    const agora = new Set(lista.map((f) => f.rel));
    let mudou = false;
    for (const r of Object.keys(reg.arquivos)) if (!agora.has(r)) { delete reg.arquivos[r]; mudou = true; }
    for (const m of [this._vistos, this._falhas]) for (const r of m.keys()) if (!agora.has(r)) m.delete(r);
    if (mudou) await this._gravar();

    const novos = [];
    let ignorados = 0;
    for (const f of lista) {
      const x = reg.arquivos[f.rel];
      if (x && x.k === f.k) { if (x.s !== 'ok') ignorados++; else if (x.apagar) await this._apagarLocal(f, x); continue; }
      novos.push(f);
    }
    const prontos = [];
    for (const f of novos) if (await this._pronto(f)) prontos.push(f);
    const antes = JSON.stringify(this._info);
    Object.assign(this._info, { pendentes: prontos.length, baixando: novos.length - prontos.length, ignorados });
    if (!this._falhas.size) this._info.erro = null;
    if (JSON.stringify(this._info) !== antes) this.e._emit();

    for (const f of prontos) {
      if (this._parado || !this.e.server || this.e._semRede) break;
      const falha = this._falhas.get(f.rel);
      if (falha && falha.ate > Date.now()) continue;
      await this._enviar(f, reg);
    }
  }

  _destino(f, velho) {
    const ix = this.e.index;
    if (velho && velho.dest) { const n = ix.get(velho.dest); if (n && n.type === 'file' && n.size === velho.size) return velho.dest; } // new version of a file sent before
    const p = norm('/' + this.cfg.destino + '/' + f.rel);
    const ext = path.posix.extname(p), b = p.slice(0, p.length - ext.length);
    let livre = p;
    for (let i = 2; ix.get(livre); i++) livre = `${b} (${i})${ext}`;
    return livre;
  }

  async _enviar(f, reg) {
    const dest = this._destino(f, reg.arquivos[f.rel]);
    this._info.enviando = path.posix.basename(f.rel);
    try {
      const pastas = dest.split('/').slice(1, -1);
      for (let i = 1; i <= pastas.length; i++) {
        const p = '/' + pastas.slice(0, i).join('/');
        if (!this.e.index.get(p)) await this._pedir('MKCOL', p);
      }
      // the server refuses the next copy of a path cancelled moments ago (that is for rclone's own retries)
      this.e.server.cancelados.delete(dest); this.e.server.incompletos.delete(dest);
      const st = await this._pedir('PUT', dest, f);
      if (st === 499 || st === 403) { // Cancel in the Transfers card: do not insist
        reg.arquivos[f.rel] = { k: f.k, s: 'cancelado' };
        await this._gravar();
        this._info.ignorados++;
        this.e.log('Auto-upload cancelled, will not try again:', f.rel);
        return;
      }
      if (st !== 201 && st !== 204) throw new Error(`upload failed (${st})`);
      reg.arquivos[f.rel] = { k: f.k, s: 'ok', dest, size: f.size, apagar: !!this.cfg.apagar };
      await this._gravar();
      this._falhas.delete(f.rel);
      this._info.ultimo = path.posix.basename(f.rel);
      if (this.cfg.apagar) await this._apagarLocal(f, reg.arquivos[f.rel]);
    } catch (e) {
      if (this._parado) return;
      const n = ((this._falhas.get(f.rel) || {}).n || 0) + 1;
      this._falhas.set(f.rel, { n, ate: Date.now() + Math.min(this.esperaErroMs * 2 ** (n - 1), 30 * this.esperaErroMs) });
      this._info.erro = `"${path.posix.basename(f.rel)}" was not sent yet: ${e.message}. Trying again on its own.`;
      this.e.log('Auto-upload:', this._info.erro);
    } finally {
      this._info.enviando = null;
      this._info.pendentes = Math.max(0, this._info.pendentes - 1);
      this.e._emit();
    }
  }

  _pedir(method, dest, f) {
    return new Promise((ok, erro) => {
      const srv = this.e.server;
      const headers = { Authorization: `Bearer ${this.e.token}`, 'Content-Length': f ? f.size : 0 };
      const req = http.request({ host: '127.0.0.1', port: srv.port, method, path: dest.split('/').map(encodeURIComponent).join('/'), headers, agent: false });
      this._req = req;
      let cancelado = false;
      // Cancel destroys the connection before any answer: tell it apart from a failure
      const t = f && setInterval(() => {
        for (const a of srv.active.values()) if (a.path === dest && a.cancelar && !a._auto) { a._auto = true; const c = a.cancelar; a.cancelar = () => { cancelado = true; c(); }; }
      }, 50);
      const fim = (fn, v) => { clearInterval(t); if (this._req === req) this._req = null; fn(v); };
      req.on('response', (r) => { r.resume(); r.on('end', () => fim(ok, cancelado ? 499 : r.statusCode)); r.on('error', (e) => (cancelado ? fim(ok, 499) : fim(erro, e))); });
      req.on('error', (e) => (cancelado ? fim(ok, 499) : fim(erro, e)));
      if (!f || !f.size) return req.end();
      const s = fs.createReadStream(f.abs, { end: f.size - 1, highWaterMark: MB });
      s.on('error', (e) => req.destroy(e));
      req.on('close', () => s.destroy());
      s.pipe(req);
    });
  }

  /** Deletes the original only when the same file is confirmed on Telegram. */
  async _apagarLocal(f, x) {
    try {
      const n = this.e.index.get(x.dest);
      if (!n || n.type !== 'file' || n.size !== f.size || !(n.parts || []).length) return;
      for (const pt of n.parts) { const [ha] = await this.e.tg.mensagensExistem(pt.chat || null, [pt.msgId]); if (!ha) return; }
      const st = await fsp.stat(f.abs);
      if (`${st.size}|${Math.round(st.mtimeMs)}` !== f.k) return;
      await fsp.unlink(f.abs);
      this.e.log('Auto-upload: confirmed on Telegram, deleted from this PC:', f.rel);
      for (let d = path.dirname(f.abs); d !== this.cfg.origem && dentro(d, this.cfg.origem); d = path.dirname(d)) await fsp.rmdir(d); // only empty ones
    } catch {} // in use (still seeding) or no answer: next cycle
  }
}

module.exports = { PastaAuto };
