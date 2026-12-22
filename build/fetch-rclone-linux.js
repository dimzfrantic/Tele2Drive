'use strict';
// Downloads the official Linux rclone binary into vendor/rclone for bundling.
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

const vendorDir = path.join(__dirname, '..', 'vendor');
const outBin = path.join(vendorDir, 'rclone');
const tmpZip = path.join(vendorDir, `rclone-linux-${arch}.zip`);
const url = `https://downloads.rclone.org/rclone-current-linux-${arch}.zip`;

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

(async () => {
  fs.mkdirSync(vendorDir, { recursive: true });
  console.log(`Downloading ${url}...`);
  await download(url, tmpZip);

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
