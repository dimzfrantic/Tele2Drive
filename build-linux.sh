#!/usr/bin/env bash
# Builds Tele2Drive on Pop!_OS, Ubuntu or Linux Mint (.deb, AppImage and tar.gz in dist/).
# Does not use sudo: it only prints the install command at the end.
set -euo pipefail
cd "$(dirname "$0")"

major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$major" -lt 20 ]; then
  echo "Node.js 20 or newer is required (found: $(node -v 2>/dev/null || echo none)). See https://nodejs.org/en/download" >&2
  exit 1
fi
command -v unzip >/dev/null || { echo "unzip is missing: sudo apt install unzip" >&2; exit 1; }

npm ci
npm run dist:linux

deb="$(ls -t dist/*.deb | head -n 1)"
echo
echo "Done. Install it with:"
echo "  sudo apt install ./$deb"
