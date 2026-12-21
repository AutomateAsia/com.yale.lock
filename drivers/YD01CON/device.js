'use strict';

const YaleLockDevice = require('../../lib/yale-lock-device');
const { supportsVolume, readVolume, setVolume } = require('../../lib/keypad-volume');

const SETTINGS_WAIT_MS = 8_000;

module.exports = class YaleKeylessDevice extends YaleLockDevice {
  #volumeBusy = false;

  async onInit() {
    await super.onInit();
    // Learn the lock's current setting. Never send a default on startup.
    if (supportsVolume(this.zwaveNode)) {
      await this.checkKeypadVolume().catch(() => this.error('Could not refresh keypad volume at startup.'));
    }
  }

  async #useNode(operation) {
    if (this.#volumeBusy) throw new Error('Another keypad volume operation is in progress.');
    this.#volumeBusy = true;
    try {
      return await operation(this.zwaveNode);
    } finally {
      this.#volumeBusy = false;
    }
  }

  async onSettings({ changedKeys, newSettings }) {
    if (!changedKeys.includes('keypad_volume')) return;
    // Homey commits the choice when this callback succeeds. If the UI times out,
    // let the original read-back finish under the node guard and mirror a late match.
    let expired = false;
    let timer;
    try {
      const mode = await Promise.race([
        this.#changeVolume(newSettings.keypad_volume, () => expired),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            expired = true;
            reject(new Error('Still checking the keypad volume. Reopen Advanced settings shortly before trying again.'));
          }, SETTINGS_WAIT_MS);
        }),
      ]);
      return `The lock confirmed keypad volume is ${mode}.`;
    } finally {
      clearTimeout(timer);
    }
  }

  async setKeypadVolume(mode) {
    return this.#changeVolume(mode, () => true);
  }

  async #changeVolume(mode, refresh) {
    return this.#useNode(async node => {
      const verified = await setVolume(node, mode, () => this.zwaveNode === node);
      if (refresh()) await this.#mirrorVolume(verified);
      return verified;
    });
  }

  async checkKeypadVolume() {
    return this.#useNode(async node => {
      const mode = await readVolume(node, () => this.zwaveNode === node);
      await this.#mirrorVolume(mode);
      return mode;
    });
  }

  async #mirrorVolume(mode) {
    if (this.getSetting('keypad_volume') === mode) return;
    try {
      await this.setSettings({ keypad_volume: mode });
    } catch {
      throw new Error(`The lock confirmed ${mode}, but Homey could not refresh Advanced settings.`);
    }
  }
};
