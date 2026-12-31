'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Local folder key (32 bytes), used to encrypt the config secrets (`*Enc` fields) when
 * Electron safeStorage is unavailable (Linux service, portable mode).
 *
 * Lookup order:
 *   1. `TELEDRIVE_CHAVE_FILE`: a live key file unsealed at service start by ExecStartPre
 *      from a sealed TPM object (tpm2-tools, fixedTPM without PCR policy) — for machines
 *      where systemd-creds encryption is unsupported (e.g. AMD fTPM without AES-CFB);
 *   2. the credential injected by systemd (`CREDENTIALS_DIRECTORY/tele2drive-chave`): the key
 *      is sealed to the TPM and re-injected at every boot by the service unit
 *      (LoadCredentialEncrypted);
 *   3. `chave-local.bin` in the data dir, if it still exists on disk (running outside the
 *      service, or before the TPM seal was applied);
 *   4. generate a fresh key.
 *
 * Single-source-of-trust rule: when a systemd `CREDENTIALS_DIRECTORY` (or a
 * `TELEDRIVE_CHAVE_FILE`) is set, the key is expected to come from that source, and the local
 * file was seeded from it. If the declared source is present but unreadable, generating a
 * fresh key silently would turn every existing `*Enc` value into garbage — better to throw and
 * let systemd restart the unit.
 */
function chaveLocal(dataDir) {
  const arq = process.env.TELEDRIVE_CHAVE_FILE;
  if (arq) { try { const k = fs.readFileSync(arq); if (k.length === 32) return k; } catch {} }
  const cred = process.env.CREDENTIALS_DIRECTORY && path.join(process.env.CREDENTIALS_DIRECTORY, 'tele2drive-chave');
  if (cred) { try { const k = fs.readFileSync(cred); if (k.length === 32) return k; } catch {} }
  const p = path.join(dataDir, 'chave-local.bin');
  try { const k = fs.readFileSync(p); if (k.length === 32) return k; } catch {}
  if (process.env.CREDENTIALS_DIRECTORY) {
    throw new Error('chaveLocal: systemd TPM credential present but unreadable — refusing to generate a new local key');
  }
  if (process.env.TELEDRIVE_CHAVE_FILE) {
    throw new Error('chaveLocal: TELEDRIVE_CHAVE_FILE present but unreadable — refusing to generate a new local key');
  }
  const k = crypto.randomBytes(32);
  fs.writeFileSync(p, k, { mode: 0o600 }); // outside Windows the local key IS the vault: owner-readable only
  return k;
}

module.exports = { chaveLocal };
