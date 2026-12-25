#!/bin/sh
# ap-no-internet.sh (v7) — 零写死、原子写入、高稳定全动态热点探测
# 接口 / 网段 / wpa_ctrl 路径 / SSID / BSSID / 2.4G&5G 信道 / 明文密码 全部实时读取，失败时安全回退并写日志
set -u
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

CONF="/data/linuxplay/config.env"
[ -f "$CONF" ] && . "$CONF"

LOG="/data/linuxplay/ap.log"
echo "=== ap-no-internet v7 start $(date) ===" > "$LOG"

# 1. 动态发现原厂并发热点接口 p2p-wlan0-*
P2P_IF=""
AP_IP=""
i=0
while [ "$i" -lt 25 ]; do
  P2P_IF=$(iw dev 2>/dev/null | awk '/Interface p2p-wlan0-/{print $2; exit}')
  if [ -n "$P2P_IF" ]; then
    AP_IP=$(ip -4 addr show "$P2P_IF" 2>/dev/null | awk '/inet /{print $2}' | cut -d/ -f1 | head -n 1)
    [ -n "$AP_IP" ] && break
  fi
  sleep 1
  i=$((i + 1))
done

if [ -z "$P2P_IF" ]; then
  echo "ERROR: p2p-wlan0-* not found" | tee -a "$LOG"
  exit 1
fi

# 强制 mDNS 多播路由 (224.0.0.0/4) 走 p2p-wlan0-0，防止默认路由 wlan0 抢走 CarPlay Bonjour 发现包
ip route replace 224.0.0.0/4 dev "$P2P_IF" 2>/dev/null || true

# 关闭 P2P-GO 省电模式，并在每次无手机连入时自适应设置 5GHz 频宽 + 执行干净 BSS 重置（已连入手机时绝不打断）：
# 避开 BCM4339 (wl0: Aug 11 2018) 容易触发 "Unable to join" 的 80MHz VHT，默认按 40MHz -> 20MHz 自适应协商（可在 config.env 用 CP_AP_BW='20' 锁定）。
iw dev "$P2P_IF" set power_save off 2>/dev/null || true
WL_BIN="/usr/bin/wl"
if [ -x "$WL_BIN" ]; then
  if [ "${FORCE_BSS_RESET:-0}" = "1" ] || ! "$WL_BIN" -i "$P2P_IF" assoclist 2>/dev/null | grep -q 'assoclist'; then
    CUR_CH_NUM=$("$WL_BIN" -i "$P2P_IF" chanspec 2>/dev/null | awk -F'[/ ]' '{print $1}' | grep -E '^[0-9]+$' | head -n 1 || true)
    WANT_BW="${CP_AP_BW:-auto}"
    [ "${FORCE_BW_20:-0}" = "1" ] && WANT_BW="20"
    "$WL_BIN" -i "$P2P_IF" bss down 2>/dev/null || true
    sleep 1
    if [ -n "$CUR_CH_NUM" ]; then
      if [ "$WANT_BW" = "auto" ]; then
        "$WL_BIN" -i "$P2P_IF" chanspec "${CUR_CH_NUM}/40" 2>/dev/null || "$WL_BIN" -i "$P2P_IF" chanspec "${CUR_CH_NUM}/20" 2>/dev/null || true
      else
        "$WL_BIN" -i "$P2P_IF" chanspec "${CUR_CH_NUM}/${WANT_BW}" 2>/dev/null || "$WL_BIN" -i "$P2P_IF" chanspec "${CUR_CH_NUM}/20" 2>/dev/null || true
      fi
    fi
    "$WL_BIN" -i "$P2P_IF" bss up 2>/dev/null || true
    iw dev "$P2P_IF" set power_save off 2>/dev/null || true
    GOT_CH=$("$WL_BIN" -i "$P2P_IF" chanspec 2>/dev/null | head -n 1 || true)
    echo "BSS_REFRESHED: $P2P_IF req=${CUR_CH_NUM:-keep}/${WANT_BW} actual=${GOT_CH:-unknown}" | tee -a "$LOG"
  fi
fi

# 2. 动态与运行中的 dnsmasq --dhcp-range 校准网段（优先匹配当前接口，兼容多段 range）
DNSMASQ_CMD=""
for p in /proc/[0-9]*; do
  c=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null || true)
  case "$c" in *"/usr/bin/dnsmasq"*) DNSMASQ_CMD="$c" ;; esac
done

WANT_PREFIX=""
if [ -n "$DNSMASQ_CMD" ]; then
  # 取最后一个非默认 p2p0(49) 的 dhcp-range 前缀；若只有一个 range 则直接取它
  ALL_RANGES=$(echo "$DNSMASQ_CMD" | grep -oE '([0-9]{1,3}\.){3}[0-9]{1,3},([0-9]{1,3}\.){3}[0-9]{1,3}' | awk -F, '{print $1}' | sed 's/\.[0-9]*$//')
  RANGE_CNT=$(echo "$ALL_RANGES" | grep -c . 2>/dev/null || echo 0)
  if [ "$RANGE_CNT" -eq 1 ]; then
    WANT_PREFIX=$(echo "$ALL_RANGES" | head -n 1)
  elif [ "$RANGE_CNT" -gt 1 ]; then
    CUR_PREFIX=$(echo "$AP_IP" | sed 's/\.[0-9]*$//')
    if [ -n "$CUR_PREFIX" ] && echo "$ALL_RANGES" | grep -qx "$CUR_PREFIX"; then
      WANT_PREFIX="$CUR_PREFIX"
    else
      WANT_PREFIX=$(echo "$ALL_RANGES" | grep -v '^192\.168\.49$' | tail -n 1)
      [ -z "$WANT_PREFIX" ] && WANT_PREFIX=$(echo "$ALL_RANGES" | tail -n 1)
    fi
  fi
fi

if [ -n "$WANT_PREFIX" ]; then
  WANT_IP="${WANT_PREFIX}.1"
  if [ "$AP_IP" != "$WANT_IP" ]; then
    echo "SYNC_IP: $AP_IP -> $WANT_IP" | tee -a "$LOG"
    ip addr flush dev "$P2P_IF" 2>/dev/null || true
    ip addr add "${WANT_IP}/24" dev "$P2P_IF" 2>>"$LOG" || true
    ip link set "$P2P_IF" up 2>>"$LOG" || true
    AP_IP="$WANT_IP"
  fi
fi

# 3. 动态从运行中的 wpa_supplicant 提取控制套接字路径（找不到时回退到原厂标准路径）
WPA_CTRL=""
for p in /proc/[0-9]*; do
  c=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null || true)
  case "$c" in
    *"wpa_supplicant"*)
      WPA_CTRL=$(echo "$c" | sed -n 's/.*-g[[:space:]]*\([^[:space:]]*\).*/\1/p' | head -n 1)
      [ -n "$WPA_CTRL" ] && break
      ;;
  esac
done
[ -n "$WPA_CTRL" ] && [ -S "$WPA_CTRL" ] || WPA_CTRL="/keyinfo/misc/wifi/wpa_ctrl"

# 4. 动态从 wpa_ctrl 读取真实 SSID / BSSID / 频率 / 明文密码
WPA_OUT=$(perl -e '
  my ($ifn, $srv) = @ARGV;
  my $cli = "/tmp/wpac_ap7_$$";
  unlink $cli;
  socket(my $s, 1, 2, 0) or exit 1;
  bind($s, pack("Sa108", 1, $cli)) or exit 1;
  connect($s, pack("Sa108", 1, $srv)) or exit 1;
  my $req = sub {
    my ($cmd) = @_;
    send($s, $cmd, 0);
    my $rin = ""; vec($rin, fileno($s), 1) = 1;
    if (select($rin, undef, undef, 1.5)) { my $b=""; recv($s, $b, 4096, 0); return $b; }
    return "";
  };
  print $req->("IFNAME=$ifn STATUS"), "\n";
  my $pw = $req->("IFNAME=$ifn P2P_GET_PASSPHRASE");
  $pw =~ s/[\r\n]+$//;
  if ($pw ne "" && $pw ne "FAIL" && $pw !~ /^UNKNOWN/) {
    print "passphrase=$pw\n";
  }
  unlink $cli;
' "$P2P_IF" "$WPA_CTRL" 2>/dev/null || true)

IW_INFO=$(iw dev "$P2P_IF" info 2>/dev/null || true)
ACTUAL_SSID=$(echo "$WPA_OUT" | sed -n 's/^ssid=//p' | head -n 1)
[ -z "$ACTUAL_SSID" ] && ACTUAL_SSID=$(echo "$IW_INFO" | sed -n 's/^[[:space:]]*ssid[[:space:]]*//p' | head -n 1)
[ -z "$ACTUAL_SSID" ] && ACTUAL_SSID="${CP_SSID:-}"

ACTUAL_FREQ=$(echo "$WPA_OUT" | sed -n 's/^freq=//p' | head -n 1)
[ -z "$ACTUAL_FREQ" ] && ACTUAL_FREQ=$(echo "$IW_INFO" | sed -n 's/.*(\([0-9]\{4\}\)[[:space:]]*MHz).*/\1/p' | head -n 1)

ACTUAL_BSSID=$(echo "$WPA_OUT" | sed -n 's/^bssid=//p' | head -n 1)
[ -z "$ACTUAL_BSSID" ] && ACTUAL_BSSID=$(cat "/sys/class/net/$P2P_IF/address" 2>/dev/null || true)
ACTUAL_BSSID=$(echo "$ACTUAL_BSSID" | tr 'a-f' 'A-F')

ACTUAL_PASS=$(echo "$WPA_OUT" | sed -n 's/^passphrase=//p' | head -n 1)
[ -z "$ACTUAL_PASS" ] && ACTUAL_PASS="${CP_PASS:-}"

ACTUAL_CH=$(echo "$IW_INFO" | sed -n 's/^[[:space:]]*channel[[:space:]]*\([0-9]*\).*/\1/p' | head -n 1)
if [ -z "$ACTUAL_CH" ] && [ -n "$ACTUAL_FREQ" ]; then
  ACTUAL_CH=$(perl -e '
    my $f = int(shift || 0);
    if ($f >= 5000 && $f <= 5900) { print int(($f - 5000) / 5); }
    elsif ($f == 2484) { print 14; }
    elsif ($f >= 2412 && $f <= 2472) { print int(($f - 2407) / 5); }
  ' "$ACTUAL_FREQ")
fi
[ -z "$ACTUAL_CH" ] && ACTUAL_CH="${CHANNEL:-}"

if [ -z "$ACTUAL_SSID" ] || [ -z "$ACTUAL_PASS" ]; then
  echo "WARN: incomplete AP info (ssid_len=${#ACTUAL_SSID} pass_len=${#ACTUAL_PASS} ctrl=$WPA_CTRL)" | tee -a "$LOG"
fi

# 原子写入状态文件，杜绝 host-loop 读到半截内容
TMP_STATE="/tmp/cp-ap-state.env.new.$$"
cat > "$TMP_STATE" <<EOF
CP_NET_IF='${P2P_IF}'
CP_AP_IP='${AP_IP}'
CP_AP_SSID='${ACTUAL_SSID}'
CP_AP_BSSID='${ACTUAL_BSSID}'
CP_AP_FREQ='${ACTUAL_FREQ}'
CP_AP_CH='${ACTUAL_CH}'
CP_AP_PASS='${ACTUAL_PASS}'
EOF
mv "$TMP_STATE" /tmp/cp-ap-state.env

echo "READY: if=$P2P_IF ip=$AP_IP ssid=$ACTUAL_SSID bssid=$ACTUAL_BSSID freq=$ACTUAL_FREQ ch=$ACTUAL_CH pass_len=${#ACTUAL_PASS} ctrl=$WPA_CTRL" | tee -a "$LOG"
