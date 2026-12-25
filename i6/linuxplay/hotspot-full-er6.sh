#!/bin/sh
# hotspot-full-er6.sh — 2018 荣威 i6 / 斑马 3.1 适配版（基于 ER6 日常增量包）
# 蓝牙由本车 bt-boot.sh 起 hci0；网络走 hotspot 模式（iPhone 加入车机 P2P-GO 热点）。
# 保留 ER6 的独占锁、阶段计时、agent/sdpd、daily 自动重连与恢复框架。
# 安全约束: 任何副作用前先拿独占锁; 退出只回收本次拥有的资源(记录的 PID),
#           不做全局 killall/泛匹配杀进程/无条件清锁。
umask 077
# ExecStop runs before systemd signals the whole service group. Let the
# launcher tell its own session to restore Bluetooth, even on old systemd.
if [ "${1:-}" = --stop-launcher ]; then
  case "${MAINPID:-}" in ''|0*|1|*[!0-9]*) exit 0 ;; esac
  kill -TERM "$MAINPID" 2>/dev/null || exit 0
  while kill -0 "$MAINPID" 2>/dev/null; do sleep 1; done
  exit 0
fi
LOG=/data/linuxplay/hotspot-full.log
exec >>"$LOG" 2>&1
echo "===== hotspot-full i6-20261223 start $(date) ====="
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
if timeout -t 1 true 2>/dev/null; then TO="timeout -t"
elif timeout 1 true 2>/dev/null; then TO="timeout"
else echo "no supported timeout command; factory unchanged"; exit 1
fi
# 阶段计时: 车机 /proc/uptime 单调时钟(秒)。日志里 [t+Ns] 用于测启动耗时。
T0=$(cut -d' ' -f1 /proc/uptime 2>/dev/null | cut -d. -f1)
mark() { [ -n "$T0" ] && echo "[t+$(( $(cut -d' ' -f1 /proc/uptime 2>/dev/null | cut -d. -f1) - T0 ))s] $*" || echo "$*"; }
# 短等待: 车机有 /bin/usleep; 测试环境无 usleep 时退回 sleep
nap() { usleep "$1" 2>/dev/null || sleep 1; }

# ---- 0) 独占锁(先于一切副作用)。锁内 owner=本脚本 PID, stop 文件用于请求退出。
# 无 flock 等串行化原语时, 任何"读旧 owner→按固定路径删/建"都有 TOCTOU:
# 两个回收者可能互相把对方刚发布的新锁删掉。故:
#   - 归属不明(无 owner 文件/内容为空) => 拒绝, 不偷锁;
#   - owner 存活 => 拒绝;
#   - owner 已死(陈旧锁) => 安全退出并提示人工核验, 绝不自动删除;
# 只有本次 mkdir 成功且发布 owner 成功才置 we_own=1, 退出时只清自己拥有的锁。
lock=/tmp/er6-carplay.lock
we_own=0
if ! mkdir "$lock" 2>/dev/null; then
  owner=""
  [ -f "$lock/owner" ] && owner=$(cat "$lock/owner" 2>/dev/null)
  if [ -z "$owner" ]; then
    echo "lock exists without published owner; ownership unknown, refuse"; exit 1
  fi
  if kill -0 "$owner" 2>/dev/null; then
    echo "another session owns lock (pid=$owner); abort"; exit 1
  fi
  echo "stale lock from dead pid=$owner; NOT auto-removing (no reliable serialization). verify no live holder then remove $lock manually"; exit 1
fi
if ! echo $$ > "$lock/owner" 2>/dev/null; then
  echo "owner publish failed"; rmdir "$lock" 2>/dev/null; exit 1
fi
we_own=1

WIDTH="${ER6_WIDTH:-960}"
HEIGHT="${ER6_HEIGHT:-1280}"
BT_MAC=$(printf '%s' "${ER6_BT_MAC:-}" | tr 'a-f' 'A-F')
[ -n "$BT_MAC" ] || { echo "ER6_BT_MAC missing"; exit 1; }
att= stopped_factory=0
agent= sdp= host=
restore() {
  rc=$?
  trap - EXIT HUP INT TERM
  set +e
  # 只回收本次启动的进程
  for pid in $host $sdp $agent; do kill -TERM "$pid" 2>/dev/null; done
  sleep 1
  for pid in $host $sdp $agent; do kill -KILL "$pid" 2>/dev/null; done
  [ -z "$att" ] || { kill "$att" 2>/dev/null; sleep 1; kill -KILL "$att" 2>/dev/null; }
  if [ "$we_own" = 1 ]; then
    rm -f "$lock/owner" "$lock/stop"
    rmdir "$lock" 2>/dev/null
  fi
  echo "hotspot-full ended rc=$rc $(date)"
  exit "$rc"
}
trap restore EXIT
trap 'exit 1' HUP INT TERM

daily=0
if [ "${1:-}" = "--daily" ]; then daily=1; fi
session_seconds=3600
if [ "$daily" = 1 ]; then
  session_seconds=0
  export ER6_DAILY=1
  # 首帧等待: 冷启动后用户/手机可能几十秒到几分钟才连上, 60s 太短(实测 iPhone 约 90s 后才 SDP)。
  export ER6_FIRST_FRAME_WAIT="${ER6_FIRST_FRAME_WAIT:-600}"
fi

# ---- 前置检查(无副作用) ----
for dimension in "$WIDTH" "$HEIGHT"; do
  case "$dimension" in
    ''|*[!0-9]*|0*) echo "invalid CarPlay width or height"; exit 1 ;;
  esac
  [ "${#dimension}" -le 4 ] || { echo "invalid CarPlay width or height"; exit 1; }
done
MAC=$(sed -n 's/^MAC=//p' /data/linuxplay/target.conf | head -1 | tr 'a-f' 'A-F')
case "$MAC" in
  [0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]) ;;
  *) echo "target phone Bluetooth address missing or invalid"; exit 1 ;;
esac
bridge=/data/linuxplay/linux-platform-er6.pl
test -x "$bridge" || { echo "bridge missing"; exit 1; }
test -x /data/carplay/node.sh || { echo "node.sh missing"; exit 1; }
test -r /data/linuxplay/host_er6.js || { echo "CarPlay host missing"; exit 1; }
test -r /data/linuxplay/bt_agent-er6.pl || { echo "pairing agent missing"; exit 1; }
for tool in /usr/bin/hcitool /usr/sbin/hciconfig /usr/sbin/hciattach /usr/share/bluetooth-files/brcm_patchram_plus; do
  [ -x "$tool" ] || { echo "missing $tool"; exit 1; }
done
[ -r /usr/share/bluetooth-files/BCM4339_fw.hcd ] || { echo "Bluetooth firmware missing"; exit 1; }
$TO 3 "$bridge" sdptest >/dev/null || { echo "sdptest failed"; exit 1; }
[ -x /data/linuxplay/bt-boot.sh ] || { echo "bt-boot.sh missing"; exit 1; }

# ---- 0.5) 开机首次清僵尸配对密钥(阶段 K 保证性自愈) ----
# /data/linuxplay/keys.db 是持久化的: 上次开机残留的 LinkKey 会让 agent
# LinkKeyReq HIT 直接复用旧密钥, iPhone 只重建 ACL 加密链路、认为 CarPlay
# 会话还活着, 于是不再发起新的 iAP2 握手, 表现为「开机后 CarPlay 不自动连接」。
# /tmp 是 tmpfs, 开机后标记自动消失, 所以下面只在开机后第一次会话清一次;
# daily-er6-respawn 的 5s 重拉不会重复清, 也不会打断已出图的 CarPlay。
# 本段位于 bt-boot.sh 之前(hci0 尚未起), 开机时无 ACL 需断开。
# 设 ER6_BOOT_KEY_CLEAR=0 可临时关闭该自愈。
if [ "${ER6_BOOT_KEY_CLEAR:-1}" = 1 ] && [ ! -f /tmp/.lp_boot_clear ]; then
  mkdir -p /data/backup-orig
  cp /data/linuxplay/keys.db "/data/backup-orig/keys.db.boot-clear-$(date +%m%d-%H%M)" 2>/dev/null
  : > /data/linuxplay/keys.db
  : > /tmp/.lp_boot_clear
  echo "boot key clear: forced fresh SSP on this boot (mark=/tmp/.lp_boot_clear)"
else
  echo "boot key clear: skipped (mark present or disabled)"
fi

# ---- 1) 起 hci0: 本车适配，复用实车验证过的 bt-boot.sh ----
# 本车为 BCM4339_fw.hcd / 3000000 / 无 GPIO169；ER6 的 GPIO 复位与
# --bd_addr --no2bytes --use_baudrate_for_download 均不适用，整段交给 bt-boot.sh。
mark "bt init start (i6 bt-boot)"
/bin/sh /data/linuxplay/bt-boot.sh
hciconfig hci0 >/dev/null 2>&1 || { echo "hci0 missing after bt-boot"; exit 1; }
CUR=$(/usr/sbin/hciconfig hci0 | sed -n 's/.*BD Address: \([0-9A-F:]*\).*/\1/p')
echo "hci0 mac=$CUR"
[ "$CUR" != "$BT_MAC" ] && { echo "MAC mismatch (expect $BT_MAC)"; exit 1; }
mark "hci0 up (bt-boot: class/name/piscan/SSP already set)"

# ---- 2) hotspot 模式: iPhone 加入原厂 P2P-GO 热点, 不依赖电脑 ----
# nettoold 每次开机都会用随机密钥重新生成 hostapd*.conf/softap.conf。
# 本车环境使用独立的 ap_pass.sh 幂等恢复热点凭据；它设置的密码必须与 ER6_AP_PASS 一致。
# 原厂 nettoold/dnsmasq 已占 67 端口并为 P2P-GO 提供 DHCP, 直接复用不抢端口。
if [ -x /data/linuxplay/ap_pass.sh ]; then
  /data/linuxplay/ap_pass.sh || echo "ap_pass: non-fatal, continuing"
fi
find_hotspot() {
  for cand in ${ER6_AP_IF:-$(ifconfig -a 2>/dev/null | sed -n 's/^\(p2p-wlan0-[0-9][0-9]*\).*/\1/p')}; do
    if iw dev "$cand" info 2>/dev/null | grep -q 'type P2P-GO'; then
      AP_IF="$cand"; return 0
    fi
  done
  return 1
}
find_hotspot || { echo "no P2P-GO hotspot interface; factory unchanged"; exit 1; }
AP_INFO=$(iw dev "$AP_IF" info 2>/dev/null) || { echo "cannot read $AP_IF"; exit 1; }
AP_SSID=$(printf '%s\n' "$AP_INFO" | sed -n 's/.*ssid //p' | head -1)
[ -n "$AP_SSID" ] || { echo "cannot determine P2P-GO SSID"; exit 1; }
AP_PASS="${ER6_AP_PASS:-}"
[ -n "$AP_PASS" ] || { echo "ER6_AP_PASS missing"; exit 1; }
AP_CH=$(printf '%s\n' "$AP_INFO" | sed -n 's/.*channel \([0-9][0-9]*\).*/\1/p' | head -1)
if [ -z "$AP_CH" ]; then
  AP_CH=$(sed -n 's/^channel=//p' /keyinfo/misc/wifi/hostapd.conf 2>/dev/null | head -1)
  AP_CH="${AP_CH:-149}"
  echo "hotspot channel from iw unavailable; using $AP_CH"
fi
case "$AP_CH" in
  ''|*[!0-9]*|0*) echo "invalid hotspot channel"; exit 1 ;;
esac
AP_IP=$(ifconfig "$AP_IF" 2>/dev/null | sed -n 's/.*inet addr:\([0-9.]*\).*/\1/p' | head -1)
[ -n "$AP_IP" ] && [ "$AP_IP" != "0.0.0.0" ] || { echo "$AP_IF has no factory IP; cannot reuse factory DHCP"; exit 1; }
echo "hotspot mode if=$AP_IF ssid=$AP_SSID ip=$AP_IP ch=$AP_CH pass configured (reuse factory DHCP)"

# ---- 3) CarPlay 栈 (hotspot 模式, i6 适配)。不用 setsid(busybox 会 fork, $! 失真)。 ----
perl /data/linuxplay/bt_agent-er6.pl "$MAC" </dev/null >/tmp/ag.out 2>&1 &
agent=$!
perl "$bridge" sdpd </dev/null >/tmp/sdp.log 2>&1 &
sdp=$!
nap 200000
kill -0 "$agent" || { echo "agent died"; exit 1; }
kill -0 "$sdp" || { echo "sdpd died"; exit 1; }
mark "agent+sdpd launched"
ER6_WIFI_PASSWORD="$AP_PASS" ER6_WIRELESS_MODE=hotspot ER6_NET_IF="$AP_IF" ER6_CHANNEL="$AP_CH" \
  NODE_OPTIONS="--require /data/linuxplay/logkeep.js --require /data/linuxplay/udpshim.js" \
  ER6_FIRST_FRAME_WAIT="${ER6_FIRST_FRAME_WAIT:-600}" \
  ER6_AEC="${ER6_AEC:-1}" \
  ER6_FPS="${ER6_FPS:-30}" \
  /data/carplay/node.sh /data/linuxplay/host_er6.js "$MAC" "$AP_SSID" '' "$session_seconds" "$WIDTH" "$HEIGHT" </dev/null >/tmp/eng.log 2>&1 &
host=$!
echo "CarPlay host pid=$host mode=hotspot if=$AP_IF ssid=$AP_SSID size=${WIDTH}x${HEIGHT}"
if [ "$daily" = 1 ]; then
  # 只呼叫已配置的手机；手机也可能同时主动接入，呼叫失败不拆已有连接。
  # 关键: 仅 cc 只建立未认证 ACL, iPhone 几秒后会主动断开; 必须随后 auth + enc 1,
  # 链路成为 AUTH ENCRYPT 后 iPhone 才会自动发起 CarPlay 的 SDP/RFCOMM。
  # (手动在 iPhone 蓝牙列表点 LinuxPlay 时是 iPhone 自己完成认证, 所以手动能连。)
  i=0
  while [ $i -lt 3 ]; do
    connections=$(/usr/bin/hcitool con 2>/dev/null | tr 'a-f' 'A-F')
    case "$connections" in
      *"$MAC"*AUTH*ENCRYPT*) break ;;
    esac
    case "$connections" in
      *"$MAC"*) ;;
      *) $TO 5 /usr/bin/hcitool cc "$MAC" >/dev/null 2>&1 || echo "Bluetooth call failed or unsupported; still listening" ;;
    esac
    nap 200000
    $TO 5 /usr/bin/hcitool auth "$MAC" >/dev/null 2>&1 || true
    nap 200000
    $TO 5 /usr/bin/hcitool enc "$MAC" 1 >/dev/null 2>&1 || true
    nap 400000
    connections=$(/usr/bin/hcitool con 2>/dev/null | tr 'a-f' 'A-F')
    case "$connections" in
      *"$MAC"*AUTH*ENCRYPT*) break ;;
    esac
    i=$((i+1))
  done
  mark "daily cc/auth/enc done"
fi
while kill -0 "$host" 2>/dev/null; do
  [ ! -f "$lock/stop" ] || exit 0
  for pid in "$agent" "$sdp" "$att"; do
    [ -n "$pid" ] || continue   # 复用原厂 DHCP 时 dns_pid 为空
    kill -0 "$pid" 2>/dev/null || { echo "session process $pid exited"; exit 1; }
  done
  sleep 1
done
wait "$host"
