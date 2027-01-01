const $ = (id) => document.getElementById(id);
const STATES = { cloud: 'Cloud Only', downloading: 'Downloading', temporary: 'Temporary Cached', smart: 'Smart Cached', 'in-use': 'In Use' };
const FIELDS = { cThreshold: 'thresholdSec', cTtl: 'ttlHours', cMax: 'maxGB', cSmall: 'smallFileMB', cCleanup: 'cleanupSec' };
const size = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.ceil(b / 1024)} KB`);
const date = (t) => (t ? new Date(t).toLocaleString() : '-');
let dir = '/';
let config = {};

async function call(name, ...args) {
  const r = await window.api[name](...args);
  if (!r.ok) { $('fInfo').textContent = r.error; return null; }
  return r.data;
}

const el = (tag, text, cls) => Object.assign(document.createElement(tag), { textContent: text, className: cls || '' });

async function refresh() {
  const items = await call('browse', { dir, query: $('fSearch').value });
  if (!items) return;
  $('fPath').textContent = dir;
  $('fList').replaceChildren(...items.map((f) => {
    const li = el('li', '');
    const name = el('span', (f.type === 'dir' ? '\u{1F4C1} ' : '') + ($('fSearch').value ? f.path : f.name), 'name');
    li.append(name);
    if (f.type === 'dir') { name.onclick = () => { dir = f.path; $('fSearch').value = ''; refresh(); }; return li; }
    name.onclick = () => { $('fInfo').textContent = `${f.path}: ${size(f.size)}, cached ${size(f.cachedBytes || 0)}, download time ${((f.downloadMs || 0) / 1000).toFixed(1)} s, last access ${date(f.lastAccess)}, expires ${f.state === 'smart' ? date(f.expiresAt) : 'after use'}`; };
    const b = el('button', 'Download', 'sec');
    b.onclick = async () => { b.disabled = true; if (await call('downloadFile', f.path)) $('fInfo').textContent = `${f.name} saved.`; b.disabled = false; refresh(); };
    li.append(el('small', `${size(f.size)} \u00b7 ${STATES[f.state] || 'Cloud Only'}`), b);
    return li;
  }));
}

async function stats(fill) {
  const info = await call('smartCache');
  if (!info) return;
  config = info.config;
  const s = info.stats;
  $('cStats').textContent = info.bypassed ? 'Bypassed: "With disk cache" mode is selected in Options.'
    : s ? `${size(s.bytes)} used, ${s.files} files (${s.smart} smart), ${s.inUse} in use, ${s.downloading} downloading` : 'Starts once you are signed in.';
  if (!fill) return;
  $('cPersistent').checked = config.persistent;
  for (const [id, key] of Object.entries(FIELDS)) $(id).value = config[key];
}

const visible = () => !$('telaFiles').classList.contains('oculto');
document.querySelector('[data-tela="files"]').addEventListener('click', () => { refresh(); stats(true); });
$('fSearch').addEventListener('input', refresh);
$('fUp').onclick = () => { dir = dir.slice(0, dir.lastIndexOf('/')) || '/'; $('fSearch').value = ''; refresh(); };
$('fUpload').onclick = async () => { if (await call('uploadFiles', dir)) $('fInfo').textContent = 'Copied to the drive. See Transfers for upload progress.'; refresh(); };
$('cSave').onclick = async () => {
  const next = { ...config, persistent: $('cPersistent').checked };
  for (const [id, key] of Object.entries(FIELDS)) next[key] = $(id).value;
  await call('saveSmartCache', next); stats(true);
};
$('cRun').onclick = async () => { await call('cacheAction', 'cleanup'); stats(); refresh(); };
$('cClear').onclick = async () => { await call('cacheAction', 'clear'); stats(); refresh(); };
setInterval(() => { if (visible()) { stats(); refresh(); } }, 3000);
