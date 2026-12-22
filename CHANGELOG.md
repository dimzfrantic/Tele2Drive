# Changelog

Unofficial macOS port of Tele2Drive 0.11.1. This is not the original Windows program.

Credits: Xerife TeleDisco by Xerife Tech. English fork Tele2Drive by dimzfrantic.

## 0.11.1-mac — 2026-12-22

### Added
- Finder volume mounted with rclone `nfsmount`. macFUSE is not required.
- Default mount folder `~/Tele2Drive`. The folder name is the Finder volume name and can be changed in Options.
- Several Telegram accounts, each with its own drive, session, proxy, encryption, and cache settings.
- Language switch: English by default, German optional. German logs use the date and 24-hour time.
- Log folder can be opened from the app.
- Per-account proxy: SOCKS5, SOCKS4, and MTProxy.
- The stored `api_hash` stays hidden. The full value is shown only after Touch ID or the Mac password.
- When drive encryption is unlocked, the rclone write cache sits on an encrypted disk image and is closed on unmount.
- Deleting a drive folder also deletes the matching private Telegram channel.

### Changed
- Windows drive letters and WinFsp are replaced by a macOS folder mount.
- Direct upload on macOS uses a short write cache, because the NFS mount is otherwise read-only. That cache is removed about a minute after the upload finishes.
- Session and app key are stored with Electron `safeStorage`.
- Windows release updates are not offered.

### Not in this build
- The Windows WinFsp mount is not kept next to the Mac mount.
- The app is unsigned and not notarized.
- Linux is not included.
- The share-to-Telegram screen is not in the interface.
- The upload Cancel button from Windows 0.11.1 is not in the Mac interface.
- An Intel Mac build is not included. The packaged rclone binary is Apple Silicon.
