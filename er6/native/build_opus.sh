#!/bin/bash
set -e
TC=${TC:-$HOME/armcc/gcc-arm-10.3-2021.07-x86_64-arm-none-linux-gnueabihf/bin}
export PATH="$TC:$PATH"
cd "${OPUS_SRC:-$HOME/opus-1.4}"
if [ ! -f Makefile ]; then
  ./configure --host=arm-none-linux-gnueabihf \
    --disable-shared --enable-static \
    --disable-doc --disable-extra-programs --disable-deep-encoding \
    CC=arm-none-linux-gnueabihf-gcc \
    CFLAGS="-O2 -mcpu=cortex-a8 -mfpu=neon -mfloat-abi=hard"
fi
make -j4
ls -l .libs/libopus.a
echo OPUS_BUILD_DONE
