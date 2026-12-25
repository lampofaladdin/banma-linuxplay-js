#!/bin/sh
# bt-autopage.sh — 两段式温和蓝牙自动回连（与 linux-platform.orig.pl 完全解耦，零写死 MAC）
# 前 30s 每 9s 寻呼一次；30s 后退避到每 28s；已连接 / 原车蓝牙模式 / 切换中 / 配对模式 自动静默
set -u
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

START_TS=$(date +%s)
while true; do
  [ -f /data/linuxplay/config.env ] && . /data/linuxplay/config.env
  if [ "${BT_AUTOPAGE:-1}" != "1" ]; then
    sleep 10
    continue
  fi
  MODE=$(cat /tmp/cp-mode 2>/dev/null | tr -d ' \r\n' || echo 'carplay')
  CONN=$(cat /tmp/cp-session-connected 2>/dev/null | tr -d ' \r\n' || echo '0')
  if [ "$MODE" != "carplay" ] || [ "$CONN" = "1" ]; then
    START_TS=$(date +%s)
    sleep 5
    continue
  fi

  HCI=$(hciconfig hci0 2>/dev/null || true)
  if ! echo "$HCI" | grep -q '\bUP\b' || echo "$HCI" | grep -q '\bISCAN\b'; then
    sleep 5
    continue
  fi

  AD=$(cat /sys/class/bluetooth/hci0/address 2>/dev/null | tr -d ' \r\n' | tr 'a-f' 'A-F')
  TARGET_MAC="${IPHONE_MAC:-}"
  if [ -z "$TARGET_MAC" ] && [ -n "$AD" ] && [ -f "/var/lib/bluetooth/$AD/names" ]; then
    TARGET_MAC=$(awk '/^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}[ \t]+/{m=$1} END{print m}' "/var/lib/bluetooth/$AD/names" 2>/dev/null || true)
  fi
  if [ -n "$TARGET_MAC" ] && [ "$TARGET_MAC" != "00:00:00:00:00:00" ]; then
    if ! hcitool con 2>/dev/null | grep -qi "$TARGET_MAC"; then
      timeout -t 5 hcitool cc "$TARGET_MAC" >/dev/null 2>&1 || true
    fi
  fi

  ELAPSED=$(( $(date +%s) - START_TS ))
  if [ "$ELAPSED" -lt 30 ]; then
    sleep 9
  else
    sleep 28
  fi
done
