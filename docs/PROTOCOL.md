# JUMI "i illumination" BLE protocol

Notes on the Bluetooth LE protocol of JUMI "i illumination" Christmas light
controllers, as used by this plugin. Tested on a 300 LED warm white set (Leroy Merlin
art. 82736635, JUMI code E-884946). The controller sits in the power supply
(Bluetooth 4.0, 31 V output). There is no cloud, HomeKit or Matter support: only the
phone app.

## GATT

| | UUID | Properties |
|---|---|---|
| Service | `0000ff00-0000-1000-8000-00805f9b34fb` | |
| Commands | `0000ff02-…` | write without response |
| Replies | `0000ff01-…` | notify |

Controllers advertise as `Lamp` followed by 8 hex digits (for example `LampDB7240AA`).
They accept one connection at a time: while the plugin is connected, the phone app
cannot connect.

## Commands

| Function | Bytes | Parameters | Reply on ff01 | Tested |
|---|---|---|---|---|
| On | `E2 11 02 01 00 01 01` | | none | yes |
| Off | `E2 11 02 01 00 01 00` | | none | yes |
| Brightness | `E2 11 02 01 21 01 <T[level]> <level>` | level 0-127 | none | yes, levels 5-127 |
| Mode + speed | `E1 11 02 01 04 F0 <mode> <speed>` | mode 1-8, speed 1-3, always together | `E3 11 02 01 04 F0 <mode> <speed>` | yes |
| Set clock | `E1 11 02 01 1F F0 <h> <m> <s>` | 0-23, 0-59, 0-59 | | no |
| Timer A | `E1 11 02 01 11 F0 00 <02/03> 01 <a> <b>` | see notes | | no |
| Timer B | `E1 11 02 01 11 F0 01 <02/03> 00 <a> <b>` | see notes | | no |

`E1` frames are acknowledged with the same frame under header `E3`; `E2` frames are
never acknowledged, but they work.

Brightness table `T` (128 entries, index = level; it repeats every 51 entries):

    00 46 8C D3 FF 19 60 A6 EC FF 33 79 C0 FF 06 4C 93 D9 FF 20 66 AC F3 FF 39 80
    C6 FF 0C 53 99 E0 FF 26 6C B3 F9 FF 40 86 CC FF 13 59 A0 E6 FF 2C 73 B9 FF
    (entries 51-127 repeat entries 0-76)

Each level up to 127 is visibly brighter than the one below. The steps look roughly
linear in duty cycle, so the plugin maps the Home slider through a gamma curve.

## Open questions

- Timers: the `02/03` byte is 3 when a flag is set and 2 otherwise (likely
  enabled/disabled); `<a> <b>` are probably hour and minute. Which variant is "on at"
  and which is "off at" is a guess. Untested.
- State reports: apart from the `E3` echo the controller sends nothing on its own, so
  changes made from the phone app or the remote are not visible to the plugin.
- What speed 1 and 3 mean (slowest or fastest) has not been checked.

**Do not send guessed bytes to the controller.** Cheap BLE light controllers can be
bricked by malformed writes.

## Linux and BlueZ notes

- Weak links (around -85 dBm) make LE connection setup fail with HCI status `0x3e`
  "Connection Failed to be Established", which BlueZ reports as
  `le-connection-abort-by-local`. Seen on a Mac mini 2014 (Broadcom BCM20702B0
  `05ac:8289`) at about -84 dBm: roughly two connects in three failed. The plugin
  retries 12 times and can keep the link open (`idleDisconnectSeconds: 0`).
- BlueZ removes devices it has not seen recently; the plugin rescans when its stored
  device object disappears.

## How the protocol was recovered

By static analysis of the Android app, i illumination 2.3.0 (`com.jumi.application`,
delisted from Google Play; the current listing `com.jumi.iilluminationapp` was not
analysed). The app is a Flutter app using `flutter_reactive_ble`; its logic is Dart
AOT code in `libapp.so` (arm64 split).

- `tools/scan_lists.py` disassembles `libapp.so` with capstone and collects list
  literals of small integers (Dart stores each element as a Smi at
  `[x0 + 0xf + 4*i]`). That surfaced the UUIDs and every `E1/E2 11 02 01 …` frame.
  It collects at most 41 elements per list, which first made the brightness table
  look 41 entries long.
- `tools/disasm.py <libapp.so> <hex addr> <before> <after>` prints the code around a
  site. Sites in 2.3.0 arm64: on 0x63e90c, off 0x63e680, mode/speed 0x63a63c and
  0x637210, brightness 0x3c0a84 and 0x636df4, clock 0x6313f4, timers 0x635ea4 and
  0x636170, UUIDs 0x3c0064 (ff01), 0x3c0814 (ff02), 0x3c08dc (ff00), brightness
  table initialiser 0x3c010c.
- Every command is appended to a queue on the lights object (if 5 or more are
  waiting, the newest is dropped) and sent from there; the plugin debounces rapid
  changes instead.
- Meanings were assigned from parameter clamps (1-8, 1-3, 0-23/59/59) and frame
  shapes, then checked on hardware where the table says so.

The app itself is not included in this repository.

## Prior art (different protocols)

- https://github.com/DomiCreation/ble-string-lights-hacs (Lumineo-style, Home Assistant)
- https://github.com/gruijter/com.gruijter.clusterlights (Homey, Node, BLE)
