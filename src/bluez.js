'use strict';

// Minimal BlueZ (D-Bus) GATT client: find a device, connect, write, subscribe.
// Talks to the host's bluetoothd, so it needs no native modules and no raw HCI
// access, and it coexists with everything else using Bluetooth on the host.

const dbus = require('dbus-next');

const { Variant } = dbus;
const BLUEZ = 'org.bluez';
const IFACE = {
  adapter: 'org.bluez.Adapter1',
  device: 'org.bluez.Device1',
  char: 'org.bluez.GattCharacteristic1',
  props: 'org.freedesktop.DBus.Properties',
  om: 'org.freedesktop.DBus.ObjectManager',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// BlueZ often refuses the first LE connect with "le-connection-abort-by-local"
// (seen on a USB Realtek/Intel adapter: attempt 1 fails, attempt 2 works), so
// transient connect errors are retried a few times.
const TRANSIENT = /le-connection-abort-by-local|le-connection-abort-by-remote|Software caused connection abort|InProgress|br-connection-canceled|Operation already in progress|org\.bluez\.Error\.Failed/;

const GONE = /doesn't exist|UnknownObject|interface not found in proxy object|Does Not Exist/i;

async function retry(fn, { attempts = 4, delayMs = 750, maxDelayMs = 2000, isTransient = (err) => TRANSIENT.test(`${err.type || ''} ${err.message || ''}`), onRetry } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= attempts || !isTransient(err)) {
        throw err;
      }
      if (onRetry) {
        onRetry(err, attempt);
      }
      await sleep(Math.min(delayMs * attempt, maxDelayMs));
    }
  }
}

function unwrap(props) {
  const out = {};
  for (const [key, value] of Object.entries(props || {})) {
    out[key] = value instanceof Variant ? value.value : value;
  }
  return out;
}

function openBus(address) {
  // dbus-next's systemBus() only reads DBUS_SYSTEM_BUS_ADDRESS; an explicit
  // address lets the plugin reach the host bus from inside a container without
  // touching the container's own bus (used by avahi).
  return address ? dbus.sessionBus({ busAddress: address }) : dbus.systemBus();
}

class BluezClient {
  constructor({ busAddress, adapter, log }) {
    this.busAddress = busAddress;
    this.bus = null;
    this.busFailed = null;
    this.adapterName = adapter || null;
    this.log = log;
  }

  // The bus is opened lazily and rebuilt after a failure. A missing socket (no
  // BlueZ, or the host bus not mounted into a container) or a dropped connection
  // makes dbus-next emit 'error'; unhandled, that would crash Homebridge.
  getBus() {
    if (!this.bus) {
      const bus = openBus(this.busAddress);
      let reject;
      const failed = new Promise((_, r) => { reject = r; });
      failed.catch(() => {});
      bus.on('error', (err) => {
        this.log.error(`D-Bus connection to BlueZ failed: ${err.message}. Is bluetoothd running, and in Docker is the host bus mounted (see README)?`);
        if (this.bus === bus) {
          this.bus = null;
        }
        try {
          bus.disconnect();
        } catch (e) {
          // already closed
        }
        reject(err);
      });
      this.bus = bus;
      this.busFailed = failed;
    }
    return this.bus;
  }

  async proxy(path, timeoutMs = 15000) {
    const bus = this.getBus();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('BlueZ did not answer on D-Bus')), timeoutMs);
    });
    try {
      return await Promise.race([bus.getProxyObject(BLUEZ, path), this.busFailed, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async managedObjects() {
    const root = await this.proxy('/');
    const objects = await root.getInterface(IFACE.om).GetManagedObjects();
    const out = {};
    for (const [path, ifaces] of Object.entries(objects)) {
      out[path] = {};
      for (const [name, props] of Object.entries(ifaces)) {
        out[path][name] = unwrap(props);
      }
    }
    return out;
  }

  async adapterPath() {
    const objects = await this.managedObjects();
    const paths = Object.keys(objects).filter((p) => objects[p][IFACE.adapter]);
    // hciN can change when a USB adapter resets or the host reboots; its MAC does not.
    const wanted = (this.adapterName || '').toUpperCase();
    const path = this.adapterName
      ? paths.find((p) => p.endsWith(`/${this.adapterName}`) || (objects[p][IFACE.adapter].Address || '').toUpperCase() === wanted)
      : paths[0];
    if (!path) {
      throw new Error(`no Bluetooth adapter${this.adapterName ? ` ${this.adapterName}` : ''} found in BlueZ`);
    }
    return path;
  }

  static matches(device, { address, namePrefix }) {
    if (address) {
      return (device.Address || '').toUpperCase() === address.toUpperCase();
    }
    return (device.Name || device.Alias || '').startsWith(namePrefix);
  }

  async findDevicePath(match, adapterPath) {
    const objects = await this.managedObjects();
    return Object.keys(objects).find(
      (p) => p.startsWith(`${adapterPath}/`) && objects[p][IFACE.device] && BluezClient.matches(objects[p][IFACE.device], match),
    );
  }

  // Returns the D-Bus path of the device, running LE discovery if BlueZ has not seen it yet.
  async discover(match, timeoutMs = 20000) {
    const adapterPath = await this.adapterPath();
    let path = await this.findDevicePath(match, adapterPath);
    if (path) {
      return path;
    }
    this.log.info(`scanning for ${match.address || `${match.namePrefix}...`}`);
    const adapter = (await this.proxy(adapterPath)).getInterface(IFACE.adapter);
    await adapter.SetDiscoveryFilter({ Transport: new Variant('s', 'le') });
    let started = false;
    try {
      await adapter.StartDiscovery();
      started = true;
    } catch (err) {
      // InProgress: someone else is already scanning, which is fine.
      if (!String(err.type || err.message).includes('InProgress')) {
        throw err;
      }
    }
    try {
      const deadline = Date.now() + timeoutMs;
      while (!path && Date.now() < deadline) {
        await sleep(1000);
        path = await this.findDevicePath(match, adapterPath);
      }
    } finally {
      if (started) {
        await adapter.StopDiscovery().catch(() => {});
      }
    }
    if (!path) {
      const what = match.address || `a name starting with "${match.namePrefix}"`;
      const err = new Error(`no BLE device with ${what} seen within ${timeoutMs / 1000} s (out of range, unpowered, or connected to the phone app?)`);
      err.code = 'NOT_FOUND';
      throw err;
    }
    return path;
  }

  // A weak link (around -85 dBm) fails roughly two connects in three with HCI
  // status 0x3e "Connection Failed to be Established", hence the many attempts.
  async connect(devicePath, { onDisconnect, timeoutMs = 20000, attempts = 12 } = {}) {
    const obj = await this.proxy(devicePath);
    const device = obj.getInterface(IFACE.device);
    const props = obj.getInterface(IFACE.props);
    try {
      await retry(() => device.Connect(), {
        attempts,
        delayMs: 500,
        onRetry: (err, attempt) => this.log.debug(`connect attempt ${attempt} failed (${err.message}), retrying`),
      });
    } catch (err) {
      // BlueZ removes an unconnected device about 30 s after discovery stops
      // (TemporaryTimeout), which a run of failed attempts on a weak link can outlast.
      if (GONE.test(`${err.type || ''} ${err.message || ''}`)) {
        err.code = 'GONE';
      }
      throw err;
    }
    const deadline = Date.now() + timeoutMs;
    while (!(await props.Get(IFACE.device, 'ServicesResolved')).value) {
      if (Date.now() > deadline) {
        await device.Disconnect().catch(() => {});
        throw new Error('connected but GATT services did not resolve in time');
      }
      await sleep(200);
    }
    const onChange = (iface, changed) => {
      if (iface === IFACE.device && changed.Connected && changed.Connected.value === false) {
        props.removeListener('PropertiesChanged', onChange);
        if (onDisconnect) {
          onDisconnect();
        }
      }
    };
    props.on('PropertiesChanged', onChange);
    return {
      disconnect: async () => {
        props.removeListener('PropertiesChanged', onChange);
        await device.Disconnect().catch(() => {});
      },
    };
  }

  // Best effort: Disconnect also cancels a connect BlueZ still has pending.
  async cancelConnect(devicePath) {
    const obj = await this.proxy(devicePath, 5000);
    await obj.getInterface(IFACE.device).Disconnect();
  }

  // Map of lower-case characteristic UUID -> D-Bus path under the given service.
  async characteristics(devicePath, serviceUuid) {
    const objects = await this.managedObjects();
    const servicePath = Object.keys(objects).find(
      (p) => p.startsWith(`${devicePath}/`) && objects[p]['org.bluez.GattService1']
        && objects[p]['org.bluez.GattService1'].UUID.toLowerCase() === serviceUuid,
    );
    if (!servicePath) {
      throw new Error(`device has no GATT service ${serviceUuid}`);
    }
    const out = {};
    for (const [p, ifaces] of Object.entries(objects)) {
      if (ifaces[IFACE.char] && ifaces[IFACE.char].Service === servicePath) {
        out[ifaces[IFACE.char].UUID.toLowerCase()] = { path: p, flags: ifaces[IFACE.char].Flags || [] };
      }
    }
    return out;
  }

  // Write without response, as the phone app does.
  async write(charPath, data) {
    const obj = await this.proxy(charPath);
    await obj.getInterface(IFACE.char).WriteValue(data, { type: new Variant('s', 'command') });
  }

  async subscribe(charPath, onValue) {
    const obj = await this.proxy(charPath);
    const props = obj.getInterface(IFACE.props);
    props.on('PropertiesChanged', (iface, changed) => {
      if (iface === IFACE.char && changed.Value) {
        onValue(Buffer.from(changed.Value.value));
      }
    });
    await obj.getInterface(IFACE.char).StartNotify();
  }

  close() {
    if (this.bus) {
      this.bus.disconnect();
      this.bus = null;
    }
  }
}

module.exports = { BluezClient, retry, GONE };
