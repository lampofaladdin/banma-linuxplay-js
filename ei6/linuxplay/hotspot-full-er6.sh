#!/bin/sh
# hotspot-full-er6.sh — 荣威 ei6 适配版(基于 ER6 R3 脚本改)。一体化车机热点 CarPlay。
# 荣威 ei6: 借原厂 bt-service 灌 BCM4339 固件 → 停原厂栈 → hciattach 3Mbps 接管 hci0;
# 用原厂 P2P-GO 热点(IOV_JG196488, ch11, 192.168.198.1) + 原厂 DHCP, 跑 hotspot 模式 CarPlay。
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
echo "===== hotspot-full EI6-20261220 start $(date) ====="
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
lock=/tmp/ei6-carplay.lock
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
BT_MAC="${ER6_BT_MAC:-C4:BB:4C:0D:DF:EF}"
gpio=/sys/class/gpio/gpio176/value
att= low=0 stopped_factory=0 dns_pid=
wifi_rekeyed=0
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
  if [ "$wifi_rekeyed" = 1 ]; then
    $TO 15 systemctl start wifid.service >/dev/null 2>&1 || echo "WARN: wifid restart failed"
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
test -r /data/linuxplay/wpaq.pl || { echo "wpa control helper missing"; exit 1; }
for tool in /usr/bin/hcitool /usr/sbin/hciconfig /usr/sbin/hciattach /usr/bin/bt-service /usr/bin/wl; do
  [ -x "$tool" ] || { echo "missing $tool; factory unchanged"; exit 1; }
done
[ -r /usr/share/bluetooth-files/BCM4339_fw.hcd ] || { echo "Bluetooth firmware missing; factory unchanged"; exit 1; }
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
[ -z "$AP_SSID" ] && AP_SSID="IOV_JG196488"
AP_PASS="${ER6_AP_PASS:-88888888}"
AP_CH=$(printf '%s\n' "$AP_INFO" | sed -n 's/.*channel \([0-9][0-9]*\).*/\1/p' | head -1)
if [ -z "$AP_CH" ]; then
  # 本机 iw 3.11 对 P2P-GO 不打印 channel 行; 用 Broadcom wl 读当前信道(本机为 11)
  AP_CH=$(wl -i "$AP_IF" status 2>/dev/null | sed -n 's/.*Channel: *\([0-9][0-9]*\).*/\1/p' | head -1)
fi
if [ -z "$AP_CH" ]; then
  AP_CH="${ER6_AP_CHANNEL:-11}"
  echo "hotspot channel unavailable; using fallback $AP_CH"
fi
case "$AP_CH" in
  ''|*[!0-9]*|0*) echo "invalid hotspot channel"; exit 1 ;;
esac
if [ "${#AP_CH}" -gt 3 ] || [ "$AP_CH" -gt 233 ]; then
  echo "invalid hotspot channel"; exit 1
fi
echo "AP_IF=$AP_IF AP_SSID=$AP_SSID AP_CH=$AP_CH"

# ---- 热点重设密码(荣威 ei6 适配): 见脚本头说明 ----
rekey_hotspot() {
  $TO 12 systemctl stop wifid.service >/dev/null 2>&1
  sleep 1
  find_hotspot || { echo "rekey: hotspot iface missing after stop wifid"; return 1; }
  RK_IP=$(ifconfig "$AP_IF" 2>/dev/null | sed -n 's/.*inet addr:\([0-9.]*\).*/\1/p' | head -1)
  RK_CH=$AP_CH
  perl /data/linuxplay/wpaq.pl "IFNAME=wlan0 P2P_GROUP_REMOVE $AP_IF" >/dev/null 2>&1
  i=0; while [ $i -lt 40 ] && iw dev 2>/dev/null | grep -q "Interface $AP_IF"; do nap 100000; i=$((i+1)); done
  if [ "$RK_CH" -le 14 ]; then
    RK_FREQ=$((2407 + 5 * RK_CH))
  else
    RK_FREQ=$((5000 + 5 * RK_CH))
  fi
  REPLY=$(perl /data/linuxplay/wpaq.pl "IFNAME=wlan0 P2P_GROUP_ADD ssid=$AP_SSID passphrase=$AP_PASS freq=$RK_FREQ" 2>&1 | tr -d '\r\n')
  echo "rekey group add: $REPLY (ssid=$AP_SSID ch=$RK_CH freq=$RK_FREQ)"
  case "$REPLY" in OK*) ;; *) echo "rekey: P2P_GROUP_ADD failed"; return 1 ;; esac
  NEW_IF=
  i=0; while [ $i -lt 50 ]; do
    NEW_IF=$(ifconfig -a 2>/dev/null | sed -n 's/^\(p2p-wlan0-[0-9][0-9]*\).*/\1/p' | head -1)
    [ -n "$NEW_IF" ] && break
    nap 100000; i=$((i+1))
  done
  [ -n "$NEW_IF" ] || { echo "rekey: new hotspot iface not found"; return 1; }
  AP_IF=$NEW_IF
  if [ -n "$RK_IP" ]; then
    ifconfig "$AP_IF" "$RK_IP" netmask 255.255.255.0 up || { echo "rekey: ifconfig failed"; return 1; }
  fi
  sleep 1
  SSID2=$(iw dev "$AP_IF" info 2>/dev/null | sed -n 's/.*ssid //p' | head -1)
  echo "rekey done if=$AP_IF ip=$RK_IP ch=$RK_CH ssid=$SSID2"
  [ "$SSID2" = "$AP_SSID" ] || { echo "rekey: ssid mismatch ($SSID2)"; return 1; }
  wifi_rekeyed=1
  return 0
}
if [ "${ER6_NO_REKEY:-0}" != 1 ]; then
  mark "hotspot rekey start"
  if ! rekey_hotspot; then
    echo "hotspot rekey failed; restart wifid and abort"
    $TO 15 systemctl start wifid.service >/dev/null 2>&1
    exit 1
  fi
  mark "hotspot rekeyed"
fi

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

# ---- 1) 起 hci0: 借原厂栈灌固件(BCM4339) → 停原厂栈 → hciattach 3Mbps 接管 ----
# 荣威 ei6 与 ER6 的差异(本机实测):
#   - 蓝牙芯片 BCM4339(ER6 为 BCM4349B1); 复位脚 GPIO176=IP31_BT_REG_ON(ER6 为 GPIO169,
#     本机 GPIO169 是倒车信号输入, 绝对不能动)
#   - 本机 /usr/share/bluetooth-files/brcm_patchram_plus 带 --no2bytes, 但按 ER6 的
#     patchram 流程实测读不到芯片应答; 只有原厂用户态栈 /usr/bin/bt-service 能把 .hcd 灌进芯片
#     并把串口切到 3Mbps
#   - 因此: GPIO176 断电复位 → systemctl start bt.service 灌固件(约 25s) → 停掉 bt.service
#     释放 ttyS2 → hciattach -n -s 3000000 /dev/ttyS2 any 3000000 noflow 接管
#     (必须 -n 前台, 否则 fork 后 hci0 立即消失; stty 不认 3000000, 波特率由 hciattach 设置)
#   - 设备类别: 本机实测 0x0c0420(Car Audio) 会被 iOS 蓝牙列表隐藏, 用 0x200404(耳机类)
#     才能在 iPhone 设置→蓝牙 里看到 LinuxPlay 并配对(配对一次后手机会记住)
# 恢复标志先置 1 再尝试 stop: timeout 只能结束 systemctl 客户端, systemd 里的
# stop job 可能仍在排队——此刻 is-active 为真不能证明之后不会停。故 stop 一旦
# 尝试过就保持标志到退出, 由 restore 的有界 start 统一兜底; 不做单次状态豁免。
mark "bt init start"
stopped_factory=1
$TO 12 systemctl stop bt.service || { echo "stop factory returned error; restore on exit"; exit 1; }
nap 300000
mark "factory stopped"
# 确保 GPIO176 已导出(sysfs 导出不跨重启保留); 导出后默认是 in, 需改成 out
if [ ! -e /sys/class/gpio/gpio176 ]; then
  echo 176 > /sys/class/gpio/export 2>/dev/null
  nap 200000
fi
if [ -e /sys/class/gpio/gpio176/direction ]; then
  [ "$(cat /sys/class/gpio/gpio176/direction 2>/dev/null)" = "out" ] || echo out > /sys/class/gpio/gpio176/direction 2>/dev/null
fi
[ -e "$gpio" ] || { echo "BT reset gpio176 missing"; exit 1; }
# GPIO176 复位: 低电平保持 0.3s 断电, 高释放后等芯片 ROM 启动 0.8s
bt_reset() { low=1; echo 0 > "$gpio"; nap 300000; echo 1 > "$gpio"; low=0; nap 800000; }
ATT_BAUD=3000000
bt_down() {
  [ -z "$att" ] || { kill "$att" 2>/dev/null; sleep 1; kill -KILL "$att" 2>/dev/null; att=; }
  rm -f /sys/class/bluetooth/hci0 2>/dev/null
  return 0
}
bt_attach() {
  # hciattach 以 3Mbps 接管(芯片经原厂栈灌完固件后停在 3Mbps)
  /usr/sbin/hciattach -n -s 3000000 /dev/ttyS2 any 3000000 noflow >/tmp/hciattach-hotspot.log 2>&1 &
  att=$!
  i=0; while [ $i -lt 150 ] && [ ! -e /sys/class/bluetooth/hci0 ]; do nap 100000; i=$((i+1)); done
  [ -e /sys/class/bluetooth/hci0 ] || { echo "hci0 not created"; return 1; }
  $TO 15 /usr/sbin/hciconfig hci0 up || { echo "hci0 up failed"; return 1; }
  return 0
}
bt_bringup() {
  bt_reset
  mark "bt reset"
  # 借原厂栈灌固件: bt-service 把 BCM4339 .hcd 写进芯片并把串口切到 3Mbps
  $TO 15 systemctl unmask bt.service >/dev/null 2>&1
  $TO 20 systemctl start bt.service || { echo "start vendor bt for fw load failed"; return 1; }
  sleep 25
  echo "vendor firmware load wait done"
  # 停原厂栈, 释放 ttyS2(芯片此时已在 3Mbps、固件已加载)
  $TO 15 systemctl stop bt.service >/dev/null 2>&1
  killall bt-service 2>/dev/null
  sleep 2
  bt_attach || return 1
  CUR=$(/usr/sbin/hciconfig hci0 | sed -n 's/.*BD Address: \([0-9A-F:]*\).*/\1/p')
  REV=$(/usr/sbin/hciconfig -a 2>/dev/null | sed -n 's/.*Revision: \(0x[0-9a-fA-F]*\).*/\1/p' | head -1)
  echo "hci0 mac=$CUR rev=$REV baud=$ATT_BAUD"
  case "$REV" in
    ""|0x0|0x000|0x0000) echo "BT firmware not loaded (rev=$REV)"; return 1 ;;
  esac
  return 0
}
if ! bt_bringup; then
  echo "bt bringup attempt 1 failed; retry once"
  bt_down
  mark "bt retry"
  bt_bringup || { echo "BT BRINGUP FAILED"; exit 1; }
fi
[ "$CUR" != "$BT_MAC" ] && { echo "MAC mismatch (got $CUR want $BT_MAC)"; exit 1; }
mark "hci0 up"
$TO 5 /usr/sbin/hciconfig hci0 class "${ER6_BT_CLASS:-0x200404}" || exit 1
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
