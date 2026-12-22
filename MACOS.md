# Tele2Drive on macOS

Tele2Drive also runs on macOS. The Telegram side, the local WebDAV server and the UI are the same
as on Windows; only the mounting is different.

## How it differs from Windows

- **The drive is the folder `~/Tele2Drive`, not a drive letter.** It is mounted with
  `rclone nfsmount`, which talks to the NFS client built into macOS. You don't need macFUSE, a
  kernel extension or an administrator password. The folder shows up in Finder
  (Go → Home → Tele2Drive). It must be empty before mounting.
- **Writes always go through a small local cache.** rclone's NFS server does not accept writes
  without a VFS cache. On macOS, "Direct upload" works like this: the file is written to the
  cache, uploaded to Telegram right away, then removed from the cache 10–40 s after the upload.
  "With disk cache" works the same as on Windows.
- **Extended attributes (xattr) are not supported.** Normal copying works: `cp`, `cp -p`, Finder
  drag and drop of ordinary files, moving, deleting and folders. Tools that insist on keeping the
  attributes, such as plain `ditto`, report "Operation not permitted". No `.DS_Store` or `._` files
  are created, so none of them end up on Telegram.
- **No background thumbnail pre-loading.** On Windows this is done through PowerShell; on macOS,
  Finder makes the thumbnails itself (Quick Look). That option is hidden on macOS.
- **The window can stay hidden.** The app starts hidden in the menu bar when it is launched as a
  login item. Clicking the Dock icon brings the window back.

## Running from source

```sh
npm install
# rclone for macOS from https://rclone.org/downloads/ (osx-amd64 or osx-arm64, matching your Mac)
cp /path/to/rclone vendor/rclone && chmod +x vendor/rclone
node build/definir-chave.js <api_id> <api_hash>   # or enter your own key in the app, under Options
npm run start:mac
```

## Building

```sh
CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist:mac
```

This creates `dist/Tele2Drive-<version>-mac-<arch>.dmg` and `.zip` for the architecture of the
machine that builds it. `vendor/rclone` must be for that same architecture. The app is not signed
with an Apple certificate, so the first time you have to open it with right-click → Open.

**macOS version:** Electron 44 and later need macOS 13 (Ventura) or newer, so `minimumSystemVersion`
is 13.0. To build for macOS 12 (Monterey), use Electron 43, which is how this port was tested:

```sh
npm install --no-save electron@43.9.2
CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist:mac -- -c.electronVersion=43.9.2 -c.mac.minimumSystemVersion=12.0
```

## Test

`node test/test-drive.js` mounts a real drive over a fake Telegram (in a temporary folder). It
checks reading, writing, folders, moving and deleting, and that the cache is empty again after the
upload. `test-icones.js` is Windows-only.
