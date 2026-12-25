"""Parse Broadcom/Cypress HCD: list records, opcodes, sizes. Read-only."""
import struct, sys
from pathlib import Path

p = Path(sys.argv[1])
data = p.read_bytes()
off = 0
n = 0
opcount = {}
first = last = None
while off + 3 <= len(data):
    op, ln = struct.unpack_from("<HB", data, off)
    if off + 3 + ln > len(data):
        print(f"TRUNCATED record at {off}: op={op:04x} len={ln}")
        break
    payload = data[off + 3: off + 3 + ln]
    if first is None:
        first = (off, op, ln, payload.hex())
    last = (off, op, ln, payload.hex())
    opcount[op] = opcount.get(op, 0) + 1
    if op in (0xfc2e, 0xfc4f, 0xfc4c, 0xfc4e, 0xfc01, 0x0c03) or n < 6:
        print(f"rec#{n:4d} off={off:6d} op=0x{op:04x} len={ln:3d} payload={payload[:24].hex()}{'...' if ln > 24 else ''}")
    n += 1
    off += 3 + ln
print(f"\ntotal records={n}, consumed={off}/{len(data)}")
print("opcode histogram:", {f"0x{k:04x}": v for k, v in sorted(opcount.items())})
print("first:", first)
print("last :", last)