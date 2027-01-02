'use strict';
// Moving a file to another folder forwards its message to that folder's channel. GramJS answers
// forwardMessages() with one list per batch ([[msg, msg]]). Reading it as a flat list loses the new
// ids, so the move looks failed and the files are forwarded again on every retry (#17, #60).
// Runs the real GramJS client, TelegramStorage and Pastas: only the server reply is simulated.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bigInt = require('big-integer');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { TelegramStorage } = require('../src/telegram');
const { IndexStore } = require('../src/index-store');
const { Pastas } = require('../src/pastas');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't2d-forward-'));
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
const ref = (id) => ({ type: 'channel', id, hash: '1' });

// channels: {id: [[message id, file name], ...]}
function telegram(channels) {
  const server = { channels: new Map(Object.entries(channels).map(([id, msgs]) => [id, new Map(msgs)])), next: 100 };
  server.files = (id) => [...server.channels.get(id).values()];
  const client = new TelegramClient(new StringSession(''), 1, '0'.repeat(32), {});
  client.setLogLevel('none');
  client.getInputEntity = async (e) => e;
  client.invoke = async (req) => {
    assert.ok(req instanceof Api.messages.ForwardMessages);
    const from = server.channels.get(String(req.fromPeer.channelId));
    const to = server.channels.get(String(req.toPeer.channelId));
    const updates = [];
    req.id.forEach((id, i) => {
      if (!from.has(id)) return; // deleted meanwhile: the server sends no update for it
      const newId = server.next++;
      to.set(newId, from.get(id));
      const message = new Api.Message({ id: newId, peerId: new Api.PeerChannel({ channelId: req.toPeer.channelId }), date: 1, message: '' });
      updates.push(new Api.UpdateMessageID({ id: newId, randomId: req.randomId[i] }));
      updates.push(new Api.UpdateNewChannelMessage({ message, pts: 1, ptsCount: 1 }));
    });
    return new Api.Updates({ updates, users: [], chats: [], date: 1, seq: 0 });
  };
  const tg = new TelegramStorage({ apiId: '1', apiHash: '0'.repeat(32), session: '', log: () => {} });
  tg.client = client;
  tg.peer = new Api.InputPeerChannel({ channelId: bigInt(10), accessHash: bigInt(1) });
  return { tg, server };
}

(async () => {
  // 1) the new ids come back in the same order, also when forwarding from the main channel
  {
    const { tg, server } = telegram({ 10: [[1, 'a'], [2, 'b'], [3, 'c']], 20: [] });
    assert.deepStrictEqual(await tg.encaminhar(ref('10'), [1, 2, 3], ref('20')), [100, 101, 102]);
    assert.deepStrictEqual(await tg.encaminhar(null, [3, 1], ref('20')), [103, 104]);
    assert.deepStrictEqual(server.files('20'), ['a', 'b', 'c', 'c', 'a']);
    console.log('OK: forwarding returns the new message ids');
  }

  // 2) a message that no longer exists must not shift the ids of the others
  {
    const { tg } = telegram({ 10: [[1, 'a'], [3, 'c']], 20: [] });
    assert.deepStrictEqual(await tg.encaminhar(ref('10'), [1, 2, 3], ref('20')), [100, null, 101]);
    console.log('OK: a missing message does not shift the others');
  }

  // 3) moved files are forwarded once, and the retry queue ends up empty
  {
    const { tg, server } = telegram({ 10: [[1, 'a.txt'], [2, 'b.txt']], 20: [] });
    const index = new IndexStore(path.join(tmp, 'i.json'));
    index.mkdirp('/New');
    index.meta.pastas = { '/new': { path: '/New', title: 'New', ref: ref('20'), lastId: 0, at: 1 } };
    for (const [id, name] of [[1, 'a.txt'], [2, 'b.txt']]) index.putFile('/New/' + name, { size: 4, parts: [{ msgId: id, size: 4, chat: ref('10'), dono: true }] });
    const pa = new Pastas({ index, tg, log: () => {}, apagarOrfas: async (parts) => { for (const p of parts) server.channels.get(p.chat.id).delete(p.msgId); } });
    let retries = 0;
    pa._agendar = () => { retries++; };
    for (let i = 0; i < 3; i++) await pa.processarPendentes();
    assert.deepStrictEqual(server.files('20'), ['a.txt', 'b.txt'], 'each file must be forwarded only once');
    assert.deepStrictEqual(server.files('10'), [], 'the old messages are deleted after the move');
    assert.strictEqual(index.get('/New/a.txt').parts[0].chat.id, '20');
    assert.strictEqual(retries, 0);
    console.log('OK: moved files are not duplicated');
  }

  console.log('test-forward: ALL OK');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
