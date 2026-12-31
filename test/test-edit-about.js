'use strict';
// A descrição (about) do canal é mudada por messages.editChatAbout. O channels.editAbout que
// o app chamava antes foi removido da esquema do Telegram: no GramJS 2.26 dele sobra apenas uma
// Proxy vazia (invoke responde «You can only invoke MTProtoRequests»), e o CRC histórico
// 0x6f33e51b o servidor devolve como INPUT_METHOD_INVALID. Teste sem rede: trocamos o client e
// olhamos o pedido que realmente sairia — peer errado ou about truncado doem no servidor com
// um erro seco, exatamente do tipo que antes morria num catch silencioso.

const assert = require('assert');
const bigInt = require('big-integer');
const { Api } = require('telegram');
const { TelegramStorage } = require('../src/telegram');

const canal = { id: '5895820427', hash: '-7844743123456789012' };
let pedido = null;
const falso = { client: { invoke: async (r) => { pedido = r; return true; } } };
const sobre = (ref, texto) => TelegramStorage.prototype.editarSobre.call(falso, ref, texto);

sobre(canal, 'Do not delete the messages here. #t2d-v2').then(async () => {
  assert.ok(pedido, 'editarSobre deve invocar um pedido');
  assert.strictEqual(pedido.className, 'messages.EditChatAbout');
  assert.strictEqual(pedido.CONSTRUCTOR_ID >>> 0, 0xdef60797, 'crc do método da esquema actual');
  assert.notStrictEqual(pedido.CONSTRUCTOR_ID >>> 0, 0x6f33e51b, 'o crc velho (channels.editAbout) o servidor rejeita');
  assert.ok(pedido.peer instanceof Api.InputPeerChannel, 'canal vai como InputPeerChannel, não InputChannel');
  assert.strictEqual(pedido.peer.channelId.toString(), canal.id);
  assert.strictEqual(pedido.peer.accessHash.toString(), canal.hash, 'sem accessHash o servidor diz CHANNEL_PRIVATE');
  assert.strictEqual(pedido.about, 'Do not delete the messages here. #t2d-v2');

  const b = pedido.getBytes();
  assert.strictEqual(b.length % 4, 0, 'buffer TL sempre múltiplo de 4');
  assert.strictEqual(b.subarray(0, 4).toString('hex'), '9707f6de', 'crc little-endian');
  assert.strictEqual(b.subarray(4, 8).toString('hex'), 'fcbbbc27', 'InputPeerChannel logo depois do crc');

  await sobre(canal, 'x'.repeat(300));
  assert.strictEqual(pedido.about.length, 255, 'about é limitado a 255 caracteres pelo próprio Telegram');

  await sobre({ id: 42 }, 'sem hash ainda');
  assert.strictEqual(pedido.peer.accessHash.toString(), '0', 'hash ausente vira 0, nunca undefined');

  console.log('about do canal: pedido messages.editChatAbout montado com InputPeerChannel e about truncado');
});
