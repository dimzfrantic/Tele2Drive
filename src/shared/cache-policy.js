'use strict';
// Pure cache rules: no filesystem or platform code, so other clients can port them 1:1.
const HOUR = 3600000;
const DEFAULTS = Object.freeze({
  persistent: true,
  thresholdSec: 60,
  ttlHours: 48,
  maxGB: 50,
  smallFileMB: 2,
  idleGraceSec: 15,
  partialHours: 1,
  cleanupSec: 60,
});
const LIMITS = { thresholdSec: [1, 86400], ttlHours: [1, 8760], maxGB: [0.1, 10000], smallFileMB: [0, 1024], idleGraceSec: [0, 3600], partialHours: [0, 168], cleanupSec: [5, 3600] };

function normalize(cfg = {}) {
  const out = { persistent: cfg.persistent !== false };
  for (const [k, [min, max]] of Object.entries(LIMITS)) {
    const raw = cfg[k];
    const n = raw === undefined || raw === null || raw === '' ? NaN : Number(raw);
    out[k] = Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : DEFAULTS[k];
  }
  return out;
}

// Only a complete download counts; measured time decides, never file size.
const classify = (e, c) => (c.persistent && e.complete && e.fetchMs > c.thresholdSec * 1000 ? 'smart' : 'temporary');
const expiresAt = (now, c) => now + c.ttlHours * HOUR;
// How long a temporary entry survives after its last reader closes.
function lingerMs(e, c) {
  if (!e.complete) return c.partialHours * HOUR; // kept so an interrupted download can resume
  return e.size <= c.smallFileMB * 1048576 ? 0 : c.idleGraceSec * 1000;
}

module.exports = { DEFAULTS, normalize, classify, expiresAt, lingerMs };
