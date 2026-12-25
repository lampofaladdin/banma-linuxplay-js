#!/bin/sh
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
BK="/data/erx5-backup/release-prev"
[ -d "$BK" ] || { echo "ERROR: backup not found at $BK"; exit 1; }
for f in host3-ip31.js ctl-daemon.js ap-no-internet.sh bt-autopage.sh host-loop.sh config.env; do
  [ -f "$BK/$f" ] && cp "$BK/$f" "/data/linuxplay/$f"
done
[ -f "$BK/ktv-index.js" ] && cp "$BK/ktv-index.js" /data/opt/app/ktv.ivi.com/index.js
echo "ROLLBACK_OK. Restart host-loop.sh / host3 to apply."
