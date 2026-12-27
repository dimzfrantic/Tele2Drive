'use strict';
// Downloads the official Linux rclone binary into vendor/rclone and verifies its SHA-256 checksum.
// Supports x64 (amd64) and arm64. Run: node build/fetch-rclone-linux.js
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ARCH_MAP = { x64: 'amd64', arm64: 'arm64' };
const arch = ARCH_MAP[process.env.RCLONE_ARCH || process.arch];
if (!arch) {
  console.error(`Unsupported architecture: ${process.arch}`);
  process.exit(1);
}

const VENDOR_DIR = path.join(__dirname, '..', 'vendor');
const DEST = path.join(VENDOR_DIR, 'rclone');
const REQUESTED_VERSION = process.env.RCLONE_VERSION || '';

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.text();
}

async function resolveVersion() {
  if (REQUESTED_VERSION) return REQUESTED_VERSION.startsWith('v') ? REQUESTED_VERSION : `v${REQUESTED_VERSION}`;
  const txt = (await fetchText('https://downloads.rclone.org/version.txt')).trim();
  const m = txt.match(/v?\d+\.\d+\.\d+/);
  if (!m) throw new Error(`Unexpected version.txt content: ${txt}`);
  return m[0].startsWith('v') ? m[0] : `v${m[0]}`;
}

async function downloadTo(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest, buf);
  return buf;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

(async () => {
  fs.mkdirSync(VENDOR_DIR, { recursive: true });
  const version = await resolveVersion();
  const BASE_URL = `https://downloads.rclone.org/${version}`;
  const ZIP_NAME = `rclone-${version}-linux-${arch}.zip`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tele2drive-rclone-'));
  try {
    const zipPath = path.join(tmp, ZIP_NAME);
    console.log(`Downloading ${BASE_URL}/${ZIP_NAME} ...`);
    const zipBuf = await downloadTo(`${BASE_URL}/${ZIP_NAME}`, zipPath);

    console.log('Verifying SHA-256 checksum ...');
    const sumsBuf = await downloadTo(`${BASE_URL}/SHA256SUMS`, path.join(tmp, 'SHA256SUMS'));
    const sumsText = sumsBuf.toString('utf8');
    const expectedLine = sumsText
      .split(/\r?\n/)
      .find((line) => line.trim().endsWith(` ${ZIP_NAME}`) || line.trim().endsWith(`*${ZIP_NAME}`));
    if (!expectedLine) throw new Error(`Could not find checksum for ${ZIP_NAME} in SHA256SUMS`);
    const expected = expectedLine.trim().split(/\s+/)[0].toLowerCase();
    const actual = sha256(zipBuf);
    if (actual !== expected) {
      throw new Error(`SHA-256 mismatch for ${ZIP_NAME}: expected ${expected}, got ${actual}`);
    }

    const extractDir = path.join(tmp, 'extract');
    fs.mkdirSync(extractDir);
    execFileSync('unzip', ['-q', zipPath, '-d', extractDir], { stdio: 'inherit' });
    const inner = fs.readdirSync(extractDir).find((d) => d.startsWith('rclone-') && fs.statSync(path.join(extractDir, d)).isDirectory());
    if (!inner) throw new Error('Unexpected zip layout: rclone-* directory not found');
    const srcBin = path.join(extractDir, inner, 'rclone');
    if (!fs.existsSync(srcBin)) throw new Error('rclone binary not found inside archive');
    fs.copyFileSync(srcBin, DEST);
    fs.chmodSync(DEST, 0o755);
    const out = execFileSync(DEST, ['version'], { encoding: 'utf8' }).split('\n')[0];
    console.log(`OK: installed ${DEST} (${out})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
