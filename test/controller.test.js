'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Controller } = require('../src/controller');
const { CHAR_UUIDS } = require('../src/protocol');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

function fakeBle({ failWrites = 0 } = {}) {
  const ble = {
    writes: [],
    connects: 0,
    disconnects: 0,
    failWrites,
    async discover() { return '/org/bluez/hci0/dev_X'; },
    async connect() {
      ble.connects += 1;
      return { disconnect: async () => { ble.disconnects += 1; } };
    },
    async characteristics() {
      return {
        [CHAR_UUIDS.ff01]: { path: '/c1', flags: ['notify'] },
        [CHAR_UUIDS.ff02]: { path: '/c2', flags: ['write-without-response'] },
      };
    },
    async write(path, data) {
      if (ble.failWrites > 0) {
        ble.failWrites -= 1;
        throw new Error('link lost');
      }
      ble.writes.push(`${path}:${data.toString('hex')}`);
    },
    async subscribe() {},
  };
  return ble;
}

function make(ble, opts = {}) {
  return new Controller({
    ble, match: { namePrefix: 'Lamp' }, writeChar: 'ff02', idleMs: 0, debounceMs: 5, log: quiet, logNotifications: false, ...opts,
  });
}

test('rapid changes coalesce into one write of the final state', async () => {
  const ble = fakeBle();
  const c = make(ble);
  await Promise.all([c.set({ on: true, level: 10 }), c.set({ level: 20 }), c.set({ level: 30 })]);
  assert.deepStrictEqual(ble.writes, ['/c2:e2110201000101', '/c2:e21102012101991e']);
});

test('off sends only the off frame, and repeated state is not resent', async () => {
  const ble = fakeBle();
  const c = make(ble);
  await c.set({ on: true, level: 40 });
  await c.set({ on: true, level: 40 });
  await c.set({ on: false });
  assert.deepStrictEqual(ble.writes, ['/c2:e2110201000101', '/c2:e21102012101cc28', '/c2:e2110201000100']);
});

test('a failed write reconnects and retries once', async () => {
  const ble = fakeBle({ failWrites: 1 });
  const c = make(ble);
  await c.set({ on: true });
  assert.deepStrictEqual(ble.writes, ['/c2:e2110201000101']);
  assert.strictEqual(ble.connects, 2);
});

test('two failures surface as an error', async () => {
  const ble = fakeBle({ failWrites: 2 });
  const c = make(ble);
  await assert.rejects(c.set({ on: true }), /link lost/);
});

test('idle timeout drops the link', async () => {
  const ble = fakeBle();
  const c = make(ble, { idleMs: 10 });
  await c.set({ on: true });
  await new Promise((r) => setTimeout(r, 40));
  assert.strictEqual(ble.disconnects, 1);
  assert.strictEqual(c.link, null);
});
