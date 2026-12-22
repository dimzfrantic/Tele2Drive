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

### Changed
- Windows drive letters and WinFsp are replaced by a macOS folder mount.
- Direct upload on macOS uses a short write cache, because the NFS mount is otherwise read-only.
- Windows release updates are not offered.
