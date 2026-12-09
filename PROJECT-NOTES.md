# TeleDisco-EN — English build notes

Fork of [XerifeTech-code/xerife-teledisco](https://github.com/XerifeTech-code/xerife-teledisco) v0.10.0,
with the UI, log lines and error messages translated to English. Personal build, not the official release.

Upstream remote is kept as `upstream` (branch `upstream/main`) so updates can be rebased in.

## Build

Requires Node 20+ and Windows. Caches must live off the system drive on this machine (C: is nearly full):

```bash
export npm_config_cache="E:/Hermes/data/cache/npm"
export ELECTRON_CACHE="E:/Hermes/data/cache/electron"
export electron_config_cache="E:/Hermes/data/cache/electron"
export ELECTRON_BUILDER_CACHE="E:/Hermes/data/cache/electron-builder"
npm install
npx electron node_modules/electron/install.js   # if the electron binary is missing
npm test
npx electron-builder --win nsis portable
```

Artifacts land in `dist/`:
- `Xerife-TeleDisco-0.10.0-setup.exe` (NSIS installer, also installs WinFsp)
- `Xerife-TeleDisco-0.10.0-portable.exe`

## App key (Telegram api_id / api_hash)

`src/chave-api.dat` is gitignored and is **not** in upstream. It is written from `.apikey.txt`
(two lines: api_id, api_hash) with:

```bash
node build/definir-chave.js <api_id> <api_hash>
```

Without it the app cannot sign in at all (it shows "This copy of TeleDisco is incomplete").
The key belongs to this build's own Telegram app registration — never reuse another app's key.

## What changed vs upstream

- `renderer/index.html`, `renderer/app.js`: all UI text English; `lang="en"`; `en-US` number/date
  formatting; decimal separator is now `.` (was `,`).
- `main.js`: tray menu, balloon, dialogs, and the error-code map (`traduz()`) in English.
- `src/*.js`: log lines and thrown error messages in English.
- `src/sync.js`: category folders renamed — `Fotos→Photos`, `Vídeos→Videos`, `Músicas→Music`,
  `Documentos→Documents`, `Programas→Programs`, `Compactados→Archives`, `Outros→Other`.
- `src/sync.js` + `src/engine.js`: `migrarCategorias()` renames existing index paths from the old
  Portuguese folder names on startup. It is idempotent, index-only (no message is re-uploaded or
  deleted), and skips user-created root folders — only `/Telegram/<chat>/<category>` is touched.
- Phone login no longer assumes Brazil: the old code injected `+55` and validated DDD lengths.
  Now it takes the digits as typed (with `+` or `00` accepted) and requires the country code.
- `package.json`: English description/copyright, artifacts named `-setup` / `-portable`.
- `build/installer.nsh`: `DetailPrint` lines in English.
- Tests: assertions that matched Portuguese text updated; a migration + idempotency test added.

## Intentionally NOT changed

- `productName` / `appId` / `shortcutName` stay `Xerife TeleDisco` / `tech.xerife.teledisco` —
  changing them moves the userData folder and orphans existing settings and logins.
- `CHANNEL_TITLE = 'Xerife TeleDisco'` and `CHANNEL_MARK = '#teledisco-v1'` stay as they are:
  they are lookup keys for the private channel. Renaming them creates a second channel and the
  existing index is never found.
- The "Created by Xerife Tech" credit stays in the UI footer, per LICENCA.txt.

## Known limitations

- WinFsp must be installed for the drive to accept files over 50 MB. The installer bundles
  `vendor/winfsp.msi` and installs it; in dev mode the app offers an "Install WinFsp" button.
  Without it the app falls back to `net use`, which needs an interactive credential prompt.
- `test/test-drive.js` needs WinFsp installed; the other five suites run offline.
- No code-signing certificate: Windows SmartScreen warns on first run.
- Vendor binaries (`vendor/rclone.exe` 1.76.0, `vendor/winfsp.msi` 2.2.26323) are gitignored and
  must be downloaded again on a fresh clone.
