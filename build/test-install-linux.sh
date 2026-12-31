#!/bin/sh
# Installs the public .deb on a clean Debian or Ubuntu, mounts and starts it as a normal user, and
# removes it again. Run as root in a throwaway container or VM:
#   sh build/test-install-linux.sh dist-public/Tele2Drive-Public-*.deb
set -eu
deb=$(readlink -f "$1")
root=$(readlink -f "$(dirname "$0")/..")
name=tele2drive-public
export DEBIAN_FRONTEND=noninteractive

apt-get update -q
apt-get install -yq --no-install-recommends "$deb" xvfb xauth procps

app=$(dirname "$(readlink -f "/usr/bin/$name")")
test -f /usr/share/applications/Tele2Drive-Public.desktop
ldd "$app/$name" | grep 'not found' && exit 1

# the test user may not be able to read the folder this repository is in
install -m 644 "$root/test/test-mount-linux-fuse.js" /tmp/tele2drive-fuse-test.js
id tester >/dev/null 2>&1 || useradd -m tester
as_user() { su tester -c "$1"; }

echo '== real mount with the installed app code and rclone'
as_user "cd /tmp && ELECTRON_RUN_AS_NODE=1 T2D_REQUIRE_FUSE=1 T2D_SRC='$app/resources/app.asar/src' T2D_RCLONE='$app/resources/vendor/rclone' '$app/$name' /tmp/tele2drive-fuse-test.js"

echo '== start and stop'
log=/home/tester/.local/share/$name/registro.log
as_user "cd ~ && timeout --signal=TERM 15 xvfb-run -a $name" >/tmp/launch.log 2>&1 || true
grep -a 'Starting v' "$log" || { cat /tmp/launch.log; exit 1; }

echo '== remove'
apt-get remove -yq "$name"
test ! -e "$app/$name"
test -e "$log" # the user's data stays
echo "OK: installed, mounted, started and removed on $(. /etc/os-release && echo "$PRETTY_NAME") $(dpkg --print-architecture)"
