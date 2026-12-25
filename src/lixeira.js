'use strict';
// Recycle bin: files deleted on the drive stay on Telegram for 30 days and can be restored.
// Kept in the index (meta.lixeira), so the other computers get it too.
const path = require('path');
const { keyOf, parentOf, baseOf, tagParte } = require('./index-store');

const DIAS = 30;
const TEMPORARIO = /^(~\$|~wr|\.~)|\.tmp$/i; // leftovers from Office and other programs: deleted right away

class Lixeira {
  /** @param {{index:object, tg:object, apagarOrfas:Function, pastas:object, log:Function}} engine */
  constructor(engine) { this.e = engine; }

  _itens() { const m = this.e.index.meta; if (!Array.isArray(m.lixeira)) m.lixeira = []; return m.lixeira; }

  /** Call before removing p from the index. */
  guardar(p) {
    const at = Date.now();
    for (const n of this.e.index.arquivosEm(p)) {
      if (!n.parts || !n.parts.length || TEMPORARIO.test(baseOf(n.path))) continue;
      const id = `${tagParte(n.parts[0])}|${keyOf(n.path)}`;
      const m = this._itens().filter((x) => x.id !== id);
      m.push({ id, path: n.path, size: n.size, parts: n.parts, mtime: n.mtime, at });
      this.e.index.meta.lixeira = m;
    }
  }

  lista() { return this._itens().slice(-200).reverse().map(({ id, path: p, size, at }) => ({ id, path: p, size, at })); }

  async restaurar(id) {
    const it = this._itens().find((x) => x.id === id);
    if (!it) throw new Error('That file is no longer in the recycle bin.');
    const ix = this.e.index;
    for (const pt of it.parts) {
      const [ok] = await this.e.tg.mensagensExistem(pt.chat || null, [pt.msgId]);
      if (!ok) { this._tirar([it]); throw new Error('This file was already deleted on Telegram.'); }
    }
    ix.mkdirp(parentOf(it.path), true);
    let p = it.path;
    const ext = path.posix.extname(p), b = p.slice(0, p.length - ext.length);
    for (let i = 2; ix.get(p); i++) p = `${b} (${i})${ext}`;
    this._tirar([it]);
    ix.putFile(p, { size: it.size, parts: it.parts, mtime: it.mtime });
    if (parentOf(p) !== '/') this.e.pastas.aoCriarPasta(p);
    this.e.log('Restored from the recycle bin:', p);
    return p;
  }

  _tirar(itens) {
    const ids = new Set(itens.map((x) => x.id));
    this.e.index.meta.lixeira = this._itens().filter((x) => !ids.has(x.id));
    this.e.index.changed();
  }

  /** Deletes one file for good. */
  async apagar(id) {
    const it = this._itens().find((x) => x.id === id);
    if (!it) throw new Error('That file is no longer in the recycle bin.');
    this._tirar([it]);
    await this.e.apagarOrfas(it.parts);
    this.e.log('Deleted for good from the recycle bin:', it.path);
  }

  /** Deletes for good: everything, or only what is older than 30 days. */
  async esvaziar(soVelhos) {
    const limite = Date.now() - DIAS * 24 * 3600 * 1000;
    const itens = this._itens().filter((x) => !soVelhos || x.at < limite);
    if (!itens.length) return 0;
    this._tirar(itens);
    await this.e.apagarOrfas(itens.flatMap((x) => x.parts));
    this.e.log(`Recycle bin: ${itens.length} file(s) deleted for good.`);
    return itens.length;
  }
}

/** 3-way merge of the recycle bin between computers: what one of them took out stays out. */
function mesclarLixeira(base, local, remoto) {
  const mapa = (l) => new Map((Array.isArray(l) ? l : []).map((x) => [x.id, x]));
  const B = mapa(base), L = mapa(local), R = mapa(remoto), out = [];
  for (const id of new Set([...L.keys(), ...R.keys()])) if ((L.has(id) && R.has(id)) || !B.has(id)) out.push(L.get(id) || R.get(id));
  return out.sort((a, b) => a.at - b.at);
}

module.exports = { Lixeira, mesclarLixeira };
