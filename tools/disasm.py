import sys, struct
from capstone import Cs, CS_ARCH_ARM64, CS_MODE_ARM
path, addr, before, after = sys.argv[1], int(sys.argv[2], 16), int(sys.argv[3]), int(sys.argv[4])
data = open(path, 'rb').read()
# .text is mapped 1:1 in this file (addr == offset); verified from readelf
md = Cs(CS_ARCH_ARM64, CS_MODE_ARM)
start = addr - before * 4
for ins in md.disasm(data[start:start + (before + after) * 4], start):
    mark = '>>' if ins.address == addr else '  '
    print(f"{mark}{ins.address:x}: {ins.mnemonic} {ins.op_str}")
