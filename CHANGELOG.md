# Changelog

## 1.0.1

- Fix: a missing or broken D-Bus connection (no BlueZ, or the host bus not mounted into
  a Docker container) no longer crashes Homebridge. The plugin logs the problem and
  keeps retrying in the background; D-Bus calls time out instead of hanging.
- Tests run on Node 22, 24 and 26 (the test script no longer relies on Node 26).
- Declare the `supports-hap` keyword.

## 1.0.0

First release.

- On/off and brightness (127 levels on a configurable gamma curve) as a light bulb.
- The controller's 8 effects as switches on a separate "Effects" accessory, with a
  configurable speed.
- Several sets of lights on one Homebridge host, each matched by its Bluetooth name or
  address.
- Talks to BlueZ over D-Bus: no native modules, works in Docker with the host bus mounted.
- Connection retries for weak links, and an optional keep-connected mode with background
  reconnects.
