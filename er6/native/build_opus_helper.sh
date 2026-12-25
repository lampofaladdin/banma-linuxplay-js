#!/bin/bash
# 交叉编译 ER6 静态 opus_helper (libopus.a + libc 静态链接)
# 需要: 先运行 build_opus.sh 生成 ${OPUS_SRC:-$HOME/opus-1.4}/.libs/libopus.a
set -e
TC=${TC:-$HOME/armcc/gcc-arm-10.3-2021.07-x86_64-arm-none-linux-gnueabihf/bin}
OPUS_SRC=${OPUS_SRC:-$HOME/opus-1.4}
SRC=$(cd "$(dirname "$0")" && pwd)
OUT=${OUT:-$SRC/../linuxplay}
mkdir -p "$OUT"
"$TC/arm-none-linux-gnueabihf-gcc" -O2 -mcpu=cortex-a8 -mfpu=neon -mfloat-abi=hard \
  -I"$OPUS_SRC/include" \
  "$SRC/opus_helper.c" "$OPUS_SRC/.libs/libopus.a" \
  -static -lm -lpthread -o "$OUT/opus_helper"
ls -la "$OUT/opus_helper"
file "$OUT/opus_helper" 2>/dev/null || true
