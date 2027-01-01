# Smart Cache

Active in the default "Direct upload" mode. The "With disk cache" mode uses rclone's own cache instead.

## How it works
Files are fetched in 4 MiB pieces, only where they are read, with one piece of prefetch. Each piece is written to a temp file, renamed, and recorded in SQLite with its SHA-256. A damaged piece is downloaded again.

| Case | Result |
|---|---|
| Complete, measured download > 60 s | Smart Cached: 48 h after the latest access |
| Complete, 60 s or less | Temporary: deleted after the last reader closes (15 s grace; none for files up to 2 MB) |
| Partly downloaded | Temporary: kept 1 h so it can resume, never promoted |

Example: a file takes 90 s, so it expires in 48 h. Opened again after 24 h, it expires 48 h after that.

Download time is the wall time with at least one request in flight, including retries that end in success. Time between reads is not counted. A download that fails adds nothing.

A "reader" is an open read request from rclone. Windows file handles are not visible at this layer, so a program that keeps a file open without reading looks closed after the grace period. Its next read downloads the piece again.

Files in use are never deleted. When the limit (default 50 GB) is reached, idle entries are evicted oldest first. If everything is in use, data is served without being stored. Only the `smart-cache` subfolder is ever cleaned, and cloud files are never touched.

Cached data is **plaintext on disk, including files that are encrypted on Telegram**. Signing out clears it.
