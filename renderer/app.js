// Tele2Drive interface (no Node: only window.api via preload)
import { applyDom, idiomaAtual, locale, setLang, t } from './i18n.js';

const $ = (id) => document.getElementById(id);
const api = window.api;
let estado = null;
let telaAtual = 'unidade';
let aba = 'qr';
let qrPedido = false;
let editandoChave = false;   // public build: user asked to change the key from the login screen
let logDatei = '';
let gezeigterHash = '';

const fmt = (b) => {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), u.length - 1);
  return (b / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + u[i];
};

function toast(msg, erro) {
  const tEl = $('toast');
  tEl.textContent = msg; tEl.className = 'toast' + (erro ? ' erro' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => tEl.classList.add('oculto'), erro ? 7000 : 3500);
}

async function chamar(botao, fn, ...args) {
  if (botao) botao.disabled = true;
  const erroEl = botao && botao.closest('.cartao') ? botao.closest('.cartao').querySelector('.erro-inline') : null;
  if (erroEl) erroEl.classList.add('oculto');
  try {
    const r = await api[fn](...args);
    if (!r.ok) { toast(r.error, true); if (erroEl) { erroEl.textContent = r.error; erroEl.classList.remove('oculto'); } return null; }
    return r.data === undefined ? true : r.data;
  } finally { if (botao) botao.disabled = false; }
}

function mostrar(id) {
  for (const s of document.querySelectorAll('.tela')) s.classList.toggle('oculto', s.id !== id);
}

function syncIdiomaFelder(lang) {
  if ($('idiomaKopf')) $('idiomaKopf').value = lang;
}

async function setzeSprache(lang, speichern) {
  setLang(lang);
  applyDom();
  syncIdiomaFelder(idiomaAtual());
  if (speichern) {
    const r = await chamar(null, 'setIdioma', idiomaAtual());
    if (r) toast(t('languageSaved'));
  }
  if (estado) render(estado);
  if (telaAtual === 'registro') carregarLog();
}

function render(s) {
  estado = s;
  if (s.idioma && s.idioma !== idiomaAtual()) {
    setLang(s.idioma);
    applyDom();
    syncIdiomaFelder(idiomaAtual());
  }
  const logado = s.status === 'conectado' || s.status === 'montado';
  if (s.versao) $('versaoApp').textContent = 'v' + s.versao;
  document.querySelector('nav').classList.toggle('oculto', !logado);
  document.querySelectorAll('.nav').forEach((b) => b.classList.remove('oculto'));
  $('usuario').innerHTML = s.user ? `${t('signedInAs')}<br><b></b>` : '';
  if (s.user) $('usuario').querySelector('b').textContent = s.user.name || s.user.phone;

  const semChave = !s.hasApi;
  const publico = s.variante === 'public';
  const formChave = semChave || editandoChave;
  $('semChave').classList.toggle('oculto', !semChave);
  $('telaLogin').classList.toggle('modo-chave', semChave);
  if (!logado) {
    telaAtual = 'unidade';
    mostrar('telaLogin');
    $('passoChave').classList.toggle('oculto', !formChave);
    $('btCancelarChave').classList.toggle('oculto', !editandoChave);
    $('linhaTrocarChave').classList.toggle('oculto', !(publico && !formChave));
    const reconectando = s.status === 'reconectando';
    $('passoReconectando').classList.toggle('oculto', !reconectando);
    $('dicaReconectando').textContent = s.semRede ? t('noInternet') : t('savedLogin');
    const inicio = s.status === 'desconectado' || s.status === 'aguardando-qr';
    $('abas').classList.toggle('oculto', !inicio || formChave);
    $('passoQr').classList.toggle('oculto', formChave || !(inicio && aba === 'qr'));
    $('passoTel').classList.toggle('oculto', formChave || !(inicio && aba === 'tel'));
    $('passoCod').classList.toggle('oculto', s.status !== 'aguardando-codigo');
    $('passoSenha').classList.toggle('oculto', s.status !== 'aguardando-senha');
    document.querySelectorAll('.aba').forEach((x) => x.classList.toggle('ativo', x.dataset.aba === aba));
    if (s.qr) { $('qrImg').src = s.qr.dataUrl; $('qrCarregando').classList.add('oculto'); }
    else { $('qrImg').removeAttribute('src'); $('qrCarregando').classList.remove('oculto'); }
    if (s.hasApi && !formChave && aba === 'qr' && s.status === 'desconectado' && !qrPedido) { qrPedido = true; api.qrIniciar(); }
    if (s.status === 'aguardando-qr') qrPedido = true;
  } else {
    qrPedido = false;
    mostrar({ unidade: 'telaUnidade', sync: 'telaSync', opcoes: 'telaOpcoes', registro: 'telaRegistro' }[telaAtual]);
    renderSync(s.sync);
  }

  const m = s.mounted;
  $('disco').classList.toggle('montado', !!m);
  $('discoTitulo').textContent = s.volumeLabel || 'Tele2Drive';
  $('discoSub').textContent = m ? t('mountedAt', m.path || m.letter) : (logado ? t('readyMount') : t('disconnected'));
  $('discoUso').textContent = t('usedUnlimited', fmt(s.stats.bytes));
  $('btMontar').classList.toggle('oculto', !!m);
  $('btAbrir').classList.toggle('oculto', !m);
  $('btDesmontar').classList.toggle('oculto', !m);
  $('letra').disabled = !!m;
  if (document.activeElement !== $('letra')) $('letra').value = (m && (m.path || m.letter)) || s.mountPoint || s.letter || '';
  renderProxy(s.proxy);
  if ($('optKontoHinweis')) $('optKontoHinweis').textContent = t('optionsForAccount', s.kontoName || 'Tele2Drive');
  $('nArq').textContent = s.stats.files.toLocaleString(locale());
  $('nPastas').textContent = s.stats.dirs.toLocaleString(locale());
  $('nUso').textContent = fmt(s.stats.bytes);
  $('nModo').textContent = m ? (m.mode === 'nfs' ? 'NFS' : m.mode) : '—';
  $('avisoWinfsp').classList.toggle('oculto', s.rclone !== false);
  if (s.channel && $('nomeCanal')) $('nomeCanal').textContent = s.channel.title;
  const mi = s.miniaturas;
  $('infoMiniaturas').textContent = !mi || !mi.ligado ? t('thumbsOff') : !s.mounted ? t('thumbsWaitMount')
    : mi.total ? t('thumbsReady', mi.feitos.toLocaleString(locale()), mi.total.toLocaleString(locale()), mi.rodando ? t('thumbsPreparing') : mi.feitos >= mi.total ? ' ✓' : '') : (mi.ativo ? t('thumbsStarting') : '');
  $('infoPrevias').textContent = s.previas ? t('previasUse', fmt(s.previas.bytes), fmt(s.previas.limite), s.previas.arquivos.toLocaleString(locale())) : (s.cachePreviasMB === 0 ? t('previasOff') : '');
  $('infoPastaCache').textContent = s.pastaCache || '';
  if (s.logDatei) { logDatei = s.logDatei; if ($('logPfad')) $('logPfad').textContent = s.logDatei; }
  renderCifra(s.cifra);
  renderChave(s.apiKey);
  renderKonten(s);

  const at = $('atividade');
  if (!s.activity.length) at.innerHTML = `<p class="vazio">${t('noTransfers')}</p>`;
  else {
    at.innerHTML = '';
    for (const a of s.activity) {
      const pct = a.total ? Math.min(100, (a.done / a.total) * 100) : 0;
      const el = document.createElement('div');
      el.className = 'item';
      el.innerHTML = `<span class="tipo"></span><span class="nome"></span><span></span><div class="barra"><i style="width:${pct.toFixed(1)}%"></i></div>`;
      el.children[0].textContent = a.type === 'enviando' ? t('uploading') : a.type === 'baixando' ? t('downloading') : a.type;
      el.children[1].textContent = a.name;
      el.children[2].textContent = a.total ? `${fmt(a.done)} / ${fmt(a.total)}` : fmt(a.done);
      at.appendChild(el);
    }
  }
  if (telaAtual !== 'registro') {
    const log = $('log');
    const fim = log.scrollTop + log.clientHeight >= log.scrollHeight - 10;
    log.textContent = s.log.join('\n');
    if (fim) log.scrollTop = log.scrollHeight;
  }
}

async function carregarLog() {
  const r = await chamar(null, 'lerRegistro');
  if (!r) return;
  logDatei = r.datei || logDatei;
  if ($('logPfad')) $('logPfad').textContent = logDatei;
  const log = $('log');
  const fim = log.scrollTop + log.clientHeight >= log.scrollHeight - 10;
  log.textContent = (r.zeilen || []).join('\n');
  if (fim) log.scrollTop = log.scrollHeight;
}

document.querySelectorAll('.nav').forEach((b) => b.addEventListener('click', async () => {
  document.querySelectorAll('.nav').forEach((x) => x.classList.toggle('ativo', x === b));
  telaAtual = b.dataset.tela;
  if (telaAtual === 'opcoes') carregarOpcoes();
  if (telaAtual === 'sync' && !conversas) carregarConversas();
  if (telaAtual === 'registro') carregarLog();
  if (estado) render(estado);
}));

function normalizaTelefone(p) {
  let s = String(p || '').trim();
  let d = s.replace(/[^0-9]/g, '');
  if (s.startsWith('00')) d = d.slice(2);
  if (d.length < 8) return null;
  return '+' + d;
}

const previa = () => { const v = $('tel').value.trim(); const n = normalizaTelefone(v); $('telPrevia').textContent = v ? (n ? t('phonePreview', n) : t('phoneIncomplete')) : ''; };
$('tel').addEventListener('input', previa);
document.querySelectorAll('.aba').forEach((b) => b.addEventListener('click', () => {
  aba = b.dataset.aba;
  document.querySelectorAll('.aba').forEach((x) => x.classList.toggle('ativo', x === b));
  if (aba === 'tel') { api.qrCancelar(); setTimeout(() => $('tel').focus(), 50); }
  else qrPedido = false;
  if (estado) render(estado);
}));
api.aoErro((m) => { toast(m, true); qrPedido = aba === 'qr'; setTimeout(() => { qrPedido = false; if (estado) render(estado); }, 5000); });
$('btCodigo').onclick = async () => {
  const r = await chamar($('btCodigo'), 'enviarCodigo', $('tel').value);
  if (r) { $('dicaCod').textContent = r.viaApp ? t('codeViaApp') : t('codeViaSms'); setTimeout(() => $('cod').focus(), 50); }
};
$('btVoltarTel').onclick = () => { aba = 'tel'; render({ ...estado, status: 'desconectado' }); };
$('btEntrar').onclick = async () => {
  const r = await chamar($('btEntrar'), 'entrar', $('cod').value);
  if (r && !r.needPassword) toast(t('signedInMounting'));
  if (r && r.needPassword) setTimeout(() => $('senha').focus(), 50);
};
$('btSenha').onclick = async () => {
  const r = await chamar($('btSenha'), 'senha', $('senha').value);
  $('senha').value = '';
  if (r) toast(t('signedInMounting'));
};
for (const [inp, bt] of [['tel', 'btCodigo'], ['cod', 'btEntrar'], ['senha', 'btSenha']]) {
  $(inp).addEventListener('keydown', (e) => { if (e.key === 'Enter') $(bt).click(); });
}

$('btMontar').onclick = async () => {
  toast(t('mounting'));
  if (await chamar($('btMontar'), 'montar', $('letra').value)) toast(t('mountedOk'));
};
$('btAbrir').onclick = () => api.abrirUnidade();
$('btOutraConta').onclick = () => { qrPedido = false; api.pararReconexao(); };
$('btDesmontar').onclick = () => chamar($('btDesmontar'), 'desmontar');
function renderProxy(p) {
  if (!$('proxyAn') || !p) return;
  if (document.activeElement && document.activeElement.closest && document.activeElement.closest('#telaOpcoes') && document.activeElement.id && document.activeElement.id.startsWith('proxy')) return;
  $('proxyAn').checked = !!p.an;
  $('proxyArt').value = p.art || 'socks5';
  if (document.activeElement !== $('proxyHost')) $('proxyHost').value = p.host || '';
  if (document.activeElement !== $('proxyPort')) $('proxyPort').value = p.port || 1080;
  if (document.activeElement !== $('proxyUser')) $('proxyUser').value = p.user || '';
  const mt = ($('proxyArt').value === 'mtproxy');
  $('proxySocksFelder').classList.toggle('oculto', mt);
  $('proxyMtFeld').classList.toggle('oculto', !mt);
  $('proxyStatus').textContent = p.an ? t('proxyOnStatus', (p.art || 'socks5').toUpperCase(), p.host, p.port) : t('proxyOff');
}
$('proxyArt').onchange = () => {
  const mt = $('proxyArt').value === 'mtproxy';
  $('proxySocksFelder').classList.toggle('oculto', mt);
  $('proxyMtFeld').classList.toggle('oculto', !mt);
};
$('btProxySpeichern').onclick = async () => {
  const r = await chamar($('btProxySpeichern'), 'proxySpeichern', {
    an: $('proxyAn').checked,
    art: $('proxyArt').value,
    host: $('proxyHost').value,
    port: Number($('proxyPort').value),
    user: $('proxyUser').value,
    pass: $('proxyPass').value,
    secret: $('proxySecret').value,
  });
  if (!r) return;
  $('proxyPass').value = '';
  $('proxySecret').value = '';
  renderProxy(r);
  toast(t('proxySaved'));
};

let pastaCacheEscolhida;
const modoEscolhido = () => (document.querySelector('input[name=modoEnvio]:checked') || {}).value || 'direto';
const atualizaModo = () => $('lblCache').classList.toggle('oculto', modoEscolhido() !== 'cache');
document.querySelectorAll('input[name=modoEnvio]').forEach((r) => r.addEventListener('change', atualizaModo));
async function carregarOpcoes() {
  const o = await chamar(null, 'opcoes');
  if (!o) return;
  const p = await chamar(null, 'proxyLesen');
  if (p) {
    $('proxyPass').value = '';
    $('proxySecret').value = '';
    renderProxy(p);
  }
  $('optAutoMount').checked = o.autoMount;
  $('optAutoStart').checked = o.autoStart;
  $('optCache').value = o.cacheSizeGB;
  $('optMiniaturas').checked = o.miniaturas;
  document.querySelectorAll('input[name=modoEnvio]').forEach((r) => { r.checked = r.value === o.modoEnvio; });
  const sel = $('optPrevias');
  if (![...sel.options].some((x) => Number(x.value) === o.cachePreviasMB)) sel.add(new Option(`${o.cachePreviasMB} MB`, String(o.cachePreviasMB)));
  sel.value = String(o.cachePreviasMB);
  pastaCacheEscolhida = undefined;
  $('infoPastaCache').textContent = o.pastaCache;
  atualizaModo();
}
$('btPastaCache').onclick = async () => {
  const p = await chamar($('btPastaCache'), 'escolherPastaCache');
  if (p) { pastaCacheEscolhida = p; $('infoPastaCache').textContent = p + t('cacheChosen'); }
};
$('btPastaPadrao').onclick = () => { pastaCacheEscolhida = ''; $('infoPastaCache').textContent = t('defaultFolderSave'); };
$('btSalvarOpc').onclick = async () => {
  const o = { autoMount: $('optAutoMount').checked, autoStart: $('optAutoStart').checked, cacheSizeGB: Number($('optCache').value), miniaturas: $('optMiniaturas').checked, modoEnvio: modoEscolhido(), cachePreviasMB: Number($('optPrevias').value) };
  if (pastaCacheEscolhida !== undefined) o.pastaCache = pastaCacheEscolhida;
  const r = await chamar($('btSalvarOpc'), 'salvarOpcoes', o);
  if (!r) return;
  pastaCacheEscolhida = undefined;
  toast(r.remontar === 'feito' ? t('optionsRemounted') : r.remontar === 'depois' ? t('optionsLater') : t('optionsSaved'));
  carregarOpcoes();
};

function renderChave(k) {
  if (!k) return;
  $('chaveStatus').textContent = k.source === 'user' ? t('keyUser', k.apiId)
    : k.source === 'builtin' ? t('keyBuiltin', k.apiId)
    : t('keyNone');
  if ($('chaveDetails')) $('chaveDetails').textContent = gezeigterHash ? t('keyHashShown', gezeigterHash) : (k.hashGesetzt ? t('keyHashSaved', k.hashEnde) : '');
  if ($('btHashZeigen')) $('btHashZeigen').classList.toggle('oculto', !k.hashGesetzt || !!gezeigterHash);
  if ($('btHashVerbergen')) $('btHashVerbergen').classList.toggle('oculto', !gezeigterHash);
  if ($('kontoSchluessel')) $('kontoSchluessel').textContent = k.apiId ? t('keyOnDrive', k.apiId, k.hashEnde) : t('keyNone');
  if ($('apiId') && document.activeElement !== $('apiId') && k.apiId) $('apiId').value = k.apiId;
  $('chaveIntro').textContent = k.source === 'none' ? t('keyIntroNone') : t('keyIntroHas');
  $('chaveDetalhes').open = k.source !== 'builtin';
  $('btLimparChave').disabled = k.source !== 'user';
}
function feldAktiv(box) {
  return !!(box && document.activeElement && box.contains(document.activeElement));
}
function renderKonten(s) {
  const liste = s.konten || [];
  const sel = $('kontoKopf');
  if (sel) {
    const aktuell = liste.map((k) => `${k.id}:${k.name}`).join('|');
    if (sel.dataset.stand !== aktuell) {
      sel.innerHTML = '';
      for (const k of liste) sel.add(new Option(k.name, k.id));
      sel.dataset.stand = aktuell;
    }
    if (s.kontoAktiv) sel.value = s.kontoAktiv;
  }
  const aktuell = liste.find((k) => k.id === s.kontoAktiv) || liste[0];
  if ($('laufwerkNameAktuell') && aktuell) {
    $('laufwerkNameAktuell').textContent = [
      aktuell.mounted ? t('labelCurrent', aktuell.volumeLabel || 'Tele2Drive') : t('labelCurrentOff', aktuell.volumeLabel || 'Tele2Drive'),
      aktuell.user,
      aktuell.mounted || aktuell.mountPoint,
    ].filter(Boolean).join(' · ');
  }
  if ($('laufwerkNameFeld') && aktuell && document.activeElement !== $('laufwerkNameFeld')) {
    $('laufwerkNameFeld').value = aktuell.volumeLabel || 'Tele2Drive';
  }
  const box = $('kontenListe');
  if (!box || feldAktiv(box)) return;
  box.innerHTML = '';
  for (const k of liste) {
    const zeile = document.createElement('div');
    zeile.className = 'konto-zeile mit-feld';
    const info = document.createElement('div');
    const titel = document.createElement('b');
    titel.textContent = k.name;
    const sub = document.createElement('small');
    sub.textContent = [k.volumeLabel || 'Tele2Drive', k.user, k.mounted ? t('driveConnected') : t('driveDisconnected'), k.mounted || k.mountPoint].filter(Boolean).join(' · ');
    info.append(titel, sub);
    const aktionen = document.createElement('div');
    aktionen.className = 'acoes konto-felder';
    const feld = document.createElement('input');
    feld.autocomplete = 'off';
    feld.value = k.name;
    feld.setAttribute('aria-label', t('renameAccount'));
    const umbenennen = document.createElement('button');
    umbenennen.className = 'sec';
    umbenennen.textContent = t('saveAccountName');
    umbenennen.onclick = async () => {
      const neu = await chamar(umbenennen, 'kontoUmbenennen', k.id, feld.value);
      if (neu) { toast(t('accountRenamed')); render(neu); }
    };
    aktionen.append(feld, umbenennen);
    if (!k.aktiv) {
      const w = document.createElement('button');
      w.className = 'sec';
      w.textContent = t('switchAccount');
      w.onclick = () => wechsleKonto(k.id);
      aktionen.append(w);
    }
    if (k.mounted) {
      const o = document.createElement('button');
      o.className = 'sec';
      o.textContent = t('openAccountDrive');
      o.onclick = () => api.abrirUnidade(k.mounted);
      aktionen.append(o);
    }
    if (k.id !== 'haupt' && liste.length > 1) {
      const r = document.createElement('button');
      r.className = 'perigo';
      r.textContent = t('removeAccount');
      r.onclick = async () => {
        if (!confirm(t('confirmRemoveAccount'))) return;
        const neu = await chamar(r, 'kontoEntfernen', k.id);
        if (neu) { conversas = null; toast(t('accountRemoved')); render(neu); }
      };
      aktionen.append(r);
    }
    zeile.append(info, aktionen);
    box.append(zeile);
  }
}
async function wechsleKonto(id) {
  const s = await chamar(null, 'kontoWechseln', id);
  if (!s) return;
  conversas = null;
  qrPedido = false;
  gezeigterHash = '';
  render(s);
  if (s.status === 'conectado' || s.status === 'montado') carregarOpcoes();
  else if (telaAtual === 'opcoes') carregarOpcoes();
}
const recarregarEstado = () => chamar(null, 'estado').then((x) => x && render(x));
async function salvarChave(idEl, hashEl, botao, primeiraVez) {
  const id = $(idEl).value.trim();
  const hash = $(hashEl).value.trim();
  if (!id || !hash) return toast(t('fillKey'), true);
  if (!primeiraVez && !confirm(t('confirmSaveKey'))) return;
  const cartao = $(idEl).closest('.cartao');
  const erroEl = cartao && cartao.querySelector('.erro-inline');
  if (erroEl) erroEl.classList.add('oculto');
  const rotulo = botao && botao.textContent;
  if (primeiraVez && botao) { botao.disabled = true; botao.textContent = t('checkingTelegram'); }
  try {
    if (primeiraVez) {
      const r = await api.validarChaveApi(id, hash);
      if (!r.ok) {
        if (erroEl) { erroEl.textContent = r.error; erroEl.classList.remove('oculto'); }
        toast(r.error, true);
        return;
      }
    }
    if (await chamar(botao, 'salvarChaveApi', id, hash)) {
      $(idEl).value = ''; $(hashEl).value = '';
      gezeigterHash = '';
      toast(t('keyAccepted'));
      editandoChave = false;
      telaAtual = 'unidade';
      qrPedido = false;
      carregarOpcoes(); recarregarEstado();
    }
  } finally {
    if (primeiraVez && botao) { botao.disabled = false; if (rotulo) botao.textContent = rotulo; }
  }
}
$('btLaufwerkName').onclick = async () => {
  const neu = await chamar($('btLaufwerkName'), 'volumeLabel', estado && estado.kontoAktiv, $('laufwerkNameFeld').value);
  if (neu) { toast(t('labelSaved')); render(neu); }
};
$('btHashZeigen').onclick = async () => {
  const r = await chamar($('btHashZeigen'), 'apiHashZeigen');
  if (!r || !r.apiHash) return;
  gezeigterHash = r.apiHash;
  if (estado && estado.apiKey) renderChave(estado.apiKey);
};
$('btHashVerbergen').onclick = () => {
  gezeigterHash = '';
  if (estado && estado.apiKey) renderChave(estado.apiKey);
};
$('btSalvarChave').onclick = () => salvarChave('apiId', 'apiHash', $('btSalvarChave'), false);
$('btSalvarChaveLogin').onclick = () => salvarChave('apiIdLogin', 'apiHashLogin', $('btSalvarChaveLogin'), !(estado && estado.hasApi));
$('btTrocarChave').onclick = () => { editandoChave = true; recarregarEstado(); };
$('btCancelarChave').onclick = () => { editandoChave = false; qrPedido = false; recarregarEstado(); };
$('btLimparChave').onclick = async () => {
  if (!confirm(t('confirmBuiltin'))) return;
  if (await chamar($('btLimparChave'), 'limparChaveApi')) {
    gezeigterHash = '';
    toast(t('backBuiltin'));
    carregarOpcoes(); recarregarEstado();
  }
};

function renderCifra(c) {
  if (!c) return;
  $('cifraNova').classList.toggle('oculto', c.existe);
  $('cifraDesbloq').classList.toggle('oculto', !c.precisaSenha);
  $('cifraAtiva').classList.toggle('oculto', !(c.existe && c.desbloqueada));
  if (document.activeElement !== $('optCifrar')) $('optCifrar').checked = c.ligado;
  $('cifraStatus').textContent = !c.existe ? t('cifraOff')
    : c.precisaSenha ? t('cifraNeed')
    : c.ligado ? t('cifraOn') : t('cifraOffNext');
}
const limpaSenhas = () => ['cifraSenha1', 'cifraSenha2', 'cifraSenhaDesbloq', 'cifraAtual', 'cifraNova1', 'cifraNova2'].forEach((id) => { $(id).value = ''; });
$('btCifraLigar').onclick = async () => {
  if ($('cifraSenha1').value.length < 6) return toast(t('pwShort'), true);
  if ($('cifraSenha1').value !== $('cifraSenha2').value) return toast(t('pwMismatch'), true);
  if (!confirm(t('pwConfirm'))) return;
  if (await chamar($('btCifraLigar'), 'cifraLigar', $('cifraSenha1').value)) { limpaSenhas(); toast(t('encryptionOnToast')); }
};
$('btCifraDesbloq').onclick = async () => {
  if (await chamar($('btCifraDesbloq'), 'cifraDesbloquear', $('cifraSenhaDesbloq').value)) { limpaSenhas(); toast(t('pwAccepted')); }
};
$('optCifrar').onchange = async () => {
  const r = await chamar(null, $('optCifrar').checked ? 'cifraLigar' : 'cifraDesligar', '');
  if (r) toast($('optCifrar').checked ? t('nextEncrypted') : t('encryptionOffToast'));
};
$('btCifraTrocar').onclick = async () => {
  if ($('cifraNova1').value !== $('cifraNova2').value) return toast(t('pwNewMismatch'), true);
  if (await chamar($('btCifraTrocar'), 'cifraTrocar', $('cifraAtual').value, $('cifraNova1').value)) { limpaSenhas(); toast(t('pwChanged')); }
};
$('btBackup').onclick = async () => { if (await chamar($('btBackup'), 'backup')) toast(t('indexSaved')); };
$('btDados').onclick = () => api.abrirDados();
$('btLogOrdner').onclick = () => api.abrirDados();
$('btLimparPrevias').onclick = async () => { if (await chamar($('btLimparPrevias'), 'limparPrevias')) toast(t('cacheCleared')); };
$('btSair').onclick = async () => {
  if (!confirm(t('confirmSignOut'))) return;
  await chamar($('btSair'), 'sair');
};

let conversas = null;
const quando = (tm) => (tm ? new Date(tm).toLocaleString(locale(), { dateStyle: 'short', timeStyle: idiomaAtual() === 'de' ? 'medium' : 'short', hour12: idiomaAtual() !== 'de' }) : '');
function renderSync(sy) {
  if (!sy) return;
  const st = $('syncStatus');
  if (sy.rodando) {
    const p = sy.progresso;
    st.textContent = p ? t('syncingChat', p.conversa, p.vistos, p.novos) : t('syncing');
  } else if (sy.ultimo) st.textContent = t('lastSync', quando(sy.ultimo), sy.marcadas);
  else st.textContent = sy.marcadas ? t('chatsSelected', sy.marcadas) : t('notSyncedSelect');
  $('syncBarra').classList.toggle('oculto', !sy.rodando);
  $('btSincronizar').disabled = !!sy.rodando;
  if (document.activeElement !== $('optSyncAuto')) $('optSyncAuto').checked = sy.auto;
  if (!agendaMexida) {
    $('syncModo').value = sy.modo;
    const si = $('syncIntervalo');
    if (![...si.options].some((x) => Number(x.value) === sy.intervaloMin)) si.add(new Option(t('min5').replace('5', String(sy.intervaloMin)), String(sy.intervaloMin)));
    si.value = String(sy.intervaloMin);
    $('syncHorario').value = sy.horario;
    atualizaAgenda();
  }
  $('syncProxima').textContent = !sy.auto ? t('autoOff') : !sy.marcadas ? t('autoNeedChat') : sy.proxima ? t('nextSync', quando(Math.max(sy.proxima, Date.now()))) : '';
  desenharPastas(sy.pastas || []);
}
let pastasAssin = '';
function desenharPastas(lista) {
  const assin = JSON.stringify(lista) + idiomaAtual();
  if (assin === pastasAssin) return;
  pastasAssin = assin;
  const el = $('listaPastas');
  if (!lista.length) { el.innerHTML = `<p class="vazio">${t('noFolders')}</p>`; return; }
  el.innerHTML = '';
  for (const p of lista) {
    const row = document.createElement('div');
    row.className = 'conv';
    row.innerHTML = '<span class="t"></span><span class="tag"></span>';
    row.querySelector('.t').textContent = p.path.slice(1) + (p.title && p.title !== p.path.slice(1) ? `  (${t('channel')} "${p.title}")` : '');
    row.querySelector('.tag').textContent = p.apagado ? t('channelDeleted') : p.falhaApagar ? t('channelKept') : p.off ? t('outOfDrive') : t('filesSynced', p.arquivos);
    if (p.off && !p.apagado) {
      const b = document.createElement('button');
      b.className = 'sec'; b.textContent = t('bringBack');
      b.onclick = async () => { if (await chamar(b, 'reativarPasta', p.chave)) toast(t('folderBack')); };
      row.appendChild(b);
    }
    if (p.off || p.apagado) {
      const f = document.createElement('button');
      f.className = 'sec'; f.textContent = t('removeFromList');
      f.onclick = async () => {
        if (!confirm(t('confirmRemove', p.path.slice(1)))) return;
        if (await chamar(f, 'esquecerPasta', p.chave)) toast(t('removedFromList'));
      };
      row.appendChild(f);
    }
    el.appendChild(row);
  }
}
function desenharConversas() {
  const lista = $('listaConv');
  const f = $('filtroConv').value.trim().toLowerCase();
  lista.innerHTML = '';
  const rotulo = { salvas: t('savedMessages'), canal: t('channel'), grupo: t('group') };
  const mostrarLista = conversas.filter((c) => !f || c.title.toLowerCase().includes(f));
  if (!mostrarLista.length) { lista.innerHTML = `<p class="vazio">${t('noChats')}</p>`; return; }
  for (const c of mostrarLista) {
    const el = document.createElement('label');
    el.className = 'conv';
    el.innerHTML = '<input type="checkbox"><span class="t"></span><span class="tag"></span>';
    el.querySelector('input').checked = c.on;
    el.querySelector('input').onchange = (e) => { c.on = e.target.checked; };
    el.querySelector('.t').textContent = c.title;
    el.querySelector('.tag').textContent = [rotulo[c.kind], c.kind !== 'salvas' && c.criador ? t('yours') : '', c.jaSincronizada ? t('synced') : ''].filter(Boolean).join(' · ');
    lista.appendChild(el);
  }
}
async function carregarConversas() {
  $('listaConv').innerHTML = `<p class="vazio">${t('loadingChats')}</p>`;
  const r = await chamar(null, 'conversas');
  if (!r) { $('listaConv').innerHTML = `<p class="vazio">${t('chatsFailed')}</p>`; return; }
  conversas = r;
  desenharConversas();
}
const escolha = () => (conversas || []).map(({ key, title, kind, ref, on }) => ({ key, title, kind, ref, on }));
$('filtroConv').addEventListener('input', () => conversas && desenharConversas());
$('btMarcarMeus').onclick = () => { if (!conversas) return; conversas.forEach((c) => { c.on = c.kind === 'salvas' || c.criador; }); desenharConversas(); };
$('btDesmarcar').onclick = () => { if (!conversas) return; conversas.forEach((c) => { c.on = false; }); desenharConversas(); };
$('btSalvarConv').onclick = async () => { if (conversas && await chamar($('btSalvarConv'), 'salvarSync', { conversas: escolha() })) toast(t('selectionSaved')); };
$('optSyncAuto').onchange = () => chamar(null, 'salvarSync', { conversas: [], auto: $('optSyncAuto').checked });
let agendaMexida = false;
function atualizaAgenda() {
  $('lblIntervalo').classList.toggle('oculto', $('syncModo').value !== 'intervalo');
  $('lblHorario').classList.toggle('oculto', $('syncModo').value !== 'horario');
}
for (const id of ['syncModo', 'syncIntervalo', 'syncHorario']) $(id).addEventListener('input', () => { agendaMexida = true; atualizaAgenda(); });
$('btSalvarAgenda').onclick = async () => {
  const r = await chamar($('btSalvarAgenda'), 'salvarSync', { conversas: [], auto: $('optSyncAuto').checked, modo: $('syncModo').value, intervaloMin: Number($('syncIntervalo').value), horario: $('syncHorario').value });
  if (r) { agendaMexida = false; toast($('syncModo').value === 'horario' ? t('scheduleDaily', $('syncHorario').value) : t('scheduleSaved')); }
};
$('btSincronizar').onclick = async () => {
  if (conversas && !(await chamar($('btSincronizar'), 'salvarSync', { conversas: escolha() }))) return;
  if (conversas && !conversas.some((c) => c.on)) return toast(t('selectChat'), true);
  if (await chamar($('btSincronizar'), 'sincronizar')) toast(t('syncStarted'));
};
$('btBuscar').onclick = async () => {
  const r = await chamar($('btBuscar'), 'buscarMudancas');
  if (r !== null) toast(r === true ? t('changesApplied') : t('alreadySame'));
};

$('idiomaKopf').onchange = () => setzeSprache($('idiomaKopf').value, true);
$('kontoKopf').onchange = () => wechsleKonto($('kontoKopf').value);
$('btKontoNeu').onclick = async () => {
  const s = await chamar($('btKontoNeu'), 'kontoHinzufuegen', $('kontoNameNeu').value);
  if (!s) return;
  $('kontoNameNeu').value = '';
  conversas = null;
  qrPedido = false;
  toast(t('accountAdded'));
  render(s);
};

api.aoMudarEstado(render);
chamar(null, 'estado').then((s) => s && render(s));

function mostrarAtualizacao(r) {
  const caixa = $('avisoAtualizacao');
  if (!caixa || !r || !r.disponivel) return;
  caixa.dataset.versao = r.versao;
  $('txtAtualizacao').textContent = t('versionAvailable', r.versao, r.atual);
  caixa.classList.remove('oculto');
}
async function checarAtualizacao(forcar = false, botao = null) {
  const r = await chamar(botao, 'verificarAtualizacao', forcar);
  if (!r) return;
  mostrarAtualizacao(r);
  if (forcar && !r.disponivel) toast(t('latestVersion', r.atual));
}
$('btChecarAtualizacao').onclick = () => checarAtualizacao(true, $('btChecarAtualizacao'));
$('btBaixarAtualizacao').onclick = () => chamar($('btBaixarAtualizacao'), 'abrirAtualizacao');
$('btIgnorarAtualizacao').onclick = async () => {
  const caixa = $('avisoAtualizacao');
  const versao = caixa.dataset.versao;
  caixa.classList.add('oculto');
  if (versao) await chamar(null, 'ignorarAtualizacao', versao);
};
checarAtualizacao();

applyDom();
export { render, salvarChave, checarAtualizacao };
