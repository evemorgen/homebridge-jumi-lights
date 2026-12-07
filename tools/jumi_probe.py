#!/usr/bin/env python3
"""Probe / control a JUMI "i illumination" Bluetooth light controller from a Mac.

    pip install bleak
    python jumi_probe.py scan                    # list BLE devices (look for a name like "Lamp...")
    python jumi_probe.py dump <address>          # print the full GATT table
    python jumi_probe.py on <address>
    python jumi_probe.py off <address>
    python jumi_probe.py mode <address> <1-8> [speed 1-3]
    python jumi_probe.py brightness <address> <0-40>
    python jumi_probe.py clock <address>         # sync the controller clock to this Mac
    python jumi_probe.py raw <address> <hex>     # send arbitrary bytes (careful)

Writes go to FF02 (confirmed on hardware); --char ff01 selects the other characteristic.

Close the i illumination app on the phone first: BLE allows one connection.
On macOS the "address" is the UUID printed by `scan`, not a MAC.

Frames below were recovered by static analysis of i illumination 2.3.0
(com.jumi.application, arm64). They have NOT been tested on hardware yet.
Unknowns: whether FF01 or FF02 is the write characteristic, and whether the
app's send path adds anything to these frames before writing.
"""
import asyncio
import datetime
import sys

from bleak import BleakClient, BleakScanner

BASE = "0000{}-0000-1000-8000-00805f9b34fb"
SERVICE = BASE.format("ff00")
CHARS = {"ff01": BASE.format("ff01"), "ff02": BASE.format("ff02")}

HEAD_CFG = bytes.fromhex("E1110201")    # mode/speed, timers, clock
HEAD_STATE = bytes.fromhex("E2110201")  # power, brightness

# Lookup byte sent alongside the brightness level (index = level 0..40).
BRIGHTNESS_TABLE = bytes.fromhex(
    "00468CD3FF1960A6ECFF3379C0FF064C93D9FF2066ACF3FF3980C6FF0C5399E0FF266CB3F9FF4086CC"
)


def power(on: bool) -> bytes:
    return HEAD_STATE + bytes([0x00, 0x01, 0x01 if on else 0x00])


def mode_speed(mode: int, speed: int = 2) -> bytes:
    mode = max(1, min(8, mode))
    speed = max(1, min(3, speed))
    return HEAD_CFG + bytes([0x04, 0xF0, mode, speed])


def brightness(level: int) -> bytes:
    level = max(0, min(40, level))
    return HEAD_STATE + bytes([0x21, 0x01, BRIGHTNESS_TABLE[level], level])


def clock(now: datetime.datetime) -> bytes:
    return HEAD_CFG + bytes([0x1F, 0xF0, now.hour, now.minute, now.second])


async def scan() -> None:
    found = await BleakScanner.discover(timeout=8.0, return_adv=True)
    for address, (device, adv) in sorted(found.items(), key=lambda kv: -kv[1][1].rssi):
        name = device.name or adv.local_name or "(no name)"
        hit = SERVICE in adv.service_uuids or name.lower().startswith("lamp")
        print(f"{adv.rssi:>4} dBm  {address}  {name}{'   <<< likely JUMI' if hit else ''}")
        if adv.service_uuids:
            print(f"          services: {', '.join(adv.service_uuids)}")
        for cid, data in adv.manufacturer_data.items():
            print(f"          mfr 0x{cid:04x}: {data.hex()}")


async def dump(address: str) -> None:
    async with BleakClient(address) as client:
        for service in client.services:
            print(f"service {service.uuid}  {service.description}")
            for char in service.characteristics:
                print(f"  char {char.uuid}  [{', '.join(char.properties)}]")
                if "read" in char.properties:
                    try:
                        value = await client.read_gatt_char(char)
                        print(f"       value: {value.hex()}  {value!r}")
                    except Exception as exc:  # some reads are refused; keep going
                        print(f"       read failed: {exc}")


async def send(address: str, payload: bytes, char: str) -> None:
    async with BleakClient(address) as client:
        def on_notify(_, data: bytearray) -> None:
            print(f"notify: {bytes(data).hex()}")

        for uuid in CHARS.values():
            try:
                await client.start_notify(uuid, on_notify)
            except Exception:
                pass  # not every characteristic notifies
        await client.write_gatt_char(CHARS[char], payload, response=False)
        print(f"wrote {payload.hex()} to {char}")
        await asyncio.sleep(1.5)  # give the controller time to answer


def main() -> None:
    args = sys.argv[1:]
    char = "ff02"
    if "--char" in args:
        i = args.index("--char")
        char = args[i + 1].lower()
        del args[i:i + 2]
    if char not in CHARS:
        sys.exit("--char must be ff01 or ff02")
    cmd, rest = (args[0], args[1:]) if args else ("", [])
    try:
        if cmd == "scan" and not rest:
            asyncio.run(scan())
        elif cmd == "dump" and len(rest) == 1:
            asyncio.run(dump(rest[0]))
        elif cmd in ("on", "off") and len(rest) == 1:
            asyncio.run(send(rest[0], power(cmd == "on"), char))
        elif cmd == "mode" and len(rest) in (2, 3):
            speed = int(rest[2]) if len(rest) == 3 else 2
            asyncio.run(send(rest[0], mode_speed(int(rest[1]), speed), char))
        elif cmd == "brightness" and len(rest) == 2:
            asyncio.run(send(rest[0], brightness(int(rest[1])), char))
        elif cmd == "clock" and len(rest) == 1:
            asyncio.run(send(rest[0], clock(datetime.datetime.now()), char))
        elif cmd == "raw" and len(rest) == 2:
            asyncio.run(send(rest[0], bytes.fromhex(rest[1]), char))
        else:
            sys.exit(__doc__)
    except ValueError as exc:
        sys.exit(f"bad argument: {exc}")


if __name__ == "__main__":
    main()
