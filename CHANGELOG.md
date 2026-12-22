# Changelog

Unofficial macOS port of Tele2Drive 0.11.1, for review.

## 0.11.1-mac — 2026-12-22

### New in this port
- Finder volume mounted with rclone `nfsmount`. macFUSE is not required.
- Several Telegram accounts, each with its own drive, session, proxy, encryption, and cache settings.
- Language switch: English by default, German optional. German logs use the date and 24-hour time.
- Log folder can be opened from the app.
- The stored `api_hash` stays hidden. The full value is shown only after Touch ID or the Mac password.
- Deleting a drive folder also deletes the matching private Telegram channel.
- Session and app key are stored with Electron `safeStorage`.

### From issues
- Proxy support, including MTProxy (#10, #11). Stored per account.
- Volume name can be changed in Options (#2). On macOS the Finder name is the mount folder name.
- Upload cache (#12): the write cache is removed about a minute after the upload. If encryption is unlocked, the cache sits on an encrypted disk image and is closed on unmount.

### Fixed on the Mac
- The menu bar icon was too large.
- Finder stayed on loading, and the server connection dropped, when a folder had many files.
- After a folder was deleted and came back, Finder listed it but clicks did nothing. The NFS negative name cache caused that.
- The write cache stayed on disk for an hour after the upload. rclone keeps a finished file until `--vfs-cache-max-age`, default 1 hour.
- An old cache folder stayed because of a leftover `.DS_Store`.

### Changed
- Windows drive letters and WinFsp are replaced by a macOS folder mount.
- Direct upload on macOS uses a short write cache, because the NFS mount is otherwise read-only.
- Windows release updates are not offered.

### Still open
- Windows mount kept next to the Mac mount.
- Signing and notarization.
- Linux (#8).
- Share screen.
- Upload Cancel from Windows 0.11.1.
- Intel Mac build.
- Read-cache thumbnails are still ordinary files.
