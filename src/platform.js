'use strict';

const fs = require('fs');
const { BluezClient } = require('./bluez');
const { Controller } = require('./controller');
const {
  percentToLevel, levelToPercent, MAX_LEVEL, MODES, SPEEDS, DEFAULT_GAMMA,
} = require('./protocol');

const PLUGIN_NAME = 'homebridge-jumi-lights';
const PLATFORM_NAME = 'JumiLights';
// Where docs/README mount the host's system bus inside the Homebridge container.
const HOST_BUS_SOCKET = '/run/host-dbus/system_bus_socket';

function defaultBusAddress() {
  return fs.existsSync(HOST_BUS_SOCKET) ? `unix:path=${HOST_BUS_SOCKET}` : undefined;
}

class JumiPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cached = new Map();
    this.controllers = [];
    this.ble = null;
    api.on('didFinishLaunching', () => this.setup());
    api.on('shutdown', () => this.shutdown());
  }

  createBle(options) {
    return new BluezClient(options);
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  setup() {
    const devices = Array.isArray(this.config.devices) ? this.config.devices : [];
    const busAddress = this.config.dbusAddress || defaultBusAddress();
    if (devices.length > 0) {
      this.ble = this.createBle({ busAddress, adapter: this.config.adapter, log: this.log });
      this.log.info(`using BlueZ on ${busAddress || 'the system bus'}`);
    }
    const prefixes = devices.filter((d) => !d.address).map((d) => d.namePrefix || 'Lamp');
    if (prefixes.length > 1) {
      for (const a of prefixes) {
        if (prefixes.some((b) => b !== a && b.startsWith(a)) || prefixes.filter((b) => b === a).length > 1) {
          this.log.warn(`name prefix "${a}" matches more than one configured set: use each set's full name (e.g. LampDB7240AA) or its address`);
        }
      }
    }
    const keep = new Set();
    devices.forEach((dev, i) => {
      // HomeKit identity. `id` pins it so changing how the lights are matched
      // (prefix -> full name or address) does not create a new accessory.
      const id = dev.id || dev.address || dev.namePrefix || `device-${i}`;
      const uuid = this.api.hap.uuid.generate(`${PLATFORM_NAME}:${id}`);
      keep.add(uuid);
      let accessory = this.cached.get(uuid);
      if (!accessory) {
        accessory = new this.api.platformAccessory(dev.name || 'Christmas Lights', uuid);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
      const ctx = this.bind(accessory, dev);
      this.api.updatePlatformAccessories([accessory]);

      // Effects get their own accessory (their own tile in Home), sharing the
      // link and state with the light.
      const names = Array.isArray(dev.modes) ? dev.modes.filter(Boolean).slice(0, MODES) : [];
      if (names.length > 0) {
        const effectsUuid = this.api.hap.uuid.generate(`${PLATFORM_NAME}:${id}:effects`);
        keep.add(effectsUuid);
        let effects = this.cached.get(effectsUuid);
        if (!effects) {
          effects = new this.api.platformAccessory(`${dev.name || 'Christmas Lights'} Effects`, effectsUuid);
          this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [effects]);
        }
        ctx.persistAlso(effects);
        this.bindModes(effects, dev, ctx);
        this.api.updatePlatformAccessories([effects]);
      }
    });
    const stale = [...this.cached.values()].filter((a) => !keep.has(a.UUID));
    if (stale.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
  }

  bind(accessory, dev) {
    const { Service, Characteristic } = this.api.hap;
    const name = dev.name || 'Christmas Lights';
    const log = prefixed(this.log, name);
    const controller = new Controller({
      ble: this.ble,
      match: { address: dev.address, namePrefix: dev.namePrefix || 'Lamp' },
      writeChar: (dev.writeCharacteristic || 'ff02').toLowerCase(),
      idleMs: (dev.idleDisconnectSeconds ?? 30) * 1000,
      debounceMs: 300,
      log,
      logNotifications: dev.logNotifications !== false,
      speed: Math.max(1, Math.min(SPEEDS, Number(dev.speed) || 2)),
    });
    this.controllers.push(controller);
    controller.start();

    // The controller's state reports are not decoded yet, so HomeKit shows the
    // last state we set, persisted across restarts.
    const state = accessory.context.state || { on: false, level: MAX_LEVEL, mode: null };
    const gamma = Math.max(1, Math.min(3, Number(dev.brightnessGamma) || DEFAULT_GAMMA));
    // HomeKit shows the percentage it set; the level is derived from it, so the
    // slider never jumps when several percentages map to the same level.
    if (typeof state.percent !== 'number') {
      state.percent = levelToPercent(state.level, gamma);
    }
    state.level = percentToLevel(state.percent, gamma);
    accessory.context.state = state;

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'JUMI')
      .setCharacteristic(Characteristic.Model, 'i illumination BLE')
      .setCharacteristic(Characteristic.SerialNumber, dev.address || dev.namePrefix || 'Lamp');

    const bulb = accessory.getService(Service.Lightbulb) || accessory.addService(Service.Lightbulb, name);
    // The light is the tile's main control; mode switches show up inside the tile.
    bulb.setPrimaryService(true);
    const { On, Brightness } = Characteristic;

    // HomeKit marks an accessory "No Response" if a set takes more than a few
    // seconds, and finding plus connecting to the lights can take longer. So
    // answer HomeKit at once, write in the background, and roll the tiles back
    // if the write fails.
    const send = (partial, rollback) => {
      controller.set(partial).catch((err) => {
        log.error(`lights not updated: ${err.message}`);
        rollback();
      });
    };
    const persisted = [accessory];
    const persist = () => this.api.updatePlatformAccessories(persisted);

    bulb.getCharacteristic(On)
      .onGet(() => state.on)
      .onSet((value) => {
        const before = state.on;
        state.on = Boolean(value);
        persist();
        send({ on: state.on, level: state.level, mode: state.mode ?? null }, () => {
          state.on = before;
          bulb.updateCharacteristic(On, before);
          persist();
        });
      });

    bulb.getCharacteristic(Brightness)
      .onGet(() => state.percent)
      .onSet((value) => {
        const percent = Number(value);
        const level = percentToLevel(percent, gamma);
        if (level === 0) {
          // HomeKit sends 0 % when the slider hits the bottom: treat as off.
          bulb.setCharacteristic(On, false);
          return;
        }
        const before = { level: state.level, percent: state.percent };
        state.level = level;
        state.percent = percent;
        persist();
        send({ level }, () => {
          Object.assign(state, before);
          bulb.updateCharacteristic(Brightness, before.percent);
          persist();
        });
      });

    // Mode switches used to live on this accessory; they now have their own.
    for (const svc of [...accessory.services]) {
      if (svc.UUID === Service.Switch.UUID && String(svc.subtype || '').startsWith('mode-')) {
        accessory.removeService(svc);
      }
    }

    return {
      state, send, persist, bulb, controller,
      persistAlso: (other) => persisted.push(other),
    };
  }

  // Effects as a group of switches on their own accessory: turning one on selects that mode (and turns
  // the lights on); the others turn off. HomeKit has no effect characteristic.
  bindModes(accessory, dev, {
    state, send, persist, bulb,
  }) {
    const { Service, Characteristic } = this.api.hap;
    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'JUMI')
      .setCharacteristic(Characteristic.Model, 'i illumination BLE effects')
      .setCharacteristic(Characteristic.SerialNumber, `${dev.address || dev.namePrefix || 'Lamp'}-effects`);
    const names = Array.isArray(dev.modes) ? dev.modes.slice(0, MODES) : [];
    const switches = [];
    for (let mode = 1; mode <= MODES; mode += 1) {
      const subtype = `mode-${mode}`;
      const existing = accessory.getServiceById(Service.Switch, subtype);
      const name = names[mode - 1];
      if (!name) {
        if (existing) {
          accessory.removeService(existing);
        }
        continue;
      }
      const sw = existing || accessory.addService(Service.Switch, name, subtype);
      sw.setCharacteristic(Characteristic.Name, name);
      if (!existing) {
        // Set once: a rename in the Home app must survive restarts. Switch does
        // not list ConfiguredName as optional, so declare it before setting it.
        if (!sw.testCharacteristic(Characteristic.ConfiguredName)) {
          sw.addOptionalCharacteristic(Characteristic.ConfiguredName);
        }
        sw.setCharacteristic(Characteristic.ConfiguredName, name);
      }
      switches.push([mode, sw]);
    }
    const refresh = () => {
      for (const [mode, sw] of switches) {
        sw.updateCharacteristic(Characteristic.On, state.on && state.mode === mode);
      }
    };
    for (const [mode, sw] of switches) {
      sw.getCharacteristic(Characteristic.On)
        .onGet(() => state.on && state.mode === mode)
        .onSet((value) => {
          if (!value) {
            // A mode cannot be "unselected"; switching the active one off turns the lights off.
            if (state.mode === mode && state.on) {
              bulb.setCharacteristic(Characteristic.On, false);
            }
            setImmediate(refresh);
            return;
          }
          const before = { on: state.on, mode: state.mode };
          state.on = true;
          state.mode = mode;
          persist();
          setImmediate(refresh);
          bulb.updateCharacteristic(Characteristic.On, true);
          send({ on: true, mode, level: state.level }, () => {
            Object.assign(state, before);
            bulb.updateCharacteristic(Characteristic.On, before.on);
            refresh();
            persist();
          });
        });
    }
    bulb.getCharacteristic(Characteristic.On).on('change', () => setImmediate(refresh));
  }

  async shutdown() {
    await Promise.all(this.controllers.map((c) => c.shutdown().catch(() => {})));
    if (this.ble) {
      this.ble.close();
    }
  }
}

function prefixed(log, name) {
  const p = (fn) => (msg, ...rest) => fn.call(log, `[${name}] ${msg}`, ...rest);
  return { info: p(log.info), warn: p(log.warn), error: p(log.error), debug: p(log.debug) };
}

module.exports = { JumiPlatform, PLUGIN_NAME, PLATFORM_NAME };
