'use strict';
// Downloads the official Linux rclone binary into vendor/rclone.
//   node build/fetch-rclone-linux.js [--arch x64|arm64]
// The version and its SHA-256 are pinned in build/rclone-linux.js, so every build ships the same
// binary. The hash is also compared with the official SHA256SUMS file. An existing vendor/rclone
// is only replaced after every check passed.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { VERSION, SHA256, ARCH, elfArch } = require('./rclone-linux');

const BASE_URL = 'https://downloads.rclone.org';
const vendorDir = path.join(__dirname, '..', 'vendor');
const outBin = path.join(vendorDir, 'rclone');

async function get(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5 * 60 * 1000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (attempt === 3) throw new Error(`Could not download ${url}: ${e.message}`);
      console.log(`Attempt ${attempt} failed (${e.message}). Trying again...`);
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
}

/** The hash the official manifest lists for a file. */
function manifestHash(sums, fileName) {
  for (const line of sums.split(/\r?\n/)) {
    const [hash, name] = line.trim().split(/\s+/);
    if (name === fileName && /^[a-f0-9]{64}$/i.test(hash)) return hash.toLowerCase();
  }
  throw new Error(`${fileName} is not listed in SHA256SUMS.`);
}

function checkHash(data, fileName, pinned, manifest) {
  if (manifest !== pinned) throw new Error(`SHA256SUMS lists ${manifest} for ${fileName}, but this project pins ${pinned}.`);
  const actual = crypto.createHash('sha256').update(data).digest('hex');
  if (actual !== pinned) throw new Error(`SHA-256 mismatch for ${fileName}: expected ${pinned}, got ${actual}`);
  return actual;
}

async function main() {
  const i = process.argv.indexOf('--arch');
  const wanted = i > 0 ? process.argv[i + 1] : process.arch;
  const arch = ARCH[wanted];
  if (!arch) throw new Error(`Unsupported architecture: ${wanted}. Use x64 or arm64.`);

  const folder = `rclone-${VERSION}-linux-${arch}`;
  const zipName = `${folder}.zip`;
  console.log(`Downloading ${BASE_URL}/${VERSION}/${zipName}`);
  const [sums, zip] = await Promise.all([get(`${BASE_URL}/${VERSION}/SHA256SUMS`), get(`${BASE_URL}/${VERSION}/${zipName}`)]);
  console.log(`SHA-256 verified: ${checkHash(zip, zipName, SHA256[arch], manifestHash(sums.toString('utf8'), zipName))}`);

  fs.mkdirSync(vendorDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(vendorDir, '.rclone-tmp-'));
  try {
    const tmpZip = path.join(tmp, zipName);
    const tmpBin = path.join(tmp, 'rclone');
    fs.writeFileSync(tmpZip, zip);
    try {
      execFileSync('unzip', ['-q', '-j', tmpZip, `${folder}/rclone`, '-d', tmp]);
    } catch (e) {
      throw e.code === 'ENOENT' ? new Error('The "unzip" program is missing. Install it (e.g. sudo apt install unzip).') : e;
    }
    if (elfArch(tmpBin) !== arch) throw new Error(`The downloaded file is not a Linux ${arch} executable.`);
    fs.chmodSync(tmpBin, 0o755);
    if (process.platform === 'linux' && ARCH[process.arch] === arch) {
      const [first] = execFileSync(tmpBin, ['version', '--config', '/dev/null'], { encoding: 'utf8' }).split('\n');
      if (first.trim() !== `rclone ${VERSION}`) throw new Error(`Unexpected version: ${first}`);
      console.log(`Runs: ${first.trim()}`);
    }
    fs.renameSync(tmpBin, outBin);
    console.log(`Saved ${outBin} (${arch}, mode 755)`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { manifestHash, checkHash };

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
