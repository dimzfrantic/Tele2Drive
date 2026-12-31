'use strict';
// What the Linux build knows about the rclone binary: the pinned version and how to check a file.
const fs = require('fs');

// To update: change VERSION and copy the two hashes from
// https://downloads.rclone.org/<version>/SHA256SUMS (the *-linux-*.zip lines).
const VERSION = 'v1.76.1';
const SHA256 = {
  amd64: '76e009a1d5d9325eeec3f9e0f6140c48f7b06a8cc66cec4d8ce8f1024ffa6c31',
  arm64: '3eef4b7ed3f71f9d8c37ab63939caafb35f61441819bb91c53b4ce5c1181c698',
};
const ARCH = { x64: 'amd64', arm64: 'arm64' }; // Node/Electron name -> rclone name
const ELF_MACHINE = { 0x3e: 'amd64', 0xb7: 'arm64' };

/** 'amd64' | 'arm64' for a 64-bit Linux executable of that kind; null for anything else. */
function elfArch(file) {
  const head = Buffer.alloc(20);
  const fd = fs.openSync(file, 'r');
  try { if (fs.readSync(fd, head, 0, 20, 0) < 20) return null; } finally { fs.closeSync(fd); }
  if (head.toString('latin1', 0, 4) !== '\x7fELF' || head[4] !== 2) return null;
  return ELF_MACHINE[head.readUInt16LE(18)] || null;
}

module.exports = { VERSION, SHA256, ARCH, elfArch };
