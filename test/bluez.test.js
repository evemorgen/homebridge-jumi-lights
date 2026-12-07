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
