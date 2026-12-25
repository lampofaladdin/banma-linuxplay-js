#!/bin/sh
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
SRC="$(cd "$(dirname "$0")" && pwd)"
BK="/data/erx5-backup/release-prev"
mkdir -p "$BK" /data/linuxplay /data/opt/app/ktv.ivi.com

for f in host3-ip31.js ctl-daemon.js ap-no-internet.sh bt-autopage.sh host-loop.sh config.env; do
  [ -f "/data/linuxplay/$f" ] && [ ! -f "$BK/$f" ] && cp "/data/linuxplay/$f" "$BK/$f"
done
[ -f /data/opt/app/ktv.ivi.com/index.js ] && [ ! -f "$BK/ktv-index.js" ] && cp /data/opt/app/ktv.ivi.com/index.js "$BK/ktv-index.js"

for jf in host3-ip31.js ctl-daemon.js ktv-carplay-native.js; do
  sh /data/carplay/node.sh --check "$SRC/car/$jf"
done

cp "$SRC/car/host3-ip31.js" "$SRC/car/ctl-daemon.js" "$SRC/car/ap-no-internet.sh" "$SRC/car/bt-autopage.sh" "$SRC/car/host-loop.sh" /data/linuxplay/
chmod 755 /data/linuxplay/host3-ip31.js /data/linuxplay/ctl-daemon.js /data/linuxplay/ap-no-internet.sh /data/linuxplay/bt-autopage.sh /data/linuxplay/host-loop.sh
[ ! -f /data/linuxplay/config.env ] && cp "$SRC/car/config.env.example" /data/linuxplay/config.env

cp "$SRC/car/ktv-carplay-native.js" /data/opt/app/ktv.ivi.com/index.js
tar -xf "$SRC/car/cp-ui-res.tar" -C /data/opt/app/ktv.ivi.com/
echo "INSTALL_OK (backup at $BK). Apply engine-patches/PATCHES.md if not yet patched, then restart host-loop.sh."
