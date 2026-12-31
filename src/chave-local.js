'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Local folder key (32 bytes), used to encrypt the config secrets (`*Enc` fields) when
 * Electron safeStorage is unavailable (Linux service, portable mode).
 *
 * Single-source-of-trust rule: when a systemd `CREDENTIALS_DIRECTORY` is set, the key is
 * expected to come from the TPM credential, and the local file was seeded from it. If the
 * credential is present but unreadable, generating a fresh key silently would turn every
 * existing `*Enc` value into garbage — better to throw and let systemd restart the unit.
 */
function chaveLocal(dataDir) {
  const p = path.join(dataDir, 'chave-local.bin');
  try {
    const k = fs.readFileSync(p);
    if (k.length === 32) { protegerArquivo(p); return k; }
  } catch {}
  if (process.env.CREDENTIALS_DIRECTORY) {
    throw new Error('chaveLocal: systemd TPM credential present but unreadable — refusing to generate a new local key');
  }
  const k = crypto.randomBytes(32);
  // This file IS the key that opens the saved session and the encryption secrets in config.json.
  // Default permissions would be 0644: on a shared machine, or in portable mode on a shared
  // drive, any other local user could read it. Create it 0600, and repair an older 0644 file.
  fs.writeFileSync(p, k, { mode: 0o600 });
  protegerArquivo(p);
  return k;
}

/** Make a file owner-only (0600). No-op on Windows, where permissions live in NTFS ACLs. */
function protegerArquivo(p) {
  if (process.platform === 'win32') return;
  try { if ((fs.statSync(p).mode & 0o777) !== 0o600) fs.chmodSync(p, 0o600); } catch {}
}

module.exports = { chaveLocal, protegerArquivo };
