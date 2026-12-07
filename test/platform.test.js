'use strict';

const test = require('node:test');
const assert = require('node:assert');
const hap = require('hap-nodejs');
const { JumiPlatform } = require('../src/platform');
const { CHAR_UUIDS } = require('../src/protocol');

const { Service, Characteristic } = hap;
const quiet = Object.assign(() => {}, { info() {}, warn() {}, error() {}, debug() {} });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

class FakePlatformAccessory {
  constructor(name, uuid) {
    this.UUID = uuid;
    this.displayName = name;
    this.context = {};
    this.inner = new hap.Accessory(name, uuid);
  }

  get services() { return this.inner.services; }

  getService(t) { return this.inner.getService(t); }

  getServiceById(t, sub) { return this.inner.getServiceById(t, sub); }

  addService(...a) { return this.inner.addService(...a); }

  removeService(s) { this.inner.removeService(s); }
}

function fakeBle({ notFound = false, delayMs = 0 } = {}) {
  const ble = {
    writes: [],
    async discover() {
      await wait(delayMs);
      if (notFound) {
        const err = new Error('not seen');
        err.code = 'NOT_FOUND';
        throw err;
      }
      return '/dev';
    },
    async connect() { return { disconnect: async () => {} }; },
    async characteristics() { return { [CHAR_UUIDS.ff02]: { path: '/c2', flags: [] } }; },
    async write(_, data) { ble.writes.push(data.toString('hex')); },
    async subscribe() {},
    close() {},
  };
  return ble;
}

function boot(device, ble, more = []) {
  const handlers = {};
  const registered = [];
  const api = {
    hap,
    platformAccessory: FakePlatformAccessory,
    on: (evt, fn) => { handlers[evt] = fn; },
    registerPlatformAccessories: (_, __, list) => registered.push(...list),
    unregisterPlatformAccessories() {},
    updatePlatformAccessories() {},
  };
  const platform = new JumiPlatform(quiet, { platform: 'JumiLights', devices: [device, ...more] }, api);
  platform.createBle = () => ble;
  handlers.didFinishLaunching();
  const accessory = registered[0];
  return {
    platform, accessory, effects: registered[1], registered, bulb: accessory.getService(Service.Lightbulb),
  };
}

test('HomeKit gets an answer at once even when BLE is slow', async () => {
  const ble = fakeBle({ delayMs: 2000 });
  const { platform, bulb } = boot({ name: 'Tree' }, ble);
  const started = Date.now();
  await bulb.getCharacteristic(Characteristic.On).handleSetRequest(true);
  assert.ok(Date.now() - started < 200);
  await platform.shutdown();
});

test('on and brightness reach the lights', async () => {
  const ble = fakeBle();
  const { platform, bulb } = boot({ name: 'Tree' }, ble);
  await bulb.getCharacteristic(Characteristic.On).handleSetRequest(true);
  await bulb.getCharacteristic(Characteristic.Brightness).handleSetRequest(50);
  await wait(450);
  assert.deepStrictEqual(ble.writes, ['e2110201000101', 'e211020121010c1c']);
  assert.strictEqual(bulb.getCharacteristic(Characteristic.Brightness).value, 50);
  await platform.shutdown();
});

test('a failed write rolls the Home tile back', async () => {
  const ble = fakeBle({ notFound: true });
  const { platform, bulb } = boot({ name: 'Tree' }, ble);
  await bulb.getCharacteristic(Characteristic.On).handleSetRequest(true);
  assert.strictEqual(bulb.getCharacteristic(Characteristic.On).value, true);
  await wait(450);
  assert.strictEqual(bulb.getCharacteristic(Characteristic.On).value, false);
  await platform.shutdown();
});

test('named modes become switches on a separate accessory that act as a group', async () => {
  const ble = fakeBle();
  const {
    platform, accessory, effects, registered, bulb,
  } = boot({ name: 'Tree', modes: ['Steady', 'Twinkle'], speed: 1 }, ble);
  assert.strictEqual(registered.length, 2);
  assert.strictEqual(effects.displayName, 'Tree Effects');
  assert.strictEqual(accessory.getService(Service.Switch), undefined);
  const steady = effects.getServiceById(Service.Switch, 'mode-1');
  const twinkle = effects.getServiceById(Service.Switch, 'mode-2');
  assert.ok(steady && twinkle);
  assert.strictEqual(bulb.isPrimaryService, true);
  assert.strictEqual(effects.getServiceById(Service.Switch, 'mode-3'), undefined);

  await twinkle.getCharacteristic(Characteristic.On).handleSetRequest(true);
  await wait(450);
  assert.deepStrictEqual(ble.writes, ['e2110201000101', 'e111020104f00201', 'e21102012101807f']);
  assert.strictEqual(bulb.getCharacteristic(Characteristic.On).value, true);

  await steady.getCharacteristic(Characteristic.On).handleSetRequest(true);
  await wait(450);
  assert.strictEqual(ble.writes.at(-1), 'e111020104f00101');
  assert.strictEqual(twinkle.getCharacteristic(Characteristic.On).value, false);
  assert.strictEqual(steady.getCharacteristic(Characteristic.On).value, true);

  // Switching the active mode off turns the lights off.
  await steady.getCharacteristic(Characteristic.On).handleSetRequest(false);
  await wait(450);
  assert.strictEqual(ble.writes.at(-1), 'e2110201000100');
  assert.strictEqual(steady.getCharacteristic(Characteristic.On).value, false);
  await platform.shutdown();
});

test('no modes configured means no effects accessory', () => {
  const { registered } = boot({ name: 'Tree' }, fakeBle());
  assert.strictEqual(registered.length, 1);
});

test('two sets get separate accessories, and id keeps the first one stable', () => {
  const single = boot({ name: 'Tree', namePrefix: 'Lamp' }, fakeBle());
  const two = boot(
    { name: 'Tree', id: 'Lamp', namePrefix: 'LampDB7240AA' },
    fakeBle(),
    [{ name: 'Balcony', namePrefix: 'Lamp2C25B21C', modes: ['A'] }],
  );
  assert.strictEqual(two.registered.length, 3);
  assert.strictEqual(two.registered[0].UUID, single.accessory.UUID);
  assert.notStrictEqual(two.registered[1].UUID, two.registered[0].UUID);
  assert.deepStrictEqual(two.registered.map((a) => a.displayName), ['Tree', 'Balcony', 'Balcony Effects']);
});
