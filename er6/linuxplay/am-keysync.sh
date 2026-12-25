#!/bin/sh
# am-keysync.sh — 把车机 AudioManager 的 Media 音量/静音状态映射到 card0 ASP 主通道 mixer。
# 背景: CarPlay 音乐经 alsasink device=default(card0 IIS0) 直出, 绕开 audio_mgr; 方向盘音量键/
# 静音键只改 AudioManager 内部状态(GetVolume s Media 步 0..32, GetMuteState off/normal/global),
# 不会写 card0 ASP mixer, 所以实际音量/静音不变。本脚本轮询 AudioManager 状态并写 mixer:
#   volumetable(step->value) -> Asp Primary-VolumeDb
#   state != off -> Asp Primary-Mute 1, off -> 0
#   Asp Primary-Route 保持 IIS0(3) (通话/audio_mgr 可能把它改成 0)
# 注意: 不用 awk/perl(车机可能无), 纯 busybox sh + sed; 避免 grep -E 等不兼容项。
CFG=/etc/audio_mgr/audio_mgr.cfg
AM=com.saic.ivi.AudioManager
SET=/com/saic/ivi/AudioManager/Settings
SETI=com.saic.ivi.AudioManager.Settings

get_vol() {
  # busctl 输出形如: s "{\"volume\":18,\"code\":0}" (引号前带反斜杠), 用宽松匹配取数字
  busctl call "$AM" "$SET" "$SETI" GetVolume s Media 2>/dev/null \
    | tr '\\"' '  ' | sed -n 's/.*volume[^0-9]*\([0-9][0-9]*\).*/\1/p'
}
get_mute() {
  busctl call "$AM" "$SET" "$SETI" GetMuteState 2>/dev/null \
    | tr '\\"' '  ' | sed -n 's/.*state[^a-z]*\([a-z][a-z]*\).*/\1/p'
}
mix_get() {
  amixer -c 0 cget name="$1" 2>/dev/null | sed -n 's/^ *: values=//p'
}

# 解析 volumetable: 输出 "step value" 行
table() {
  [ -r "$CFG" ] || return 0
  sed -n '/"symbol":"volumetable"/,/^ *]/p' "$CFG" \
    | sed -n 's/.*"step":\([0-9][0-9]*\),"value":\([0-9][0-9]*\).*/\1 \2/p'
}
map_db() {
  step=$1
  v=$(table | sed -n "s/^$step \([0-9][0-9]*\)$/\1/p" | head -1)
  if [ -z "$v" ]; then
    # 线性兜底: 0..312
    v=$((step * 9))
    [ "$v" -gt 312 ] && v=312
  fi
  echo "$v"
}

echo "[keysync] started pid=$$ $(date +%H:%M:%S)"
# 可选参数: 宿主 PID。宿主被强杀/崩溃时本脚本应随之退出, 避免遗留多个同步循环。
PARENT="${1:-}"
case "$PARENT" in ''|*[!0-9]*) PARENT="" ;; esac
prev=""
tick=0
while true; do
  if [ -n "$PARENT" ] && ! kill -0 "$PARENT" 2>/dev/null; then
    echo "[keysync $(date +%H:%M:%S)] host $PARENT gone, exit"
    exit 0
  fi
  step=$(get_vol)
  mstate=$(get_mute)
  if [ -n "$step" ] && [ -n "$mstate" ]; then
    db=$(map_db "$step")
    mute=0
    [ "$mstate" != "off" ] && mute=1
    cur="step=$step state=$mstate -> db=$db mute=$mute"
    if [ "$cur" != "$prev" ] || [ "$tick" -ge 4 ]; then
      tick=0
      changed=""
      route=$(mix_get 'Asp Primary-Route')
      if [ "$route" != "3" ]; then
        amixer -c 0 cset name='Asp Primary-Route' 3 >/dev/null 2>&1 && changed="$changed route:$route->3"
      fi
      cmute=$(mix_get 'Asp Primary-Mute')
      if [ "$cmute" != "$mute" ]; then
        amixer -c 0 cset name='Asp Primary-Mute' "$mute" >/dev/null 2>&1 && changed="$changed mute:$cmute->$mute"
      fi
      cdb=$(mix_get 'Asp Primary-VolumeDb')
      if [ "$cdb" != "$db" ]; then
        amixer -c 0 cset name='Asp Primary-VolumeDb' "$db" >/dev/null 2>&1 && changed="$changed db:$cdb->$db"
      fi
      if [ "$cur" != "$prev" ] || [ -n "$changed" ]; then
        echo "[keysync $(date +%H:%M:%S)] $cur${changed:+ |$changed}"
        prev="$cur"
      fi
    else
      tick=$((tick + 1))
    fi
  fi
  usleep 300000 2>/dev/null || sleep 1
done
