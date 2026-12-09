// Removes old installers from dist\ and dist-public\ so only the current version stays.
// Runs before and after every build.
const fs = require('fs');
const path = require('path');
const { version } = require('../package.json');
const RAIZ = path.join(__dirname, '..');
const RE = /^Tele2Drive-(?:Public-)?(\d+\.\d+\.\d+)-/;

for (const sub of ['dist', 'dist-public']) {
  const dir = path.join(RAIZ, sub);
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) {
    const m = RE.exec(f);
    if (!m || m[1] === version) continue;
    try { fs.rmSync(path.join(dir, f), { force: true }); console.log('removed:', sub + '/' + f); }
    catch (e) { console.log('in use (close the app and run again):', sub + '/' + f); }
  }
}
