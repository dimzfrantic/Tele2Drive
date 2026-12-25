'use strict';
// npm run shortcut: puts a Tele2Drive shortcut on the desktop (works while the app is open).
const path = require('path');
const { app, shell } = require('electron');
const { criarAtalho } = require('../src/atalho');

app.whenReady().then(() => {
  try { console.log('Shortcut created:', criarAtalho({ app, shell }, path.join(__dirname, '..'))); app.exit(0); }
  catch (e) { console.error(e.message); app.exit(1); }
});
