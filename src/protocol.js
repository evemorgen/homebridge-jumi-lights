'use strict';

// JUMI "i illumination" BLE protocol, recovered from the Android app (see HANDOFF.md).
// Only frames listed there are built here. Do not add guessed frames: cheap BLE
// controllers can be bricked by bad writes.

const SERVICE_UUID = '0000ff00-0000-1000-8000-00805f9b34fb';
const CHAR_UUIDS = {
  ff01: '0000ff01-0000-1000-8000-00805f9b34fb',
  ff02: '0000ff02-0000-1000-8000-00805f9b34fb',
};

const HEAD_STATE = [0xe2, 0x11, 0x02, 0x01]; // power, brightness
const HEAD_CFG = [0xe1, 0x11, 0x02, 0x01]; // mode/speed, timers, clock
const MAX_LEVEL = 127;
const MODES = 8;
const SPEEDS = 3;

// Byte sent alongside the brightness level, index = level 0..127. Taken from the
// app's 128-entry table (initialiser at 0x3c010c in libapp.so); it repeats every
// 51 entries. Levels up to 127 were confirmed on hardware to keep getting brighter.
const BRIGHTNESS_TABLE = Buffer.from(
  '00468CD3FF1960A6ECFF3379C0FF064C93D9FF2066ACF3FF3980C6FF0C5399E0FF266CB3F9FF4086CCFF1359A0E6FF2C73B9FF'
  + '00468CD3FF1960A6ECFF3379C0FF064C93D9FF2066ACF3FF3980C6FF0C5399E0FF266CB3F9FF4086CCFF1359A0E6FF2C73B9FF'
  + '00468CD3FF1960A6ECFF3379C0FF064C93D9FF2066ACF3FF3980',
  'hex',
);

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function powerFrame(on) {
  return Buffer.from([...HEAD_STATE, 0x00, 0x01, on ? 0x01 : 0x00]);
}

function brightnessFrame(level) {
  const l = clamp(level, 0, MAX_LEVEL);
  return Buffer.from([...HEAD_STATE, 0x21, 0x01, BRIGHTNESS_TABLE[l], l]);
}

// The app always sends mode and speed together: mode 1-8, speed 1-3.
function modeFrame(mode, speed) {
  return Buffer.from([...HEAD_CFG, 0x04, 0xf0, clamp(mode, 1, MODES), clamp(speed, 1, SPEEDS)]);
}

// HomeKit brightness (0-100 %) to controller level (0-127) on a power curve:
// level = 127 * (p / 100) ^ gamma. The controller's levels look linear in duty
// cycle, which the eye sees as bunched up at the top; gamma ~2.2 spreads the
// visible change evenly over the slider. gamma 1 is a straight line. Any non-zero
// percentage maps to at least level 1 so "1 %" is never dark.
const DEFAULT_GAMMA = 2.2;

function percentToLevel(percent, gamma = DEFAULT_GAMMA) {
  const p = clamp(percent, 0, 100);
  if (p === 0) {
    return 0;
  }
  return Math.max(1, Math.round(MAX_LEVEL * (p / 100) ** gamma));
}

function levelToPercent(level, gamma = DEFAULT_GAMMA) {
  const l = clamp(level, 0, MAX_LEVEL);
  return Math.round(100 * (l / MAX_LEVEL) ** (1 / gamma));
}

module.exports = {
  SERVICE_UUID,
  CHAR_UUIDS,
  MAX_LEVEL,
  MODES,
  SPEEDS,
  BRIGHTNESS_TABLE,
  modeFrame,
  DEFAULT_GAMMA,
  powerFrame,
  brightnessFrame,
  percentToLevel,
  levelToPercent,
};
