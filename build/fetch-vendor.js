'use strict';
// Downloads vendor binaries (rclone, WinFsp) and verifies SHA-256 checksums.
const crypto = require('crypto');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const VENDOR_DIR = path.join(__dirname, '..', 'vendor');
const RCLONE_BASE = 'https://downloads.rclone.org';
const WINFSP_API = 'https://api.github.com/repos/winfsp/winfsp/releases/latest';

const RCLONE_OS = { linux: 'linux', darwin: 'osx', win32: 'windows' };
const RCLONE_ARCH = { x64: 'amd64', arm64: 'arm64' };

function request(targetUrl, onResponse) {
  return new Promise((resolve, reject) => {
    const opts = { headers: { 'User-Agent': 'tele2drive-fetch-vendor' } };
    https.get(targetUrl, opts, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return request(res.headers.location, onResponse).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode} for ${targetUrl}`));
      }
      onResponse(res, resolve, reject);
    }).on('error', reject);
  });
}

function fetchText(targetUrl) {
  return request(targetUrl, (res, resolve, reject) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}

function downloadFile(targetUrl, dest) {
  return request(targetUrl, (res, resolve, reject) => {
    const file = fs.createWriteStream(dest);
    res.pipe(file);
    file.on('finish', () => file.close(resolve));
    file.on('error', reject);
  });
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    stream.on('error', reject);
  });
}

async function verifySha256(filePath, expectedHex, label) {
  const expected = String(expectedHex || '').replace(/^sha256:/i, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error(`Invalid SHA-256 digest for ${label}: ${expectedHex}`);
  }
  const actual = await sha256File(filePath);
  if (actual !== expected) {
    fs.rmSync(filePath, { force: true });
    throw new Error(`SHA-256 mismatch for ${label}: expected ${expected}, got ${actual}`);
  }
  console.log(`SHA-256 verified (${label}): ${actual}`);
}

function extractZip(zipPath, destDir) {
  if (process.platform === 'win32') {
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(tar, ['-xf', zipPath, '-C', destDir]);
    return;
  }
  execFileSync('unzip', ['-q', zipPath, '-d', destDir]);
}

async function fetchRclone(platform = process.platform, arch = process.arch) {
  const osName = RCLONE_OS[platform];
  const archName = RCLONE_ARCH[arch];
  if (!osName || !archName) {
    throw new Error(`Unsupported platform/arch for rclone: ${platform}/${arch}`);
  }

  fs.mkdirSync(VENDOR_DIR, { recursive: true });
  const versionRaw = (await fetchText(`${RCLONE_BASE}/version.txt`)).trim();
  const match = versionRaw.match(/v\d+\.\d+\.\d+/);
  if (!match) throw new Error(`Unexpected version.txt response: ${versionRaw}`);
  const version = match[0];

  const zipName = `rclone-${version}-${osName}-${archName}.zip`;
  const tmpZip = path.join(VENDOR_DIR, zipName);
  const binName = platform === 'win32' ? 'rclone.exe' : 'rclone';
  const outBin = path.join(VENDOR_DIR, binName);

  console.log(`Fetching ${RCLONE_BASE}/${version}/SHA256SUMS...`);
  const sums = await fetchText(`${RCLONE_BASE}/${version}/SHA256SUMS`);
  const line = sums.split(/\r?\n/).find((l) => l.trim().endsWith(zipName));
  if (!line) throw new Error(`Checksum entry for ${zipName} not found in SHA256SUMS.`);
  const expected = line.trim().split(/\s+/)[0];

  console.log(`Downloading ${RCLONE_BASE}/${version}/${zipName}...`);
  await downloadFile(`${RCLONE_BASE}/${version}/${zipName}`, tmpZip);
  await verifySha256(tmpZip, expected, zipName);

  const tmpExtract = fs.mkdtempSync(path.join(VENDOR_DIR, '.rclone-tmp-'));
  try {
    extractZip(tmpZip, tmpExtract);
    const dir = fs.readdirSync(tmpExtract).find((e) => e.startsWith('rclone-'));
    if (!dir) throw new Error('Extracted rclone directory not found.');
    fs.copyFileSync(path.join(tmpExtract, dir, binName), outBin);
    if (platform !== 'win32') fs.chmodSync(outBin, 0o755);
    console.log(`Saved ${outBin}`);
  } finally {
    fs.rmSync(tmpZip, { force: true });
    fs.rmSync(tmpExtract, { recursive: true, force: true });
  }
}

async function fetchWinFsp() {
  fs.mkdirSync(VENDOR_DIR, { recursive: true });
  const release = JSON.parse(await fetchText(WINFSP_API));
  const asset = (release.assets || []).find((a) => a.name.endsWith('.msi'));
  if (!asset) throw new Error('WinFsp .msi asset not found in latest release.');

  const outMsi = path.join(VENDOR_DIR, 'winfsp.msi');
  console.log(`Downloading ${asset.browser_download_url}...`);
  await downloadFile(asset.browser_download_url, outMsi);
  if (!asset.digest) throw new Error(`Missing SHA-256 digest on release asset ${asset.name}`);
  await verifySha256(outMsi, asset.digest, asset.name);
  console.log(`Saved ${outMsi}`);
}

function parseCli(argv) {
  const opts = { target: 'rclone', platform: process.platform, arch: process.arch };
  for (const arg of argv) {
    if (arg === 'rclone' || arg === 'winfsp' || arg === 'all') opts.target = arg;
    else if (arg.startsWith('--platform=')) opts.platform = arg.slice('--platform='.length);
    else if (arg.startsWith('--arch=')) opts.arch = arg.slice('--arch='.length);
  }
  return opts;
}

if (require.main === module) {
  const opts = parseCli(process.argv.slice(2));
  (async () => {
    if (opts.target === 'rclone' || opts.target === 'all') {
      await fetchRclone(opts.platform, opts.arch);
    }
    if (opts.target === 'winfsp' || (opts.target === 'all' && opts.platform === 'win32')) {
      await fetchWinFsp();
    }
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { fetchRclone, fetchWinFsp };
