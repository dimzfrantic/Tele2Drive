'use strict';

const assert = require('node:assert/strict');
const { FloodWaitGate, floodWaitSeconds } = require('../src/flood-wait');

async function main() {
  assert.equal(floodWaitSeconds({ seconds: 42 }), 42);
  assert.equal(floodWaitSeconds(new Error('FLOOD_WAIT_2616')), 2616);
  assert.equal(floodWaitSeconds(new Error('FLOOD_PREMIUM_WAIT_90')), 90);
  assert.equal(floodWaitSeconds(new Error('A wait of 2616 seconds is required')), 2616);
  assert.equal(floodWaitSeconds(new Error('MESSAGE_NOT_FOUND')), 0);
  let now = 1000;
  const waits = [];
  const logs = [];
  let attempts = 0;
  const gate = new FloodWaitGate({
    now: () => now,
    sleep: async (ms) => { waits.push(ms); now += ms; },
    minIntervalMs: 100,
    log: (line) => logs.push(line),
  });
  const result = await gate.run('messages.SendMedia', async () => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('A wait of 3 seconds is required'), { seconds: 3 });
    return 'sent';
  });
  assert.equal(result, 'sent');
  assert.equal(attempts, 2);
  assert.equal(waits[0], 4000, 'waits full FloodWait plus one-second safety margin');
  assert.ok(now >= 5000);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /waiting 4s before retry/);
  console.log('PASS: FloodWait parser and full-duration retry gate');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
