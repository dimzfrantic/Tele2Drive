'use strict';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_MAX_TOTAL_WAIT_MS = 3 * 60 * 60 * 1000;
const CANCEL_SLICE_MS = 1000;

function floodWaitSeconds(error) {
  const direct = Number(error && error.seconds);
  if (Number.isFinite(direct) && direct > 0) return Math.ceil(direct);
  const messages = [error && error.errorMessage, error && error.message, error == null ? '' : String(error)].filter(Boolean);
  const patterns = [
    /\bFLOOD(?:_PREMIUM|_TEST_PHONE)?_WAIT_(\d+)\b/i,
    /\b(?:A\s+)?wait\s+of\s+(\d+)\s+seconds?\s+is\s+required\b/i,
  ];
  for (const message of messages) {
    for (const pattern of patterns) {
      const match = String(message).match(pattern);
      if (match) return Number(match[1]);
    }
  }
  return 0;
}

class FloodWaitGate {
  constructor({
    log = () => {},
    now = Date.now,
    sleep = defaultSleep,
    minIntervalMs = 1000,
    throttleQuietMs = 60 * 1000,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    maxTotalWaitMs = DEFAULT_MAX_TOTAL_WAIT_MS,
  } = {}) {
    this.log = log;
    this.now = now;
    this.sleep = sleep;
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.throttleQuietMs = Math.max(0, Number(throttleQuietMs) || 0);
    this.maxAttempts = Math.max(1, Math.floor(Number(maxAttempts) || DEFAULT_MAX_ATTEMPTS));
    this.maxTotalWaitMs = Math.max(1000, Number(maxTotalWaitMs) || DEFAULT_MAX_TOTAL_WAIT_MS);
    this.blockedUntil = 0;
    this.nextSlotAt = 0;
    this.throttleUntil = 0;
    this.slotTail = Promise.resolve();
  }

  get throttling() {
    return this.throttleUntil > this.now();
  }

  _isCancelled(token) {
    if (!token) return false;
    if (typeof token === 'function') return Boolean(token());
    return Boolean(token.aborted);
  }

  _cancelledError(token) {
    const error = new Error('Upload cancelled');
    error.name = 'AbortError';
    error.cancelled = true;
    const reason = token && typeof token !== 'function' ? token.reason : null;
    if (reason && reason !== true) error.cause = reason;
    return error;
  }

  _throwIfCancelled(token) {
    if (this._isCancelled(token)) throw this._cancelledError(token);
  }

  async _sleep(ms, token) {
    const total = Math.max(0, Math.round(ms));
    if (!total) return;
    if (!token) {
      await this.sleep(total);
      return;
    }
    let waited = 0;
    while (waited < total) {
      this._throwIfCancelled(token);
      const slice = Math.min(CANCEL_SLICE_MS, total - waited);
      await this.sleep(slice);
      waited += slice;
    }
    this._throwIfCancelled(token);
  }

  async _waitForSlot(token, pace) {
    for (;;) {
      this._throwIfCancelled(token);
      const now = this.now();
      let target = this.blockedUntil;
      if (pace && now < this.throttleUntil) target = Math.max(target, this.nextSlotAt);
      if (target > now) await this._sleep(target - now, token);

      let release;
      const previous = this.slotTail;
      this.slotTail = new Promise((resolve) => { release = resolve; });
      await previous.catch(() => {});
      try {
        this._throwIfCancelled(token);
        const at = this.now();
        if (at < this.blockedUntil) continue;
        if (pace && at < this.throttleUntil) {
          if (at < this.nextSlotAt) continue;
          this.nextSlotAt = at + this.minIntervalMs;
        }
        return;
      } finally {
        release();
      }
    }
  }

  _limitError(name, cause, attempts, waitedMs) {
    const seconds = floodWaitSeconds(cause);
    const waited = waitedMs >= 60000 ? Math.round(waitedMs / 60000) + ' min' : Math.round(waitedMs / 1000) + 's';
    const noun = attempts === 1 ? 'attempt' : 'attempts';
    const message = 'Telegram FloodWait on ' + name + ': gave up after ' + attempts + ' ' + noun +
      ' (waited ' + waited + (seconds ? '; server still asks for ' + seconds + 's' : '') + '). Try again later.';
    const error = new Error(message);
    error.code = 'FLOOD_WAIT_LIMIT';
    error.floodWaitLimit = true;
    error.seconds = seconds;
    error.cause = cause;
    return error;
  }

  /**
   * @param {string} label
   * @param {() => Promise<any>} operation
   * @param {{signal?: AbortSignal, isCancelled?: () => boolean, throttle?: boolean, maxAttempts?: number, maxWaitMs?: number}} [options]
   */
  async run(label, operation, options = {}) {
    if (typeof operation !== 'function') throw new TypeError('FloodWaitGate.run expects an operation');
    const name = String(label || 'Telegram request');
    const token = options.signal || options.isCancelled || null;
    const pace = options.throttle !== false;
    const maxAttempts = Math.max(1, Math.floor(Number(options.maxAttempts) || this.maxAttempts));
    const maxWaitMs = Math.max(1000, Number(options.maxWaitMs) || this.maxTotalWaitMs);
    let attempts = 0;
    let waitedMs = 0;

    for (;;) {
      this._throwIfCancelled(token);
      const before = this.now();
      await this._waitForSlot(token, pace);
      waitedMs += Math.max(0, this.now() - before);
      this._throwIfCancelled(token);
      attempts++;

      try {
        return await operation();
      } catch (error) {
        if (error && (error.cancelled || error.name === 'AbortError')) throw error;
        const seconds = floodWaitSeconds(error);
        if (!seconds) throw error;

        const now = this.now();
        const previous = this.blockedUntil;
        this.blockedUntil = Math.max(previous, now + (seconds + 1) * 1000);
        this.throttleUntil = Math.max(this.throttleUntil, this.blockedUntil + this.throttleQuietMs);
        const projectedWaitMs = Math.max(0, this.blockedUntil - now);

        if (attempts >= maxAttempts || waitedMs + projectedWaitMs > maxWaitMs) {
          throw this._limitError(name, error, attempts, waitedMs);
        }
        if (this.blockedUntil > previous) {
          const remaining = Math.ceil((this.blockedUntil - this.now()) / 1000);
          this.log('Telegram FloodWait (' + name + '): waiting ' + remaining + 's before retry.');
        }
      }
    }
  }
}

module.exports = { FloodWaitGate, floodWaitSeconds };
