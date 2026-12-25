#!/bin/sh
# node-er6.sh —— ER6 node16 启动器(glibc 2.24 sysroot, 车机 glibc 2.21 太老)
exec /data/carplay/sysroot/ld-linux-armhf.so.3 \
  --library-path /data/carplay/sysroot:/data/carplay/lib \
  /data/carplay/n16/node-v16.20.2-linux-armv7l/bin/node "$@"
