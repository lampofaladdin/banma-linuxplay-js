#!/bin/sh
# hotspot-full-er6.sh — 一体化车机热点 CarPlay。
# 自己起 hci0(patchram+attach), 用 P2P-GO 热点+dnsmasq, 跑 hotspot 模式 CarPlay。
# wlan0 保持连 iPhone 热点(调试通道)。退出时恢复原厂蓝牙。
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
echo "===== hotspot-full ER6-20261215-R3 start $(date) ====="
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

AP_IF="${ER6_AP_IF:-}"
AP_IP="${ER6_AP_IP:-192.168.161.1}"
AP_NET="${ER6_AP_NET:-192.168.161}"
WIDTH="${ER6_WIDTH:-960}"
HEIGHT="${ER6_HEIGHT:-1280}"
BT_MAC="${ER6_BT_MAC:-C4:BB:4C:1A:06:BF}"
gpio=/sys/class/gpio/gpio169/value
att= low=0 stopped_factory=0 dns_pid=
agent= sdp= host=
orig_ap_ip= ip_changed=0
restore() {
  rc=$?
  trap - EXIT HUP INT TERM
  set +e
  # 只回收本次启动的进程
  for pid in $host $sdp $agent; do kill -TERM "$pid" 2>/dev/null; done
  sleep 1
  for pid in $host $sdp $agent; do kill -KILL "$pid" 2>/dev/null; done
  [ -z "$att" ] || { kill "$att" 2>/dev/null; sleep 1; kill -KILL "$att" 2>/dev/null; }
  [ -z "$dns_pid" ] || kill "$dns_pid" 2>/dev/null
  # 若本会话改过热点接口 IP, 恢复原值(不能留改动的网络参数)
  if [ "$ip_changed" = 1 ] && [ -n "$AP_IF" ]; then
    if [ -n "$orig_ap_ip" ]; then
      ifconfig "$AP_IF" "$orig_ap_ip" netmask 255.255.255.0 up 2>/dev/null
    else
      ifconfig "$AP_IF" 0.0.0.0 2>/dev/null
    fi
  fi
  if [ "$low" = 1 ]; then echo 1 > "$gpio" 2>/dev/null; fi
  if [ "$stopped_factory" = 1 ]; then
    # start 命令失败 或 服务未 active 都算恢复失败 => 非零退出码
    if systemctl list-jobs 2>/dev/null | grep -q 'shutdown[.]target[[:space:]]*start'; then
      echo "system is shutting down; leave factory Bluetooth to the next boot"
    elif ! $TO 15 systemctl start bt.service; then
      echo "RESTORE FAILED (start command error)"
      rc=2
    elif ! systemctl is-active --quiet bt.service; then
      echo "RESTORE FAILED (service not active)"
      rc=2
    fi
  fi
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
  [ -x "$tool" ] || { echo "missing $tool; factory unchanged"; exit 1; }
done
[ -r /usr/share/bluetooth-files/BCM4349B1_fw.hcd ] || { echo "Bluetooth firmware missing; factory unchanged"; exit 1; }
$TO 3 "$bridge" sdptest >/dev/null || { echo "sdptest failed"; exit 1; }
# P2P-GO 接口名每次重建会变(p2p-wlan0-0/1/...), 动态发现
find_hotspot() {
  for cand in ${ER6_AP_IF:-$(ifconfig -a 2>/dev/null | sed -n 's/^\(p2p-wlan0-[0-9][0-9]*\).*/\1/p')}; do
    if iw dev "$cand" info 2>/dev/null | grep -q 'type P2P-GO'; then
      AP_IF="$cand"; return 0
    fi
  done
  return 1
}
waited=0
until systemctl is-active --quiet bt.service && find_hotspot; do
  # 冷启动时 multi-user.target 的服务并行启动, 原厂蓝牙/热点就绪可能晚于 60 秒;
  # daily 最多等 180 秒(只等待不改原厂), 仍不就绪则放弃本次等下次开机/长按 MENU。
  if [ "$daily" = 0 ] || [ "$waited" -ge 180 ]; then
    echo "factory Bluetooth or hotspot not ready; leaving factory unchanged"; exit 1
  fi
  sleep 2
  waited=$((waited + 2))
done
[ -e /sys/class/bluetooth/hci0 ] && { echo "hci0 already exists"; exit 1; }
AP_INFO=$(iw dev "$AP_IF" info 2>/dev/null) || { echo "cannot read hotspot interface $AP_IF"; exit 1; }
printf '%s\n' "$AP_INFO" | grep -q 'type P2P-GO' || { echo "interface $AP_IF is not a P2P-GO hotspot"; exit 1; }
AP_SSID=$(printf '%s\n' "$AP_INFO" | sed -n 's/.*ssid //p' | head -1)
[ -z "$AP_SSID" ] && AP_SSID="IOV_LG095386"
AP_PASS="${ER6_AP_PASS:-88888888}"
AP_CH=$(printf '%s\n' "$AP_INFO" | sed -n 's/.*channel \([0-9][0-9]*\).*/\1/p' | head -1)
if [ -z "$AP_CH" ]; then
  AP_CH="${ER6_AP_CHANNEL:-149}"
  echo "hotspot channel unavailable; using fallback $AP_CH"
fi
case "$AP_CH" in
  ''|*[!0-9]*|0*) echo "invalid hotspot channel"; exit 1 ;;
esac
if [ "${#AP_CH}" -gt 3 ] || [ "$AP_CH" -gt 233 ]; then
  echo "invalid hotspot channel"; exit 1
fi
echo "AP_IF=$AP_IF AP_SSID=$AP_SSID AP_CH=$AP_CH"

# 0 = DHCP port in use; 1 = free; 2 = could not inspect it.
check_dhcp_port() {
  if listeners=$(netstat -lun 2>/dev/null); then
    printf '%s\n' "$listeners" | grep -q ':67[[:space:]]'
    return $?
  fi
  [ -r /proc/net/udp ] || return 2
  for table in /proc/net/udp /proc/net/udp6; do
    [ -e "$table" ] || continue
    [ -r "$table" ] || return 2
    while read -r slot local_address rest; do
      case "$local_address" in *:0043) return 0 ;; esac
    done < "$table" || return 2
  done
  return 1
}
dhcp_state=0
check_dhcp_port || dhcp_state=$?
if [ "$dhcp_state" -gt 1 ]; then echo "cannot inspect DHCP port; factory unchanged"; exit 1; fi
if [ "$dhcp_state" = 1 ] && ! which dnsmasq >/dev/null 2>&1; then
  echo "DHCP port free but dnsmasq missing; factory unchanged"; exit 1
fi

# ---- 1) 起 hci0: 停原厂→GPIO复位→patchram(--no2bytes)→attach→up ----
# 恢复标志先置 1 再尝试 stop: timeout 只能结束 systemctl 客户端, systemd 里的
# stop job 可能仍在排队——此刻 is-active 为真不能证明之后不会停。故 stop 一旦
# 尝试过就保持标志到退出, 由 restore 的有界 start 统一兜底; 不做单次状态豁免。
mark "bt init start"
stopped_factory=1
$TO 12 systemctl stop bt.service || { echo "stop factory returned error; restore on exit"; exit 1; }
nap 300000
mark "factory stopped"
# GPIO169 复位: 低电平保持 0.3s(规格只需毫秒级), 高释放后等芯片 ROM 启动 0.8s
bt_reset() { low=1; echo 0 > "$gpio"; nap 300000; echo 1 > "$gpio"; low=0; nap 800000; }
bt_reset
mark "bt reset"
# 固件下载: 先试 --use_baudrate_for_download + 921600(389 条 HCD 命令约快 8 倍);
# 失败/末条 CC 缺失则 GPIO 复位回 ROM 115200 重跑旧流程(保守回退)。
bt_patchram() {
  _baud=$1; _tmo=$2; shift 2
  prc=0
  $TO "$_tmo" /usr/share/bluetooth-files/brcm_patchram_plus -d \
    --patchram /usr/share/bluetooth-files/BCM4349B1_fw.hcd \
    --baudrate "$_baud" --bd_addr "$BT_MAC" --no2bytes "$@" \
    /dev/ttyS2 > /tmp/prp-hotspot.log 2>&1 || prc=$?
  echo "patchram[$_baud] rc=$prc"
  [ "$prc" -eq 0 ] && grep -q '04 0e 04 01 4e fc 00' /tmp/prp-hotspot.log
}
ATT_BAUD=115200
if bt_patchram 921600 20 --use_baudrate_for_download; then
  ATT_BAUD=921600
  mark "patchram fast(921600) ok"
else
  echo "fast baud patchram failed; retry 115200"
  bt_reset
  if ! bt_patchram 115200 90; then echo "PATCHRAM FAILED"; exit 1; fi
  mark "patchram(115200) ok"
fi
# hciattach 以芯片当前波特率接管串口(高波特率下载后芯片停在 921600)
/usr/sbin/hciattach -n /dev/ttyS2 any "$ATT_BAUD" flow &
att=$!
i=0; while [ $i -lt 30 ] && [ ! -e /sys/class/bluetooth/hci0 ]; do nap 100000; i=$((i+1)); done
$TO 15 /usr/sbin/hciconfig hci0 up || { echo "hci0 up failed"; exit 1; }
CUR=$(/usr/sbin/hciconfig hci0 | sed -n 's/.*BD Address: \([0-9A-F:]*\).*/\1/p')
echo "hci0 mac=$CUR baud=$ATT_BAUD"
if [ "$CUR" != "$BT_MAC" ] && [ "$ATT_BAUD" != 115200 ]; then
  # 高波特率链路异常(通信错乱会读不到 MAC): 回收 hciattach, GPIO 复位后走 115200
  echo "hci0 MAC mismatch at $ATT_BAUD; fallback 115200"
  kill "$att" 2>/dev/null; sleep 1; kill -KILL "$att" 2>/dev/null; att=
  bt_reset
  if ! bt_patchram 115200; then echo "PATCHRAM FAILED"; exit 1; fi
  ATT_BAUD=115200
  /usr/sbin/hciattach -n /dev/ttyS2 any "$ATT_BAUD" flow &
  att=$!
  i=0; while [ $i -lt 30 ] && [ ! -e /sys/class/bluetooth/hci0 ]; do nap 100000; i=$((i+1)); done
  $TO 15 /usr/sbin/hciconfig hci0 up || { echo "hci0 up failed"; exit 1; }
  CUR=$(/usr/sbin/hciconfig hci0 | sed -n 's/.*BD Address: \([0-9A-F:]*\).*/\1/p')
  echo "hci0 mac=$CUR baud=$ATT_BAUD (fallback)"
fi
[ "$CUR" != "$BT_MAC" ] && { echo "MAC mismatch"; exit 1; }
mark "hci0 up"
$TO 5 /usr/sbin/hciconfig hci0 class 0x0c0420 || exit 1
$TO 5 /usr/sbin/hciconfig hci0 name LinuxPlay || exit 1
$TO 5 /usr/sbin/hciconfig hci0 piscan || exit 1
/usr/bin/hcitool cmd 0x03 0x0056 0x01 >/dev/null 2>&1
SSP=$(/usr/bin/hcitool cmd 0x03 0x0055 2>/dev/null | tr -d ' \n')
case "$SSP" in *01550C0001*) echo "SSP OK";; *) echo "SSP not enabled"; exit 1;; esac
mark "hci configured"

# ---- 2) 热点接口 + DHCP ----
# 原厂 nettoold 管理的系统 dnsmasq 可能占着 0.0.0.0:67(其 192.168.127.x 范围
# 正对应热点接口原厂 IP 192.168.127.1)。不杀原厂进程、不抢端口:
#   - 67 被占: 保留接口原 IP, 复用原厂 DHCP(引擎/发现用该 IP);
#   - 67 空闲: 设 192.168.161.1 并自建 dnsmasq(退出只杀本次 PID, 恢复原 IP)。
orig_ap_ip=$(ifconfig "$AP_IF" 2>/dev/null | sed -n 's/.*inet addr:\([0-9.]*\).*/\1/p' | head -1)
dhcp_state=0
check_dhcp_port || dhcp_state=$?
if [ "$dhcp_state" -gt 1 ]; then echo "cannot recheck DHCP port"; exit 1; fi
if [ "$dhcp_state" = 0 ]; then
  if [ -z "$orig_ap_ip" ] || [ "$orig_ap_ip" = "0.0.0.0" ]; then
    echo "port 67 busy and $AP_IF has no factory IP; cannot reuse factory DHCP"; exit 1
  fi
  AP_IP="$orig_ap_ip"
  AP_NET=$(printf '%s' "$AP_IP" | sed 's/\.[0-9]*$//')
  echo "reuse factory DHCP on $AP_IF (ip=$AP_IP net=$AP_NET, port 67 occupied)"
else
  if [ "$orig_ap_ip" != "$AP_IP" ]; then
    ifconfig "$AP_IF" "$AP_IP" netmask 255.255.255.0 up || { echo "AP iface fail"; exit 1; }
    ip_changed=1
  else
    ifconfig "$AP_IF" "$AP_IP" netmask 255.255.255.0 up || { echo "AP iface fail"; exit 1; }
  fi
  dnsmasq --keep-in-foreground --interface="$AP_IF" --bind-interfaces \
    --dhcp-range="${AP_NET}.100,${AP_NET}.200,255.255.255.0,12h" \
    --dhcp-option=3,"$AP_IP" --dhcp-option=6,"$AP_IP" \
    --port=0 --log-dhcp --log-facility=/data/linuxplay/dnsmasq.log &
  dns_pid=$!
  nap 200000
  kill -0 "$dns_pid" || { echo "dnsmasq died (port busy?)"; exit 1; }
  echo "hotspot $AP_IF=$AP_IP dnsmasq pid=$dns_pid"
fi

# ---- 3) CarPlay 栈 (hotspot 模式)。不用 setsid(busybox 会 fork, $! 失真)。 ----
perl /data/linuxplay/bt_agent-er6.pl "$MAC" </dev/null >/tmp/ag.out 2>&1 &
agent=$!
perl "$bridge" sdpd </dev/null >/tmp/sdp.log 2>&1 &
sdp=$!
nap 200000
kill -0 "$agent" || { echo "agent died"; exit 1; }
kill -0 "$sdp" || { echo "sdpd died"; exit 1; }
mark "agent+sdpd launched"
ER6_WIFI_PASSWORD="$AP_PASS" ER6_WIRELESS_MODE=hotspot ER6_NET_IF="$AP_IF" ER6_CHANNEL="$AP_CH" \
  ER6_FIRST_FRAME_WAIT="${ER6_FIRST_FRAME_WAIT:-600}" \
  ER6_AEC="${ER6_AEC:-1}" \
  ER6_FPS="${ER6_FPS:-60}" \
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
  for pid in "$agent" "$sdp" "$dns_pid" "$att"; do
    [ -n "$pid" ] || continue   # 复用原厂 DHCP 时 dns_pid 为空
    kill -0 "$pid" 2>/dev/null || { echo "session process $pid exited"; exit 1; }
  done
  sleep 1
done
wait "$host"
