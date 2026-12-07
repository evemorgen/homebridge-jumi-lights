# JUMI "i illumination" lights → Homebridge: handoff


## Goal

Control JUMI "i illumination" smart Christmas lights (300 LED, warm white, ~20 m,
Leroy Merlin art. 82736635, JUMI code E-884946) from Apple Home through Homebridge.
Patryk's setup is Apple Home + Homebridge (no Home Assistant), Apple TV as hub.

The lights only ship with a phone app (Bluetooth LE, no cloud, no Matter/HomeKit).
The controller is in the power supply: Bluetooth 4.0, 31 V output.

## Status

- Protocol recovered by static analysis of the Android app (details below).
- `jumi_probe.py` (bleak, runs on the Mac) implements it.
- **Patryk reported "that seems to be working" after trying the script on the real
  lights. I do not know which commands he tried or whether he needed `--char ff02`.
  Ask him before assuming every row below is confirmed.**

## Protocol

Service `0000ff00-0000-1000-8000-00805f9b34fb`, characteristics `ff01` and `ff02`.
Writes are without response. Which characteristic takes writes was not determined
statically: `python jumi_probe.py dump <address>` shows the properties.

The device probably advertises a name starting with `Lamp` (string `Lamp000` sits
next to name-matching code in the app; inferred, not traced).

| Function | Bytes | Parameters | Confidence before hardware test |
|---|---|---|---|
| On | `E2 11 02 01 00 01 01` | | high |
| Off | `E2 11 02 01 00 01 00` | | high |
| Mode + speed | `E1 11 02 01 04 F0 <mode> <speed>` | mode 1-8, speed 1-3, always sent together | high |
| Brightness | `E2 11 02 01 21 01 <T[level]> <level>` | level 0-40, T = 41-byte table below | medium |
| Set clock | `E1 11 02 01 1F F0 <h> <m> <s>` | 0-23, 0-59, 0-59 | high |
| Timer A | `E1 11 02 01 11 F0 00 <02/03> 01 <a> <b>` | see notes | low (meaning) |
| Timer B | `E1 11 02 01 11 F0 01 <02/03> 00 <a> <b>` | see notes | low (meaning) |

Brightness table T (index = level):

    00 46 8C D3 FF 19 60 A6 EC FF 33 79 C0 FF 06 4C 93 D9 FF 20 66 AC F3 FF
    39 80 C6 FF 0C 53 99 E0 FF 26 6C B3 F9 FF 40 86 CC

Notes and open questions:

- Brightness: the frame shape is certain; the table was matched to it by position
  in the code (a lazily initialised static next to the UUID constants), not by
  tracing the reference. Max level 40 is the table length, not a traced constant.
- Timer: the `02/03` byte is 3 when a flag bit is set and 2 otherwise (likely
  enabled/disabled). `<a> <b>` are two integer fields, presumably hour and minute.
  Which variant is "switch on at" and which is "switch off at" is a guess.
- The app has a `_readSpeed` method, so the controller probably reports state.
  `jumi_probe.py` subscribes to notifications on both characteristics and prints
  them; nothing about the reply format is known yet.
- I did not trace the path from "frame built" to "bytes written". No checksum or
  wrapper was visible, and Patryk's test suggests there is none.
- The app queues commands (queue logic compares against 5). Rapid slider changes
  should probably be debounced.
- BLE allows one connection: the phone app and a bridge cannot both be connected.

## Hardware findings (2026-12-07, controller `LampDB7240AA`, MAC B8:C6:AA:40:72:DB)

GATT: `ff02` = write-without-response (the only writable characteristic), `ff01` = notify.

| Frame | Lights react | Reply on ff01 |
|---|---|---|
| Mode `E1 11 02 01 04 F0 <m> <s>` | yes | `E3 11 02 01 04 F0 <m> <s>` (echo with E1 -> E3) |
| On / off `E2 ...` | yes (seen later; earlier tests ran while the lights were at very low brightness) | none |
| Brightness `E2 ...` | yes: levels 5, 20, 40, 60, 80, 100, 127 each brighter | none |

The same bytes were sent from macOS (bleak) and from Linux (BlueZ D-Bus): same result,
so the transport is not the cause. E2 frames are never acknowledged, E1 frames are.
Brightness runs to level 127 (full 128-entry table, see below).

The Homebridge host (Mac mini 2014, Broadcom BCM20702B0 `05ac:8289`, no firmware patch)
receives the lights at about -84 dBm; LE connects then fail about 2 times in 3 with HCI
status 0x3e. The plugin retries and can keep the link open.

BlueZ on the Homebridge host refuses the first LE connect with
`le-connection-abort-by-local`; the second attempt works (the plugin retries).

## Static analysis, second pass (open: why E2 frames are ignored)

- E1 and E2 frames go through the same path: built, converted to a growable list,
  appended to the command queue (field `+0x2b` of the lights object; if the queue holds
  5 or more entries the last one is dropped), a flag at `+0x4b` is set and listeners are
  notified via `0x3c0cc8` (a logger/notifier, not a transform). The queue consumer that
  writes to BLE was not found; it is the next thing to trace.
- No code compares a frame's first byte against E1/E2/E3 in the app's own classes.
- **The brightness table has 128 entries, not 41** (initialiser `0x3c010c`; scan_lists.py
  stops at index 40). It repeats with period 51. The brightness value is a double
  clamped to [0, K] (K from the object pool at `[x27 + 0xeeb0]`, not read yet), stored at
  `+0x43`, truncated to int and used both as table index and as the last frame byte.
- Analysed the arm64 split (`i+illumination_2.3.0_APKPure (1).xapk`, config.arm64_v8a);
  the other XAPK in ~/Downloads is the armeabi-v7a build.

## How the protocol was recovered

- App: i illumination 2.3.0, package `com.jumi.application` (delisted from Google
  Play; the current listing is `com.jumi.iilluminationapp`, not analysed).
- It is a Flutter app using `flutter_reactive_ble`; logic is Dart AOT in `libapp.so`.
  App sources of interest by name: `jumi_blutetooth.dart`, `tree_lights.dart`
  (methods `changeMode`, `_setBrightness`, `_setSpeed`, `_readSpeed`,
  `sendTimerConfig`, `setTimers`, `_addCommand`).
- `scan_lists.py` disassembles the arm64 `libapp.so` with capstone and collects list
  literals (Dart stores each element as a Smi at `[x0 + 0xf + 4*i]`). That surfaced
  the three UUIDs and all `E1 11 02 01 …` / `E2 11 02 01 …` frames.
- `tools/disasm.py <libapp.so> <hex addr> <before> <after>` prints the code around a site.
  Sites: on 0x63e90c, off 0x63e680, mode/speed 0x63a63c and 0x637210, brightness
  0x3c0a84 and 0x636df4, clock 0x6313f4, timers 0x635ea4 and 0x636170, UUIDs
  0x3c0064 (ff01), 0x3c0814 (ff02), 0x3c08dc (ff00), brightness table 0x3c012c.
- Function names are not linked to code in this approach; meanings were assigned
  from parameter clamps (1-8, 1-3, 0-23/59/59) and frame shapes.
- The APK itself is not in this folder. Patryk has the XAPK if the analysis needs
  repeating.

## Prior art (different protocols, useful as plugin structure references)

- https://github.com/DomiCreation/ble-string-lights-hacs (Lumineo-style, HA)
- https://github.com/gruijter/com.gruijter.clusterlights (Homey, Node, BLE)

## Suggested next steps

1. Confirm with Patryk what he tested, the device name, and the write characteristic.
2. Capture notifications while changing mode/speed/brightness to learn the state
   report format (needed for accurate HomeKit state).
3. Verify brightness across the range (0, 1, 20, 40) and whether level 0 is "off".
4. Decide the bridge shape. The Homebridge host needs a Bluetooth radio in range of
   the tree. Options: a Homebridge plugin using a noble fork on that host, or an
   ESP32 running HomeSpan as a BLE-to-HomeKit bridge if range is a problem.
5. HomeKit mapping: Lightbulb with On + Brightness (map 0-100 % to level 0-40).
   Modes have no native HomeKit characteristic; expose as extra switches or leave
   them to the phone app.
6. Do not fuzz the controller. Only send frames from the table; cheap BLE light
   controllers have been bricked by bad writes.

## Files

- `jumi_probe.py`: scan / dump / on / off / mode / brightness / clock / raw
- `scan_lists.py`, `dis.py`: the analysis helpers described above (need `capstone`)
