#!/bin/sh
# install-daily-er6.sh — 安装/升级 ER6 日常自启增量包(保留备份, 不改变原厂蓝牙启用状态)
# 用法(车机): sh install-daily-er6.sh [包目录, 默认脚本所在目录]
# 完成后手动: systemctl start linuxplay-daily.service (仅本次) 或 systemctl enable linuxplay-daily.service (开机自启)
# 注意: 安装前请先结束正在运行的 CarPlay 会话(touch /tmp/er6-carplay.lock/stop 后等几秒)
SRC="${1:-$(dirname "$0")}"
set -e
if [ ! -f "$SRC/daily-er6.js" ] || [ ! -f "$SRC/host_er6.js" ] || [ ! -f "$SRC/hotspot-full-er6.sh" ] \
   || [ ! -f "$SRC/am-keysync.sh" ] || [ ! -f "$SRC/opus_helper" ] || [ ! -f "$SRC/linuxplay-daily.service" ] \
   || [ ! -f "$SRC/linux-platform-er6.pl" ] || [ ! -f "$SRC/engine/media.js" ] || [ ! -f "$SRC/engine/run.js" ] \
   || [ ! -f "$SRC/engine/videoFrameGate.js" ]; then
  echo "package incomplete: required files missing in $SRC"; exit 1
fi
if [ -e /tmp/er6-carplay.lock ]; then
  echo "CarPlay session lock exists; stop it first: touch /tmp/er6-carplay.lock/stop"; exit 1
fi
if ! systemctl is-active --quiet bt.service; then
  echo "warning: bt.service not active now (factory Bluetooth); continuing install only"
fi
mount -o remount,rw / 2>/dev/null || true

STAMP=$(date +%Y%m%d-%H%M%S)
BK="/data/linuxplay/backup-daily-$STAMP"
mkdir -p "$BK"
for f in /data/linuxplay/host_er6.js /data/linuxplay/hotspot-full-er6.sh /data/linuxplay/daily-er6.js \
         /data/linuxplay/am-keysync.sh /data/linuxplay/opus_helper /data/linuxplay/linux-platform-er6.pl \
         /data/linuxplay/aec_helper \
         /data/carplay/app/build/engine/media.js /data/carplay/app/build/engine/run.js \
         /data/carplay/app/build/engine/videoFrameGate.js \
         /data/carplay/app/build/engine/protocol/cpStack.js \
         /etc/systemd/system/linuxplay-daily.service; do
  [ -f "$f" ] || continue
  case "$f" in
    /data/carplay/app/build/engine/protocol/*) cp "$f" "$BK/cpStack.js" ;;
    /data/carplay/app/build/engine/run.js) cp "$f" "$BK/run.js" ;;
    /etc/systemd/*) cp "$f" "$BK/linuxplay-daily.service" ;;
    *) cp "$f" "$BK/$(basename "$f")" ;;
  esac
done

# 安装数据目录文件
cp "$SRC/daily-er6.js" /data/linuxplay/daily-er6.js
cp "$SRC/host_er6.js" /data/linuxplay/host_er6.js
cp "$SRC/hotspot-full-er6.sh" /data/linuxplay/hotspot-full-er6.sh
cp "$SRC/am-keysync.sh" /data/linuxplay/am-keysync.sh
chmod 755 /data/linuxplay/hotspot-full-er6.sh /data/linuxplay/am-keysync.sh
cp "$SRC/opus_helper" /data/linuxplay/opus_helper
chmod 755 /data/linuxplay/opus_helper
cp "$SRC/linux-platform-er6.pl" /data/linuxplay/linux-platform-er6.pl
chmod 755 /data/linuxplay/linux-platform-er6.pl
# 通话回声消除助手(可选): 包里没有就不装, 宿主检测不到文件时自动走旧路径
if [ -f "$SRC/aec_helper" ]; then
  cp "$SRC/aec_helper" /data/linuxplay/aec_helper
  chmod 755 /data/linuxplay/aec_helper
fi
chmod 644 /data/linuxplay/daily-er6.js /data/linuxplay/host_er6.js

# 引擎补丁: media.js (micPacket RTP offset 修复 + 诊断日志); run.js (telephony IPC + video reconfigure);
# cpStack.js (HID 日志); videoFrameGate.js (recover 重发 video-config)
cp "$SRC/engine/media.js" /data/carplay/app/build/engine/media.js
cp "$SRC/engine/run.js" /data/carplay/app/build/engine/run.js
cp "$SRC/engine/videoFrameGate.js" /data/carplay/app/build/engine/videoFrameGate.js
if [ -f "$SRC/engine/cpStack.js" ]; then
  cp "$SRC/engine/cpStack.js" /data/carplay/app/build/engine/protocol/cpStack.js
fi

# systemd 服务文件
cp "$SRC/linuxplay-daily.service" /etc/systemd/system/linuxplay-daily.service
systemctl daemon-reload

echo "installed. backup=$BK"
echo "verify:"
md5sum /data/linuxplay/daily-er6.js /data/linuxplay/host_er6.js /data/linuxplay/hotspot-full-er6.sh \
        /data/linuxplay/am-keysync.sh /data/linuxplay/opus_helper /data/linuxplay/linux-platform-er6.pl \
        /data/linuxplay/aec_helper \
        /data/carplay/app/build/engine/media.js /data/carplay/app/build/engine/run.js \
        /data/carplay/app/build/engine/videoFrameGate.js \
        /data/carplay/app/build/engine/protocol/cpStack.js \
        /etc/systemd/system/linuxplay-daily.service 2>/dev/null
echo "next:"
echo "  systemctl start linuxplay-daily.service    # 本次启动"
echo "  systemctl enable linuxplay-daily.service   # 下次开机自启"
