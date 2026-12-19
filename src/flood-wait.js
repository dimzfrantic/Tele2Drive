'use strict';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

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
  constructor({ log = () => {}, now = Date.now, sleep = defaultSleep, minIntervalMs = 1000 } = {}) {
    this.log = log;
    this.now = now;
    this.sleep = sleep;
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.blockedUntil = 0;
    this.nextSlotAt = 0;
    this.throttle = false;
    this.slotTail = Promise.resolve();
  }

  async _waitForSlot() {
    for (;;) {
      const target = Math.max(this.blockedUntil, this.throttle ? this.nextSlotAt : 0);
      const delay = target - this.now();
      if (delay > 0) await this.sleep(delay);
      let release;
      const previous = this.slotTail;
      this.slotTail = new Promise((resolve) => { release = resolve; });
      await previous.catch(() => {});
      try {
        const now = this.now();
        if (now < this.blockedUntil) continue;
        if (this.throttle && now < this.nextSlotAt) continue;
        if (this.throttle) this.nextSlotAt = now + this.minIntervalMs;
        return;
      } finally {
        release();
      }
    }
  }

  async run(label, operation) {
    if (typeof operation !== 'function') throw new TypeError('FloodWaitGate.run expects an operation');
    const name = String(label || 'Telegram request');
    for (;;) {
      await this._waitForSlot();
      try {
        return await operation();
      } catch (error) {
        const seconds = floodWaitSeconds(error);
        if (!seconds) throw error;
        const deadline = this.now() + (seconds + 1) * 1000;
        const previous = this.blockedUntil;
        this.blockedUntil = Math.max(previous, deadline);
        this.throttle = true;
        if (this.blockedUntil > previous) {
          const remaining = Math.ceil((this.blockedUntil - this.now()) / 1000);
          this.log(`Telegram FloodWait (${name}): waiting ${remaining}s before retry.`);
        }
      }
    }
  }
}

module.exports = { FloodWaitGate, floodWaitSeconds };
