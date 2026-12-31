// One-off: seal the config key to the TPM (Linux, systemd-creds). What it does, step by step:
//  1) generates a fresh 32-byte key K and seals it into chave-tpm.cred via systemd-creds
//     (TPM2 bound to this hardware, --uid=<user> --with-key=auto);
//  2) rewraps every *Enc field of config.json: decrypts with the old chave-local.bin,
//     re-encrypts with K (same l1: format, AES-256-GCM), writes the file atomically at 0600;
//  3) does NOT delete chave-local.bin — the live check decides that later.
// Reversible: with chave-local.bin intact, just restore the config.json from before this run.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const dataDir = path.join(os.homedir(), '.config/tele2drive/dados');
const configFile = path.join(dataDir, 'config.json');
const credFile = path.join(dataDir, 'chave-tpm.cred');
const SECRET_KEYS = ['apiHash', 'session', 'chaveCifra'];
const soEscrita = process.argv.includes('--write');

const l1dec = (enc, k) => { const b = Buffer.from(enc.slice(3), 'base64'); const d = crypto.createDecipheriv('aes-256-gcm', k, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); };
const l1enc = (v, k) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv); const d = Buffer.concat([c.update(v, 'utf8'), c.final()]); return 'l1:' + Buffer.concat([iv, c.getAuthTag(), d]).toString('base64'); };
const fp = (x) => crypto.createHash('sha256').update(x).digest('hex').slice(0, 8);

const velha = fs.readFileSync(path.join(dataDir, 'chave-local.bin'));
if (velha.length !== 32) throw new Error('chave-local.bin is not 32 bytes');
const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
const K = crypto.randomBytes(32);
const novo = { ...raw };
let tocados = 0;
for (const k of SECRET_KEYS) {
  const enc = raw[k + 'Enc'];
  if (!enc) continue;
  if (!enc.startsWith('l1:')) { console.log('SKIP', k, ': not in l1: format (safeStorage?) — leaving it intact'); continue; }
  novo[k + 'Enc'] = l1enc(l1dec(enc, velha), K);
  tocados++;
}
console.log('fields rewrapped:', tocados, '| old key fp', fp(velha), '| new key fp', fp(K));
if (!soEscrita) { console.log('(dry run; pass --write to apply)'); process.exit(0); }

const tmpF = path.join(os.tmpdir(), 'selar-K.bin');
fs.writeFileSync(tmpF, K, { mode: 0o600 });
execFileSync('systemd-creds', ['encrypt', '--uid=' + os.userInfo().username, '--name=tele2drive-chave', '--with-key=auto', '--tpm2-device=/dev/tpmrm0', tmpF, credFile + '.novo'], { stdio: 'inherit' });
fs.unlinkSync(tmpF);
if (fs.existsSync(credFile)) fs.copyFileSync(credFile, credFile + '.anterior');
fs.renameSync(credFile + '.novo', credFile);
const volta = execFileSync('systemd-creds', ['decrypt', '--uid=' + os.userInfo().username, '--name=tele2drive-chave', '--with-key=auto', '--tpm2-device=/dev/tpmrm0', credFile]);
console.log('TPM seal ok, unseal == K:', volta.length === 32 && volta.equals(K));
fs.copyFileSync(configFile, configFile + '.antes-tpm');
const txt = JSON.stringify(novo, null, 2);
const tmpC = configFile + '.tmp';
fs.writeFileSync(tmpC, txt, { mode: 0o600 });
fs.renameSync(tmpC, configFile);
try { fs.writeFileSync(configFile + '.bak', txt, { mode: 0o600 }); } catch {}
console.log('config.json rewritten (backup: config.json.antes-tpm)');
