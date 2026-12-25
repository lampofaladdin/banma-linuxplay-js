#!/bin/sh
# host-loop.sh (v8) — 荣威 eRX5 (ti_ip31) 全链路自愈守护循环（零写死 + 断连秒恢复 + 防死锁）
# 1. 仅在 carplay 模式下自愈蓝牙相关守护（bt_agent.pl / sdpd / hci0），绝不与原车蓝牙模式冲突
# 2. 任一组件（ctl-daemon / sdpd / bt_agent / hci0 / 5GHz BSS / host3）异常或断开，下一轮 2s 内自动拉起
# 3. 删光设备或首次配对时，从 info 目录自动识别并兜底被动监听
set -u
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

proc_alive() {
  pat="$1"
  for p in /proc/[0-9]*/cmdline; do
    c=$(tr '\0' ' ' < "$p" 2>/dev/null || true)
    case "$c" in *"$pat"*) return 0 ;; esac
  done
  return 1
}

while true; do
  [ -f /data/linuxplay/config.env ] && . /data/linuxplay/config.env
  MODE=$(cat /tmp/cp-mode 2>/dev/null | tr -d ' \r\n' || echo 'carplay')

  # 1. 常驻控制中心守护（两种模式下都必须在线，确保随时可切回）
  if ! proc_alive '/data/linuxplay/ctl-daemon.js'; then
    setsid sh /data/carplay/node.sh /data/linuxplay/ctl-daemon.js >/dev/null 2>&1 </dev/null &
  fi

  # 1.5 温和两段式蓝牙自动回连（独立进程，内部自动礼让已连接 / 原车蓝牙 / 配对模式）
  if [ -f /data/linuxplay/bt-autopage.sh ] && ! proc_alive '/data/linuxplay/bt-autopage.sh'; then
    setsid sh /data/linuxplay/bt-autopage.sh >/dev/null 2>&1 </dev/null &
  fi

  # 若用户正在原车蓝牙模式或热切换中，礼让 2 秒，绝不抢硬件
  if [ "$MODE" = "oem_bt" ] || [ "$MODE" = "switching" ]; then
    sleep 2
    continue
  fi

  # 2. 强制清理可能残留的孤儿进程（绝不动 bt_agent.pl / sdpd / ctl-daemon）
  pkill -9 -f 'linux-platform.pl bluetooth' 2>/dev/null || true
  pkill -9 -f 'engine/run.js' 2>/dev/null || true
  pkill -9 -f 'gst-launch-1.0' 2>/dev/null || true

  # 3. 蓝牙底座自愈：hci0 DOWN -> 自动恢复；bt_agent / sdpd 挂掉 -> 自动重启
  if ! hciconfig hci0 2>/dev/null | grep -q '\bUP\b'; then
    [ -x /data/linuxplay/bt-up.sh ] && sh /data/linuxplay/bt-up.sh >/dev/null 2>&1 || true
    sleep 1
  fi
  if ! proc_alive '/data/linuxplay/bt_agent.pl'; then
    setsid perl /data/linuxplay/bt_agent.pl >/tmp/ag.out 2>&1 </dev/null &
    sleep 1
  fi
  if ! proc_alive 'linux-platform.pl sdpd'; then
    setsid perl /data/linuxplay/linux-platform.pl sdpd >/tmp/sdp.log 2>&1 </dev/null &
    sleep 1
  fi

  # 4. 动态探测蓝牙适配器与目标手机（优先级：config.env -> names 最新 -> info 最新 -> 00:00:00:00:00:00）
  AD=$(cat /sys/class/bluetooth/hci0/address 2>/dev/null | tr -d ' \r\n' | tr 'a-f' 'A-F')
  TARGET_MAC="${IPHONE_MAC:-}"
  if [ -z "$TARGET_MAC" ] && [ -n "$AD" ] && [ -f "/var/lib/bluetooth/$AD/names" ]; then
    TARGET_MAC=$(awk '/^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}[ \t]+/{m=$1} END{print m}' "/var/lib/bluetooth/$AD/names" 2>/dev/null || true)
  fi
  if [ -z "$TARGET_MAC" ] && [ -n "$AD" ] && [ -d "/var/lib/bluetooth/$AD" ]; then
    for info in $(ls -1t "/var/lib/bluetooth/$AD"/*/info 2>/dev/null || true); do
      d=$(dirname "$info")
      m=$(basename "$d" | tr 'a-f' 'A-F')
      case "$m" in
        [0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F])
          TARGET_MAC="$m"
          break
          ;;
      esac
    done
  fi
  [ -z "$TARGET_MAC" ] && TARGET_MAC="00:00:00:00:00:00"

  # 5. 动态探测 5GHz 并发热点 + 无手机时自动刷新 BCM4339 BSS + 关闭省电
  sh /data/linuxplay/ap-no-internet.sh >/dev/null 2>&1 || true
  [ -f /tmp/cp-ap-state.env ] && . /tmp/cp-ap-state.env

  NET_IF="${CP_NET_IF:-wlan0}"
  USE_SSID="${CP_AP_SSID:-${CP_SSID:-}}"
  USE_BSSID="${CP_AP_BSSID:-}"
  USE_CH="${CP_AP_CH:-${CHANNEL:-149}}"
  USE_PASS="${CP_AP_PASS:-${CP_PASS:-}}"
  USE_MODE="hotspot"
  [ "$NET_IF" = "wlan0" ] && USE_MODE="lan"

  if [ -n "$USE_PASS" ] && ip -4 addr show "$NET_IF" 2>/dev/null | grep -q 'inet '; then
    CP_NET_IF="$NET_IF" CP_SSID="$USE_SSID" CP_PASS="$USE_PASS" CP_AP_BSSID="$USE_BSSID" CHANNEL="$USE_CH" \
      sh /data/carplay/node.sh /data/linuxplay/host3-ip31.js "$TARGET_MAC" "$USE_MODE" 86400 >> /tmp/eng.log 2>&1 || true
  fi
  sleep 2
done
