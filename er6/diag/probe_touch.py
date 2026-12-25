"""probe_touch.py — 读 /dev/input/event5 的 ABS 参数 + 实时触摸事件(车机上运行)
用法: python probe_touch.py [秒数]  (默认15秒; 期间请触摸屏幕各角落)
输出: ABS_MT_POSITION_X/Y 的 min/max(触摸坐标范围), 以及实际事件样本
"""
import fcntl, struct, sys, time, select

EV_ABS = 3
ABS_MT_POSITION_X = 0x35
ABS_MT_POSITION_Y = 0x36
ABS_MT_TRACKING_ID = 0x39

def ioctl_abs(fd, code):
    # struct input_absinfo { __s32 value, minimum, maximum, fuzz, flat, resolution; }
    buf = bytearray(24)
    # EVIOCGABS(abs) = _IOR('E', 0x40 + abs, struct input_absinfo)
    req = 0x80184540 + code
    try:
        fcntl.ioctl(fd, req, buf)
        v, mn, mx, fuzz, flat, res = struct.unpack('<6i', buf)
        return dict(value=v, min=mn, max=mx, fuzz=fuzz, flat=flat, res=res)
    except OSError as e:
        return dict(error=str(e))

fd = open('/dev/input/event5', 'rb', buffering=0)
print('ABS_MT_POSITION_X:', ioctl_abs(fd, ABS_MT_POSITION_X))
print('ABS_MT_POSITION_Y:', ioctl_abs(fd, ABS_MT_POSITION_Y))
print('ABS_MT_TRACKING_ID:', ioctl_abs(fd, ABS_MT_TRACKING_ID))
print('--- 开始采集 %s 秒, 请触摸屏幕四角和中心 ---' % (sys.argv[1] if len(sys.argv) > 1 else 15))
deadline = time.time() + float(sys.argv[1] if len(sys.argv) > 1 else 15)
xs, ys = [], []
n = 0
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.5)
    if not r:
        continue
    data = fd.read(16)
    if not data or len(data) < 16:
        continue
    # input_event: timeval(8 on 32bit: sec4+usec4), type u16, code u16, value s32
    typ, code, val = struct.unpack('<HHi', data[8:16])
    if typ == EV_ABS:
        if code == ABS_MT_POSITION_X:
            xs.append(val); n += 1
            if n <= 40: print('X', val)
        elif code == ABS_MT_POSITION_Y:
            ys.append(val)
            if n <= 40: print('Y', val)
        elif code == ABS_MT_TRACKING_ID and n <= 40:
            print('TRACK', val)
print('--- 结果 ---')
if xs: print('X 实测范围: %d .. %d (%d 样本)' % (min(xs), max(xs), len(xs)))
if ys: print('Y 实测范围: %d .. %d (%d 样本)' % (min(ys), max(ys), len(ys)))
if not xs and not ys: print('未采集到触摸事件(期间没摸屏幕?)')
