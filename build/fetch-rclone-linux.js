'use strict';
// Downloads the official Linux rclone binary into vendor/rclone and verifies its SHA-256 checksum.
const crypto = require('crypto');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const archMap = { x64: 'amd64', arm64: 'arm64' };
const arch = archMap[process.arch];
if (!arch) {
  console.error(`Unsupported architecture: ${process.arch}`);
  process.exit(1);
}

const baseUrl = 'https://downloads.rclone.org';
const vendorDir = path.join(__dirname, '..', 'vendor');
const outBin = path.join(vendorDir, 'rclone');

function fetchText(targetUrl) {
  return new Promise((resolve, reject) => {
    https.get(targetUrl, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchText(res.headers.location).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode} for ${targetUrl}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    }).on('error', reject);
  });
}

function download(targetUrl, dest) {
  return new Promise((resolve, reject) => {
    https.get(targetUrl, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return download(res.headers.location, dest).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode} for ${targetUrl}`));
      }
      const file = fs.createWriteStream(dest);
      res.pipe(file);
      file.on('finish', () => file.close(resolve));
      file.on('error', reject);
    }).on('error', reject);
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

(async () => {
  if (process.argv.includes('--if-missing') && fs.existsSync(outBin)) {
    console.log(`Already there: ${outBin}`);
    return;
  }
  fs.mkdirSync(vendorDir, { recursive: true });
  const versionRaw = (await fetchText(`${baseUrl}/version.txt`)).trim();
  const match = versionRaw.match(/v\d+\.\d+\.\d+/);
  if (!match) throw new Error(`Unexpected version.txt response: ${versionRaw}`);
  const version = match[0];

  const zipName = `rclone-${version}-linux-${arch}.zip`;
  const tmpZip = path.join(vendorDir, zipName);

  console.log(`Fetching ${baseUrl}/${version}/SHA256SUMS...`);
  const sums = await fetchText(`${baseUrl}/${version}/SHA256SUMS`);
  const line = sums.split(/\r?\n/).find((l) => l.trim().endsWith(zipName));
  if (!line) throw new Error(`Checksum entry for ${zipName} not found in SHA256SUMS.`);
  const expected = line.trim().split(/\s+/)[0].toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error(`Invalid SHA-256 entry: ${line}`);

  console.log(`Downloading ${baseUrl}/${version}/${zipName}...`);
  await download(`${baseUrl}/${version}/${zipName}`, tmpZip);

  const actual = await sha256File(tmpZip);
  if (actual !== expected) {
    fs.rmSync(tmpZip, { force: true });
    throw new Error(`SHA-256 mismatch for ${zipName}: expected ${expected}, got ${actual}`);
  }
  console.log(`SHA-256 verified: ${actual}`);

  const tmpExtract = fs.mkdtempSync(path.join(vendorDir, '.rclone-tmp-'));
  try {
    execFileSync('unzip', ['-q', tmpZip, '-d', tmpExtract]);
    const entries = fs.readdirSync(tmpExtract);
    const dir = entries.find((e) => e.startsWith('rclone-'));
    if (!dir) throw new Error('Extracted rclone directory not found.');
    const srcBin = path.join(tmpExtract, dir, 'rclone');
    fs.copyFileSync(srcBin, outBin);
    fs.chmodSync(outBin, 0o755);
    console.log(`Saved ${outBin}`);
  } finally {
    fs.rmSync(tmpZip, { force: true });
    fs.rmSync(tmpExtract, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
