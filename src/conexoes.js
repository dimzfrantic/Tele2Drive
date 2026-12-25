'use strict';
// Group of Telegram connections shared by several transfers: one connection alone limits the speed.
// Uploads and downloads each have their own group, so one does not slow down the other.

class Conexoes {
  /**
   * @param {object} o
   * @param {(dc:number)=>Promise<object>} o.abrir  opens a connection to a data center
   * @param {()=>number} o.dcAtual  data center of the account
   */
  constructor({ abrir, dcAtual, log, max = 4, ociosaMs = 30 * 1000 }) {
    this.abrir = abrir; this.dcAtual = dcAtual; this.log = log || (() => {});
    this.max = max; this.ociosaMs = ociosaMs;
    this.lista = []; // [{ dc, ativos, sender, promessa }]
  }

  /** The least busy connection; opens another one while all are busy and the limit allows. */
  pegar() {
    clearTimeout(this._t);
    const dc = this.dcAtual();
    for (const c of [...this.lista]) {
      const s = c.sender;
      const caiu = s && s.isConnected && !s.isConnected() && !s.isReconnecting;
      if (c.dc !== dc || (caiu && !c.ativos)) this.descartar(c);
    }
    let con = this.lista.reduce((a, b) => (!a || b.ativos < a.ativos ? b : a), null);
    if (!con || (con.ativos && this.lista.length < this.max)) {
      const nova = { dc, ativos: 0, sender: null, promessa: this.abrir(dc) };
      nova.promessa.then((s) => { nova.sender = s; }, () => this.descartar(nova));
      this.lista.push(nova);
      con = nova;
    }
    con.ativos++;
    return con;
  }

  soltar(con) {
    con.ativos--;
    if (this.lista.some((c) => c.ativos)) return;
    clearTimeout(this._t);
    this._t = setTimeout(() => this.fechar(), this.ociosaMs);
    if (this._t.unref) this._t.unref();
  }

  descartar(con, aviso) {
    const i = this.lista.indexOf(con);
    if (i < 0) return; // another request already replaced it
    this.lista.splice(i, 1);
    if (aviso) this.log(aviso);
    con.promessa.then(async (s) => {
      const presos = [...((s._sendQueue && s._sendQueue._pendingStates) || [])];
      if (s.disconnect) await s.disconnect();
      for (const x of presos) x.reject(new Error('Connection replaced'));
    }).catch(() => {});
  }

  fechar() {
    clearTimeout(this._t);
    for (const c of [...this.lista]) this.descartar(c);
  }
}

module.exports = { Conexoes };
