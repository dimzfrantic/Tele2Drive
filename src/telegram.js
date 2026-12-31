'use strict';
// Conexão com o Telegram (MTProto via GramJS, a mesma base do TeleDrive).
// Login com a conta do usuário, canal privado como "disco", envio/leitura por partes.
const fs = require('fs');
const path = require('path');
const bigInt = require('big-integer');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { CustomFile } = require('telegram/client/uploads');
const { computeCheck } = require('telegram/Password');
const { Previas } = require('./previas');
const { aplicarCTR, novoCifrador } = require('./cifra');
const crypto = require('crypto');
const { FloodWaitGate } = require('./flood-wait');

// Promise with a hard deadline (used where gramJS can hang without rejecting).
const comTempo = (p, ms) => Promise.race([p, new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('Telegram: no reply in ' + (ms / 1000) + 's')), ms); if (t.unref) t.unref(); })]);

const CHANNEL_TITLE = 'Tele2Drive';
const CHANNEL_MARK = '#teledisco-v1';
const ANON_MARK = '#t2d-v2'; // marca dos canais anonimizados (título e descrição viram tokens)
const INDEX_FILE_NAME = 'teledisco-indice.json';
// Índice cifrado com a chave-mestra (v2): o Telegram passa a ver só o cofre (aberto pela senha) e um blob.
// O nome é um falso hex genérico — sem marca do app e sem sufixo que denuncie encriptação.
const INDEX_FILE_CIFRADO = 'c4a1f8be93d07e12.dat';
const INDEX_FILE_CIFRADO_V1 = 'teledisco-indice.tdc'; // versões 0.11.x enviavam com este nome
const CHUNK = 1024 * 1024; // 1 MiB por requisição (máximo do upload.GetFile)
const PARALLEL = 4;
const UP_PARTE = 512 * 1024;            // tamanho de cada pedaço enviado (máximo do Telegram)
const UP_GRANDE = 10 * 1024 * 1024;     // acima disso o Telegram exige o envio "grande"
const UP_PARALELO = 6;                  // pedaços enviados ao mesmo tempo

/** Onde ficam os recursos (ícones) de um .exe/.dll: lê o cabeçalho PE do 1º trecho. */
function regiaoIconesPE(buf) {
  try {
    if (!buf || buf.length < 64 || buf.readUInt16LE(0) !== 0x5a4d) return null;
    const pe = buf.readUInt32LE(0x3c);
    if (pe + 24 > buf.length || buf.readUInt32LE(pe) !== 0x4550) return null;
    const nSec = buf.readUInt16LE(pe + 6), optTam = buf.readUInt16LE(pe + 20), opt = pe + 24;
    const magic = buf.readUInt16LE(opt);
    const dirs = opt + (magic === 0x20b ? 112 : 96);
    if (dirs + 24 > buf.length) return null;
    const rva = buf.readUInt32LE(dirs + 16), tam = buf.readUInt32LE(dirs + 20);
    if (!rva || !tam) return null;
    for (let i = 0, s = opt + optTam; i < nSec && s + 40 <= buf.length; i++, s += 40) {
      const va = buf.readUInt32LE(s + 12), vtam = Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16));
      if (rva >= va && rva < va + vtam) return { inicio: rva - va + buf.readUInt32LE(s + 20), tam };
    }
  } catch {}
  return null;
}

class TelegramStorage {
  constructor({ apiId, apiHash, session, log, cacheDir }) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash);
    this.log = log || (() => {});
    this.floodWait = new FloodWaitGate({ log: this.log });
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, {
      connectionRetries: 10,
      autoReconnect: true,
      deviceModel: 'Tele2Drive',
      appVersion: '0.11.3',
      systemVersion: 'Windows',
    });
    this.client.setLogLevel('error');
    this.peer = null; // InputPeerChannel
    this._msgCache = new Map(); // msgId -> {msg, at}
    this._login = null;
    this.previas = cacheDir ? new Previas(cacheDir) : null;
    this._filaPrev = [];
    this._naFila = new Set();
    this._trabalhando = 0;
    this._regioes = new Map(); // chave -> Set(offsets) de ícones de .exe
    this.chave = null; // chave-mestra da criptografia (Opções), quando ligada/desbloqueada
  }

  sessionString() { return this.client.session.save(); }

  async connect() { await this.client.connect(); }

  /** true = logado; false = sessão encerrada pelo Telegram; lança erro se for problema de rede. */
  async sessaoValida() {
    try { await this.client.invoke(new Api.updates.GetState()); return true; }
    catch (e) {
      if (/AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/.test(e.errorMessage || '')) return false;
      throw e;
    }
  }

  async isAuthorized() {
    try { return await this.client.checkAuthorization(); } catch { return false; }
  }

  async me() {
    const u = await this.client.getMe();
    return { id: String(u.id), name: [u.firstName, u.lastName].filter(Boolean).join(' '), username: u.username || '', phone: u.phone || '' };
  }

  // ---------- Login em etapas (a interface pede telefone, código, senha 2FA) ----------
  async sendCode(phone) {
    const r = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, phone);
    this._login = { phone, hash: r.phoneCodeHash };
    return { viaApp: r.isCodeViaApp };
  }

  async signIn(code) {
    if (!this._login) throw new Error('Request the code first');
    try {
      const r = await this.client.invoke(new Api.auth.SignIn({
        phoneNumber: this._login.phone, phoneCodeHash: this._login.hash, phoneCode: String(code).trim(),
      }));
      if (r instanceof Api.auth.AuthorizationSignUpRequired) throw new Error('This number has no Telegram account. Create the account in the Telegram app first.');
      return { needPassword: false };
    } catch (e) {
      if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  /**
   * Login por QR Code (igual ao Telegram Desktop/TeleDrive). Chama onQr(url, expiraEm) a cada token novo.
   * Resolve {needPassword} quando o usuário escaneia; rejeita se cancelado.
   */
  async qrLogin(onQr, cancel) {
    const creds = { apiId: this.apiId, apiHash: this.apiHash };
    let scanned = false;
    let wake = null;
    const handler = (u) => { if (u instanceof Api.UpdateLoginToken) { scanned = true; if (wake) wake(); } };
    this.client.addEventHandler(handler);
    const exportar = () => this.client.invoke(new Api.auth.ExportLoginToken({ apiId: creds.apiId, apiHash: creds.apiHash, exceptIds: [] }));
    const tratar = async (r) => {
      if (r instanceof Api.auth.LoginTokenMigrateTo) {
        await this.client._switchDC(r.dcId);
        r = await this.client.invoke(new Api.auth.ImportLoginToken({ token: r.token }));
      }
      if (r instanceof Api.auth.LoginTokenSuccess) return { done: true };
      return { done: false, token: r };
    };
    try {
      while (!cancel.cancelled) {
        let r;
        try { r = await exportar(); }
        catch (e) { if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true }; throw e; }
        const t = await tratar(r);
        if (t.done) return { needPassword: false };
        const tok = t.token;
        const url = 'tg://login?token=' + Buffer.from(tok.token).toString('base64url');
        onQr(url, tok.expires * 1000);
        // espera escanear, expirar (renova) ou cancelar
        const ms = Math.max(5000, Math.min(tok.expires * 1000 - Date.now() - 2000, 30000));
        await new Promise((res) => { wake = res; cancel.wake = res; setTimeout(res, ms); });
        wake = null;
        if (scanned) {
          scanned = false;
          try {
            const t2 = await tratar(await exportar());
            if (t2.done) return { needPassword: false };
          } catch (e) { if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true }; throw e; }
        }
      }
      throw Object.assign(new Error('QR login cancelled'), { cancelled: true });
    } finally {
      this.client.removeEventHandler(handler);
    }
  }

  async checkPassword(password) {
    const pwd = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwd, password);
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    return true;
  }

  async logout() {
    try { await this.client.invoke(new Api.auth.LogOut()); } catch {}
  }

  // ---------- Canal privado ----------
  /** Usa o canal salvo, procura um existente (marcado) ou cria um novo. */
  async ensureChannel(saved) {
    if (saved && saved.id && saved.hash) {
      this.peer = new Api.InputPeerChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) });
      try {
        await this.client.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) })] }));
        return { ...saved, created: false };
      } catch (e) { this.log('Saved channel invalid, searching...', e.message); this.peer = null; }
    }
    // procura nos diálogos um canal criado pelo app (título pode ser anônimo — marca na descrição decide)
    for await (const d of this.client.iterDialogs({ limit: 500 })) {
      const ent = d.entity;
      if (ent instanceof Api.Channel && ent.creator) {
        try {
          const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
          const about = full.fullChat.about || '';
          if (about.includes(CHANNEL_MARK) || about.includes(ANON_MARK)) {
            this.peer = new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash });
            return { id: ent.id.toString(), hash: ent.accessHash.toString(), title: ent.title, created: false };
          }
        } catch {}
      }
    }
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: CHANNEL_TITLE,
      about: `Do not delete the messages here. ${CHANNEL_MARK}`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    return { id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title, created: true };
  }

  // ---------- Envio ----------
  /** Envia um arquivo local como documento. Retorna {msgId, size}. */
  /** Message cache with eviction: TTL 1h, ~6000 entries max (a plain Map grew to
   *  hundreds of MB on large libraries). */
  _cachePut(ck, msg) {
    this._msgCache.set(ck, { msg, at: Date.now() });
    if (this._msgCache.size > 4000 && !this._cacheEvictT) {
      this._cacheEvictT = setTimeout(() => {
        this._cacheEvictT = null;
        const agora = Date.now();
        for (const [k, v] of this._msgCache) if (agora - v.at > 3600000) this._msgCache.delete(k);
        while (this._msgCache.size > 6000) this._msgCache.delete(this._msgCache.keys().next().value);
      }, 0);
    }
  }

  async uploadFile(localPath, displayName, caption, onProgress, ref) {
    const size = fs.statSync(localPath).size;
    const file = new CustomFile(displayName || path.basename(localPath), size, localPath);
    // Upload watchdog for long sends: does not measure total time (a big file can take
    // arbitrarily long), only silence — 2 minutes without a single progress tick is a dead
    // socket, not a slow connection.
    let vivo = Date.now(), fim = false;
    const vigia = (async () => { for (;;) { await new Promise((r) => setTimeout(r, 15000)); if (fim) return; if (Date.now() - vivo > 120000) throw new Error('Telegram: upload stalled (no server reply)'); } })();
    let msg;
    try {
      msg = await Promise.race([this.floodWait.run('messages.SendMedia', () => this.client.sendFile(ref ? this._peerDe(ref) : this.peer, {
        file,
        caption: (caption || '').slice(0, 1000),
        forceDocument: true,
        workers: 8,
        progressCallback: (p) => { vivo = Date.now(); if (onProgress) onProgress(Number(p)); },
      })), vigia]);
    } finally { fim = true; }
    this._cachePut((ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msg.id, msg);
    return { msgId: msg.id, size };
  }

  /**
   * Envio direto, sem arquivo temporário: os bytes que chegam da unidade vão sendo mandados ao Telegram
   * em pedaços de 512 KB. 'tamanho' (se conhecido) evita guardar nada; sem ele, guarda até 10 MB na memória.
   * Retorna {escrever(buf), concluir(caption) -> {msgId, size, cx?}, cancelar()}.
   */
  novoEnvio({ nome, tamanho, ref, cifrar, onProgress }) {
    const tg = this;
    const fileId = bigInt.randBetween(bigInt(1), bigInt('9223372036854775807'));
    const cif = cifrar ? novoCifrador(cifrar) : null;
    // envio cifrado: o tamanho nunca vai announced (chunks com total -1 até ao fim) —
    // é isso que permite colar lixo aleatório no fim sem INVALID_PARTS, e o Telegram
    // nem pela ordem dos pacotes sabe o tamanho final até ao último pedaço
    const conhecido = !cifrar && Number.isFinite(tamanho) && tamanho >= 0;
    let grande = conhecido ? tamanho > UP_GRANDE : null; // null = ainda não sabe
    const totalConhecido = conhecido ? Math.max(1, Math.ceil(tamanho / UP_PARTE)) : -1;
    let pend = [], pendTam = 0, idx = 0, recebido = 0, enviado = 0, erro = null, cancelado = false;
    const voando = new Set();
    const mandar = (i, bytes, total) => {
      const p = (async () => {
        for (let t = 0; ; t++) {
          if (cancelado) throw new Error('Upload cancelled');
          try {
            await tg.floodWait.run('upload.SaveFilePart', async () => {
              const sender = await tg.client.getSender(tg.client.session.dcId);
              return sender.send(grande
                ? new Api.upload.SaveBigFilePart({ fileId, filePart: i, fileTotalParts: total, bytes })
                : new Api.upload.SaveFilePart({ fileId, filePart: i, bytes }));
            }, { isCancelled: () => cancelado, throttle: false });
            enviado += bytes.length;
            if (onProgress) onProgress(enviado);
            return;
          } catch (e) {
            if (e && (e.cancelled || e.floodWaitLimit)) throw e;
            if (t < 8) { await new Promise((r) => setTimeout(r, 1000 * (t + 1))); continue; }
            throw e;
          }
        }
      })();
      voando.add(p);
      p.catch((e) => { erro = erro || e; }).finally(() => voando.delete(p));
      return p;
    };
    const juntar = (n) => {
      const out = Buffer.allocUnsafe(n);
      let o = 0;
      while (o < n) {
        const b = pend[0], take = Math.min(b.length, n - o);
        b.copy(out, o, 0, take);
        o += take;
        if (take === b.length) pend.shift(); else pend[0] = b.subarray(take);
      }
      pendTam -= n;
      return out;
    };
    // manda os pedaços completos; no modo "sem tamanho" guarda sempre o último (ele leva o total)
    const despejar = async (fim) => {
      const pronto = () => {
        if (grande === null || pendTam === 0) return false;
        if (conhecido) return pendTam >= UP_PARTE || fim;
        return pendTam > UP_PARTE; // sem tamanho: o último pedaço fica para concluir()
      };
      while (pronto()) {
        while (voando.size >= UP_PARALELO) await Promise.race(voando).catch(() => {});
        if (erro) throw erro;
        mandar(idx++, juntar(Math.min(UP_PARTE, pendTam)), totalConhecido);
      }
    };
    return {
      async escrever(buf) {
        if (erro) throw erro;
        if (!buf.length) return;
        if (cif) buf = cif.cifrar(buf);
        pend.push(Buffer.from(buf)); pendTam += buf.length; recebido += buf.length;
        if (grande === null && recebido > UP_GRANDE) grande = true;
        await despejar(false);
      },
      async concluir(caption) {
        if (grande === null) grande = false;
        if (cif && recebido && !cancelado) { // disfarça o tamanho: lixo cifrado no fim, o índice guarda o tamanho lógico
          const cap = Math.max(65536, Math.floor(recebido * 0.12));
          const pad = 4096 + (crypto.randomBytes(4).readUInt32BE(0) % cap);
          const lixo = crypto.randomBytes(pad); pend.push(lixo); pendTam += pad;
        }
        await despejar(true);
        if (!conhecido && pendTam > 0) { // último pedaço: agora o total é conhecido
          await Promise.all([...voando]).catch(() => {});
          if (erro) throw erro;
          const total = idx + 1;
          await mandar(idx++, juntar(pendTam), grande ? total : -1);
        }
        await Promise.all([...voando]).catch(() => {});
        if (erro) throw erro;
        if (conhecido && recebido !== tamanho) throw new Error(`Incomplete upload (${recebido} of ${tamanho} bytes)`);
        const partes = Math.max(idx, 1);
        if (!recebido) throw new Error('Empty files are not sent to Telegram');
        const arq = grande ? new Api.InputFileBig({ id: fileId, parts: partes, name: nome }) : new Api.InputFile({ id: fileId, parts: partes, name: nome, md5Checksum: '' });
        const ref2 = ref || null;
        const msg = await tg.floodWait.run('messages.SendMedia', () => tg.client.sendFile(ref2 ? tg._peerDe(ref2) : tg.peer, {
          file: arq, caption: (caption || '').slice(0, 1000), forceDocument: true,
          attributes: [new Api.DocumentAttributeFilename({ fileName: nome })],
        }), { isCancelled: () => cancelado });
        tg._cachePut((ref2 ? `${ref2.type}${ref2.id || ''}` : 'tdc') + ':' + msg.id, msg);
        return cif ? { msgId: msg.id, size: recebido, cx: cif.iv } : { msgId: msg.id, size: recebido };
      },
      cancelar() { cancelado = true; },
      get recebido() { return recebido; },
    };
  }

  /** Decifra (se o arquivo foi enviado com criptografia) um trecho lido no byte 'offset'. */
  _abrir(part, offset, buf) {
    if (!part || typeof part !== 'object' || !part.cx) return buf;
    if (!this.chave) throw Object.assign(new Error('This file is encrypted. Enter the encryption password in Options to open it.'), { code: 'EACCES' });
    return aplicarCTR(this.chave, part.cx, offset, buf);
  }

  async deleteMessages(ids, ref) {
    const list = [...new Set(ids)].filter((x) => Number.isInteger(x));
    if (ref && ref.type !== 'channel') return; // só apaga nos canais do TeleDisco
    const canal = ref ? new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }) : this.peer;
    const pre = ref ? `channel${ref.id}` : 'tdc';
    for (let i = 0; i < list.length; i += 100) {
      const slice = list.slice(i, i + 100);
      try {
        await this.floodWait.run('channels.DeleteMessages', () => this.client.invoke(new Api.channels.DeleteMessages({ channel: canal, id: slice })));
      } catch (e) {
        // The channel no longer exists (deleted/hidden): its messages died with it — goal
        // reached, stay silent so an orphan sweep does not scream CHANNEL_PRIVATE every pass.
        const code = (e && (e.errorMessage || e.message)) || '';
        if (/CHANNEL_PRIVATE|CHANNEL_ID_INVALID|CHANNELS_LIST_EMPTY/i.test(code)) {
          slice.forEach((id) => this._msgCache.delete(pre + ':' + id));
          return;
        }
        // Network failure: the slice was not deleted — report to the host so it can queue a
        // retry, otherwise the tombstone expires after 30 days and the file "resurrects"
        // from somebody else's snapshot.
        if (this.onDeleteFailed) { try { this.onDeleteFailed(slice, ref || null); } catch {} }
        throw e;
      }
      slice.forEach((id) => this._msgCache.delete(pre + ':' + id));
    }
  }

  /** true when the message still lives in the channel (used by upload dedup). */
  async temMensagem(ref, msgId) {
    try {
      const canal = ref && ref.type === 'channel'
        ? new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }) : this.peer;
      const msgs = await comTempo(this.client.getMessages(canal, { ids: [msgId] }), 15000);
      const m = Array.isArray(msgs) && msgs[0];
      // MessageEmpty is still a "message": a deleted chunk returns an empty object,
      // and for dedup only a document/photo is alive — otherwise a resurrected id
      // drags the node into a resurrect/evacuate loop.
      return !!(m && m.media && (m.media.document || m.media.photo));
    } catch { return false; }
  }


  // ---------- Pastas = canais privados ----------
  async criarCanal(titulo) {
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: String(titulo).slice(0, 128),
      about: `Do not delete the messages here. ${ANON_MARK} #teledisco-pasta`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    return { type: 'channel', id: ch.id.toString(), hash: ch.accessHash.toString() };
  }

  /** Fresh access hash for a channel: GetChannels with the current hash first,
      then raw GetDialogs (the archive included). */
  async _refrescarHash(ref) {
    try {
      const r = await this.client.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) })] }));
      const ch = (r.chats || []).find((x) => String(x.id) === String(ref.id));
      if (ch && ch.accessHash != null) return ch.accessHash.toString();
    } catch {}
    for (const folderId of [0, 1]) {
      try {
        const got = await this.client.invoke(new Api.messages.GetDialogs({ offsetDate: 0, offsetId: 0, offsetPeer: new Api.InputPeerEmpty(), limit: 100, hash: bigInt(0), folderId }));
        for (const ch of got.chats || []) {
          if (ch instanceof Api.Channel && String(ch.id) === String(ref.id) && ch.accessHash != null) return ch.accessHash.toString();
        }
      } catch {}
    }
    return null;
  }

  /** Propagates the fresh hash to index.part.chat and meta.pastas.ref so every later
      call uses a valid one. */
  _persistirHash(id, hash) {
    const idx = this.index;
    if (!idx || !hash) return false;
    let mudou = false;
    for (const n of idx.nodes.values()) for (const pt of n.parts || []) {
      if (pt.chat && String(pt.chat.id) === String(id) && pt.chat.hash !== hash) { pt.chat.hash = hash; mudou = true; }
    }
    for (const ent of Object.values(idx.meta.pastas || {})) {
      if (ent.ref && String(ent.ref.id) === String(id) && ent.ref.hash !== hash) { ent.ref.hash = hash; mudou = true; }
    }
    if (mudou) idx.changed();
    return mudou;
  }

  /** Keeps the hash returned by an update response (rename/editAbout) — CHANNEL_PRIVATE prevention. */
  _capturarHash(res, ref) {
    try {
      const chats = [...((res && res.chats) || []), ...(((res && res.actual) || {}).chats || [])];
      const ch = chats.find((x) => x instanceof Api.Channel && String(x.id) === String(ref.id) && x.accessHash != null);
      if (ch) { const h = ch.accessHash.toString(); this._persistirHash(ref.id, h); return h; }
    } catch {}
    return null;
  }

  /** Troca a descrição (about) do canal. Não existe channels.editAbout na esquema actual
   *  (nem no GramJS 2.26, nem no api.tl do Telegram): o método é messages.editChatAbout,
   *  que aceita InputPeerChannel. A resposta é Bool, por isso o accessHash não é renovado
   *  aqui — quem o precisa (renomearCanal/_anonimizar) já o captura do EditTitle. */
  async editarSobre(ref, texto) {
    const peer = new Api.InputPeerChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    return this.client.invoke(new Api.messages.EditChatAbout({ peer, about: String(texto).slice(0, 255) }));
  }

  async renomearCanal(ref, titulo) {
    const res = await this.client.invoke(new Api.channels.EditTitle({ channel: new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }), title: String(titulo).slice(0, 128) }));
    this._capturarHash(res, ref);
  }

  /** Título vira token aleatório; descrição — quando a camada do GramJS permitir (editAbout). */
  async anonimizarCanal(ref, titulo) {
    const ch = new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    const r1 = await this.client.invoke(new Api.channels.EditTitle({ channel: ch, title: String(titulo).slice(0, 128) }));
    this._capturarHash(r1, ref);
    // Antes isto caía num catch silencioso: channels.editAbout não existe na esquema actual e
    // a marca ficava visível na descrição do canal. Agora vai messages.editChatAbout, e uma
    // falha aparece — _anonimizar no engine já registra o motivo.
    await this.editarSobre(ref, `Do not delete the messages here. ${ANON_MARK}`);
  }

  /** Encaminha mensagens (sem reenviar o arquivo). Retorna os novos ids na mesma ordem. */
  async encaminhar(deRef, ids, paraRef) {
    const r = await this.floodWait.run('messages.ForwardMessages', () => this.client.forwardMessages(this._peerDe(paraRef), { messages: ids, fromPeer: deRef ? this._peerDe(deRef) : this.peer, dropAuthor: true, silent: true }));
    return ids.map((_, i) => (r[i] && r[i].id) || null);
  }

  /** Para cada id, true se a mensagem ainda existe com arquivo. */
  async mensagensExistem(ref, ids) {
    const msgs = await this.floodWait.run('messages.GetMessages', () => this.client.getMessages(this._peerDe(ref), { ids }));
    // GetMessages does not guarantee the requested order or length: match by id,
    // otherwise the "tail" of the batch is falsely reported dead and reconciliation
    // evacuates fresh files.
    const byId = new Map();
    for (const m of msgs || []) if (m && m.id != null) byId.set(String(m.id), m);
    return ids.map((id) => {
      const m = byId.get(String(id));
      return !!(m && !(m instanceof Api.MessageEmpty) && m.media);
    });
  }

  async canalExiste(ref) {
    try {
      const r = await this.client.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) })] }));
      const c = r.chats && r.chats[0];
      return !!c && !(c instanceof Api.ChannelForbidden) && !c.left;
    } catch (e) {
      const m = e.errorMessage || '';
      if (/CHANNEL_INVALID|CHANNEL_PRIVATE|CHANNEL_PUBLIC_GROUP_NA/.test(m)) return false;
      return true; // erro de rede: na dúvida, não mexe
    }
  }

  /** Canais privados (não grupos) criados por você, menos o canal principal do TeleDisco. */
  async meusCanais() {
    const principal = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const lista = [];
    for await (const d of this.client.iterDialogs({ limit: 2000 })) {
      const e = d.entity;
      if (!(e instanceof Api.Channel) || !e.broadcast || !e.creator || e.username || e.left) continue;
      if (e.id.toString() === principal) continue;
      lista.push({ id: e.id.toString(), hash: e.accessHash.toString(), title: e.title || 'Channel' });
    }
    return lista;
  }

  /** Todas as mensagens com arquivo de um canal, com id > minId. Gera {msg, info}. */
  async *varrerCanal(ref, minId) {
    for await (const msg of this.client.iterMessages(this._peerDe(ref), { minId: minId || 0, waitTime: 1 })) {
      if (!msg || !msg.media) continue;
      yield { msg, info: infoMidia(msg, { incluirCurtos: true }) };
    }
  }

  // ---------- Leitura ----------
  /** InputPeer de uma conversa (ref salvo no índice) ou o canal do TeleDisco. */
  _peerDe(ref) {
    if (!ref) return this.peer;
    if (ref.type === 'self') return new Api.InputPeerSelf();
    if (ref.type === 'channel') return new Api.InputPeerChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigInt(ref.id) });
    if (ref.type === 'user') return new Api.InputPeerUser({ userId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    throw new Error('Unknown chat');
  }

  /** Aceita o número da mensagem (canal do TeleDisco) ou a parte do índice {msgId, chat, thumb}. */
  async _message(part, fresh) {
    const ref = typeof part === 'object' ? part.chat : null;
    const msgId = typeof part === 'object' ? part.msgId : part;
    const ck = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msgId;
    const c = this._msgCache.get(ck);
    if (!fresh && c && Date.now() - c.at < 30 * 60 * 1000) return c.msg;
    const [msg] = await this.client.getMessages(this._peerDe(ref), { ids: [msgId] });
    if (!msg || !msg.media || !(msg.media.document || msg.media.photo)) {
      throw Object.assign(new Error(`Message ${msgId} not found (was it deleted on Telegram?)`), { code: 'ENOENT' });
    }
    this._cachePut(ck, msg);
    return msg;
  }

  _localizacao(msg, part) {
    if (msg.media.document) {
      const doc = msg.media.document;
      return { dcId: doc.dcId, loc: new Api.InputDocumentFileLocation({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: '' }) };
    }
    const ph = msg.media.photo;
    const thumb = (typeof part === 'object' && part.thumb) || maiorFoto(ph).type;
    return { dcId: ph.dcId, loc: new Api.InputPhotoFileLocation({ id: ph.id, accessHash: ph.accessHash, fileReference: ph.fileReference, thumbSize: thumb }) };
  }

  async _getChunk(part, offset, state) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const msg = await this._message(part, attempt > 0 && state.refRefresh);
        const { dcId: dcDoc, loc } = this._localizacao(msg, part);
        const dcId = state.dcId || dcDoc;
        const sender = await this.client.getSender(dcId);
        const r = await this.floodWait.run('upload.GetFile', () => this.client.invokeWithSender(new Api.upload.GetFile({
          location: loc,
          offset: bigInt(offset),
          limit: CHUNK,
          precise: false,
          cdnSupported: false,
        }), sender));
        return Buffer.from(r.bytes);
      } catch (e) {
        if (e && (e.floodWaitLimit || e.cancelled)) throw e;
        const m = e.errorMessage || '';
        if (e.code === 'ENOENT') throw e;
        if (m.startsWith('FILE_REFERENCE')) { state.refRefresh = true; continue; }
        if (m === 'CHANNEL_PRIVATE' && part && part.chat) {
          // the channel hash rotated (rename/editAbout): refresh it and retry once
          // per read attempt
          if (!state._privateRetried) {
            state._privateRetried = true;
            const h = await this._refrescarHash(part.chat);
            if (h) { this._persistirHash(part.chat.id, h); continue; }
          }
        }
        if (e.newDc || m.startsWith('FILE_MIGRATE')) { state.dcId = e.newDc; continue; }
        if (attempt < 4) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
        throw e;
      }
    }
    throw new Error('Failed to download chunk');
  }

  // ---------- Cache de carregamento (prévias) ----------
  _chavePrev(part) {
    const ref = typeof part === 'object' ? part.chat : null;
    const id = typeof part === 'object' ? part.msgId : part;
    return (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + id + (part && part.thumb ? ':' + part.thumb : '');
  }

  /** O 1º trecho de todo arquivo e o último (se o tamanho é conhecido) ficam guardados em disco. */
  _cacheavel(part, offset) {
    if (!this.previas) return false;
    if (offset === 0) return true;
    const size = typeof part === 'object' ? part.size : 0;
    if (size && offset === Math.floor((size - 1) / CHUNK) * CHUNK) return true;
    const r = this._regioes.get(this._chavePrev(part));
    return !!r && r.has(offset);
  }

  /** Trechos com os ícones de um .exe (até 6 MB), a partir do 1º trecho. */
  _anotarRegiao(part, buf0) {
    const r = regiaoIconesPE(buf0);
    if (!r) return [];
    const size = typeof part === 'object' ? part.size : 0;
    const offs = [];
    for (let o = Math.floor(r.inicio / CHUNK) * CHUNK; o < r.inicio + r.tam && offs.length < 6; o += CHUNK) {
      if (o > 0 && (!size || o < size)) offs.push(o);
    }
    if (offs.length) this._regioes.set(this._chavePrev(part), new Set(offs));
    return offs;
  }

  async _trecho(part, offset, state) {
    const anotar = (b) => { try { this._anotarRegiao(part, this._abrir(part, 0, b)); } catch {} };
    if (this.previas) { const b = await this.previas.ler(this._chavePrev(part), offset); if (b) { if (offset === 0) anotar(b); return b; } }
    const buf = await this._getChunk(part, offset, state);
    if (offset === 0 && this.previas) anotar(buf);
    if (this._cacheavel(part, offset)) this.previas.gravar(this._chavePrev(part), offset, buf).catch(() => {});
    return buf;
  }

  /**
   * Ao abrir uma pasta: busca de uma vez os dados das mensagens e baixa em segundo plano o começo
   * dos arquivos que o Windows lê para miniaturas/propriedades (fotos, vídeos, músicas, PDF, Office, .exe).
   */
  preaquecer(arquivos) {
    if (!this.previas) return;
    const RE = /\.(jpe?g|png|gif|webp|bmp|heic|tiff?|mp4|mkv|mov|avi|wmv|webm|m4v|3gp|mp3|m4a|flac|wav|ogg|opus|pdf|docx?|xlsx?|pptx?|exe|dll|epub|psd|zip|apk)$/i;
    const FIM = /\.(mp4|mov|m4v|3gp|mkv|webm|avi|pdf|docx|xlsx|pptx|epub|zip|apk)$/i; // índice/sumário no fim do arquivo
    const novos = [];
    for (const f of arquivos.slice(0, 300)) {
      if (!RE.test(f.path) || !f.parts || !f.parts.length) continue;
      const pts = [{ part: f.parts[0], o: 0 }];
      const ult = f.parts[f.parts.length - 1];
      if (FIM.test(f.path) && ult.size > CHUNK) pts.push({ part: ult, o: Math.floor((ult.size - 1) / CHUNK) * CHUNK });
      for (const x of pts) {
        const k = this._chavePrev(x.part) + '@' + x.o;
        if (this._naFila.has(k)) continue;
        this._naFila.add(k);
        novos.push({ ...x, k });
      }
    }
    if (!novos.length) return;
    this._filaPrev = novos.concat(this._filaPrev).slice(0, 600); // pasta aberta agora tem prioridade
    this._aquecerMensagens(novos.map((x) => x.part)).catch(() => {}).finally(() => this._rodarFila());
  }

  async _aquecerMensagens(partes) {
    const grupos = new Map();
    for (const pt of partes) {
      const ref = pt.chat || null;
      const ck = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + pt.msgId;
      const c = this._msgCache.get(ck);
      if (c && Date.now() - c.at < 30 * 60 * 1000) continue;
      const g = JSON.stringify(ref);
      if (!grupos.has(g)) grupos.set(g, { ref, ids: [] });
      grupos.get(g).ids.push(pt.msgId);
    }
    for (const { ref, ids } of grupos.values()) {
      for (let i = 0; i < ids.length; i += 100) {
        const lote = ids.slice(i, i + 100);
        const msgs = await this.client.getMessages(this._peerDe(ref), { ids: lote });
        msgs.forEach((m) => {
          if (m && m.media && (m.media.document || m.media.photo)) this._cachePut((ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + m.id, m);
        });
      }
    }
  }

  _rodarFila() {
    while (this._trabalhando < 3 && this._filaPrev.length) {
      const x = this._filaPrev.shift();
      this._trabalhando++;
      (async () => {
        const buf = await this._trecho(x.part, x.o, {});
        if (x.o === 0) { // .exe: já busca também o pedaço onde ficam os ícones
          let claro = null; try { claro = this._abrir(x.part, 0, buf); } catch {}
          const extra = this._anotarRegiao(x.part, claro).map((o) => ({ part: x.part, o, k: this._chavePrev(x.part) + '@' + o }))
            .filter((y) => !this._naFila.has(y.k));
          extra.forEach((y) => this._naFila.add(y.k));
          this._filaPrev = extra.concat(this._filaPrev);
        }
      })().catch(() => {}).finally(() => { this._trabalhando--; this._naFila.delete(x.k); this._rodarFila(); });
    }
  }

  /** Lê bytes [start, end] (inclusivo) de uma parte. Gerador assíncrono de Buffers, com downloads em paralelo. */
  async *readRange(part, start, end) {
    if (end < start) return;
    if (part && part.cx && !this.chave) this._abrir(part, 0, Buffer.alloc(0)); // erro claro: falta a senha
    const first = Math.floor(start / CHUNK) * CHUNK;
    const offsets = [];
    for (let o = first; o <= end; o += CHUNK) offsets.push(o);
    const state = {};
    const pending = [];
    let next = 0;
    // O Windows lê só o começo de dezenas de arquivos para montar ícones/miniaturas: 1 pedaço por vez
    // até ficar claro que é uma leitura contínua (cópia/vídeo), aí baixa 4 em paralelo.
    let paralelo = 1, lidos = 0;
    const launch = () => { while (pending.length < paralelo && next < offsets.length) { const o = offsets[next++]; pending.push({ o, p: this._trecho(part, o, state) }); } };
    launch();
    while (pending.length) {
      const { o, p } = pending.shift();
      let buf = this._abrir(part, o, await p);
      if (++lidos >= 2) paralelo = PARALLEL;
      launch();
      const s = Math.max(start - o, 0);
      const e = Math.min(end - o + 1, buf.length);
      if (s < e) yield buf.subarray(s, e);
      if (buf.length < CHUNK) break; // fim do arquivo
    }
  }

  // ---------- Sincronização: conversas e mídia ----------
  /** Mensagens Salvas + canais e grupos da conta (menos o canal do próprio TeleDisco). */
  async listarConversas() {
    const meuCanal = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const lista = [{ key: 'self', title: 'Saved Messages', kind: 'salvas', ref: { type: 'self' }, criador: true }];
    for await (const d of this.client.iterDialogs({ limit: 2000 })) {
      const e = d.entity;
      if (e instanceof Api.Channel) {
        if (e.left || e.id.toString() === meuCanal) continue;
        lista.push({ key: 'c' + e.id, title: e.title || 'Untitled', kind: e.megagroup ? 'grupo' : 'canal', ref: { type: 'channel', id: e.id.toString(), hash: e.accessHash.toString() }, criador: !!e.creator, admin: !!e.adminRights, privado: !e.username });
      } else if (e instanceof Api.Chat) {
        if (e.deactivated || e.left || e.migratedTo) continue;
        lista.push({ key: 'g' + e.id, title: e.title || 'Untitled', kind: 'grupo', ref: { type: 'chat', id: e.id.toString() }, criador: !!e.creator, admin: !!e.adminRights, privado: true });
      }
    }
    return lista;
  }

  /** Percorre fotos, vídeos, arquivos e músicas de uma conversa com id > minId. Gera {msg, info}. */
  async *varrerMidia(ref, minId) {
    const peer = ref.type === 'self' ? 'me' : this._peerDe(ref);
    const vistos = new Set();
    const filtros = [new Api.InputMessagesFilterPhotoVideo(), new Api.InputMessagesFilterDocument(), new Api.InputMessagesFilterMusic()];
    for (const filter of filtros) {
      for await (const msg of this.client.iterMessages(peer, { filter, minId: minId || 0, waitTime: 1 })) {
        if (!msg || vistos.has(msg.id)) continue;
        vistos.add(msg.id);
        yield { msg, info: infoMidia(msg) };
      }
    }
  }

  // ---------- Backup do índice dentro do próprio canal ----------
  // Com chave-mestra disponível, o índice viaja cifrado (AES-256-GCM). No envelope fica só
  // o cofre (scrypt da senha) — o que permite pedir a senha num PC novo antes de ler o índice.
  async backupIndex(json) {
    if (!this.chave && json.meta && json.meta.cifra) { // jamais re-expor em claro um índice que já viveu cifrado
      this.log('Vault locked: index snapshot postponed until the password is entered.');
      return null;
    }
    let nome = INDEX_FILE_NAME;
    let buf = Buffer.from(JSON.stringify(json));
    if (this.chave) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', this.chave, iv);
      const ct = Buffer.concat([c.update(buf), c.final()]);
      buf = Buffer.from(JSON.stringify({
        v: 2,
        vault: (json.meta && json.meta.cifra) || null,
        iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), blob: ct.toString('base64'),
        pad: crypto.randomBytes(2048 + (crypto.randomBytes(2).readUInt16BE(0) % 65536)).toString('base64'),
      }));
      nome = INDEX_FILE_CIFRADO;
      this.log('Index backup is encrypted (AES-256-GCM, master key).');
    }
    const envio = this.novoEnvio({ nome, tamanho: buf.length });
    for (let o = 0; o < buf.length; o += UP_PARTE) await envio.escrever(buf.subarray(o, o + UP_PARTE));
    const { msgId } = await envio.concluir(this.chave ? '' : `${CHANNEL_MARK} index rev ${json.rev}`);
    // Every pin move leaves a service notice in the channel (MessageActionPinMessage): it
    // counts toward the same message-slot ceiling as the file parts, and an idle app re-pins
    // its snapshot every minute or two — one production channel accumulated 1027 of them.
    // The notice id comes back in the update response, so delete it right here, best effort:
    // a failed delete costs exactly one notice, and `cli.js limpar --pins` sweeps whatever
    // accumulates anyway. If the pin itself failed there is no notice to remove.
    try {
      const upd = await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer, id: msgId, silent: true }));
      const novos = ((upd && upd.affectedMessages && upd.affectedMessages.newMsgs) || []).map(Number);
      const servico = novos.find((id) => id !== msgId);
      if (servico) await this.deleteMessages([servico]);
    } catch {}
    return msgId;
  }

  /** Procura o backup de índice mais recente no canal. Se for o mesmo ou mais antigo que 'conhecido', não baixa. */
  async findLatestIndex(conhecido) {
    const achar = (msgs) => {
      let best = null;
      for (const m of msgs || []) {
        const name = m.media?.document?.attributes?.find((a) => a.fileName)?.fileName;
        if (name !== INDEX_FILE_NAME && name !== INDEX_FILE_CIFRADO && name !== INDEX_FILE_CIFRADO_V1) continue;
        m._indexName = name;
        if (!best || m.id > best.id) best = m;
      }
      return best;
    };
    // Delta walk from newest to oldest down to the snapshot we already have: pages come
    // newest-first, so the first page containing a snapshot yields the current one. No
    // "100-message window" — thousands of the neighbour's uploads can sit between snapshots.
    let best = null, offId = 0, paginas = 0;
    for (;;) {
      const msgs = await comTempo(this.floodWait.run('messages.GetHistory', () => this.client.getMessages(this.peer, { limit: 100, ...(offId ? { offsetId: offId } : {}) })), 45000);
      if (!msgs || !msgs.length) break;
      const b = achar(msgs);
      if (b) { best = b; break; }
      const menor = Math.min(...msgs.map((m) => Number(m.id)));
      if (menor === offId) break;
      offId = menor; paginas++;
      if (paginas > 200 || !conhecido || menor <= conhecido) break;
    }
    if (!best) best = achar(await comTempo(this.floodWait.run('messages.Search', () => this.client.getMessages(this.peer, { limit: 100, search: INDEX_FILE_NAME })), 45000));
    if (!best) return null;
    if (conhecido && best.id <= conhecido) return { msgId: best.id, igual: true };
    const buf = await this.floodWait.run('upload.GetFile(index)', () => this.client.downloadMedia(best, {}));
    const data = JSON.parse(Buffer.from(buf).toString('utf8'));
    if (best._indexName === INDEX_FILE_CIFRADO || best._indexName === INDEX_FILE_CIFRADO_V1) {
      if (!this.chave) return { msgId: best.id, cifrado: true, vault: data.vault || null };
      try {
        const d = crypto.createDecipheriv('aes-256-gcm', this.chave, Buffer.from(data.iv, 'base64'));
        d.setAuthTag(Buffer.from(data.tag, 'base64'));
        return { msgId: best.id, data: JSON.parse(Buffer.concat([d.update(Buffer.from(data.blob, 'base64')), d.final()]).toString('utf8')) };
      } catch { return { msgId: best.id, cifrado: true, vault: data.vault || null }; }
    }
    return { msgId: best.id, data };
  }

  async disconnect() { try { await this.client.disconnect(); } catch {} }
}

function maiorFoto(ph) {
  let melhor = { type: 'x', size: 0 };
  for (const sz of ph.sizes || []) {
    if (sz instanceof Api.PhotoStrippedSize || sz instanceof Api.PhotoPathSize || sz instanceof Api.PhotoCachedSize) continue;
    const tam = sz.sizes ? Math.max(...sz.sizes) : sz.size || 0;
    if (sz.type && tam >= melhor.size) melhor = { type: sz.type, size: tam };
  }
  return melhor;
}

const EXT_MIME = { 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/webm': '.webm', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'audio/x-flac': '.flac', 'audio/flac': '.flac', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf', 'application/zip': '.zip', 'application/vnd.android.package-archive': '.apk' };

function dataNome(msg) {
  const d = new Date((msg.date || 0) * 1000);
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

/** Nome, tamanho e tipo do arquivo de uma mensagem; null se não for arquivo (figurinha, e voz/GIF/vídeo redondo quando incluirCurtos=false). */
function infoMidia(msg, { incluirCurtos = false } = {}) {
  const m = msg.media;
  if (!m) return null;
  if (m.photo && m.photo.sizes) {
    const f = maiorFoto(m.photo);
    if (!f.size) return null;
    return { name: `foto_${dataNome(msg)}_${msg.id}.jpg`, size: f.size, mime: 'image/jpeg', thumb: f.type };
  }
  const doc = m.document;
  if (!doc || !doc.attributes) return null;
  const at = (cls) => doc.attributes.find((a) => a instanceof cls);
  if (at(Api.DocumentAttributeSticker)) return null;
  const animated = at(Api.DocumentAttributeAnimated);
  if (!incluirCurtos && animated) return null;
  const audio = at(Api.DocumentAttributeAudio);
  if (!incluirCurtos && audio && audio.voice) return null;
  const video = at(Api.DocumentAttributeVideo);
  if (!incluirCurtos && video && video.roundMessage) return null;
  const mime = (doc.mimeType || '').split(';')[0].trim().toLowerCase();
  let name = at(Api.DocumentAttributeFilename)?.fileName;
  if (!name && audio && (audio.performer || audio.title)) name = [audio.performer, audio.title].filter(Boolean).join(' - ') + (EXT_MIME[mime] || '.mp3');
  if (!name) name = `${video ? 'video' : animated ? 'gif' : audio ? 'audio' : 'file'}_${dataNome(msg)}_${msg.id}${EXT_MIME[mime] || ''}`;
  return { name, size: Number(doc.size), mime };
}

/**
 * Checks an app key against Telegram before it gets saved: connects with an empty session and asks
 * for the server config. A bad api_id/api_hash is refused on that first call, so a typo is caught
 * right there instead of leaving the user in front of a QR code that never loads.
 */
async function validarChave(apiId, apiHash) {
  const id = Number(String(apiId || '').trim());
  const hash = String(apiHash || '').trim().toLowerCase();
  if (!Number.isInteger(id) || id <= 0) throw new Error('api_id must be a number.');
  if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('api_hash must be 32 hexadecimal characters (0-9, a-f).');
  const c = new TelegramClient(new StringSession(''), id, hash, {
    connectionRetries: 1, autoReconnect: false, deviceModel: 'Tele2Drive', appVersion: '0.11.3', systemVersion: 'Windows',
  });
  c.setLogLevel('error');
  try {
    await c.connect();
    // auth.exportLoginToken is the one cheap call that really checks the pair: it is what the QR
    // login uses, needs no phone number, and Telegram answers API_ID_INVALID for a wrong key.
    // (help.getConfig and users.getFullUser accept any api_id, so they are useless for this.)
    await c.invoke(new Api.auth.ExportLoginToken({ apiId: id, apiHash: hash, exceptIds: [] }));
    return true;
  } catch (e) {
    const m = String((e && (e.errorMessage || e.message)) || e);
    if (/API_ID/i.test(m)) throw new Error('Telegram refused this app key (API_ID_INVALID). Check api_id and api_hash at my.telegram.org.');
    if (/FLOOD/i.test(m)) throw new Error('Telegram asked to wait a bit. Try again in a few minutes.');
    throw new Error('Could not reach Telegram to check the key: ' + m);
  } finally {
    try { await c.disconnect(); } catch (e) { /* nothing to do */ }
  }
}

module.exports = { regiaoIconesPE, infoMidia, TelegramStorage, validarChave, CHANNEL_TITLE, CHANNEL_MARK, ANON_MARK, INDEX_FILE_NAME, INDEX_FILE_CIFRADO };
