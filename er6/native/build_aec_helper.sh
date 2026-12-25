#!/bin/bash
# 交叉编译 ER6 静态 aec_helper (libopus.a + libspeexdsp.a + libc 静态链接)
# 需要: 先运行 build_opus.sh 与 build_speexdsp.sh
set -e
TC=${TC:-$HOME/armcc/gcc-arm-10.3-2021.07-x86_64-arm-none-linux-gnueabihf/bin}
OPUS_SRC=${OPUS_SRC:-$HOME/opus-1.4}
SPEEXDSP_BUILD=${SPEEXDSP_BUILD:-$HOME/speexdsp-build}
SPEEXDSP_SRC=${SPEEXDSP_SRC:-$HOME/speexdsp-SpeexDSP-1.2.1}
SRC=$(cd "$(dirname "$0")" && pwd)
OUT=${OUT:-$SRC/../linuxplay}
mkdir -p "$OUT"
"$TC/arm-none-linux-gnueabihf-gcc" -O2 -mcpu=cortex-a8 -mfpu=neon -mfloat-abi=hard \
  -I"$OPUS_SRC/include" \
  -I"$SPEEXDSP_SRC/include" \
  "$SRC/aec_helper.c" \
  "$OPUS_SRC/.libs/libopus.a" \
  "$SPEEXDSP_BUILD/libspeexdsp.a" \
  -static -lm -lpthread -o "$OUT/aec_helper"
"$TC/arm-none-linux-gnueabihf-strip" "$OUT/aec_helper"
ls -la "$OUT/aec_helper"
file "$OUT/aec_helper" 2>/dev/null || true
echo AEC_HELPER_BUILD_DONE
