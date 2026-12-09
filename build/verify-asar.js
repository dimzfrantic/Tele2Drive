// Checks that the packaged app.asar contains the English build and the embedded app key.
// Usage: node build/verify-asar.js
const path = require('path');
const asar = require('@electron/asar');

const asarPath = path.join(__dirname, '..', 'dist', 'win-unpacked', 'resources', 'app.asar');
const files = asar.listPackage(asarPath);
const get = (p) => asar.extractFile(asarPath, p.replace(/^\//, '')).toString('utf8');

console.log('files in asar    :', files.length);
console.log('app key embedded :', files.some((f) => /chave-api\.dat$/.test(f)));

const html = get('/renderer/index.html');
console.log('html lang        :', (html.match(/<html lang="([^"]+)"/) || [])[1]);
console.log('english heading  :', html.includes('Sign in to'));

const app = get('/renderer/app.js');
console.log('app.js locales   :', (app.match(/toLocaleString\('([\w-]+)'/g) || []).join(' '));
console.log('app.js has pt-BR :', /pt-BR/.test(app));

const sync = get('/src/sync.js');
console.log('categories       :', (sync.match(/\['(Photos|Videos|Music|Documents|Programs|Archives)'/g) || []).join(' '));
console.log('migration map    :', (sync.match(/const CATEGORIAS_ANTIGAS = \{[^}]*\}/) || [''])[0].slice(0, 140));

const pkg = JSON.parse(get('/package.json'));
console.log('name / version   :', pkg.name, pkg.version);
