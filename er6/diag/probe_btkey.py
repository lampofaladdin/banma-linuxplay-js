#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""probe_btkey.py — ER6 厂商 BlueSdk 配对库解析(车机上跑)
从 /keyinfo/bt/bluesdk/BtDeviceDatabase.*.ddb 提取各设备 link key,
生成 /data/linuxplay/keys.db 供 bt_agent-er6.pl 加载(免重新配对)。

记录结构(2452字节/6设备样本逆向, keys_from_dump.py 已离线验证):
  [0:4]   u32 设备数
  [4:416] 引导记录(首设备MAC, 无key)
  之后每 408 字节一条(首条@416), 记录内偏移:
    +0   6B 设备MAC(倒序存储)
    +6   20 00 标记 + u32=1
    +12  16B link key   <-- bt_agent 用这个
    +192 6B 本机MAC倒序(BF 06 1A 4C BB C4) + 00 + 类型(@199, 实测03/07)
    +200 10 + 16B 第二密钥(与link key不同, 可能是CSRK, 不用)
    +392 6B 设备MAC(倒序, 重复) + 00 + 类型(@399)
用法: python3 probe_btkey.py [--write]
"""
import glob, struct, sys

LOCAL_REV = bytes([0xBF, 0x06, 0x1A, 0x4C, 0xBB, 0xC4])
STRIDE = 408
FIRST = 416

def mac_str(b):
    return ':'.join('%02X' % x for x in b[::-1])   # ddb 内倒序

found = {}
for f in sorted(glob.glob('/keyinfo/bt/bluesdk/BtDeviceDatabase*.ddb')):
    if f.endswith('.bak'):
        continue
    data = open(f, 'rb').read()
    n = struct.unpack('<I', data[:4])[0]
    print('== %s (%d bytes, %d devices) ==' % (f, len(data), n))
    if len(data) < FIRST + n * STRIDE:
        print('  长度不符, 跳过'); continue
    for i in range(n):
        off = FIRST + i * STRIDE
        rec = data[off:off+STRIDE]
        mac = mac_str(rec[0:6])
        key = rec[12:28].hex().upper()
        ty = rec[199]
        valid = (rec[6:8] == b'\x20\x00'
                 and struct.unpack('<I', rec[8:12])[0] == 1
                 and rec[192:198] == LOCAL_REV
                 and rec[200] == 0x10
                 and rec[392:398] == rec[0:6]
                 and ty in (0, 1, 2, 3, 4, 5, 6, 7, 8))
        print('  #%d %s key=%s type=%d %s' % (i, mac, key, ty, 'OK' if valid else '!!结构异常'))
        if valid:
            found[mac] = (key, ty)

print('\n== 汇总 %d 条 ==' % len(found))
lines = []
for mac, (k, ty) in sorted(found.items()):
    print('%s %s %d' % (mac, k, ty))
    lines.append('%s %s %d\n' % (mac, k, ty))
if '--write' in sys.argv and lines:
    with open('/data/linuxplay/keys.db', 'w') as f:
        f.writelines(lines)
    print('已写 /data/linuxplay/keys.db')
else:
    print('(确认无误后加 --write 落盘)')
