'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const HAUPT_ID = 'haupt';

function kontenDatei(dataDir) {
  return path.join(dataDir, 'konten.json');
}

function kontoDataDir(dataDir, konto) {
  if (!konto || konto.id === HAUPT_ID) return dataDir;
  return path.join(dataDir, 'konten', konto.id);
}

function kontoLogDatei(dataDir, konto) {
  return path.join(kontoDataDir(dataDir, konto), 'registro.log');
}

function sauberName(name) {
  return String(name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
}

function mountSlug(name) {
  const s = sauberName(name).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return s || 'Konto';
}

function defaultVolumeLabel(index) {
  const n = Number(index) || 0;
  return n <= 0 ? 'Tele2Drive' : `Tele2Drive ${n + 1}`;
}

function volumeOrdnerName(name) {
  const s = String(name || '').replace(/[/:]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 64);
  if (!s || s === '.' || s === '..') return '';
  return s;
}

function defaultMount(konto, index) {
  const label = volumeOrdnerName(konto && konto.volumeLabel) || defaultVolumeLabel(index);
  return path.join(os.homedir(), label);
}

function neueKontoId(liste) {
  const used = new Set((liste || []).map((k) => k.id));
  let n = 2;
  while (used.has('k' + n)) n += 1;
  return 'k' + n;
}

function ladeKonten(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(kontenDatei(dataDir), 'utf8'));
    const liste = Array.isArray(raw.liste) ? raw.liste.filter((k) => k && k.id) : [];
    if (!liste.some((k) => k.id === HAUPT_ID)) liste.unshift({ id: HAUPT_ID, name: 'Hauptkonto' });
    const aktiv = liste.some((k) => k.id === raw.aktiv) ? raw.aktiv : liste[0].id;
    return { aktiv, liste, idioma: raw.idioma, proxy: raw.proxy };
  } catch {
    return { aktiv: HAUPT_ID, liste: [{ id: HAUPT_ID, name: 'Hauptkonto' }] };
  }
}

function speichereKonten(dataDir, konten) {
  const txt = JSON.stringify({
    aktiv: konten.aktiv,
    idioma: konten.idioma,
    liste: konten.liste.map((k) => ({ id: k.id, name: k.name })),
    proxy: konten.proxy || undefined,
  }, null, 2);
  const tmp = kontenDatei(dataDir) + '.tmp';
  fs.writeFileSync(tmp, txt);
  fs.renameSync(tmp, kontenDatei(dataDir));
}

function belegterMount(ziel, andere) {
  const a = path.resolve(String(ziel || ''));
  return (andere || []).some((p) => p && path.resolve(p) === a);
}

module.exports = {
  HAUPT_ID, kontenDatei, kontoDataDir, kontoLogDatei, sauberName, mountSlug,
  defaultVolumeLabel, volumeOrdnerName, defaultMount, neueKontoId, ladeKonten, speichereKonten, belegterMount,
};
