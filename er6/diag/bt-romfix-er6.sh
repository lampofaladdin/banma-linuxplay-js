#!/bin/sh
# bt-romfix-er6.sh — corrected single-shot patchram experiment (bt-rom-check).
# Fixes vs bt-patch-init-er6.sh: --no2bytes, no --enable_hci, no pre-stty,
# patchram runs to completion BEFORE hciattach. Success = last HCD record CC
# + version/bdaddr/DLE/0x202F evidence. Restores factory service on any exit.
set -eu
cd /data/linuxplay
exec >bt-romfix.log 2>&1
echo "=== bt-romfix $(date) ==="
test -x /usr/share/bluetooth-files/brcm_patchram_plus
test -r /usr/share/bluetooth-files/BCM4349B1_fw.hcd
test -r hci-raw.pl
if timeout -t 1 true 2>/dev/null; then TO="timeout -t"; else TO="timeout"; fi
systemctl is-active --quiet bt.service
test ! -e /sys/class/bluetooth/hci0
gpio=/sys/class/gpio/gpio169/value
test "$(cat "$gpio")" = 1
mkdir /tmp/er6-adapter.lock
att=
low=0
restore() {
    rc=$?
    trap - EXIT HUP INT TERM
    set +e
    [ -z "$att" ] || kill "$att" 2>/dev/null
    sleep 1
    [ -z "$att" ] || kill -KILL "$att" 2>/dev/null
    if [ "$low" = 1 ]; then echo 1 > "$gpio" || rc=2; fi
    if $TO 15 systemctl start bt.service && systemctl is-active bt.service; then
        echo "Factory service active"
    else
        echo "RESTORE FAILED"
        rc=2
    fi
    rmdir /tmp/er6-adapter.lock
    exit "$rc"
}
trap restore EXIT
trap 'exit 1' HUP INT TERM
$TO 12 systemctl stop bt.service
killall bt-service 2>/dev/null || :
sleep 2
low=1
echo 0 > "$gpio"
sleep 1
echo 1 > "$gpio"
low=0
sleep 2
# No stty here: patchram opens and configures the port itself.
# --no2bytes: CYW89342 does not emit the 2-byte minidriver confirmation.
# No --enable_hci: let patchram exit after download; hciattach owns the port next.
echo "--- patchram start ---"
prc=0
$TO 90 /usr/share/bluetooth-files/brcm_patchram_plus -d \
  --patchram /usr/share/bluetooth-files/BCM4349B1_fw.hcd \
  --baudrate 115200 \
  --bd_addr C4:BB:4C:1A:06:BF \
  --no2bytes \
  /dev/ttyS2 > /tmp/prp-romfix.log 2>&1 || prc=$?
echo "patchram rc=$prc lines=$(wc -l < /tmp/prp-romfix.log)"
echo "--- prp head ---"
head -24 /tmp/prp-romfix.log
echo "--- prp tail ---"
tail -24 /tmp/prp-romfix.log
echo "--- record accounting ---"
echo "writing-count=$(grep -c '^writing' /tmp/prp-romfix.log || true)"
echo "received-count=$(grep -c '^received' /tmp/prp-romfix.log || true)"
echo "last-record-cc=$(grep -c '04 0e 04 01 4e fc 00' /tmp/prp-romfix.log || true)"
if [ "$prc" -ne 0 ]; then
    echo "PATCHRAM FAILED rc=$prc — skipping attach, restoring"
    exit 1
fi
sleep 1
echo "--- hciattach ---"
/usr/sbin/hciattach -n /dev/ttyS2 any 115200 flow &
att=$!
i=0
while [ $i -lt 10 ]; do
    [ -e /sys/class/bluetooth/hci0 ] && break
    i=$((i+1)); sleep 1
done
echo "hci0 wait=${i}s"
$TO 15 /usr/sbin/hciconfig hci0 up || echo "UP FAILED (see above)"
sleep 1
/usr/sbin/hciconfig hci0 || :
echo "--- raw evidence (post-patch, hciattach stopped so port is free) ---"
kill "$att" 2>/dev/null || :
sleep 1
kill -KILL "$att" 2>/dev/null || :
att=
$TO 20 perl ./hci-raw.pl probe || echo "probe rc=$?"
echo "=== bt-romfix done $(date) ==="