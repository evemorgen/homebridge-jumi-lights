'use strict';

const test = require('node:test');
const assert = require('node:assert');
const p = require('../src/protocol');

const hex = (buf) => buf.toString('hex');

test('power frames match the documented bytes', () => {
  assert.strictEqual(hex(p.powerFrame(true)), 'e2110201000101');
  assert.strictEqual(hex(p.powerFrame(false)), 'e2110201000100');
});

test('brightness frames use the lookup table and clamp to 0-40', () => {
  assert.strictEqual(hex(p.brightnessFrame(0)), 'e211020121010000');
  assert.strictEqual(hex(p.brightnessFrame(1)), 'e211020121014601');
  assert.strictEqual(hex(p.brightnessFrame(20)), 'e211020121016614');
  assert.strictEqual(hex(p.brightnessFrame(40)), 'e21102012101cc28');
  assert.strictEqual(hex(p.brightnessFrame(99)), hex(p.brightnessFrame(40)));
  assert.strictEqual(hex(p.brightnessFrame(-3)), hex(p.brightnessFrame(0)));
});

test('table has one entry per level', () => {
  assert.strictEqual(p.BRIGHTNESS_TABLE.length, p.MAX_LEVEL + 1);
});

test('percent maps to level with a floor of 1 for any non-zero value', () => {
  assert.strictEqual(p.percentToLevel(0), 0);
  assert.strictEqual(p.percentToLevel(1), 1);
  assert.strictEqual(p.percentToLevel(50), 20);
  assert.strictEqual(p.percentToLevel(100), 40);
  assert.strictEqual(p.levelToPercent(40), 100);
  for (let l = 1; l <= 40; l += 1) {
    assert.strictEqual(p.percentToLevel(p.levelToPercent(l)), l);
  }
});

test('mode frames carry mode and speed, clamped', () => {
  assert.strictEqual(hex(p.modeFrame(1, 2)), 'e111020104f00102');
  assert.strictEqual(hex(p.modeFrame(8, 3)), 'e111020104f00803');
  assert.strictEqual(hex(p.modeFrame(9, 0)), 'e111020104f00801');
});
