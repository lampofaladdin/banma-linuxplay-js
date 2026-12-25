#!/bin/bash
# 交叉编译 ARM 静态 libspeexdsp.a (供 aec_helper 使用)
# 需要: speexdsp 源码 (https://downloads.xiph.org/releases/speex/speexdsp-1.2.1.tar.gz)
set -e
TC=${TC:-$HOME/armcc/gcc-arm-10.3-2021.07-x86_64-arm-none-linux-gnueabihf/bin/arm-none-linux-gnueabihf-gcc}
AR=${AR:-$(dirname "$TC")/arm-none-linux-gnueabihf-ar}
SRC=${SPEEXDSP_SRC:-$HOME/speexdsp-SpeexDSP-1.2.1}
B=${OUT_DIR:-$HOME/speexdsp-build}
# 生成配置头 (原 autoconf 产物; 手写等价, ARM hard-float 下 int16_t/int32_t 直接可用)
if [ ! -f "$SRC/include/speex/speexdsp_config_types.h" ]; then
  cat > "$SRC/include/speex/speexdsp_config_types.h" <<'EOF'
#ifndef __SPEEX_TYPES_H__
#define __SPEEX_TYPES_H__
#include <stdint.h>
typedef int16_t spx_int16_t;
typedef uint16_t spx_uint16_t;
typedef int32_t spx_int32_t;
typedef uint32_t spx_uint32_t;
#endif
EOF
fi
mkdir -p "$B"
cd "$B"
rm -f *.o libspeexdsp.a
for f in preprocess jitter mdf fftwrap filterbank resample buffer scal kiss_fft kiss_fftr; do
  "$TC" -O2 -fPIC -DFLOATING_POINT -DUSE_KISS_FFT -DEXPORT= -DVAR_ARRAYS \
    -I"$SRC/include" -I"$SRC/libspeexdsp" -I"$SRC/include/speex" \
    -c "$SRC/libspeexdsp/$f.c" -o "$f.o"
done
"$AR" rcs libspeexdsp.a *.o
ls -la libspeexdsp.a
echo SPEEXDSP_BUILD_DONE
