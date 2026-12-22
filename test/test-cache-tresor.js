'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tresor = require('../src/cache-tresor');

(async () => {
  const key = crypto.randomBytes(32);
  const other = crypto.randomBytes(32);
  assert.notStrictEqual(tresor.passwortAusSchluessel(key), tresor.passwortAusSchluessel(other));
  assert.strictEqual(tresor.passwortAusSchluessel(key), tresor.passwortAusSchluessel(key));
  assert.ok(tresor.groesseGB(10) >= 64);
  assert.ok(tresor.groesseGB(40) > tresor.groesseGB(10));

  const wurzel = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cache-'));
  try {
    const punkt = await tresor.oeffnen(wurzel, key, 1);
    assert.strictEqual(await tresor.istEingehaengt(punkt), true);
    const probe = path.join(punkt, 'probe.txt');
    fs.writeFileSync(probe, 'cache-probe');
    assert.strictEqual(fs.readFileSync(probe, 'utf8'), 'cache-probe');
    await tresor.schliessen(wurzel);
    assert.strictEqual(await tresor.istEingehaengt(punkt), false);
    assert.strictEqual(fs.existsSync(probe), false);
    const wieder = await tresor.oeffnen(wurzel, key, 1);
    assert.strictEqual(fs.readFileSync(path.join(wieder, 'probe.txt'), 'utf8'), 'cache-probe');
    await tresor.schliessen(wurzel);
    let falsch = false;
    try { await tresor.oeffnen(wurzel, other, 1); } catch { falsch = true; }
    assert.strictEqual(falsch, true);
    assert.strictEqual(await tresor.istEingehaengt(tresor.mountPunkt(wurzel)), false);
  } finally {
    await tresor.schliessen(wurzel).catch(() => {});
    fs.rmSync(wurzel, { recursive: true, force: true });
  }
  console.log('OK: encrypted cache image opens with the key and stays closed otherwise');
})().catch((e) => { console.error(e); process.exit(1); });
