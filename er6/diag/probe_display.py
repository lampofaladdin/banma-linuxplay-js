#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""probe_display.py — ER6 实际显示输出摸底(车机上跑, 无需触摸)
读 DRM connector 状态/模式、fb、weston 进程环境, 判定 CarPlay 应投到哪块屏。
"""
import glob, os, subprocess

def rd(p):
    try:
        return open(p).read().strip()
    except Exception as e:
        return '<%s>' % e

print('=== DRM connectors ===')
for c in sorted(glob.glob('/sys/class/drm/card*-*')):
    name = os.path.basename(c)
    if '-' not in name.replace('card', '', 1):
        continue
    st = rd(c + '/status')
    en = rd(c + '/enabled')
    modes = rd(c + '/modes').splitlines()
    print('%s: status=%s enabled=%s modes=%s' % (name, st, en, modes[:4]))

print('\n=== fb ===')
for f in glob.glob('/sys/class/graphics/fb*'):
    print(os.path.basename(f), 'virtual=', rd(f + '/virtual_size'), 'modes=', rd(f + '/modes')[:120], 'name=', rd(f + '/name'))

print('\n=== weston ===')
try:
    out = subprocess.check_output(['ps'], stderr=subprocess.STDOUT).decode('utf-8', 'replace')
    for l in out.splitlines():
        if 'weston' in l and 'grep' not in l:
            print(l)
            pid = l.split()[0]
            try:
                env = open('/proc/%s/environ' % pid, 'rb').read().split(b'\0')
                for e in env:
                    e = e.decode('utf-8', 'replace')
                    if e.startswith(('XDG_', 'WAYLAND', 'WESTON')):
                        print('  env:', e)
                cmd = open('/proc/%s/cmdline' % pid, 'rb').read().replace(b'\0', b' ').decode()
                print('  cmd:', cmd)
            except Exception as ex:
                print('  <proc read fail %s>' % ex)
except Exception as e:
    print(e)

print('\n=== weston.ini ===')
for p in ('/usr/bin/weston.ini', '/etc/xdg/weston/weston.ini', '/data/wayland/weston.ini'):
    if os.path.exists(p):
        print('--', p)
        print(open(p).read())

print('\n=== wayland sockets ===')
for p in glob.glob('/data/wayland/*') + glob.glob('/run/wayland*') + glob.glob('/tmp/wayland*'):
    print(p)
