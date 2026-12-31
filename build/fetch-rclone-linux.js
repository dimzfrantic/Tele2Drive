'use strict';
// Downloads the official Linux rclone binary into vendor/rclone and verifies its SHA-256 checksum.
const { fetchRclone } = require('./fetch-vendor');

fetchRclone('linux', process.arch).catch((err) => {
  console.error(err);
  process.exit(1);
});
