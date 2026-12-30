'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { retry } = require('../src/bluez');

const abort = () => Object.assign(new Error('le-connection-abort-by-local'), { type: 'org.bluez.Error.Failed' });

test('transient connect errors are retried until one succeeds', async () => {
  let calls = 0;
  const result = await retry(async () => {
    calls += 1;
    if (calls < 3) {
      throw abort();
    }
    return 'ok';
  }, { delayMs: 1 });
  assert.strictEqual(result, 'ok');
  assert.strictEqual(calls, 3);
});

test('retries stop after the attempt limit', async () => {
  let calls = 0;
  await assert.rejects(retry(async () => { calls += 1; throw abort(); }, { attempts: 4, delayMs: 1 }), /abort-by-local/);
  assert.strictEqual(calls, 4);
});

test('other errors are not retried', async () => {
  let calls = 0;
  await assert.rejects(retry(async () => { calls += 1; throw new Error('org.bluez.Error.NotSupported'); }, { delayMs: 1 }));
  assert.strictEqual(calls, 1);
});

test('a missing D-Bus socket is reported as an error, not an uncaught exception', async () => {
  const { BluezClient } = require('../src/bluez');
  const errors = [];
  const uncaught = [];
  const onUncaught = (e) => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  const log = { info() {}, warn() {}, debug() {}, error: (m) => errors.push(m) };
  const c = new BluezClient({ busAddress: 'unix:path=/nonexistent/jumi-test-bus', log });
  await assert.rejects(c.adapterPath(), /ENOENT|did not answer/);
  // a second call reopens the bus and fails the same way
  await assert.rejects(c.adapterPath(), /ENOENT|did not answer/);
  await new Promise((r) => setTimeout(r, 100));
  process.removeListener('uncaughtException', onUncaught);
  c.close();
  assert.deepStrictEqual(uncaught, []);
  assert.ok(errors.some((m) => m.includes('D-Bus connection to BlueZ failed')));
});

test('the adapter is found by name or MAC, and a MAC survives hciN renumbering', async () => {
  const { BluezClient } = require('../src/bluez');
  const pick = (adapter, usbName) => {
    const c = new BluezClient({ adapter, log: {} });
    c.managedObjects = async () => ({
      '/org/bluez': {},
      '/org/bluez/hci0': { 'org.bluez.Adapter1': { Address: '00:00:00:00:00:01' } },
      [`/org/bluez/${usbName}`]: { 'org.bluez.Adapter1': { Address: '00:00:00:00:00:AB' } },
    });
    return c.adapterPath();
  };
  assert.strictEqual(await pick(undefined, 'hci1'), '/org/bluez/hci0');
  assert.strictEqual(await pick('hci1', 'hci1'), '/org/bluez/hci1');
  assert.strictEqual(await pick('00:00:00:00:00:ab', 'hci1'), '/org/bluez/hci1');
  assert.strictEqual(await pick('00:00:00:00:00:ab', 'hci2'), '/org/bluez/hci2');
  await assert.rejects(pick('hci1', 'hci2'), /no Bluetooth adapter hci1 found/);
});

test('the vanished-device pattern matches what BlueZ and dbus-next report', () => {
  const { GONE } = require('../src/bluez');
  assert.ok(GONE.test('Method "Connect" with signature "" on interface "org.bluez.Device1" doesn\'t exist'));
  assert.ok(GONE.test('interface not found in proxy object: org.bluez.Device1'));
  assert.ok(GONE.test('org.freedesktop.DBus.Error.UnknownObject'));
  assert.ok(!GONE.test('le-connection-abort-by-local'));
});
