#!/usr/bin/env bash
# User-level Linux installer for Tele2Drive (no sudo required).
# Installs the unpacked Electron build to ~/.local/share/Tele2Drive, links
# ~/.local/bin/tele2drive, and registers the desktop launcher and icon.
#
# Usage:
#   ./install-linux.sh              # install existing dist-public/ or dist/ build
#   ./install-linux.sh --build      # fetch rclone (if needed), build public packages, and install
#   ./install-linux.sh --personal   # prefer dist/linux-unpacked (personal build)
#   ./install-linux.sh --uninstall  # remove the installed app, launcher, icon, and .desktop entry
set -euo pipefail

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "Error: install-linux.sh is for Linux only." >&2
  exit 1
fi

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
BIN_DIR="${HOME}/.local/bin"
INSTALL_DIR="${DATA_HOME}/Tele2Drive"
APPS_DIR="${DATA_HOME}/applications"
ICON_DIR="${DATA_HOME}/icons/hicolor/512x512/apps"
BIN_LINK="${BIN_DIR}/tele2drive"

refresh_caches() {
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
  fi
  if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -f -t "${DATA_HOME}/icons/hicolor" >/dev/null 2>&1 || true
  fi
}

DO_BUILD=0
VARIANT="public"
for arg in "$@"; do
  case "$arg" in
    --build) DO_BUILD=1 ;;
    --personal) VARIANT="personal" ;;
    --public) VARIANT="public" ;;
    --uninstall)
      rm -rf "$INSTALL_DIR" "$BIN_LINK" \
        "${APPS_DIR}/tele2drive.desktop" "${APPS_DIR}/tele2drive-public.desktop" \
        "${ICON_DIR}/tele2drive.png" "${ICON_DIR}/tele2drive-public.png"
      refresh_caches
      echo "Tele2Drive uninstalled."
      exit 0
      ;;
    -h|--help)
      sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help)" >&2
      exit 1
      ;;
  esac
done

if [[ "$DO_BUILD" -eq 1 ]]; then
  if [[ ! -d "${APP_DIR}/node_modules" ]]; then
    (cd "$APP_DIR" && npm install)
  fi
  if [[ ! -x "${APP_DIR}/vendor/rclone" ]] && ! command -v rclone >/dev/null 2>&1; then
    (cd "$APP_DIR" && npm run fetch:rclone:linux)
  fi
  if [[ "$VARIANT" == "personal" ]]; then
    (cd "$APP_DIR" && npm run dist:linux:personal)
  else
    (cd "$APP_DIR" && npm run dist:linux:public)
  fi
fi

SRC_DIR=""
if [[ "$VARIANT" == "personal" ]]; then
  CANDIDATES=("${APP_DIR}/dist/linux-unpacked" "${APP_DIR}/dist-public/linux-unpacked")
else
  CANDIDATES=("${APP_DIR}/dist-public/linux-unpacked" "${APP_DIR}/dist/linux-unpacked")
fi
for c in "${CANDIDATES[@]}"; do
  if [[ -d "$c" ]]; then
    SRC_DIR="$c"
    break
  fi
done

if [[ -z "$SRC_DIR" ]]; then
  echo "Error: no unpacked Linux build found (checked dist-public/linux-unpacked and dist/linux-unpacked)." >&2
  echo "Run './install-linux.sh --build' or 'npm run dist:linux:public' first." >&2
  exit 1
fi

if [[ -x "${SRC_DIR}/tele2drive-public" ]]; then
  EXE_NAME="tele2drive-public"
  APP_NAME="Tele2Drive"
elif [[ -x "${SRC_DIR}/tele2drive" ]]; then
  EXE_NAME="tele2drive"
  APP_NAME="Tele2Drive"
else
  echo "Error: expected executable (tele2drive-public or tele2drive) not found in ${SRC_DIR}." >&2
  exit 1
fi

rm -rf "$INSTALL_DIR"
mkdir -p "$INSTALL_DIR" "$BIN_DIR" "$APPS_DIR" "$ICON_DIR"
cp -a "${SRC_DIR}/." "$INSTALL_DIR/"
ln -sf "${INSTALL_DIR}/${EXE_NAME}" "$BIN_LINK"
cp "${APP_DIR}/assets/icon.png" "${ICON_DIR}/${EXE_NAME}.png"

# Remove stale entry if switching between personal and public builds.
if [[ "$EXE_NAME" == "tele2drive-public" ]]; then
  rm -f "${APPS_DIR}/tele2drive.desktop" "${ICON_DIR}/tele2drive.png"
else
  rm -f "${APPS_DIR}/tele2drive-public.desktop" "${ICON_DIR}/tele2drive-public.png"
fi

cat > "${APPS_DIR}/${EXE_NAME}.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=${APP_NAME}
GenericName=Telegram Drive
Comment=Mount Telegram as an unlimited local drive via FUSE
Exec=${BIN_LINK} %U
Icon=${EXE_NAME}
Terminal=false
Categories=Utility;Network;FileTransfer;
StartupWMClass=${EXE_NAME}
StartupNotify=true
EOF

refresh_caches

echo "Tele2Drive installed!"
echo "  App dir:  ${INSTALL_DIR}"
echo "  Command:  ${BIN_LINK}"
echo "  Desktop:  ${APPS_DIR}/${EXE_NAME}.desktop"
echo "  Icon:     ${ICON_DIR}/${EXE_NAME}.png"

missing=()
command -v fusermount3 >/dev/null 2>&1 || command -v fusermount >/dev/null 2>&1 || missing+=("fuse3")
[[ -x "${INSTALL_DIR}/resources/vendor/rclone" ]] || command -v rclone >/dev/null 2>&1 || missing+=("rclone")
if (( ${#missing[@]} > 0 )); then
  echo ""
  echo "Warning: missing runtime tool(s): ${missing[*]}"
  echo "Install them with your distro package manager before mounting."
fi

if [[ ":$PATH:" != *":${BIN_DIR}:"* ]]; then
  echo ""
  echo "Note: ${BIN_DIR} is not in your PATH. Add it to your shell profile or launch from the app menu."
fi
