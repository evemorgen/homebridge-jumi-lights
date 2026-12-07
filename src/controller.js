'use strict';

// Owns the BLE link to one controller: connects on demand, serialises writes,
// coalesces rapid HomeKit changes and drops the link when idle so the phone app
// can still connect (the controller accepts one connection at a time).

const { SERVICE_UUID, CHAR_UUIDS, powerFrame, brightnessFrame } = require('./protocol');

class Controller {
  constructor({ ble, match, writeChar, idleMs, debounceMs, log, logNotifications }) {
    this.ble = ble;
    this.match = match;
    this.writeChar = CHAR_UUIDS[writeChar];
    this.idleMs = idleMs;
    this.debounceMs = debounceMs;
    this.log = log;
    this.logNotifications = logNotifications;
    this.link = null;
    this.devicePath = null;
    this.chars = null;
    this.queue = Promise.resolve();
    this.idleTimer = null;
    this.debounceTimer = null;
    this.sent = { on: null, level: null }; // last state written to the lights
    this.wanted = { on: null, level: null }; // latest state asked for by HomeKit
    this.waiters = [];
  }

  // Ask for a state; resolves once it has been written (or rejects on failure).
  set(partial) {
    Object.assign(this.wanted, partial);
    clearTimeout(this.debounceTimer);
    const done = new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
    this.debounceTimer = setTimeout(() => this.flush(), this.debounceMs);
    return done;
  }

  flush() {
    const waiters = this.waiters.splice(0);
    const wanted = { ...this.wanted };
    this.enqueue(() => this.apply(wanted)).then(
      () => waiters.forEach((w) => w.resolve()),
      (err) => waiters.forEach((w) => w.reject(err)),
    );
  }

  framesFor(wanted) {
    const frames = [];
    if (wanted.on === false) {
      if (this.sent.on !== false) {
        frames.push(['off', powerFrame(false)]);
      }
      return frames;
    }
    if (wanted.on === true && this.sent.on !== true) {
      frames.push(['on', powerFrame(true)]);
    }
    if (wanted.level !== null && wanted.level > 0 && wanted.level !== this.sent.level) {
      frames.push([`brightness ${wanted.level}`, brightnessFrame(wanted.level)]);
    }
    return frames;
  }

  async apply(wanted) {
    const frames = this.framesFor(wanted);
    if (frames.length === 0) {
      return;
    }
    try {
      await this.writeFrames(frames);
    } catch (err) {
      // One retry on a fresh connection: links to these controllers drop often.
      this.log.warn(`write failed (${err.message}), reconnecting and retrying once`);
      await this.drop();
      await this.writeFrames(frames);
    }
    if (wanted.on !== null) {
      this.sent.on = wanted.on;
    }
    if (wanted.on !== false && wanted.level !== null && wanted.level > 0) {
      this.sent.level = wanted.level;
    }
  }

  async writeFrames(frames) {
    await this.ensureConnected();
    for (const [label, frame] of frames) {
      await this.ble.write(this.chars[this.writeChar].path, frame);
      this.log.debug(`sent ${label}: ${frame.toString('hex')}`);
    }
    this.armIdle();
  }

  enqueue(task) {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  async ensureConnected() {
    if (this.link) {
      return;
    }
    if (!this.devicePath) {
      this.devicePath = await this.ble.discover(this.match);
      this.log.info(`found lights at ${this.devicePath}`);
    }
    // The phone app may have changed the lights since the last link: forget
    // what we sent so the full wanted state is written again.
    this.sent = { on: null, level: null };
    this.link = await this.ble.connect(this.devicePath, {
      onDisconnect: () => {
        this.log.debug('lights disconnected');
        this.link = null;
      },
    });
    this.chars = await this.ble.characteristics(this.devicePath, SERVICE_UUID);
    if (!this.chars[this.writeChar]) {
      throw new Error(`characteristic ${this.writeChar} not found on the lights`);
    }
    if (this.logNotifications) {
      for (const [uuid, c] of Object.entries(this.chars)) {
        if (c.flags.includes('notify') || c.flags.includes('indicate')) {
          await this.ble.subscribe(c.path, (value) => this.log.info(`notify ${uuid.slice(4, 8)}: ${value.toString('hex')}`))
            .catch((err) => this.log.debug(`no notifications on ${uuid}: ${err.message}`));
        }
      }
    }
    this.log.debug('connected to lights');
  }

  armIdle() {
    clearTimeout(this.idleTimer);
    if (this.idleMs > 0) {
      this.idleTimer = setTimeout(() => this.enqueue(() => this.drop()), this.idleMs);
    }
  }

  async drop() {
    clearTimeout(this.idleTimer);
    const link = this.link;
    this.link = null;
    if (link) {
      await link.disconnect();
      this.log.debug('disconnected (idle)');
    }
  }

  async shutdown() {
    clearTimeout(this.debounceTimer);
    await this.drop();
  }
}

module.exports = { Controller };
