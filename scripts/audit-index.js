#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

function norm(value) {
  return '/' + String(value || '/').replace(/\\/g, '/').split('/').filter(Boolean).filter((part) => part !== '.').reduce((parts, part) => {
    if (part === '..') parts.pop();
    else parts.push(part);
    return parts;
  }, []).join('/');
}
function keyOf(value) { return norm(value).toLowerCase(); }
function sourceOf(part, folderChannelId) {
  if (!part || !Number.isInteger(Number(part.msgId))) return 'invalid';
  if (!part.chat) return 'main';
  if (part.chat.type === 'channel' && String(part.chat.id) === String(folderChannelId)) return 'folder';
  return 'other';
}
function main() {
  const indexPath = path.resolve(process.argv[2] || path.join(process.cwd(), 'dados', 'indice.json'));
  if (!fs.existsSync(indexPath)) {
    console.error('Index file not found: ' + indexPath);
    console.error('Usage: node scripts/audit-index.js <path-to-indice.json>');
    process.exitCode = 2;
    return;
  }
  let index;
  try { index = JSON.parse(fs.readFileSync(indexPath, 'utf8')); }
  catch (error) {
    console.error('Could not parse index JSON: ' + error.message);
    process.exitCode = 2;
    return;
  }
  const nodes = Array.isArray(index.nodes) ? index.nodes.filter((node) => node && node.type === 'file') : [];
  const folders = Object.values(index.meta && index.meta.pastas || {}).filter((entry) => entry && entry.path && entry.ref);
  if (!folders.length) {
    console.log('No linked folder channels were found in meta.pastas.');
    console.log('The index contains ' + nodes.length + ' file entries.');
    return;
  }
  console.log('Read-only index audit: ' + indexPath);
  console.log('This checks index references only. It does NOT verify that Telegram messages still exist.');
  console.log('');
  let totalInFolders = 0, totalFolderChannel = 0, totalForeign = 0, totalMixed = 0, totalWithoutParts = 0;
  for (const folder of folders.sort((a, b) => String(a.path).localeCompare(String(b.path)))) {
    const prefix = keyOf(folder.path) + '/';
    const files = nodes.filter((node) => keyOf(node.path).startsWith(prefix));
    let allInFolder = 0, foreignOnly = 0, mixed = 0, withoutParts = 0, invalidParts = 0, mainParts = 0, otherParts = 0, folderParts = 0;
    for (const file of files) {
      const parts = Array.isArray(file.parts) ? file.parts : [];
      if (!parts.length) { withoutParts++; continue; }
      const sources = parts.map((part) => sourceOf(part, folder.ref.id));
      if (sources.includes('invalid')) invalidParts++;
      for (const source of sources) {
        if (source === 'folder') folderParts++;
        else if (source === 'main') mainParts++;
        else if (source === 'other') otherParts++;
      }
      if (sources.every((source) => source === 'folder')) allInFolder++;
      else if (sources.every((source) => source !== 'folder')) foreignOnly++;
      else mixed++;
    }
    totalInFolders += files.length;
    totalFolderChannel += allInFolder;
    totalForeign += foreignOnly;
    totalMixed += mixed;
    totalWithoutParts += withoutParts;
    console.log(folder.path);
    console.log('  Indexed files: ' + files.length);
    console.log('  All parts in this folder channel: ' + allInFolder);
    console.log('  All parts in another channel or main storage: ' + foreignOnly);
    console.log('  Files split across this and another channel: ' + mixed);
    console.log('  Entries without message parts: ' + withoutParts);
    console.log('  Invalid part references: ' + invalidParts);
    console.log('  Part references: folder=' + folderParts + ', main=' + mainParts + ', other=' + otherParts);
    console.log('');
  }
  console.log('Summary');
  console.log('  Indexed files in linked folders: ' + totalInFolders);
  console.log('  Files fully referenced in their folder channel: ' + totalFolderChannel);
  console.log('  Files fully/partly referenced elsewhere: ' + (totalForeign + totalMixed));
  console.log('  Entries without parts: ' + totalWithoutParts);
  console.log('');
  console.log('No files were changed. Use a Telegram-side verification before deleting or replacing anything.');
}
main();
