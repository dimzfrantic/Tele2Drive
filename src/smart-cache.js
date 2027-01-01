'use strict';
// Chunked on-demand cache. A file is stored as <dir>/<key>/<index> pieces, so reads can be partial,
// writes are atomic (tmp + rename) and an interrupted download resumes where it stopped.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const policy = require('./shared/cache-policy');

const CHUNK = 4 * 1048576;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

class SmartCache {
  constructor({ dir, config, now, chunkSize, retries = 3, retryMs = 500, log }) {
    this.dir = path.join(dir, 'smart-cache'); // own subfolder: cleanup never touches anything else
    this.cfg = policy.normalize(config);
    this.now = now || Date.now;
    this.chunkSize = chunkSize || CHUNK;
    this.retries = retries;
    this.retryMs = retryMs;
    this.log = log || (() => {});
    this.readers = new Map(); // key -> open reader count
    this.pending = new Map(); // key:idx -> Promise<Buffer>
    this.flight = new Map(); // key -> { n, since }
    this.closed = false;
    fs.mkdirSync(this.dir, { recursive: true });
    this._lock();
    this.db = new DatabaseSync(path.join(this.dir, 'cache.db'));
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS files(key TEXT PRIMARY KEY, path TEXT, size INTEGER, fetch_ms INTEGER DEFAULT 0, class TEXT DEFAULT 'temporary', last_access INTEGER, expires_at INTEGER);
      CREATE TABLE IF NOT EXISTS chunks(key TEXT, idx INTEGER, len INTEGER, sha TEXT, PRIMARY KEY(key, idx));`);
    this._recover();
  }

  _lock() {
    const f = path.join(this.dir, 'lock');
    try { fs.writeFileSync(f, String(process.pid), { flag: 'wx' }); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(f, 'utf8'));
      if (pid && pid !== process.pid && alive(pid)) throw new Error('Cache folder is in use by another Tele2Drive process');
      fs.writeFileSync(f, String(process.pid));
    }
    this.lockFile = f;
  }

  _all(sql, ...a) { return this.db.prepare(sql).all(...a); }
  _get(sql, ...a) { return this.db.prepare(sql).get(...a); }
  _run(sql, ...a) { return this.db.prepare(sql).run(...a); }
  _file(key) { return this._get('SELECT * FROM files WHERE key=?', key); }
  _chunkPath(key, i) { return path.join(this.dir, key, String(i)); }
  _stored(key) { return this._get('SELECT COALESCE(SUM(len),0) b FROM chunks WHERE key=?', key).b; }
  _total() { return this._get('SELECT COALESCE(SUM(len),0) b FROM chunks').b; }
  _entry(row) { return { size: row.size, fetchMs: row.fetch_ms, complete: this._stored(row.key) >= row.size }; }
  _busy(key) { return (this.readers.get(key) || 0) > 0 || (this.flight.get(key)?.n || 0) > 0; }

  _recover() {
    for (const c of this._all('SELECT * FROM chunks')) {
      let ok = false;
      try { ok = fs.statSync(this._chunkPath(c.key, c.idx)).size === c.len && !!this._file(c.key); } catch {}
      if (!ok) this._run('DELETE FROM chunks WHERE key=? AND idx=?', c.key, c.idx);
    }
    // Remove temp files and chunks that never made it into the database (crash mid-write).
    for (const d of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      for (const name of fs.readdirSync(path.join(this.dir, d.name))) {
        if (!/^\d+$/.test(name) || !this._get('SELECT 1 FROM chunks WHERE key=? AND idx=?', d.name, Number(name))) {
          fs.rmSync(path.join(this.dir, d.name, name), { force: true });
        }
      }
      if (!this._file(d.name)) fs.rmSync(path.join(this.dir, d.name), { recursive: true, force: true });
    }
    // No reader survives a restart, so finished temporary files go now.
    for (const row of this._all("SELECT * FROM files WHERE class='temporary'")) if (this._entry(row).complete) this._remove(row.key);
    this.cleanup();
  }

  configure(config) {
    this.cfg = policy.normalize(config);
    if (!this.cfg.persistent) this._run("UPDATE files SET class='temporary', expires_at=? WHERE class='smart'", this.now());
    this.cleanup();
  }

  open(key, { path: name, size }) {
    const now = this.now();
    this._run('INSERT INTO files(key,path,size,last_access,expires_at) VALUES(?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET path=excluded.path', key, name, size, now, now);
    this.readers.set(key, (this.readers.get(key) || 0) + 1);
    this._touch(key);
    let done = false;
    return () => {
      if (done || this.closed) return;
      done = true;
      const n = this.readers.get(key) - 1;
      if (n > 0) this.readers.set(key, n); else this.readers.delete(key);
      this._settle(key);
    };
  }

  _touch(key) {
    const row = this._file(key);
    if (!row) return;
    const now = this.now();
    this._run('UPDATE files SET last_access=?, expires_at=? WHERE key=?', now, row.class === 'smart' ? policy.expiresAt(now, this.cfg) : row.expires_at, key);
  }

  // Called whenever a reader closes or a download ends: classify and set the expiry.
  _settle(key) {
    const row = this._file(key);
    if (!row) return;
    const e = this._entry(row);
    const cls = policy.classify(e, this.cfg);
    const now = this.now();
    const exp = cls === 'smart' ? policy.expiresAt(now, this.cfg) : now + policy.lingerMs(e, this.cfg);
    this._run('UPDATE files SET class=?, last_access=?, expires_at=? WHERE key=?', cls, now, exp, key);
    if (!this._busy(key) && cls === 'temporary' && (exp <= now || e.fetchMs === 0)) this._remove(key);
  }

  /** Yields bytes [start, end] (inclusive). fetch(s, e) is an async iterable of Buffers from the cloud. */
  async *read(key, size, start, end, fetch) {
    const first = Math.floor(start / this.chunkSize);
    const last = Math.floor(end / this.chunkSize);
    for (let i = first; i <= last; i++) {
      const buf = await this._chunk(key, size, i, fetch);
      if (i < last) this._chunk(key, size, i + 1, fetch).catch(() => {}); // one-chunk prefetch
      const base = i * this.chunkSize;
      yield buf.subarray(Math.max(0, start - base), Math.min(buf.length, end - base + 1));
    }
  }

  _chunk(key, size, i, fetch) {
    const id = `${key}:${i}`;
    let p = this.pending.get(id);
    if (p) return p;
    p = this._load(key, size, i, fetch).finally(() => {
      this.pending.delete(id);
      if (!this.closed && !this._busy(key)) this._settle(key);
    });
    this.pending.set(id, p);
    return p;
  }

  async _load(key, size, i, fetch) {
    const s = i * this.chunkSize;
    const len = Math.min(this.chunkSize, size - s);
    const row = this._get('SELECT * FROM chunks WHERE key=? AND idx=?', key, i);
    if (row) {
      try {
        const buf = await fs.promises.readFile(this._chunkPath(key, i));
        if (buf.length === len && sha(buf) === row.sha) return buf;
      } catch {}
      this.log('Damaged cache piece, downloading it again');
      this._run('DELETE FROM chunks WHERE key=? AND idx=?', key, i);
    }
    // Download time = wall time with at least one request in flight (parallel pieces are not double
    // counted; retries of a piece that eventually succeeds are included).
    const f = this.flight.get(key) || { n: 0, since: 0 };
    if (f.n++ === 0) f.since = this.now();
    this.flight.set(key, f);
    let buf;
    try { buf = await this._download(s, len, fetch); }
    finally {
      f.n--;
      // A download that fails for good adds nothing, so it cannot promote a file.
      if (buf && !this.closed) { const now = this.now(); this._run('UPDATE files SET fetch_ms=fetch_ms+? WHERE key=?', Math.max(0, now - f.since), key); f.since = now; }
      if (f.n === 0) this.flight.delete(key);
    }
    await this._store(key, i, buf);
    return buf;
  }

  async _download(s, len, fetch) {
    for (let attempt = 1; ; attempt++) {
      try {
        const parts = [];
        for await (const b of fetch(s, s + len - 1)) parts.push(b);
        const buf = Buffer.concat(parts);
        if (buf.length !== len) throw new Error(`Incomplete download (${buf.length} of ${len} bytes)`);
        return buf;
      } catch (e) {
        if (attempt >= this.retries || e.code === 'ENOENT' || this.closed) throw e;
        await new Promise((r) => setTimeout(r, this.retryMs * attempt));
      }
    }
  }

  async _store(key, i, buf) {
    if (this.closed || !this._makeRoom(buf.length)) return; // over the limit: serve without keeping
    const final = this._chunkPath(key, i);
    const tmp = `${final}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(final), { recursive: true });
      await fs.promises.writeFile(tmp, buf);
      if (this.closed || !this._file(key)) return void fs.rmSync(tmp, { force: true });
      fs.renameSync(tmp, final);
      this._run('INSERT OR REPLACE INTO chunks VALUES(?,?,?,?)', key, i, buf.length, sha(buf));
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      this.log('Could not write to the cache:', e.message); // disk full etc.: the read still succeeds
    }
  }

  _makeRoom(bytes) {
    const max = this.cfg.maxGB * 1073741824;
    let total = this._total();
    if (total + bytes <= max) return true;
    for (const r of this._all('SELECT key FROM files ORDER BY last_access')) {
      if (this._busy(r.key)) continue;
      const b = this._stored(r.key);
      if (this._remove(r.key)) total -= b;
      if (total + bytes <= max) return true;
    }
    return total + bytes <= max;
  }

  _remove(key) {
    if (this._busy(key)) return false; // never delete a file in use
    try { fs.rmSync(path.join(this.dir, key), { recursive: true, force: true }); }
    catch (e) { this.log('Cache file is locked, will retry later:', e.message); return false; }
    this._run('DELETE FROM chunks WHERE key=?', key);
    this._run('DELETE FROM files WHERE key=?', key);
    return true;
  }

  cleanup() {
    for (const r of this._all('SELECT key FROM files WHERE expires_at<=?', this.now())) this._remove(r.key);
    this._makeRoom(0);
  }

  clear() { for (const r of this._all('SELECT key FROM files')) this._remove(r.key); }

  info(key) {
    const row = this._file(key);
    const bytes = row ? this._stored(key) : 0;
    let state = 'cloud';
    if (this.flight.has(key)) state = 'downloading';
    else if (this.readers.has(key)) state = 'in-use';
    else if (bytes) state = row.class === 'smart' ? 'smart' : 'temporary';
    return { state, cachedBytes: bytes, downloadMs: row ? row.fetch_ms : 0, lastAccess: row ? row.last_access : null, expiresAt: bytes ? row.expires_at : null };
  }

  stats() {
    const n = this._get("SELECT COUNT(*) n, COALESCE(SUM(class='smart'),0) s FROM files WHERE key IN (SELECT key FROM chunks)");
    return { bytes: this._total(), files: n.n, smart: n.s, inUse: this.readers.size, downloading: this.flight.size };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
    fs.rmSync(this.lockFile, { force: true });
  }
}

module.exports = { SmartCache };
