"""Find list literals of small integers in a Dart AOT arm64 libapp.so.

Dart (compressed pointers) builds `[a, b, c]` by allocating an array in x0 and
storing each element as a Smi (value << 1) at [x0 + 0xf + 4*i].
"""
import sys, re, struct
from capstone import Cs, CS_ARCH_ARM64, CS_MODE_ARM

path = sys.argv[1]
data = open(path, 'rb').read()
# section table: find .text
shoff = struct.unpack_from('<Q', data, 0x28)[0]
shentsize, shnum, shstrndx = struct.unpack_from('<HHH', data, 0x3A)
secs = []
for i in range(shnum):
    name, typ, flags, addr, off, size = struct.unpack_from('<IIQQQQ', data, shoff + i * shentsize)
    secs.append((name, addr, off, size))
stroff = secs[shstrndx][2]
def sname(n):
    e = data.index(b'\0', stroff + n); return data[stroff + n:e].decode()
text = next(s for s in secs if sname(s[0]) == '.text')
_, taddr, toff, tsize = text
md = Cs(CS_ARCH_ARM64, CS_MODE_ARM)
md.skipdata = True
imm = {}          # reg -> (value, insn index)
groups = []       # (addr, {index: value})
cur = None
idx = 0
mov_re = re.compile(r'^(x|w)(\d+), #(0x[0-9a-f]+|\d+)$')
st_re = re.compile(r'^w(\d+|zr), \[x(\d+), #(0x[0-9a-f]+|\d+)\]$')
for ins in md.disasm(data[toff:toff + tsize], taddr):
    idx += 1
    m = ins.mnemonic; o = ins.op_str
    if m in ('mov', 'movz'):
        g = mov_re.match(o)
        if g:
            imm[g.group(2)] = (int(g.group(3), 0), idx)
        else:
            r = re.match(r'^(x|w)(\d+),', o)
            if r: imm.pop(r.group(2), None)
        continue
    if m == 'stur':
        g = st_re.match(o)
        if g:
            off = int(g.group(3), 0)
            if off >= 0xf and (off - 0xf) % 4 == 0 and off <= 0xf + 4 * 40:
                k = (off - 0xf) // 4
                reg = g.group(1)
                if reg == 'zr':
                    v = 0
                else:
                    t = imm.get(reg)
                    v = t[0] if t and idx - t[1] <= 2 else None
                base = g.group(2)
                if cur and cur['base'] == base and idx - cur['last'] <= 14 and k not in cur['el']:
                    cur['el'][k] = v; cur['last'] = idx
                else:
                    if cur: groups.append(cur)
                    cur = {'addr': ins.address, 'base': base, 'last': idx, 'el': {k: v}}
                continue
    # any other write to a tracked register invalidates it (cheap approximation)
    r = re.match(r'^(x|w)(\d+),', o)
    if r and m not in ('cmp', 'tst', 'str', 'stur', 'stp', 'tbz', 'tbnz', 'cbz', 'cbnz'):
        imm.pop(r.group(2), None)
if cur: groups.append(cur)

out = []
for g in groups:
    el = g['el']
    n = max(el) + 1
    if n < 2 or 0 not in el: continue
    vals = [el.get(i, 'gap') for i in range(n)]
    known = [v for v in vals if isinstance(v, int)]
    if len(known) < 2: continue
    if any(v % 2 or v > 0x1FE for v in known): continue   # must be Smis of bytes
    out.append((g['addr'], ['%02X' % (v >> 1) if isinstance(v, int) else ('??' if v is None else '--') for v in vals]))
for a, v in out:
    print(hex(a), ' '.join(v))
print('total', len(out), file=sys.stderr)
