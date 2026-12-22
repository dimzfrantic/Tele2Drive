'use strict';
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

function helperPfad() {
  const packaged = process.resourcesPath && path.join(process.resourcesPath, 'vendor', 'tele2drive-auth');
  if (packaged && fs.existsSync(packaged)) return packaged;
  return path.join(__dirname, '..', 'vendor', 'tele2drive-auth');
}

function genehmigen(grund) {
  return new Promise((resolve, reject) => {
    const bin = helperPfad();
    if (process.platform !== 'darwin' || !fs.existsSync(bin)) {
      reject(new Error('Authentication is not available on this Mac.'));
      return;
    }
    execFile(bin, [String(grund || 'Tele2Drive')], { timeout: 120000 }, (err) => {
      if (!err) return resolve(true);
      if (err.code === 2) return reject(new Error('Authentication is not available on this Mac.'));
      reject(new Error('Authentication was cancelled or failed.'));
    });
  });
}

module.exports = { helperPfad, genehmigen };
