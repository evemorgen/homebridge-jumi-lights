# homebridge-jumi-lights

Control JUMI **"i illumination"** Bluetooth Christmas lights from Apple Home through
[Homebridge](https://homebridge.io).

These lights (for example the 300 LED warm white set sold at Leroy Merlin, JUMI code
E-884946) ship with only a phone app: Bluetooth LE, no cloud, no HomeKit, no Matter.
This plugin speaks the controller's BLE protocol directly, so the lights show up in
the Home app as a dimmable light bulb you can use in scenes, automations and Siri.

## What works

| Feature | HomeKit | Status |
|---|---|---|
| On / off | `On` | sent and accepted without acknowledgement; confirm on your set |
| Brightness (127 steps) | `Brightness` 1-100 % mapped to level 1-127 on a perceptual curve (`brightnessGamma`) | works on hardware (no acknowledgement from the controller) |
| Effects (8 modes, 3 speeds) | optional switches, one per named mode | works on hardware (controller acknowledges) |
| Built-in timer and clock | not exposed | protocol partly known |
| State read-back | not yet: HomeKit shows the last state set from HomeKit | notifications are logged to learn the format |

## Requirements

- Linux Homebridge host with **BlueZ** (`bluetoothd`) and a Bluetooth 4.0+ adapter
  within BLE range of the lights' power supply (the controller sits in it). BLE range
  through walls is short: a few metres is typical.
- Node.js 22, 24 or 26. No native modules: the plugin talks to BlueZ over D-Bus.
- The phone app must be closed. The controller accepts one connection at a time; the
  plugin disconnects after 30 s idle so the app can still be used.

macOS and Windows hosts are not supported (no BlueZ).

## Install

Once published to npm:

```sh
npm install -g homebridge-jumi-lights
```

or search for "JUMI" in the Homebridge UI. From a checkout:

```sh
npm pack
npm install /path/to/homebridge-jumi-lights-0.1.0.tgz   # inside the Homebridge storage dir
```

### Homebridge in Docker

The plugin needs the **host's** system D-Bus, where `bluetoothd` lives. The official
`homebridge/homebridge` image runs its own D-Bus for avahi, so mount the host socket at
a separate path (the plugin looks there first):

```yaml
services:
  homebridge:
    image: homebridge/homebridge:latest
    network_mode: host
    volumes:
      - ./data:/homebridge
      - /run/dbus/system_bus_socket:/run/host-dbus/system_bus_socket
```

No `privileged`, extra capabilities or `/dev` passthrough are needed. The container
must run Homebridge as root (the image default), because the stock BlueZ D-Bus policy
only lets root use `org.bluez`.

## Configuration

Through the Homebridge UI, or in `config.json`:

```json
{
  "platform": "JumiLights",
  "devices": [
    { "name": "Christmas Tree" }
  ]
}
```

| Option | Default | Meaning |
|---|---|---|
| `devices[].name` | `Christmas Lights` | Name in the Home app |
| `devices[].id` | | Optional fixed accessory identity, see [Several sets](#several-sets) |
| `devices[].address` | | Bluetooth MAC to pin one controller. Without it the first device whose name starts with `namePrefix` is used |
| `devices[].namePrefix` | `Lamp` | Controllers advertise as `Lamp` plus 8 hex digits, e.g. `LampDB7240AA` |
| `devices[].writeCharacteristic` | `ff02` | GATT characteristic for commands |
| `devices[].idleDisconnectSeconds` | `30` | Drop the BLE link when idle so the phone app can connect; `0` keeps it open and reconnects in the background (recommended when the phone app is not used, and on weak links) |
| `devices[].logNotifications` | `true` | Log anything the controller sends back (see below) |
| `devices[].modes` | none | Names for modes 1-8, in order. Each named mode becomes a switch; leave a mode out by stopping the list early |
| `devices[].brightnessGamma` | `2.2` | Slider curve: level = 127 x (percent/100)^gamma. 1 is linear; raise it if the top of the slider changes too little, lower it if low settings are too dark |
| `devices[].speed` | `2` | Effect speed 1-3 ("Effect speed" in the plugin settings), sent with every effect change; a new value applies from the next effect you pick |
| `adapter` | first adapter | BlueZ adapter: its MAC address (see `bluetoothctl list`) or name, e.g. `hci1`. Prefer the MAC for USB adapters: `hciN` can change after a reset or reboot |
| `dbusAddress` | `/run/host-dbus/...` if mounted, else system bus | D-Bus address of BlueZ |

### Effects

HomeKit has no "effect" characteristic, so each mode you name becomes a switch on the
same accessory:

```json
{ "name": "Christmas Tree", "modes": ["Steady", "Waves", "Sequential", "Slo-glo", "Chasing", "Fade", "Twinkle", "Combination"] }
```

The names above are only an example: the order of effects differs between controllers,
so check yours with `tools/jumi_probe.py mode <address> 1` to `8` and name them after
what you see. Turning a mode switch on selects that effect and turns the lights on; the
other mode switches turn off. Turning the active one off turns the lights off. Mode
switches work in scenes, automations and with Siri ("turn on Twinkle").

Running the plugin as a **child bridge** is recommended (Homebridge UI: plugin
settings, "Bridge Settings"): BLE work then stays in its own process, and restarting the
plugin does not restart your other accessories.

### Several sets

Add one entry per set and match each by its full Bluetooth name (shown by
`bluetoothctl scan le`, e.g. `LampDB7240AA`) or by `address`. Each set gets its own light
tile and, with `modes`, its own effects tile. All sets share the host's adapter; BlueZ
keeps one connection per set.

```json
"devices": [
  { "name": "Tree", "namePrefix": "LampDB7240AA", "modes": ["Steady", "Twinkle"] },
  { "name": "Balcony", "namePrefix": "Lamp2C25B21C" }
]
```

If you started with one set matched by the plain `Lamp` prefix and add a second later,
set `"id": "Lamp"` on the first entry when you change its `namePrefix`, so Home keeps the
existing accessory.

Find the address with `bluetoothctl scan le` and look for `Lamp…`.

## Protocol

Service `0000ff00-0000-1000-8000-00805f9b34fb`; commands are written without response to
characteristic `ff02`.

| Function | Bytes |
|---|---|
| On | `E2 11 02 01 00 01 01` |
| Off | `E2 11 02 01 00 01 00` |
| Brightness | `E2 11 02 01 21 01 <T[level]> <level>`, level 0-40 |
| Mode + speed | `E1 11 02 01 04 F0 <mode 1-8> <speed 1-3>` |
| Set clock | `E1 11 02 01 1F F0 <h> <m> <s>` |

`T` is a fixed 41-byte table, see [`src/protocol.js`](src/protocol.js). The protocol was
recovered from the official Android app; [`docs/PROTOCOL.md`](docs/PROTOCOL.md) has the details and
the open questions.

> **Do not send guessed bytes to the controller.** Cheap BLE light controllers can be
> bricked by malformed writes. Only frames from the table above are used by the plugin.

## Troubleshooting

- **`le-connection-abort-by-local` in the log**: the link layer could not establish the
  connection (HCI status 0x3e), typical below about -80 dBm. The plugin retries 12 times;
  with `idleDisconnectSeconds: 0` it also keeps the link up so this happens rarely. A
  better-placed or external Bluetooth adapter fixes it for good. Check the signal with
  `sudo btmon` during `bluetoothctl scan le`.
- **The tile flips back after a few seconds**: the write failed. The Homebridge log says
  why, usually `no BLE device ... seen`: the host's adapter is out of range, the lights
  are unpowered, or the phone app is connected.
- The plugin answers HomeKit at once and writes in the background, so a slow or failed
  BLE link never shows as "No Response".

## Help wanted: state notifications

The controller sends notifications back, but their format is not known yet, so the
plugin cannot show changes made from the phone app or the remote. With
`logNotifications` on, the log shows lines like:

```
[Christmas Tree] notify ff01: e1...
```

If you own these lights, open an issue with a few such lines and what you did just
before them (turned on, set brightness to N, changed mode), and the state can be decoded.

## Tools

`tools/jumi_probe.py` drives the lights from any machine with
[bleak](https://github.com/hbldh/bleak) (macOS, Linux, Windows), useful to test before
setting up Homebridge:

```sh
uv run --with bleak python3 -I tools/jumi_probe.py scan
uv run --with bleak python3 -I tools/jumi_probe.py on <address>
uv run --with bleak python3 -I tools/jumi_probe.py brightness <address> 20
```

`tools/scan_lists.py` and `tools/disasm.py` are the static-analysis helpers used to
recover the protocol (need `capstone` and the app's `libapp.so`, which is not included).

## Development

```sh
npm install
npm test
```

## Disclaimer

Not affiliated with or endorsed by JUMI. Use at your own risk.

## License

MIT
