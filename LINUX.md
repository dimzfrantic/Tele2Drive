# Tele2Drive on Linux

One mount path on Linux: rclone + FUSE into a plain folder (merged upstream — this
repository does not carry a second mount implementation). Everything else behaves as
close to the Windows version as the platform allows.

## What works differently than on Windows
| Windows | Linux |
|---|---|
| rclone + WinFsp, drive letter `T:` | rclone + FUSE, folder `~/Tele2Drive` (configurable: `config.mountPoint`) |
| `net use` fallback (50 MB limit) | no native fallback — rclone is required (install it from your distro's package manager) |
| secrets via DPAPI/safeStorage | automatic fallback to the local key `chave-local.bin` (AES-256-GCM, file 0600, `config.json` 0600) |
| autostart via login items | XDG autostart: the Options toggle writes `~/.config/autostart/tele2drive.desktop` |
| tray + balloon toast | outside Windows the window hides into the background process; re-running the launcher raises the window (single-instance) |
| thumbnail icons via PowerShell | the thumbnail preloader is off (the icon cache is Windows-specific); the drive itself is fully functional |

## Running
```bash
npm install          # once (downloads Electron into node_modules)
./bin/tele2drive     # GUI; argument --oculto starts hidden
npm test             # the full upstream suite, including a real e2e FUSE mount
```

## Application files
- data/session: `~/.config/tele2drive/dados/` (`config.json` encrypted, 0600)
- mount: `~/Tele2Drive` (created on first mount)
- log: `~/.config/tele2drive/dados/registro.log`

## TPM-sealed config key (optional, for headless/service setups)
`tools/tpm-selar.js` seals the config key to the local TPM with `systemd-creds` and
rewraps the `*Enc` fields of `config.json` (reversible; dry run by default, `--write`
to apply). Run the app as a systemd user service with `LoadCredentialEncrypted`;
`chaveLocal()` then prefers, in order:
1. `TELEDRIVE_CHAVE_FILE` — a runtime file unsealed by `ExecStartPre` with tpm2-tools
   (for machines whose firmware TPM lacks the AES cipher `systemd-creds` needs, e.g.
   AMD fTPM; a fixedTPM object without PCR policy survives BIOS updates);
2. the `CREDENTIALS_DIRECTORY` credential injected by systemd;
3. `chave-local.bin` (running outside the service).
A declared source that is present but unreadable fails fast instead of silently
minting a key that would turn every secret into garbage.

## Headless service
`tele2drive.service` is a copy-ready system unit (xvfb + `--oculto`, restart on
failure, no sandboxing — the app needs FUSE). For a TPM-sealed key on setups where
`systemd-creds` encryption is unsupported, add `tele2drive-tpm.conf` as a drop-in
(`/etc/systemd/system/tele2drive.service.d/tpm.conf`) and install the unseal helper it
documents. The engine mounts the WebDAV volume itself (rclone child process), so no
separate mount unit is needed.

## Key code points (for rebasing onto upstream)
- `src/mount-linux.js`: the whole Linux mount (rclone+FUSE, `/proc/mounts` checks,
  `fusermount3 -u`), with a system-rclone lookup from `PATH`.
- `src/engine.js`: `state()` carries `platform`/`mountPoint`/`mounted.path`; `mount()`
  skips letter selection off Windows; thumbnails stay Windows-only.
- `main.js`: XDG autostart, `abrirUnidade` opens the folder,
  `ozone-platform-hint=auto` (Wayland/Hyprland; disable with
  `DISPLAY_WAYLAND_DISABLE_HINT=1`), config/key written 0600, balloon and tray
  gated to Windows.
- `renderer/app.js`: shows the mount path instead of a drive letter; the letter
  picker is hidden off Windows.
- `test/test-drive.js`: mounts to a temp folder off Windows;
  `test/test-icones.js`: the PE-icon part is skipped off Windows.

## Limitations
- rclone mounts through `fusermount3` (setuid) — works without root.
- `--volname` is accepted on Linux as a no-op.
- If the log shows `unknown flag`: update rclone (verified against 1.76).
