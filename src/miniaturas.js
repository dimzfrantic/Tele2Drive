'use strict';
// Preloads file starts so Finder thumbnails appear quickly.
// Runs in a child process: this process serves the mounted volume, and touching it
// from here with blocking I/O would freeze the app.
const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const EXT = /\.(jpe?g|png|gif|webp|bmp|heic|tiff?|mp4|mkv|mov|avi|wmv|webm|m4v|3gp|mp3|m4a|flac|wma|pdf|docx|xlsx|pptx|exe|epub|psd|svg)$/i;
const LOTE = 40;
const SEM_RESPOSTA = 3 * 60 * 1000;
const VALIDADE = 30 * 24 * 3600 * 1000;

const chave = (n) => `${n.path}|${n.mtime}|${n.size}`;

class Miniaturas {
  /**
   * @param {object} o
   * @param {string} o.dir
   * @param {object} o.index
   * @param {()=>string|null} o.raiz  mounted folder, or null to stop
   */
  constructor({ dir, index, raiz, letra, log, onChange }) {
    this.dir = dir;
    this.index = index;
    this.raiz = raiz || letra;
    this.log = log || (() => {});
    this.onChange = onChange || (() => {});
    this.worker = path.join(__dirname, 'miniaturas-worker.js');
    this.arqFeitos = path.join(dir, 'miniaturas.json');
    this.feitos = new Map();
    try { for (const [k, t] of Object.entries(JSON.parse(fs.readFileSync(this.arqFeitos, 'utf8')))) if (Date.now() - t < VALIDADE) this.feitos.set(k, t); } catch {}
    this.prioridade = [];
    this.ativo = false;
    this.proc = null;
    this.atual = null;
    this._info = { feitos: 0, total: 0 };
  }

  iniciar(atraso = 45000) {
    if (this.ativo) return;
    this.ativo = true;
    clearTimeout(this._t1);
    this._t1 = setTimeout(() => this._ciclo(), atraso);
    this._t = setInterval(() => this._ciclo(), 10 * 60 * 1000);
  }

  parar() {
    this.ativo = false;
    clearTimeout(this._t1); clearTimeout(this._t2); clearInterval(this._t);
    this._matar();
    this._salvar();
    this.onChange();
  }

  _matar() {
    const p = this.proc;
    this.proc = null;
    if (p && p.pid) { try { p.kill('SIGTERM'); } catch {} }
  }

  priorizar(arquivos) {
    if (!this.ativo) return;
    const novos = arquivos.filter((n) => n.type === 'file' && EXT.test(n.path) && !this.feitos.has(chave(n))).map((n) => n.path);
    if (!novos.length) return;
    const ja = new Set(novos);
    this.prioridade = novos.concat(this.prioridade.filter((p) => !ja.has(p))).slice(0, 500);
    if (!this.proc) { clearTimeout(this._t1); this._t1 = setTimeout(() => this._ciclo(), 3000); }
  }

  _candidatos() {
    const todos = [];
    for (const n of this.index.nodes.values()) if (n.type === 'file' && n.size > 0 && EXT.test(n.path)) todos.push(n);
    const pend = todos.filter((n) => !this.feitos.has(chave(n)));
    this._info = { feitos: todos.length - pend.length, total: todos.length };
    const porPath = new Map(pend.map((n) => [n.path, n]));
    const lote = [];
    for (const p of this.prioridade) { const n = porPath.get(p); if (n) { lote.push(n); porPath.delete(p); } if (lote.length >= LOTE) break; }
    this.prioridade = this.prioridade.filter((p) => porPath.has(p));
    if (lote.length < LOTE) {
      const resto = [...porPath.values()].sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
      lote.push(...resto.slice(0, LOTE - lote.length));
    }
    return lote;
  }

  _abs(raiz, virt) {
    const rel = String(virt || '').replace(/^\/+/, '');
    return path.join(raiz, rel);
  }

  async _ciclo() {
    if (!this.ativo || this.proc) return;
    const raiz = this.raiz && this.raiz();
    if (!raiz) return;
    const lote = this._candidatos();
    this.onChange();
    if (!lote.length) return;
    const lista = path.join(this.dir, 'miniaturas-lista.txt');
    try {
      await fsp.writeFile(lista, lote.map((n) => this._abs(raiz, n.path)).join('\n'), 'utf8');
    } catch (e) { this.log('Thumbnails: could not prepare:', e.message); return; }

    const proc = spawn(process.execPath, [this.worker, lista], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    this.proc = proc;
    try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    let buf = '', ultimo = Date.now(), atual = -1;
    const marcar = (i) => { const n = lote[i]; if (n) { this.feitos.set(chave(n), Date.now()); this._info.feitos++; } };
    proc.stdout.on('data', (d) => {
      ultimo = Date.now();
      buf += d.toString();
      let k;
      while ((k = buf.indexOf('\n')) >= 0) {
        const linha = buf.slice(0, k).trim(); buf = buf.slice(k + 1);
        let m;
        if ((m = /^A (\d+)/.exec(linha))) { atual = Number(m[1]); this.atual = lote[atual] && lote[atual].path; }
        else if ((m = /^R (\d+)/.exec(linha))) { marcar(Number(m[1])); this.onChange(); }
      }
    });
    let acordar = null;
    const vigia = setInterval(() => {
      if (Date.now() - ultimo <= SEM_RESPOSTA) return;
      clearInterval(vigia);
      const i = Math.max(atual, 0);
      this.log('Thumbnails: file took too long, skipping:', (lote[i] && lote[i].path) || '?');
      marcar(i);
      this._matar();
      setTimeout(() => acordar && acordar(), 30000);
    }, 10000);
    proc.on('error', () => {});
    await new Promise((r) => { acordar = r; proc.on('exit', r); });
    clearInterval(vigia);
    if (this.proc === proc) this.proc = null;
    this.atual = null;
    this._salvar();
    this.onChange();
    if (this.ativo && this.raiz && this.raiz()) { clearTimeout(this._t2); this._t2 = setTimeout(() => this._ciclo(), 1500); }
  }

  _salvar() {
    try { fs.writeFileSync(this.arqFeitos, JSON.stringify(Object.fromEntries(this.feitos))); } catch {}
  }

  info() { return { ativo: this.ativo, rodando: !!this.proc, feitos: this._info.feitos, total: this._info.total, atual: this.atual }; }
}

module.exports = { Miniaturas, EXT_MINIATURA: EXT };
