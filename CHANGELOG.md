# Changelog

## Unreleased

- `adapter` also accepts the adapter's MAC address, which stays the same when a USB
  adapter resets or the host reboots and its `hciN` name changes.

## 1.0.2

- Settings: the schema has a top-level `name` field and lists required fields in
  `required` arrays instead of `required: true` per field (Homebridge verification check).
- Commands that do not reach the lights are retried until they do (backoff 5 s up to
  2 min, and at once when the background reconnect gets the link back). Only the latest
  wanted state is sent, never older ones. The Home tile keeps showing what was asked for
  instead of rolling back after a failed first attempt.
- Fix: a connect that BlueZ never answers times out after 90 s instead of blocking the
  lights forever; the pending connect is cancelled and a late answer is discarded.
- Fix: when BlueZ removes the device object in the middle of connect attempts (about
  30 s after a scan, while a weak link keeps failing), the plugin scans again and keeps
  trying, up to 3 rounds, instead of failing with 'Method "Connect" ... doesn't exist'.
- Fix: after any failed connect the device is scanned for again, instead of reusing a
  device object BlueZ has already removed ("interface not found in proxy object").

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
