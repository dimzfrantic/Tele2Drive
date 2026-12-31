'use strict';
// electron-builder hook. vendor/rclone has the same name on Linux and macOS, so a leftover from
// another system or CPU would be packaged without any error and the drive would never mount.
const fs = require('fs');
const path = require('path');
const { Arch } = require('electron-builder');
const { ARCH, elfArch } = require('./rclone-linux');

module.exports = async ({ electronPlatformName, arch }) => {
  if (electronPlatformName !== 'linux') return;
  const file = path.join(__dirname, '..', 'vendor', 'rclone');
  const name = Arch[arch];
  if (!ARCH[name]) throw new Error(`No rclone binary for Linux ${name}.`);
  const found = fs.existsSync(file) ? elfArch(file) : 'missing';
  if (found !== ARCH[name]) {
    throw new Error(`vendor/rclone is ${found || 'not a 64-bit Linux executable'}, but this build needs ${ARCH[name]}. Run: node build/fetch-rclone-linux.js --arch ${name}`);
  }
  fs.chmodSync(file, 0o755);
};
