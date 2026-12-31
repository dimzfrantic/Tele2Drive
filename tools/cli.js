#!/usr/bin/env node
'use strict';
// Maintenance CLI for the app's collection channels (storages), without opening the GUI.
//   node tools/cli.js storages                          — list every collection channel of the account
//   node tools/cli.js prune --keep ID[,ID]              — dry-run: what would be deleted
//   node tools/cli.js prune --keep ID[,ID] --apply      — delete every collection channel not in the keep list
//   node tools/cli.js prune --all --apply               — same, but the keep list is dropped on purpose
//   node tools/cli.js peek [--id ID] [--limit N]        — show recent messages of a storage
//   node tools/cli.js drop --ids ID[,ID] --apply        — delete exactly the listed channels
//   node tools/cli.js fsck [--limit N] [--apply]        — index vs channels: holes, orphans, stale index snapshots
//   node tools/cli.js limpar [--pins] [--about] [--id ID]     — channel hygiene: service notices, stale descriptions
//   node tools/cli.js unadopt /path [--apply] [--with-base]   — unregister a phantom folder-channel, keep the channel
// Options: --data DIR (defaults to the app data dir), --api '{"apiId":...,"apiHash":...}'
// (needed only when the build has no embedded key in chave-api.dat).
//
// The session is read from config.json the same way main.js does, but WITHOUT Electron:
// only the `l1:` format (key from a systemd credential or chave-local.bin) is supported.
// On Windows the app stores the session with Electron safeStorage (DPAPI), which this
// plain-node CLI cannot open — use the app there, or run this tool on the Linux service.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bigInt = require('big-integer');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { lerChaveEmbutida } = require('../src/chave-api');
const { linuxDirs } = require('../src/paths-linux');

const CHANNEL_MARK = '#teledisco-v1';
// ANON_MARK is the collection mark used by Tele2Drive's anonymous mode: when the master
// key is active, src/telegram.js creates channels with '#t2d-v2' in their about text
// instead of '#teledisco-v1', so the channel does not advertise the app. Both marks
// identify a collection channel; without this the CLI would not see anonymous storages.
const ANON_MARK = '#t2d-v2';

/** { configDir, dataDir }: one folder when given with --data or T2D_DATA, else where the app keeps them. */
function appDirs(dir) {
  const one = dir || process.env.T2D_DATA;
  return one ? { configDir: one, dataDir: one } : linuxDirs();
}

// Local folder key: systemd TPM credential first, otherwise chave-local.bin (mirrors chaveLocal() in main.js).
function localKey(dir) {
  const cred = process.env.CREDENTIALS_DIRECTORY && path.join(process.env.CREDENTIALS_DIRECTORY, 'tele2drive-chave');
  if (cred) { try { const k = fs.readFileSync(cred); if (k.length === 32) return k; } catch {} }
  const p = path.join(dir, 'chave-local.bin');
  try { const k = fs.readFileSync(p); if (k.length === 32) return k; } catch {}
  throw new Error('local key not found: no systemd credential and no chave-local.bin in ' + dir);
}

function sessionFromConfig(dir) {
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  const enc = cfg.sessionEnc;
  if (!enc) throw new Error('config.json has no sessionEnc (log in through the app first)');
  if (!enc.startsWith('l1:')) {
    throw new Error('sessionEnc is not in `l1:` format — on Windows and on Linux desktops with a keyring the app '
      + 'encrypts the session with Electron safeStorage, which this plain-node CLI cannot read. '
      + 'Run the CLI on a Linux install without a keyring (systemd credential or chave-local.bin); see README.');
  }
  const b = Buffer.from(enc.slice(3), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', localKey(dir), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

async function collectionChannels(client) {
  const out = [];
  for await (const dl of client.iterDialogs({ limit: 500 })) {
    const ent = dl.entity && dl.entity._ === 'channel' ? dl.entity : (dl.entity instanceof Api.Channel ? dl.entity : null);
    if (!ent) continue;
    try {
      const full = await client.invoke(new Api.channels.GetFullChannel({ channel: new Api.InputChannel({ channelId: ent.id, accessHash: ent.accessHash || bigInt(0) }) }));
      const about = (full.fullChat && full.fullChat.about) || '';
      if (about.includes(CHANNEL_MARK) || about.includes(ANON_MARK)) {
        out.push({ id: ent.id.toString(), hash: (ent.accessHash || bigInt(0)).toString(), title: ent.title, dialogs: dl.dialog && dl.dialog.topMessage, mensagens: full.dialogCount });
      }
    } catch {}
  }
  return out;
}

/**
 * Completes the channel list with the folder registry: the dialog list of this session may
 * not return every channel that holds our parts, and a folder-channel whose description
 * still predates the marks is invisible to collectionChannels. Observed in production: one
 * of seven collection channels was silently skipped until this fallback existed — every
 * verb that walks channels must merge the registry and see the same seven.
 */
function comRegistro(channels, idx) {
  const porId = new Map(channels.map((c) => [c.id, c]));
  for (const ent of Object.values((idx.meta && idx.meta.pastas) || {})) {
    const r = ent && ent.ref;
    if (!r || !r.id || porId.has(String(r.id))) continue;
    porId.set(String(r.id), { id: String(r.id), hash: String(r.hash || 0), title: ent.title || '—', viaRegistro: true });
  }
  return [...porId.values()];
}

/**
 * The accessHash stored in the index or in the dialog snapshot may be stale. We are creators
 * of these channels, so GetChannels accepts hash=0 and returns a fresh one; true when c.hash
 * was refreshed.
 */
async function refreshHash(client, c) {
  const got = await client.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: bigInt(c.id), accessHash: bigInt(0) })] }));
  const ch0 = (got.chats || got.users || [])[0];
  if (ch0 && ch0.accessHash != null) { c.hash = String(ch0.accessHash); return true; }
  return false;
}

/**
 * Removes a folder-channel record without touching the channel: the node becomes a tombstone
 * and the title leaves the name map, so the folder guard (src/pastas.js) will not hand the
 * same hex directory to this channel again. A phantom is what fsck shows when a channel
 * stores parts that belong to ANOTHER folder's files: the registry entry keeps a directory
 * node next to the real one, and deleting that directory through the mount would delete the
 * channel — i.e. the parts of files that other paths still point at. Pure function, so the
 * whole contract is testable without a Telegram session.
 */
function desadotar(idx, caminho, aplicar) {
  const top = String(caminho || '').startsWith('/') ? String(caminho) : '/' + String(caminho);
  const mapa = (idx.meta && idx.meta.pastas) || {};
  const reg = mapa[top];
  if (!reg) return { ok: false, motivo: 'no registry entry for this folder' };
  const id = String((reg.ref || {}).id || '');
  if (!id) return { ok: false, motivo: 'entry without a channel — nothing to do' };
  const filhos = (idx.nodes || []).filter((n) => n.path !== top && n.path.startsWith(top + '/') && n.type !== 'dir');
  if (filhos.length) return { ok: false, motivo: `the folder is not empty: ${filhos.length} file(s) inside`, filhos: filhos.slice(0, 5).map((n) => n.path) };
  const partes = (idx.nodes || []).reduce((acc, n) => acc + ((n.parts || []).filter((p) => String((p.chat || {}).id || '') === id).length), 0);
  const r = { ok: true, top, id, partes, titulo: reg.title || '' };
  if (aplicar) {
    delete mapa[top];
    idx.nodes = (idx.nodes || []).filter((n) => n.path !== top);
    if (!idx.meta.tombstones) idx.meta.tombstones = {};
    idx.meta.tombstones[top.toLowerCase()] = Date.now();
    if (idx.meta.nomesPastas && r.titulo) delete idx.meta.nomesPastas[r.titulo];
    idx.meta.pastas = mapa;
    r.aplicado = true;
  }
  return r;
}

function usage() {
  console.log('usage: cli.js storages | prune --keep ID[,ID] | prune --all [--apply] | drop --ids ID[,ID] --apply | fsck [--limit N] [--apply] |'
    + ' limpar [--pins] [--about] [--id ID] [--apply] | unadopt /path [--apply] [--with-base] |'
    + ' peek [--id ID] [--limit N] [--data DIR] [--api JSON]');
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const flag = (n) => argv.indexOf(n) >= 0;
  const optVal = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
  const apply = flag('--apply');

  if (!cmd || cmd === '--help' || cmd === '-h') { usage(); return; }
  if (cmd === 'prune' && !optVal('--keep') && !flag('--all')) {
    throw new Error('refusing to prune every collection channel by accident: pass an explicit'
      + ' --keep ID[,ID] (delete everything else) or --all (delete every collection channel).');
  }
  if (cmd === 'drop' && !optVal('--ids')) {
    throw new Error('drop needs explicit --ids ID[,ID]');
  }
  if (cmd === 'unadopt' && !argv.slice(1).find((a) => !a.startsWith('--'))) {
    throw new Error('unadopt needs an explicit folder path, e.g. unadopt /8ca17550b4b3');
  }

  const { configDir, dataDir: dir } = appDirs(optVal('--data'));
  const api = optVal('--api') ? JSON.parse(optVal('--api')) : lerChaveEmbutida();
  if (!api) throw new Error('api_id/api_hash not found (no chave-api.dat in this build) — pass --api \'{"apiId":...,"apiHash":...}\'');
  const session = sessionFromConfig(configDir);
  const client = new TelegramClient(new StringSession(session), Number(api.apiId), api.apiHash, {
    connectionRetries: 3, autoReconnect: false, deviceModel: 'CLI Tele2Drive', appVersion: 'cli', systemVersion: 'linux',
  });
  await client.connect();
  const channels = await collectionChannels(client);
  const ids = (s) => String(s || '').split(/[,\s]+/).filter(Boolean);

  if (cmd === 'storages') {
    for (const c of channels) console.log(c.id.padEnd(14), (c.mensagens ?? '?').toString().padStart(6), c.title);
  } else if (cmd === 'prune' || cmd === 'drop') {
    const keep = ids(optVal('--keep'));
    const targets = cmd === 'drop' ? channels.filter((c) => ids(optVal('--ids')).includes(c.id))
      : channels.filter((c) => !keep.includes(c.id));
    if (!targets.length) console.log('nothing to delete');
    if (targets.length && cmd === 'prune' && flag('--all')) {
      console.log('WARNING: --all will delete ALL ' + targets.length + ' collection channel(s), including the ones holding your data.');
      console.log('Deleting a storage is permanent: its messages AND uploaded files are removed.');
    }
    for (const c of targets) {
      console.log(apply ? 'DELETING' : 'would delete', c.id, c.title);
      if (apply) {
        await client.invoke(new Api.channels.DeleteChannel({ channel: new Api.InputChannel({ channelId: bigInt(c.id), accessHash: bigInt(c.hash || 0) }) }));
      }
    }
    if (targets.length && !apply) console.log('dry-run: ' + targets.length + ' channel(s) above would be deleted with --apply');
  } else if (cmd === 'peek') {
    for (const c of channels) {
      if (optVal('--id') && !String(c.id).startsWith(optVal('--id'))) continue;
      const msgs = await client.getMessages(new Api.InputChannel({ channelId: bigInt(c.id), accessHash: bigInt(c.hash || 0) }), { limit: optVal('--limit') ? Number(optVal('--limit')) : 8 });
      console.log(c.id, c.title, '—', msgs.length, 'latest messages');
      for (const m of msgs) {
        const doc = m.file && m.file.name ? m.file.name : (m.media && m.media._ === 'messageMediaDocument' ? 'doc' : (m.text ? JSON.stringify(String(m.text).slice(0, 40)) : '-'));
        console.log('   ', m.id, doc, m.date ? (m.date instanceof Date ? m.date.toISOString() : new Date(Number(m.date) * 1000).toISOString()) : '');
      }
    }
  } else if (cmd === 'limpar') {
    // Channel hygiene. Every pin and every TTL change leaves a service notice in the channel;
    // the notices compete with the parts for the same message-slot ceiling, and an idle app
    // re-pins its index snapshot every minute or two — left alone, one channel accumulated
    // 1027 of them in production before the first sweep. Descriptions written by older builds
    // also advertise the app where the anonymous mode promised it would not.
    let idxL = { meta: {} };
    try { idxL = JSON.parse(fs.readFileSync(path.join(dir, 'indice.json'), 'utf8')); } catch {}
    const oldBrand = /tele2drive/i;
    const serviceNotice = (m) => m.className === 'MessageService' && m.action &&
      (m.action.className === 'MessageActionPinMessage' || m.action.className === 'MessageActionSetMessagesTTL');
    for (const c of comRegistro(channels, idxL)) {
      if (optVal('--id') && !String(c.id).startsWith(optVal('--id'))) continue;
      const ch = () => new Api.InputChannel({ channelId: bigInt(c.id), accessHash: bigInt(c.hash || 0) });
      let about = '', ttl = 0, leu = false;
      for (let tenta = 0; tenta < 2 && !leu; tenta++) {
        try {
          const full = await client.invoke(new Api.channels.GetFullChannel({ channel: ch() }));
          about = (full.fullChat && full.fullChat.about) || '';
          ttl = (full.fullChat && full.fullChat.ttlPeriod) || 0; // TTL 0 = no auto-delete: it must stay 0 in a backup collection
          leu = true;
        } catch (e) {
          if (tenta === 1 || !(await refreshHash(client, c).catch(() => false))) {
            console.log(c.id, c.title + (c.viaRegistro ? ' [from registry]' : ''), '— not reachable with this session: ' + (e.errorMessage || e.message));
            break;
          }
        }
      }
      if (!leu) continue;
      let servicos = [];
      if (flag('--pins')) {
        try {
          for await (const m of client.iterMessages(ch(), { limit: 10000 })) if (serviceNotice(m)) servicos.push(m.id);
        } catch (e) { console.log(c.id, c.title, '— message scan failed:', (e.errorMessage || e.message)); continue; }
      }
      console.log(c.id, c.title + (c.viaRegistro ? ' [from registry]' : ''), '—',
        oldBrand.test(about) ? `description still carries the old brand ${JSON.stringify(about.slice(0, 48))}` : 'description clean',
        `| TTL ${ttl}`, flag('--pins') ? `| service notices to delete: ${servicos.length}` : '');
      if (oldBrand.test(about) && flag('--about')) {
        // A channel that comes from the folder registry IS a folder-channel, so the folder tag
        // belongs in its description even when the old text never carried one.
        const novo = ('Do not delete the messages here. ' + ANON_MARK
          + (about.includes('#teledisco-pasta') || c.viaRegistro ? ' #teledisco-pasta' : '')).slice(0, 255);
        if (!apply) console.log('   description would become', JSON.stringify(novo));
        // channels.editAbout does not exist in the current schema — the working method is
        // messages.editChatAbout (channels.EditAbout's old CRC answers INPUT_METHOD_INVALID).
        else {
          await client.invoke(new Api.messages.EditChatAbout({ peer: new Api.InputPeerChannel({ channelId: bigInt(c.id), accessHash: bigInt(c.hash || 0) }), about: novo }));
          console.log('   description replaced with', JSON.stringify(novo));
        }
      }
      if (servicos.length && flag('--pins')) {
        if (!apply) console.log('   ids:', servicos.slice(0, 15).join(',') + (servicos.length > 15 ? ` …and ${servicos.length - 15} more` : ''));
        else {
          for (let i = 0; i < servicos.length; i += 100) {
            await client.invoke(new Api.channels.DeleteMessages({ channel: ch(), id: servicos.slice(i, i + 100) }));
          }
          console.log('   service notices deleted');
        }
      }
    }
  } else if (cmd === 'unadopt') {
    const fich = path.join(dir, 'indice.json');
    const idx = JSON.parse(fs.readFileSync(fich, 'utf8'));
    const r = desadotar(idx, argv.slice(1).find((a) => !a.startsWith('--')), apply);
    if (!r.ok) throw new Error('unadopt: ' + r.motivo + (r.filhos ? ': ' + r.filhos.join(' ') : ''));
    if (!apply) console.log(`${r.top}: channel ${r.id} holds ${r.partes} part(s) of other files — record and directory would go, the channel stays (--apply)`);
    else {
      // indice-base.json is the three-way merge ancestor (src/sync.js): clearing the entry there
      // too would make the merge see the phantom as an ADDITION from the cloud side and
      // resurrect it. Default touches the working index only; --with-base cleans the ancestor
      // as well (use it once the phantom is gone from the cloud snapshot too).
      const arquivos = flag('--with-base') ? [fich, path.join(dir, 'indice-base.json')] : [fich];
      for (const f of arquivos) {
        if (!fs.existsSync(f)) continue;
        const t = f + '.tmp';
        fs.writeFileSync(t, JSON.stringify(idx));
        fs.renameSync(t, f);
        console.log('   wrote', path.basename(f));
      }
      console.log(`   ${r.top}: record removed, directory tombstoned, title ${r.titulo} out of use; channel ${r.id} keeps holding the parts that reference it`);
      console.log('   ancestor (indice-base) untouched — the merge must see a deletion; the app picks it up on next start');
    }
  } else if (cmd === 'fsck') {
    // index vs channels: holes (parts the index references but Telegram no longer has)
    // and orphans (channel messages no index node references)
    const idx = JSON.parse(fs.readFileSync(path.join(dir, 'indice.json'), 'utf8'));
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(path.join(configDir, 'config.json'), 'utf8')); } catch {}
    const cfgUlt = cfg.lastBackupMsgId || 0;
    const mainId = cfg.channel ? String(cfg.channel.id || cfg.channel) : '';
    const refs = new Map(); // chatId -> Map(msgId -> path)
    for (const n of idx.nodes || []) {
      for (const pt of n.parts || []) {
        const cid = String((pt.chat && pt.chat.id) || mainId); // parts without chat live in the main channel
        if (!cid || cid === 'undefined' || cid === 'null') continue;
        if (!refs.has(cid)) refs.set(cid, new Map());
        refs.get(cid).set(pt.msgId, n.path);
      }
    }
    const lim = Number(optVal('--limit')) || 100000;
    // complete the channel list from the folder registry and from part.chat: the dialog
    // list of this session may not return every channel we hold parts in
    const porId = new Map(comRegistro(channels, idx).map((c) => [c.id, c]));
    for (const n of idx.nodes || []) {
      for (const pt of n.parts || []) {
        const ch = pt.chat;
        if (!ch || !ch.id || porId.has(String(ch.id))) continue;
        porId.set(String(ch.id), { id: String(ch.id), hash: String(ch.hash || 0), title: n.path, viaRegistro: true });
      }
    }
    for (const c of porId.values()) {
      const meus = refs.get(c.id) || new Map();
      const ids = new Set(); const neMedia = [];
      const docs = new Map(); // id -> file name (to recognise index snapshots)
      const datas = new Map(); // id -> unixtime (age decides junk vs in-flight PUT)
      let total = 0;
      const ver = (m) => {
        total++; ids.add(m.id);
        if (m.file && m.file.name) docs.set(m.id, m.file.name);
        datas.set(m.id, m.date instanceof Date ? Math.floor(m.date.getTime() / 1000) : Number(m.date || 0));
        if (!m.media && m.id !== cfgUlt) neMedia.push(m.id); // service notices: not counted as orphans
      };
      try {
        for await (const m of client.iterMessages(new Api.InputChannel({ channelId: bigInt(c.id), accessHash: bigInt(c.hash || 0) }), { limit: lim })) ver(m);
      } catch (e) {
        // the accessHash stored in the index went stale: we are admins of these channels,
        // GetChannels accepts hash=0 and returns a fresh one
        let ok = false;
        try {
          if (await refreshHash(client, c)) {
            for await (const m of client.iterMessages(new Api.InputChannel({ channelId: bigInt(c.id), accessHash: bigInt(c.hash) }), { limit: lim })) ver(m);
            ok = true;
          }
        } catch {}
        if (!ok) { console.log(c.id, c.title, (c.viaRegistro ? ' [from registry]' : '') + ' — not reachable with this session: ' + (e.errorMessage || e.message)); continue; }
      }
      const buracos = [...meus].filter(([id]) => !ids.has(id));
      const orfaos0 = [...ids].filter((id) => !meus.has(id) && id !== cfgUlt && !neMedia.includes(id));
      const velhos = (id) => Date.now() / 1000 - (datas.get(id) || 0) > 86400; // in-flight PUTs are protected by age
      const snaps = orfaos0.filter((id) => { const nm = docs.get(id) || ''; return /^[0-9a-f]{16}\.[a-z0-9]{2,4}$/.test(nm) ? velhos(id) : (/teledisco-indice|\.tdc$/.test(nm)); }); // hex-named orphans older than a day (unfinished PUTs) + legacy index snapshots
      const orfaos = orfaos0.filter((id) => !snaps.includes(id));
      console.log(c.id, c.title, `— on Telegram ${total}, in index ${meus.size}` + (cfgUlt ? ` (index snapshot #${cfgUlt})` : ''));
      if (buracos.length) console.log('   HOLES:', buracos.slice(0, 20).map(([id, p]) => `${p}#${id}`).join(', ') + (buracos.length > 20 ? ` …and ${buracos.length - 20} more` : ''));
      if (orfaos.length) console.log('   ORPHANS:', orfaos.slice(0, 30).map((id) => `${id}(${docs.get(id) || '?'})`).join(', ') + (orfaos.length > 30 ? ` …and ${orfaos.length - 30} more` : ''));
      if (snaps.length) console.log('   JUNK (stale snapshots/plaintext era):', snaps.join(','), flag('--apply') ? '' : ' (--apply will delete)');
      if (snaps.length && flag('--apply')) {
        await client.invoke(new Api.channels.DeleteMessages({ channel: new Api.InputChannel({ channelId: bigInt(c.id), accessHash: bigInt(c.hash || 0) }), id: snaps.map(Number) }));
        console.log('   deleted');
      }
      if (neMedia.length) console.log('   no attachment (service messages):', neMedia.slice(0, 10).join(','));
    }
  } else {
    usage();
  }
  await client.disconnect().catch(() => {});
}

// Exported for the offline tests: the require.main guard keeps `require('../tools/cli')` from
// opening a Telegram session when a test only wants the pure functions.
module.exports = { desadotar, comRegistro };

if (require.main === module) main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
