// Preload stub for build/verify-login-flow.js: the real UI, but without the engine behind it.
'use strict';
const { contextBridge } = require('electron');

const canais = [
  'estado', 'enviarCodigo', 'entrar', 'senha', 'qrIniciar', 'qrCancelar', 'pararReconexao',
  'limparPrevias', 'montar', 'desmontar', 'instalarWinfsp', 'abrirUnidade', 'letras', 'backup',
  'conversas', 'salvarSync', 'sincronizar', 'buscarMudancas', 'reativarPasta', 'esquecerPasta',
  'sair', 'abrirDados', 'opcoes', 'salvarOpcoes', 'escolherPastaCache', 'validarChaveApi',
  'salvarChaveApi', 'limparChaveApi', 'cifraLigar', 'cifraDesligar', 'cifraDesbloquear', 'cifraTrocar',
];

let estadoAtual = { status: 'desconectado', hasApi: false, variante: 'public', user: null, qr: null, sync: { pastas: [] }, stats: { bytes: 0, files: 0, dirs: 0 }, freeLetters: ['T', 'U'], letter: 'T', miniaturas: null, previas: null, cifra: null, apiKey: null, winfsp: true, channel: null, activity: [], log: [] };
const api = {};
const respostas = {};
for (const k of canais) api[k] = async () => (respostas[k] ? respostas[k] : { ok: true, data: {} });
api.estado = async () => ({ ok: true, data: estadoAtual });
api.__setEstado = (s) => { estadoAtual = s; };
api.__setResposta = (canal, r) => { respostas[canal] = r; };
api.aoMudarEstado = () => {};
api.aoErro = () => {};

contextBridge.exposeInMainWorld('api', api);
