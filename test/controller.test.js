'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Controller } = require('../src/controller');
const { CHAR_UUIDS } = require('../src/protocol');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeBle({ failWrites = 0 } = {}) {
  const ble = {
    writes: [],
    connects: 0,
    disconnects: 0,
    failWrites,
    discovers: 0,
    notFound: false,
    async discover() {
      ble.discovers += 1;
      if (ble.notFound) {
        const err = new Error('not seen');
        err.code = 'NOT_FOUND';
        throw err;
      }
      return '/org/bluez/hci0/dev_X';
    },
    async connect(_, opts = {}) {
      ble.connects += 1;
      ble.onDisconnect = opts.onDisconnect;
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
    ble, match: { namePrefix: 'Lamp' }, writeChar: 'ff02', idleMs: 60000, debounceMs: 5, log: quiet, logNotifications: false, ...opts,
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

test('a device that is not found fails at once, without a second scan', async () => {
  const ble = fakeBle();
  ble.notFound = true;
  const c = make(ble);
  await assert.rejects(c.set({ on: true }), /not seen/);
  assert.strictEqual(ble.discovers, 1);
});

test('mode is sent after power and before brightness, and only when it changes', async () => {
  const ble = fakeBle();
  const c = make(ble, { speed: 3 });
  await c.set({ on: true, mode: 4, level: 40 });
  await c.set({ mode: 4 });
  await c.set({ mode: 5 });
  assert.deepStrictEqual(ble.writes, [
    '/c2:e2110201000101', '/c2:e111020104f00403', '/c2:e21102012101cc28', '/c2:e111020104f00503',
  ]);
});

test('a new connection resends the full state', async () => {
  const ble = fakeBle();
  const c = make(ble);
  await c.set({ on: true, level: 40 });
  await c.drop();
  await c.set({ level: 40 });
  assert.deepStrictEqual(ble.writes, [
    '/c2:e2110201000101', '/c2:e21102012101cc28', '/c2:e2110201000101', '/c2:e21102012101cc28',
  ]);
});

test('keep-connected mode connects at start and reconnects after a drop', async () => {
  const ble = fakeBle();
  const c = make(ble, { idleMs: 0 });
  c.start();
  await wait(20);
  assert.strictEqual(ble.connects, 1);
  assert.ok(c.link);
  ble.onDisconnect();
  assert.strictEqual(c.link, null);
  await wait(2100);
  assert.strictEqual(ble.connects, 2);
  assert.ok(c.link);
  await c.set({ on: true });
  assert.strictEqual(ble.connects, 2);
  assert.deepStrictEqual(ble.writes, ['/c2:e2110201000101']);
  await c.shutdown();
});

test('shutdown stops background reconnects', async () => {
  const ble = fakeBle();
  const c = make(ble, { idleMs: 0 });
  c.start();
  await wait(20);
  await c.shutdown();
  ble.onDisconnect();
  await wait(2100);
  assert.strictEqual(ble.connects, 1);
});

test('a connect that never answers times out, rescans and does not block the queue', async () => {
  // keep-connected background loop: a hung connect must fail and be retried, not hang forever

  const ble = fakeBle();
  let hang = true;
  const realConnect = ble.connect;
  let late;
  ble.cancels = 0;
  ble.cancelConnect = async () => { ble.cancels += 1; };
  ble.connect = (path, opts) => {
    if (hang) {
      hang = false;
      return new Promise((resolve) => { late = () => resolve({ disconnect: async () => { ble.disconnects += 1; } }); });
    }
    return realConnect(path, opts);
  };
  const c = make(ble, { connectTimeoutMs: 50 });
  await c.set({ on: true }); // first connect hangs and times out, the write's one retry gets through
  assert.strictEqual(ble.cancels, 1);
  assert.strictEqual(ble.discovers, 2); // rescanned after the timeout
  assert.deepStrictEqual(ble.writes, ['/c2:e2110201000101']);
  const current = c.link;
  late(); // the stuck BlueZ call finally answers: that link is closed, not adopted
  await wait(10);
  assert.strictEqual(c.link, current);
  assert.strictEqual(ble.disconnects, 1);
});

test('a hung background connect is logged and retried', async () => {
  const ble = fakeBle();
  const warns = [];
  ble.connect = () => new Promise(() => {});
  const c = make(ble, { idleMs: 0, connectTimeoutMs: 30, log: { ...quiet, warn: (m) => warns.push(m) } });
  c.start();
  await wait(100);
  await c.shutdown();
  assert.ok(warns.some((m) => m.includes('connect did not finish within 0.03 s')));
});

test('a device object BlueZ dropped is found again by a fresh scan', async () => {
  const ble = fakeBle();
  const realConnect = ble.connect;
  let gone = true;
  ble.connect = (path, opts) => {
    if (gone) {
      gone = false;
      return Promise.reject(new Error('interface not found in proxy object: org.bluez.Device1'));
    }
    return realConnect(path, opts);
  };
  const c = make(ble, { idleMs: 0 });
  c.reconnectBackoffMs = 20;
  c.start();
  await wait(100);
  await c.shutdown();
  assert.strictEqual(ble.discovers, 2); // rescanned instead of reusing the stale path
  assert.strictEqual(ble.connects, 1);
});

test('an undelivered state is retried until it lands, and only the latest one is sent', async () => {
  const ble = fakeBle();
  ble.notFound = true;
  const c = make(ble, { retryMinMs: 30, retryMaxMs: 30 });
  await assert.rejects(c.set({ on: true, level: 10 }));
  c.set({ level: 20 }).catch(() => {});
  c.set({ level: 30 }).catch(() => {});
  await wait(80);
  assert.deepStrictEqual(ble.writes, []);
  ble.notFound = false;
  await wait(80);
  // on + the latest brightness only; 10 and 20 are never replayed
  const { brightnessFrame } = require('../src/protocol');
  assert.deepStrictEqual(ble.writes, ['/c2:e2110201000101', `/c2:${brightnessFrame(30).toString('hex')}`]);
  assert.strictEqual(c.undelivered, false);
  const n = ble.writes.length;
  await wait(100);
  assert.strictEqual(ble.writes.length, n); // delivered: retries stop
  await c.shutdown();
});

test('a delivered state is not retried and a reconnect does not resend it', async () => {
  const ble = fakeBle();
  const c = make(ble, { idleMs: 0, retryMinMs: 20 });
  c.start();
  await wait(20);
  await c.set({ on: true });
  ble.onDisconnect();
  await wait(2100);
  assert.strictEqual(ble.connects, 2);
  assert.deepStrictEqual(ble.writes, ['/c2:e2110201000101']);
  await c.shutdown();
});

test('a pending state is delivered as soon as the background reconnect succeeds', async () => {
  const ble = fakeBle();
  const c = make(ble, { idleMs: 0, retryMinMs: 60000 });
  ble.notFound = true;
  c.start();
  await wait(20);
  await assert.rejects(c.set({ on: true }));
  ble.notFound = false;
  c.reconnectBackoffMs = 0;
  c.scheduleReconnect(10);
  await wait(60);
  assert.deepStrictEqual(ble.writes, ['/c2:e2110201000101']);
  await c.shutdown();
});

test('a device BlueZ removes during connect attempts is rediscovered and connected', async () => {
  const ble = fakeBle();
  const realConnect = ble.connect;
  let gone = 1;
  ble.connect = (path, opts) => {
    if (gone > 0) {
      gone -= 1;
      const err = new Error('Method "Connect" with signature "" on interface "org.bluez.Device1" doesn\'t exist');
      err.code = 'GONE';
      return Promise.reject(err);
    }
    return realConnect(path, opts);
  };
  const c = make(ble);
  await c.set({ on: true });
  assert.strictEqual(ble.discovers, 2);
  assert.strictEqual(ble.connects, 1);
  assert.deepStrictEqual(ble.writes, ['/c2:e2110201000101']);
});

test('a device that keeps vanishing gives up after three rounds', async () => {
  const ble = fakeBle();
  ble.connect = () => Promise.reject(Object.assign(new Error('UnknownObject'), { code: 'GONE' }));
  const c = make(ble, { retryMinMs: 60000 });
  await assert.rejects(c.set({ on: true }), /UnknownObject/);
  await c.shutdown();
});
