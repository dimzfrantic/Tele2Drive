'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const src = path.join(__dirname, 'tele2drive-auth.swift');
const dest = path.join(root, 'vendor', 'tele2drive-auth');

fs.mkdirSync(path.dirname(dest), { recursive: true });
// This machine's Node is x86_64 under Rosetta; the Command Line Tools only load as arm64.
const swiftc = process.platform === 'darwin' ? ['arch', ['-arm64', 'swiftc', '-O', '-o', dest, src, '-framework', 'LocalAuthentication']] : null;
if (!swiftc) throw new Error('The auth helper is built on macOS.');
execFileSync(swiftc[0], swiftc[1], { stdio: 'inherit' });
fs.chmodSync(dest, 0o755);
console.log('OK:', dest);
