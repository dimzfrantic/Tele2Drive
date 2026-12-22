'use strict';
// Child process: reads the start of each file on the mounted volume so Finder/Quick Look
// can build thumbnails without the Electron main process touching the mount with sync I/O.
const fs = require('fs');
const fsp = fs.promises;

const lista = process.argv[2];
const TAM = 256 * 1024;

(async () => {
  const arqs = (await fsp.readFile(lista, 'utf8')).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (let i = 0; i < arqs.length; i++) {
    process.stdout.write(`A ${i}\n`);
    let ok = 0;
    try {
      const fh = await fsp.open(arqs[i], 'r');
      try {
        const buf = Buffer.alloc(TAM);
        await fh.read(buf, 0, buf.length, 0);
        ok = 1;
      } finally {
        await fh.close();
      }
    } catch {
      ok = 0;
    }
    process.stdout.write(`R ${i} ${ok}\n`);
  }
  process.stdout.write('FIM\n');
})().catch((e) => {
  process.stderr.write(String(e && e.stack || e) + '\n');
  process.exit(1);
});
