'use strict';
const crypto = require('crypto');
// Pastas = canais privados.
//  - Cada pasta criada na raiz da unidade (menos \Telegram) ganha um canal privado com o mesmo nome;
//    os arquivos dessa pasta (e subpastas) vão para esse canal.
//  - Cada canal privado seu (inclusive criado pelo celular) vira uma pasta na unidade; o que for
//    enviado no canal aparece na pasta, e o que for apagado no canal some da pasta.
//  - Renomear a pasta renomeia o canal (e vice-versa).
//  - Apagar a pasta inteira só tira ela da unidade: o canal e os arquivos continuam no Telegram
//    (proteção contra perda). Dá para trazer de volta na aba Sincronizar.
// Tudo fica no índice (meta.pastas), então os outros computadores recebem junto.
const path = require('path');
const { keyOf, parentOf, baseOf, norm, ehLixo } = require('./index-store');
const { nomeSeguro, chaveDaParte, PASTA_RAIZ } = require('./sync');

const ESPERA_LEGENDA = 10 * 60 * 1000; // arquivos enviados pela unidade de outro PC: espera o índice dele chegar
const tag = (pt) => chaveDaParte(pt) || 'tdc:' + pt.msgId;
// Creator tag appended to folder-channel titles while the vault key is active: when the
// same folder is (re)created from several machines, the tag says which machine owns the
// channel — the mount and the rename-sync strip it, so it never shows as part of a name.
const DEVTAG = /~[0-9a-f]{4}$/;

class Pastas {
  /** @param {import('./engine').Engine} engine */
  constructor(engine) {
    this.e = engine;
    this.pendentes = new Set();
    this._criando = new Map();
    this._timer = null;
  }

  get index() { return this.e.index; }
  get tg() { return this.e.tg; }
  log(...a) { this.e.log(...a); }

  mapa() { const m = this.index.meta; if (!m.pastas || typeof m.pastas !== 'object') m.pastas = {}; return m.pastas; }

  /**
   * Registry token -> human path (meta.nomesPastas). Under encryption the folder
   * name lives only in the folder entry; if a merge or an index rollback loses
   * that entry, detectar() would bring the folder back as a hex token. The
   * registry survives the loss of the entry.
   */
  _registrar(e) {
    if (!this.tg.chave || !e || !e.title || !e.path) return;
    const r = (this.index.meta.nomesPastas = this.index.meta.nomesPastas || {});
    if (r[e.title] !== e.path) { r[e.title] = e.path; this.index.changed(); }
  }

  /** Pasta da raiz que contém p ("/Fotos/2024/a.jpg" -> "/Fotos"); null para a raiz e para \Telegram. */
  topo(p) {
    const n = norm(p);
    const seg = n.split('/')[1];
    if (!seg) return null;
    const t = '/' + seg;
    if (keyOf(t) === keyOf(PASTA_RAIZ)) return null;
    return t;
  }

  entrada(top) { return top ? this.mapa()[keyOf(top)] || null : null; }
  porCanal(id) { return Object.values(this.mapa()).find((x) => x.ref && String(x.ref.id) === String(id)) || null; }

  /** Canal onde guardar um arquivo novo em p (null = canal principal do TeleDisco). Cria o canal se precisar. */
  async canalPara(p) {
    const top = this.topo(p);
    if (!top || norm(p) === top || ehLixo(top)) return null;
    const node = this.index.get(top);
    if (!node || node.type !== 'dir') return null;
    const e = this.entrada(top);
    if (e && !e.off) return e.ref;
    return (await this._criar(top)).ref;
  }

  _criar(top) {
    if (ehLixo(top)) return null; // trash is a system folder: no channel for it
    const k = keyOf(top);
    if (this._criando.has(k)) return this._criando.get(k);
    const pr = (async () => {
      const antiga = this.mapa()[k];
      if (antiga && antiga.off) { // a pasta voltou: reaproveita o canal antigo
        antiga.off = false; antiga.at = Date.now(); antiga.lastId = 0;
        this.index.changed();
        this.log(`Folder "${baseOf(top)}" linked again to channel "${antiga.title}".`);
        this._registrar(antiga);
        return antiga;
      }
      // with encryption active (or a vault that exists but is locked) the
      // channel is born nameless: a random hex token carrying the stable
      // creator tag — which machine made it, without saying what it holds
      const anon = this.tg.chave || (this.index.meta && this.index.meta.cifra);
      const titulo = anon ? `${crypto.randomBytes(6).toString('hex')}~${this._devTag()}` : baseOf(top);
      const ref = await this.tg.criarCanal(titulo);
      const e = { path: top, title: titulo, ref, lastId: 0, at: Date.now() };
      this.mapa()[k] = e;
      this.index.changed();
      this._registrar(e);
      this.log(`Private channel "${titulo}" created for folder ${top}.`);
      return e;
    })().finally(() => this._criando.delete(k));
    this._criando.set(k, pr);
    return pr;
  }

  // ---------- ganchos da unidade (webdav) ----------
  aoCriarPasta(p) { const t = this.topo(p); if (t && !ehLixo(t)) { this.pendentes.add(t); this._agendar(); } }

  /** Stable 4-hex machine tag, minted once per index (shared with every machine that
   *  syncs this index, so they agree on which channels were created from where). */
  _devTag() {
    const m = (this.index.meta.device = this.index.meta.device || {});
    if (!m.tag) { m.tag = require('crypto').randomBytes(2).toString('hex'); this.index.changed(); }
    return m.tag;
  }

  aoMover(from, to, copia) {
    const deTop = this.topo(from), paraTop = this.topo(to);
    const e = this.entrada(deTop);
    if (!copia && e && norm(from) === deTop) {
      if (paraTop && norm(to) === paraTop) { // pasta da raiz renomeada -> renomeia o canal
        delete this.mapa()[keyOf(deTop)];
        e.path = paraTop; if (!this.tg.chave && !(this.index.meta && this.index.meta.cifra)) e.title = baseOf(paraTop); e.at = Date.now();
        this.mapa()[keyOf(paraTop)] = e;
        this.index.changed();
        this._registrar(e);
        if (!e.off && !this.tg.chave && !(this.index.meta && this.index.meta.cifra)) this.tg.renomearCanal(e.ref, e.title).then(() => this.log(`Channel renamed to "${e.title}".`)).catch((x) => this.log('Could not rename the channel:', x.errorMessage || x.message));
        return;
      }
      // a pasta deixou de ser da raiz: o canal fica guardado (desligado)
      e.off = true; e.at = Date.now(); this.index.changed();
    }
    if (paraTop) { this.pendentes.add(paraTop); this._agendar(); }
  }

  /** Antes de apagar p. Retorna true se as mensagens NÃO devem ser apagadas (pasta-canal inteira). */
  antesDeApagar(p) {
    const top = this.topo(p);
    const e = this.entrada(top);
    if (!e || norm(p) !== top || e.off) return false;
    e.off = true; e.at = Date.now();
    this.index.changed();
    this.log(`Folder "${baseOf(top)}" removed from the drive. The channel "${e.title}" and the files stay on Telegram (you can bring it back in the Sync tab).`);
    return true;
  }

  _agendar(delayMs = 8000) {
    clearTimeout(this._timer);
    const delay = Math.max(1000, Math.min(60 * 60 * 1000, Number(delayMs) || 8000));
    this._timer = setTimeout(() => this.processarPendentes().catch((x) => this.log('Folders:', x.errorMessage || x.message)), delay);
  }

  /** Cria canais das pastas novas e move para o canal certo os arquivos que mudaram de pasta. */
  /**
   * Find top-level folders with at least one file part outside their own channel.
   * The index is scanned once, rather than once per folder.
   */
  _pastasComPartesFora(entradas) {
    const porPasta = new Map();
    for (const entry of entradas) {
      if (!entry || !entry.path || !entry.ref) continue;
      porPasta.set(keyOf(entry.path), { entry, fora: false });
    }
    if (!porPasta.size) return [];

    let restantes = porPasta.size;
    for (const node of this.index.nodes.values()) {
      if (restantes === 0) break;
      if (node.type !== 'file') continue;
      const top = this.topo(node.path);
      const alvo = top ? porPasta.get(keyOf(top)) : null;
      if (!alvo || alvo.fora) continue;
      for (const part of node.parts || []) {
        if (!part.chat || part.chat.type !== 'channel' || String(part.chat.id) !== String(alvo.entry.ref.id)) {
          alvo.fora = true;
          restantes--;
          break;
        }
      }
    }
    const fora = [];
    for (const item of porPasta.values()) if (item.fora) fora.push(item.entry);
    return fora;
  }

  async processarPendentes() {
    // Rebuild the relocation queue from the persisted index. The in-memory Set
    // is lost when the app exits, but foreign message references are still visible.
    const candidatas = [];
    for (const entry of Object.values(this.mapa())) {
      if (!entry || entry.off || !entry.ref || !entry.path) continue;
      const directory = this.index.get(entry.path);
      if (!directory || directory.type !== 'dir') continue;
      candidatas.push(entry);
    }
    for (const entry of this._pastasComPartesFora(candidatas)) this.pendentes.add(entry.path);

    const lista = [...this.pendentes];
    this.pendentes.clear();
    for (const top of lista) {
      const node = this.index.get(top);
      if (!node || node.type !== 'dir') continue;
      const entry = this.entrada(top);
      const criada = entry && !entry.off ? entry : await this._criar(top);
      if (!criada) continue; // shell folder without a channel (trash)
      const completo = await this.realocar(top, criada.ref);
      if (!completo) this.pendentes.add(top);
    }

    // Do not spin every few seconds on a persistent Telegram/API failure.
    // FloodWait itself is handled by TelegramStorage and waits the full server delay.
    if (this.pendentes.size) this._agendar(30000);
  }
  /** Arquivos da pasta que estão em outro canal são encaminhados para o canal da pasta (sem reenviar). */
  async realocar(top, ref) {
    const grupos = new Map(); // origem -> [{node, i}]
    const walk = (k) => {
      for (const ck of this.index.children.get(k) || []) {
        const node = this.index.nodes.get(ck);
        if (!node) continue;
        if (node.type === 'dir') { walk(ck); continue; }
        (node.parts || []).forEach((partIndex, i) => {
          if (partIndex.chat && partIndex.chat.type === 'channel' && String(partIndex.chat.id) === String(ref.id)) return;
          const origin = partIndex.chat ? JSON.stringify(partIndex.chat) : 'tdc';
          if (!grupos.has(origin)) grupos.set(origin, []);
          grupos.get(origin).push({ n: node, i });
        });
      }
    };
    walk(keyOf(top));

    let movidos = 0;
    let pendentes = 0;
    for (const [origin, itens] of grupos) {
      const de = origin === 'tdc' ? null : JSON.parse(origin);
      for (let a = 0; a < itens.length; a += 100) {
        const lote = itens.slice(a, a + 100);
        let novos;
        try {
          novos = await this.tg.encaminhar(de, lote.map((x) => x.n.parts[x.i].msgId), ref);
        } catch (error) {
          pendentes += lote.length;
          this.log('Could not move files into the folder channel:', error.errorMessage || error.message);
          continue;
        }

        const atualizados = [];
        lote.forEach((item, j) => {
          const newId = novos && novos[j];
          if (!Number.isInteger(newId)) {
            pendentes++;
            return;
          }
          const antigo = item.n.parts[item.i];
          const novo = { ...antigo, msgId: newId, chat: ref, dono: true };
          item.n.parts[item.i] = novo;
          atualizados.push({ item, antigo, novo });
        });

        if (!atualizados.length) continue;

        this.index.changed();
        try {
          // Persist the new Telegram references before deleting any old message.
          this.index.saveNow();
        } catch (error) {
          for (const update of atualizados) update.item.n.parts[update.item.i] = update.antigo;
          this.index.changed();
          pendentes += atualizados.length;
          this.log('Could not persist folder relocation; old messages were kept:', error.message);
          continue;
        }

        movidos += atualizados.length;
        const antigos = atualizados.map((update) => update.antigo);
        try { await this.e.apagarOrfas(antigos); }
        catch (error) { this.log('Could not delete old forwarded messages:', error.message); }
      }
    }

    if (movidos) this.log(movidos + ' file(s) stored in the channel of folder ' + top + '.');
    if (pendentes) {
      this.log('Folder ' + top + ' still has ' + pendentes + ' file part(s) outside its channel; retry scheduled.');
      this.pendentes.add(top);
    }
    return pendentes === 0;
  }
  // ---------- canais criados no celular ----------
  /** Canal → caminhos de topo cujas partes já moram nele (contêiner, não "pasta nova"). */
  _canaisDePartes() {
    const m = new Map();
    for (const nd of this.index.nodes.values()) {
      if (nd.type !== 'file') continue;
      const seg = String(nd.path || '').split('/').filter(Boolean)[0];
      if (!seg) continue;
      for (const pt of nd.parts || []) {
        if (!pt || !pt.chat || !pt.chat.id) continue;
        const id = String(pt.chat.id);
        if (!m.has(id)) m.set(id, new Set());
        m.get(id).add(keyOf('/' + seg));
      }
    }
    return m;
  }

  /** Procura canais privados seus: novos viram pasta; renomeados renomeiam a pasta; apagados somem da unidade. */
  async detectar() {
    const canais = await this.tg.meusCanais();
    const chats = this.index.meta.sync?.chats || {};
    const vistos = new Set();
    for (const e of Object.values(this.mapa())) this._registrar(e); // cheap registry self-healing every cycle
    const usados = this._canaisDePartes(); // canais que já guardam partes: nunca são "pasta nova"
    for (const c of canais) {
      vistos.add(String(c.id));
      const e = this.porCanal(c.id);
      if (e) {
        // Ghost folder: the channel stores parts of files that belong to another path,
        // while its own record shows an empty catalog next to the real one. Deleting it
        // through the mount would take the parts down with it (DELETE kills the channel),
        // so we just drop the record: the catalog becomes a tombstone, the channel stays.
        // The merge brings the record back from the cloud snapshot (folders merge by
        // union, no deletes), so this heal is idempotent and runs on every machine; a
        // non-empty folder is never touched.
        const partes = usados.get(String(c.id));
        if (!e.off && keyOf(e.path) !== '/' && partes && !partes.has(keyOf(e.path)) &&
            this.index.list(e.path).length === 0) {
          if (this.index.get(e.path)) this.index.remove(e.path);
          delete this.mapa()[keyOf(e.path)];
          if (this.index.meta.nomesPastas) delete this.index.meta.nomesPastas[c.title];
          this.index.changed();
          if (!this._avisados) this._avisados = new Set();
          if (!this._avisados.has(String(c.id))) {
            this._avisados.add(String(c.id));
            this.log(`Channel "${c.title}" stores parts of ${[...partes].join(', ')}: unregistered the empty folder ${e.path}, the channel itself stays.`);
          }
          continue;
        }
        if (e.off || c.title === e.title) continue;
        const lembrada = this.tg.chave && (this.index.meta.nomesPastas || {})[c.title];
        if (lembrada && keyOf(lembrada) === keyOf(e.path)) { // renamed with the cipher on: the channel title is a token, the name is ours
          e.title = c.title; e.at = Date.now();
          this.index.changed(); this._registrar(e);
          continue;
        }
        const novo = '/' + nomeSeguro(String(c.title).replace(DEVTAG, ''), 'Channel');
        if (keyOf(novo) !== keyOf(e.path) && !this.index.get(novo) && this.index.get(e.path)) {
          this.index.move(e.path, novo);
          delete this.mapa()[keyOf(e.path)];
          this.mapa()[keyOf(novo)] = e;
          this.log(`Channel renamed on Telegram: folder ${e.path} is now ${novo}.`);
          e.path = novo;
        }
        e.title = c.title; e.at = Date.now();
        this.index.changed();
        continue;
      }
      if (chats['c' + c.id] && chats['c' + c.id].on) continue; // já vem pela aba Sincronizar (\Telegram)
      // under encryption the channel title is a token; if the registry remembers the
      // human name for that token, the folder comes back with it, not with the token hex
      const lembrada = this.tg.chave && (this.index.meta.nomesPastas || {})[c.title];
      let p = lembrada && /^\/[^/]+$/.test(lembrada) && !this.entrada(lembrada) &&
        !(this.index.get(lembrada) && this.index.get(lembrada).type !== 'dir') ? lembrada : null;
      if (!p) {
        p = '/' + nomeSeguro(String(c.title).replace(DEVTAG, ''), 'Channel');
        const dePartes = usados.get(String(c.id)); // caminhos cujas partes já vivem neste canal
        if (dePartes && !dePartes.has(keyOf(p))) { // contêiner de outra pasta: criar uma pasta aqui seria um duplicado-fantasma
          if (!this._avisados) this._avisados = new Set();
          if (!this._avisados.has(String(c.id))) {
            this._avisados.add(String(c.id));
            this.log(`Channel "${c.title}" stores parts of ${[...dePartes].join(', ')}: keeping it internal, not a folder.`);
          }
          continue;
        }
        const existente = this.index.get(p);
        if (existente && existente.type !== 'dir') continue;
        const ocupada = this.entrada(p);
        if (ocupada && !ocupada.off) { p = p + ' (channel)'; if (this.index.get(p) || this.entrada(p)) continue; }
      }
      this.index.mkdirp(p, true);
      this.mapa()[keyOf(p)] = { path: this.index.get(p).path, title: c.title, ref: { type: 'channel', id: String(c.id), hash: String(c.hash) }, lastId: 0, at: Date.now() };
      this.index.changed();
      this._registrar(this.mapa()[keyOf(p)]);
      this.log(`Private channel "${c.title}" found: it became the folder ${p} in the drive.`);
    }
    // canais apagados no Telegram -> a entrada sai da lista de pastas (não há nada para trazer de volta).
    // Entradas já tiradas da unidade (off) também são checadas: senão uma pasta "fora da unidade"
    // cujo canal foi apagado ficaria na lista para sempre.
    for (const [chave, e] of Object.entries(this.mapa())) {
      if (vistos.has(String(e.ref.id))) continue;
      if (await this.tg.canalExiste(e.ref)) {
        // Reachable but not listed: keep it, but say so — this is what a "still in the list"
        // entry looks like when the channel is hidden from the dialog list.
        this.log(`Folder "${e.title}" is not in the channel list but the channel still answers; keeping it.`);
        continue;
      }
      if (this.index.get(e.path)) this.index.remove(e.path);
      delete this.mapa()[chave];
      this.index.changed();
      this.log(`The channel "${e.title}" was deleted on Telegram: removed from the folder list.`);
    }
  }

  /** Traz para as pastas o que foi enviado direto nos canais (pelo celular, por exemplo). */
  async importar() {
    const conhecidas = new Set();
    for (const n of this.index.nodes.values()) if (n.type === 'file') for (const pt of n.parts || []) conhecidas.add(tag(pt));
    let total = 0;
    for (const e of Object.values(this.mapa())) {
      if (e.off) continue;
      if (!this.index.get(e.path)) this.index.mkdirp(e.path, true);
      const ck = 'c' + e.ref.id;
      let maior = e.lastId || 0, novos = 0, menorAdiado = Infinity;
      for await (const { msg, info } of this.tg.varrerCanal(e.ref, e.lastId || 0)) {
        maior = Math.max(maior, msg.id);
        if (!info || conhecidas.has(ck + ':' + msg.id)) continue;
        const legenda = String(msg.message || '');
        let destino = `${e.path}/${nomeSeguro(info.name, 'file_' + msg.id)}`;
        if (legenda === '🔒' || legenda.startsWith('🔒 ')) continue; // arquivo cifrado enviado pela unidade: só o índice sabe o nome
        if (legenda.startsWith('📁 ')) {
          // enviado pela unidade (talvez em outro PC): espera o índice de lá; depois recupera no caminho original
          if (/\((parte|part) \d+(\/\d+)?\)$/.test(legenda)) continue; // webdav escreve "(part i/n)", legado usava "(parte N)"
          if (Date.now() - msg.date * 1000 < ESPERA_LEGENDA) { menorAdiado = Math.min(menorAdiado, msg.id); continue; }
          const orig = norm(legenda.slice(2).trim());
          const rel = orig.split('/').slice(2).join('/');
          if (rel) destino = `${e.path}/${rel.split('/').map((s) => nomeSeguro(s)).join('/')}`;
        }
        const dir = parentOf(destino);
        const dn = this.index.get(dir);
        if (dn && dn.type !== 'dir') continue;
        this.index.mkdirp(dir, true);
        let p = destino;
        if (this.index.get(p)) { const ext = path.posix.extname(p); const b = p.slice(0, p.length - ext.length); for (let i = 2; this.index.get(p); i++) p = `${b} (${i})${ext}`; }
        const mtime = (msg.date || 0) * 1000 || Date.now();
        const tombAt = this.index.meta.tombstones?.[keyOf(p)] || 0;
        if (tombAt >= mtime) { conhecidas.add(ck + ':' + msg.id); continue; }
        const parte = { msgId: msg.id, size: info.size, chat: e.ref, dono: true };
        if (info.thumb) parte.thumb = info.thumb;
        this.index.putFile(p, { size: info.size, parts: [parte], mtime });
        conhecidas.add(ck + ':' + msg.id);
        novos++; total++;
      }
      if (menorAdiado !== Infinity) maior = Math.max(e.lastId || 0, Math.min(maior, menorAdiado - 1));
      if (maior !== e.lastId) { e.lastId = maior; this.index.changed(); }
      if (novos) this.log(`Channel "${e.title}": ${novos} new file(s) in folder ${e.path}.`);
    }
    return total;
  }

  /** Arquivos apagados direto no canal (pelo celular) somem da pasta. */
  async verificarApagados() {
    for (const e of Object.values(this.mapa())) {
      if (e.off) continue;
      const itens = [];
      const walk = (k) => {
        for (const ck of this.index.children.get(k) || []) {
          const n = this.index.nodes.get(ck);
          if (!n) continue;
          if (n.type === 'dir') walk(ck);
          else for (const pt of n.parts || []) if (pt.chat && String(pt.chat.id) === String(e.ref.id)) itens.push({ n, id: pt.msgId });
        }
      };
      walk(keyOf(e.path));
      const sumiram = new Set();
      for (let a = 0; a < itens.length; a += 100) {
        const lote = itens.slice(a, a + 100);
        const existe = await this.tg.mensagensExistem(e.ref, lote.map((x) => x.id));
        lote.forEach((x, j) => { if (!existe[j]) sumiram.add(x.n.path); });
      }
      for (const p of sumiram) {
        if (!this.index.get(p)) continue;
        const restos = this.index.remove(p);
        await this.e.apagarOrfas(restos.filter((pt) => !(pt.chat && String(pt.chat.id) === String(e.ref.id))));
      }
      if (sumiram.size) this.log(`Channel "${e.title}": ${sumiram.size} file(s) deleted on Telegram left the folder.`);
    }
  }

  /**
   * Age-based orphan sweep: channel messages older than N days that neither
   * an index node nor a dedup entry references — corpses of interrupted uploads (a crash
   * between sending a part and recording it in the index). They silently pile up in the channel.
   */
  async svipOrfaos({ idadeDias = 3, limite = 500 } = {}) {
    // with a locked/empty index there are no references to check — the sweep would mow the live archive
    if (this.e._cofreBloqueado || (this.e._indexBloqueado && this.e._indexBloqueado())) return 0;
    if (!this.index.nodes || this.index.nodes.size < 2) return 0;
    const corte = Date.now() - idadeDias * 86400000;
    const cfg = (this.e && this.e.config) || {};
    if (!cfg.channel) return 0; // no main-channel pointer — nothing to cross-check against
    const canals = [{ ref: { type: 'channel', id: cfg.channel.id, hash: cfg.channel.hash }, chave: 'tdc', titulo: 'main' }];
    for (const e of Object.values(this.mapa())) if (!e.off) canals.push({ ref: e.ref, chave: null, titulo: e.title });
    const referenc = new Set();
    for (const n of this.index.nodes.values()) for (const pt of n.parts || []) if (Number.isInteger(pt.msgId)) referenc.add(`${pt.chat ? pt.chat.type + pt.chat.id : 'tdc'}:${pt.msgId}`);
    for (const ent of Object.values(this.index.meta.dedup || {})) if (ent && ent.msgId) referenc.add(`${ent.chat ? ent.chat.type + ent.chat.id : 'tdc'}:${ent.msgId}`);
    if (cfg.lastBackupMsgId) referenc.add(`tdc:${cfg.lastBackupMsgId}`);
    let total = 0;
    for (const { ref, chave, titulo } of canals) {
      const apagar = [];
      const k0 = chave || `${ref.type}${ref.id}`;
      try {
        for await (const { msg } of this.tg.varrerMidia(ref, 0)) {
          if ((msg.date || 0) * 1000 > corte) continue;
          if (!referenc.has(`${k0}:${msg.id}`)) apagar.push(Number(msg.id));
        }
      } catch (err) { this.log(`Sweep "${titulo}": scan interrupted (${err.message}).`); continue; }
      if (!apagar.length) continue;
      const lote = apagar.slice(0, Math.max(0, limite - total));
      if (!lote.length) break;
      try { await this.tg.deleteMessages(lote, ref); total += lote.length; }
      catch (e) { this.log(`Sweep "${titulo}": delete failed (${e.message}).`); }
    }
    if (total) this.log(`Sweep: ${total} orphan message(s) older than ${idadeDias} days cleaned up.`);
    return total;
  }

  /** Traz de volta uma pasta que foi tirada da unidade. */
  /**
   * Drops the entry from the folder list without touching Telegram. Used when the channel is
   * gone (or unreachable) and the entry would otherwise sit in the list forever.
   */
  esquecer(chave) {
    const m = this.mapa();
    const e = m[chave];
    if (!e) throw new Error('Folder not found.');
    if (this.index.get(e.path)) this.index.remove(e.path);
    delete m[chave];
    this.index.changed();
    this.log(`Folder "${e.title}" removed from the folder list by hand.`);
    return { path: e.path, title: e.title };
  }

  reativar(chave) {
    const e = this.mapa()[chave];
    if (!e) throw new Error('Folder not found.');
    if (e.apagado) throw new Error('That channel was deleted on Telegram.');
    let p = e.path;
    if (this.index.get(p) && this.entrada(p) !== e) throw new Error(`Another folder ${p} already exists. Rename it first.`);
    e.off = false; e.lastId = 0; e.at = Date.now();
    this.index.clearTombstonesPrefix(p);
    this.index.mkdirp(p, true);
    this.index.changed();
    this._registrar(e);
    return e;
  }

  lista() {
    return Object.entries(this.mapa()).map(([k, e]) => {
      let arquivos = 0;
      if (!e.off) for (const n of this.index.nodes.values()) if (n.type === 'file' && keyOf(n.path).startsWith(k + '/')) arquivos++;
      return { chave: k, path: e.path, title: e.title, off: !!e.off, apagado: !!e.apagado, arquivos };
    }).sort((a, b) => a.path.localeCompare(b.path, 'pt-BR'));
  }
}

module.exports = { Pastas, tag };
