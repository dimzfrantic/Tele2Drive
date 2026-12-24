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
  let calls = 0;
  const gate = new FloodWaitGate({
    now: () => now,
    sleep: async (ms) => { waits.push(ms); now += ms; },
    minIntervalMs: 100,
    throttleQuietMs: 5000,
    log: (line) => logs.push(line),
  });
  const result = await gate.run('messages.SendMedia', async () => {
    calls++;
    if (calls === 1) throw Object.assign(new Error('A wait of 3 seconds is required'), { seconds: 3 });
    return 'sent';
  });
  assert.equal(result, 'sent');
  assert.equal(calls, 2);
  assert.equal(waits[0], 4000);
  assert.equal(logs.length, 1);
  assert.equal(gate.throttling, true);
  const starts = [];
  await gate.run('first', async () => { starts.push(now); });
  await gate.run('second', async () => { starts.push(now); });
  assert.ok(starts[1] - starts[0] >= 100);
  now = 20000;
  const beforeExpired = now;
  await gate.run('after-quiet-period', async () => {});
  assert.equal(now, beforeExpired);
  assert.equal(gate.throttling, false);

  let now2 = 0;
  const waits2 = [];
  let firstPart = true;
  const gate2 = new FloodWaitGate({
    now: () => now2,
    sleep: async (ms) => { waits2.push(ms); now2 += ms; },
    minIntervalMs: 1000,
    throttleQuietMs: 60000,
  });
  await gate2.run('upload.SaveFilePart', async () => {
    if (firstPart) { firstPart = false; throw { seconds: 1 }; }
  }, { throttle: false });
  assert.deepEqual(waits2, [2000]);
  const beforePart = now2;
  await gate2.run('upload.SaveFilePart', async () => {}, { throttle: false });
  assert.equal(now2, beforePart, 'upload parts are not artificially spaced');
  await gate2.run('messages.SendMedia', async () => {}, { throttle: true });
  const beforePaced = now2;
  await gate2.run('messages.SendMedia', async () => {}, { throttle: true });
  assert.equal(now2 - beforePaced, 1000);

  let now3 = 0;
  let cancelled = false;
  let slices = 0;
  const gate3 = new FloodWaitGate({
    now: () => now3,
    sleep: async (ms) => { slices++; now3 += ms; cancelled = true; },
    minIntervalMs: 0,
  });
  let cancelError = null;
  try {
    await gate3.run('upload.SaveFilePart', async () => { throw { seconds: 100 }; }, {
      isCancelled: () => cancelled,
      throttle: false,
    });
  } catch (error) { cancelError = error; }
  assert.ok(cancelError && cancelError.cancelled);
  assert.equal(cancelError.name, 'AbortError');
  assert.equal(slices, 1);
  const aborted = new AbortController();
  aborted.abort();
  let signalError = null;
  try {
    await gate3.run('upload.SaveFilePart', async () => { throw new Error('must not run'); }, { signal: aborted.signal });
  } catch (error) { signalError = error; }
  assert.ok(signalError && signalError.cancelled);

  let now4 = 0;
  const logs4 = [];
  const gate4 = new FloodWaitGate({
    now: () => now4,
    sleep: async (ms) => { now4 += ms; },
    maxAttempts: 2,
    maxTotalWaitMs: 60 * 60 * 1000,
    throttleQuietMs: 0,
    log: (line) => logs4.push(line),
  });
  let calls4 = 0;
  let limitError = null;
  try {
    await gate4.run('messages.SendMedia', async () => { calls4++; throw { seconds: 1 }; });
  } catch (error) { limitError = error; }
  assert.ok(limitError && limitError.code === 'FLOOD_WAIT_LIMIT');
  assert.equal(calls4, 2, 'maxAttempts counts total operation calls');
  assert.equal(logs4.length, 1);
  assert.match(limitError.message, /gave up after 2 attempts/);

  let now5 = 0;
  const gate5 = new FloodWaitGate({
    now: () => now5,
    sleep: async (ms) => { now5 += ms; },
    maxAttempts: 10,
    maxTotalWaitMs: 5000,
    throttleQuietMs: 0,
  });
  let calls5 = 0;
  let budgetError = null;
  try {
    await gate5.run('upload.GetFile', async () => { calls5++; throw { seconds: 3 }; });
  } catch (error) { budgetError = error; }
  assert.ok(budgetError && budgetError.code === 'FLOOD_WAIT_LIMIT');
  assert.equal(calls5, 2, 'the second wait would exceed the total budget');

  const ordinary = new Error('MESSAGE_NOT_FOUND');
  let caught = null;
  try { await gate.run('plain', async () => { throw ordinary; }); } catch (error) { caught = error; }
  assert.equal(caught, ordinary);
  console.log('PASS: FloodWait gate limits, throttle expiry, upload pacing and cancellation');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
