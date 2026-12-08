'use strict';

// Owns the BLE link to one controller: connects on demand, serialises writes and
// coalesces rapid HomeKit changes. With idleMs > 0 it drops the link when idle so
// the phone app can still connect (the controller accepts one connection at a
// time). With idleMs = 0 it keeps the link up and reconnects in the background
// when it drops, so HomeKit commands do not wait for a slow connect.

const {
  SERVICE_UUID, CHAR_UUIDS, powerFrame, brightnessFrame, modeFrame,
} = require('./protocol');

class Controller {
  constructor({
    ble, match, writeChar, idleMs, debounceMs, log, logNotifications, speed = 2, connectTimeoutMs = 90000,
    retryMinMs = 5000, retryMaxMs = 120000,
  }) {
    this.ble = ble;
    this.match = match;
    this.writeChar = CHAR_UUIDS[writeChar];
    this.idleMs = idleMs;
    this.debounceMs = debounceMs;
    this.log = log;
    this.logNotifications = logNotifications;
    this.speed = speed;
    this.connectTimeoutMs = connectTimeoutMs;
    this.attempt = null;
    this.link = null;
    this.devicePath = null;
    this.chars = null;
    this.queue = Promise.resolve();
    this.idleTimer = null;
    this.debounceTimer = null;
    this.sent = { on: null, level: null, mode: null }; // last state written to the lights
    this.wanted = { on: null, level: null, mode: null }; // latest state asked for by HomeKit
    this.waiters = [];
    // Delivery retries: a state HomeKit asked for is retried until it is written,
    // always as the latest wanted state (older ones are never replayed).
    this.undelivered = false;
    this.generation = 0;
    this.retryTimer = null;
    this.retryMinMs = retryMinMs;
    this.retryMaxMs = retryMaxMs;
    this.retryBackoffMs = retryMinMs;
    this.keepConnected = idleMs === 0;
    this.reconnectTimer = null;
    this.reconnectBackoffMs = 30000;
    this.stopped = false;
  }

  // Connect up front when keeping the link open.
  start() {
    if (this.keepConnected) {
      this.scheduleReconnect(0);
    }
  }

  scheduleReconnect(delayMs) {
    clearTimeout(this.reconnectTimer);
    if (this.stopped || !this.keepConnected) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.enqueue(() => this.ensureConnected()).then(() => {
        this.reconnectBackoffMs = 30000;
        if (this.undelivered) {
          clearTimeout(this.retryTimer);
          this.flush(); // link is back: deliver what is still pending now
        }
      }, (err) => {
        const wait = this.reconnectBackoffMs;
        this.reconnectBackoffMs = Math.min(wait * 2, 300000);
        this.log.warn(`background connect failed (${err.message}), retrying in ${wait / 1000} s`);
        this.scheduleReconnect(wait);
      });
    }, delayMs);
    this.reconnectTimer.unref();
  }

  // Ask for a state; resolves once it has been written, rejects if the first
  // attempt fails. Either way it keeps being retried until it is written.
  set(partial) {
    Object.assign(this.wanted, partial);
    this.undelivered = true;
    this.generation += 1;
    clearTimeout(this.retryTimer);
    this.retryBackoffMs = this.retryMinMs;
    clearTimeout(this.debounceTimer);
    const done = new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
    this.debounceTimer = setTimeout(() => this.flush(), this.debounceMs);
    return done;
  }

  flush() {
    const waiters = this.waiters.splice(0);
    const wanted = { ...this.wanted };
    const generation = this.generation;
    this.enqueue(() => this.apply(wanted)).then(() => {
      if (this.generation === generation) {
        this.undelivered = false;
        this.retryBackoffMs = this.retryMinMs;
      }
      waiters.forEach((w) => w.resolve());
    }, (err) => {
      waiters.forEach((w) => w.reject(err));
      if (this.generation === generation) {
        this.scheduleRetry(err); // a newer set() has its own flush coming
      }
    });
  }

  scheduleRetry(err) {
    clearTimeout(this.retryTimer);
    if (this.stopped || !this.undelivered) {
      return;
    }
    const wait = this.retryBackoffMs;
    this.retryBackoffMs = Math.min(wait * 2, this.retryMaxMs);
    this.log.warn(`not delivered (${err.message}), retrying in ${wait / 1000} s`);
    this.retryTimer = setTimeout(() => this.flush(), wait);
    this.retryTimer.unref();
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
    if (wanted.mode !== null && wanted.mode !== this.sent.mode) {
      frames.push([`mode ${wanted.mode} speed ${this.speed}`, modeFrame(wanted.mode, this.speed)]);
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
    this.log.info(`sending ${frames.map(([label]) => label).join(', ')}`);
    try {
      await this.writeFrames(frames);
    } catch (err) {
      if (err.code === 'NOT_FOUND') {
        throw err; // a fresh scan right after a failed one will not find it either
      }
      // One retry on a fresh connection: links to these controllers drop often.
      this.log.warn(`write failed (${err.message}), reconnecting and retrying once`);
      await this.drop();
      this.devicePath = null;
      await this.writeFrames(frames);
    }
    if (wanted.on !== null) {
      this.sent.on = wanted.on;
    }
    if (wanted.on !== false && wanted.level !== null && wanted.level > 0) {
      this.sent.level = wanted.level;
    }
    if (wanted.on !== false && wanted.mode !== null) {
      this.sent.mode = wanted.mode;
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

  // A BlueZ call that never answers (seen with a lamp that went out of range
  // mid-connect) would otherwise block this controller's queue for good: no
  // retries, no log line, HomeKit commands silently pile up. So the whole
  // connect gets a deadline, and a connect that finishes after it is undone.
  async ensureConnected() {
    if (this.link) {
      return;
    }
    const attempt = {};
    this.attempt = attempt;
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`connect did not finish within ${this.connectTimeoutMs / 1000} s`);
        err.code = 'TIMEOUT';
        reject(err);
      }, this.connectTimeoutMs);
    });
    try {
      await Promise.race([this.connectOnce(attempt), deadline]);
    } catch (err) {
      if (this.attempt === attempt) {
        this.attempt = null;
      }
      // Any failure forgets the device path. BlueZ drops the object of a device
      // that is neither connected nor recently seen, and reusing the old path
      // then fails forever with "interface not found in proxy object".
      const path = this.devicePath;
      this.devicePath = null;
      if (err.code === 'TIMEOUT' && path && this.ble.cancelConnect) {
        await this.ble.cancelConnect(path).catch(() => {});
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async connectOnce(attempt) {
    if (!this.devicePath) {
      this.devicePath = await this.ble.discover(this.match);
      this.log.info(`found lights at ${this.devicePath}`);
    }
    this.log.debug('connecting');
    const onDisconnect = () => {
      if (this.link !== link) {
        return;
      }
      this.log.info('lights disconnected');
      this.forgetLink();
      this.scheduleReconnect(2000);
    };
    let link;
    for (let round = 1; ; round += 1) {
      try {
        link = await this.ble.connect(this.devicePath, { onDisconnect });
        break;
      } catch (err) {
        // BlueZ dropped the device object while we were still trying: scan
        // again (which brings it back) and carry on, within the overall deadline.
        if (err.code !== 'GONE' || round >= 3 || this.attempt !== attempt) {
          throw err;
        }
        this.log.info('device vanished from BlueZ during connect, scanning again');
        this.devicePath = await this.ble.discover(this.match);
      }
    }
    if (this.attempt !== attempt) {
      await link.disconnect(); // timed out meanwhile: the caller has already given up
      return;
    }
    this.link = link;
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
    this.log.info('connected to lights');
  }

  armIdle() {
    clearTimeout(this.idleTimer);
    if (this.idleMs > 0) {
      this.idleTimer = setTimeout(() => this.enqueue(() => this.drop()), this.idleMs);
      this.idleTimer.unref();
    }
  }

  async drop() {
    clearTimeout(this.idleTimer);
    const link = this.link;
    this.forgetLink();
    if (link) {
      await link.disconnect();
      this.log.debug('disconnected (idle)');
    }
  }

  // Once the link is gone the phone app may change the lights, so forget what
  // was sent: the next command writes the full wanted state again.
  forgetLink() {
    this.link = null;
    this.sent = { on: null, level: null, mode: null };
  }

  async shutdown() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.debounceTimer);
    await this.drop();
  }
}

module.exports = { Controller };
