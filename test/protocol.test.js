'use strict';

const test = require('node:test');
const assert = require('node:assert');
const p = require('../src/protocol');

const hex = (buf) => buf.toString('hex');

test('power frames match the documented bytes', () => {
  assert.strictEqual(hex(p.powerFrame(true)), 'e2110201000101');
  assert.strictEqual(hex(p.powerFrame(false)), 'e2110201000100');
});

test('brightness frames use the lookup table and clamp to 0-127', () => {
  assert.strictEqual(hex(p.brightnessFrame(0)), 'e211020121010000');
  assert.strictEqual(hex(p.brightnessFrame(1)), 'e211020121014601');
  assert.strictEqual(hex(p.brightnessFrame(20)), 'e211020121016614');
  assert.strictEqual(hex(p.brightnessFrame(40)), 'e21102012101cc28');
  // Sent on hardware during the brightness sweep:
  assert.strictEqual(hex(p.brightnessFrame(60)), 'e21102012101ff3c');
  assert.strictEqual(hex(p.brightnessFrame(80)), 'e211020121015350');
  assert.strictEqual(hex(p.brightnessFrame(100)), 'e21102012101b964');
  assert.strictEqual(hex(p.brightnessFrame(127)), 'e21102012101807f');
  assert.strictEqual(hex(p.brightnessFrame(300)), hex(p.brightnessFrame(127)));
  assert.strictEqual(hex(p.brightnessFrame(-3)), hex(p.brightnessFrame(0)));
});

test('table has one entry per level and repeats every 51 entries', () => {
  assert.strictEqual(p.BRIGHTNESS_TABLE.length, 128);
  assert.strictEqual(p.MAX_LEVEL, 127);
  for (let i = 51; i < 128; i += 1) {
    assert.strictEqual(p.BRIGHTNESS_TABLE[i], p.BRIGHTNESS_TABLE[i - 51]);
  }
});

test('percent maps to level on a gamma curve with a floor of 1', () => {
  assert.strictEqual(p.percentToLevel(0), 0);
  assert.strictEqual(p.percentToLevel(1), 1);
  assert.strictEqual(p.percentToLevel(50), 28); // 127 * 0.5^2.2 = 27.6
  assert.strictEqual(p.percentToLevel(100), 127);
  assert.strictEqual(p.levelToPercent(127), 100);
  // gamma 1 is the old straight line
  assert.strictEqual(p.percentToLevel(50, 1), 64);
  // monotonic: a higher percentage is never dimmer
  for (let pct = 1; pct < 100; pct += 1) {
    assert.ok(p.percentToLevel(pct + 1) >= p.percentToLevel(pct));
  }
});

test('mode frames carry mode and speed, clamped', () => {
  assert.strictEqual(hex(p.modeFrame(1, 2)), 'e111020104f00102');
  assert.strictEqual(hex(p.modeFrame(8, 3)), 'e111020104f00803');
  assert.strictEqual(hex(p.modeFrame(9, 0)), 'e111020104f00801');
});
