'use strict';

const fs = require('fs');
const { BluezClient } = require('./bluez');
const { Controller } = require('./controller');
const { percentToLevel, levelToPercent, MAX_LEVEL } = require('./protocol');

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

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  setup() {
    const devices = Array.isArray(this.config.devices) ? this.config.devices : [];
    const busAddress = this.config.dbusAddress || defaultBusAddress();
    if (devices.length > 0) {
      this.ble = new BluezClient({ busAddress, adapter: this.config.adapter, log: this.log });
      this.log.info(`using BlueZ on ${busAddress || 'the system bus'}`);
    }
    const keep = new Set();
    devices.forEach((dev, i) => {
      const id = dev.address || dev.namePrefix || `device-${i}`;
      const uuid = this.api.hap.uuid.generate(`${PLATFORM_NAME}:${id}`);
      keep.add(uuid);
      let accessory = this.cached.get(uuid);
      if (!accessory) {
        accessory = new this.api.platformAccessory(dev.name || 'Christmas Lights', uuid);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
      this.bind(accessory, dev);
    });
    const stale = [...this.cached.values()].filter((a) => !keep.has(a.UUID));
    if (stale.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
  }

  bind(accessory, dev) {
    const { Service, Characteristic, HapStatusError, HAPStatus } = this.api.hap;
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
    });
    this.controllers.push(controller);

    // The controller's state reports are not decoded yet, so HomeKit shows the
    // last state we set, persisted across restarts.
    const state = accessory.context.state || { on: false, level: MAX_LEVEL };
    accessory.context.state = state;

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'JUMI')
      .setCharacteristic(Characteristic.Model, 'i illumination BLE')
      .setCharacteristic(Characteristic.SerialNumber, dev.address || dev.namePrefix || 'Lamp');

    const bulb = accessory.getService(Service.Lightbulb) || accessory.addService(Service.Lightbulb, name);
    const fail = (err) => {
      log.error(err.message);
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    };

    bulb.getCharacteristic(Characteristic.On)
      .onGet(() => state.on)
      .onSet(async (value) => {
        state.on = Boolean(value);
        await controller.set({ on: state.on, level: state.level }).catch(fail);
      });

    bulb.getCharacteristic(Characteristic.Brightness)
      .onGet(() => levelToPercent(state.level))
      .onSet(async (value) => {
        const level = percentToLevel(Number(value));
        if (level === 0) {
          // HomeKit sends 0 % when dragging the slider to the bottom: treat as off.
          state.on = false;
          await controller.set({ on: false }).catch(fail);
          bulb.updateCharacteristic(Characteristic.On, false);
          return;
        }
        state.level = level;
        await controller.set({ level }).catch(fail);
      });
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
