'use strict';

const YaleLockDevice = require('../../lib/yale-lock-device');
const { PinError, UNVERIFIED_PIN, getSlotStatus, updateSlot, verifyOccupiedPin } = require('../../lib/user-code');
const { canSyncClock, diagnoseSchedules, syncClock, verifyClock } = require('../../lib/schedule-diagnostic');

const AUTO_SYNC_KEY = 'automaticClockSync';
const CLOCK_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const CLOCK_CHECK_AFTER_POWER_MS = 10_000;
const CLOCK_RETRY_DELAY_MS = 60_000;
const CLOCK_VERIFY_DELAY_MS = 15_000;
const AUTO_SYNC_TOLERANCE_MS = 60_000;

function normalizeName(name) {
  if (typeof name !== 'string' || name.length > 48 || /[\p{Cc}\u2028\u2029]/u.test(name)) {
    throw new PinError('Enter a name of up to 48 characters.');
  }
  return name.trim();
}

module.exports = class YaleKeylessDevice extends YaleLockDevice {
  #nodeOperationInProgress;
  #clockTimer;
  #clockRetry;
  #lastClockCheck;

  async onInit() {
    await super.onInit();
    this.#queueClockCheck(CLOCK_CHECK_AFTER_POWER_MS);
  }

  onUninit() {
    this.#stopClockChecks();
    super.onUninit();
  }

  onPowerApplied() {
    this.#queueClockCheck(CLOCK_CHECK_AFTER_POWER_MS);
  }

  async getHouseholdSlotStatus(slot) {
    return this.#useNode(node => getSlotStatus(node?.CommandClass.COMMAND_CLASS_USER_CODE, slot));
  }

  getHouseholdSlotName(slot) {
    return this.getStoreValue(`householdSlotName${slot}`) ?? '';
  }

  getHouseholdSlotNames() {
    const names = {};
    for (let slot = 1; slot <= 20; slot += 1) {
      const name = this.getHouseholdSlotName(slot);
      if (name) names[slot] = name;
    }
    return names;
  }

  async updateHouseholdSlot(action, slot, pin, name) {
    const label = action === 'remove' ? '' : name === undefined ? undefined : normalizeName(name);
    if (label && label === pin) throw new PinError('Enter a name that differs from the PIN.');

    return this.#useNode(async node => {
      const status = await updateSlot(node?.CommandClass.COMMAND_CLASS_USER_CODE, action, slot, pin, undefined,
        { followUpRead: Boolean(label) });
      try {
        if (action === 'add' || label !== undefined) await this.#saveHouseholdSlotName(slot, label ?? '');
      } catch {
        const message = action === 'remove' ? 'The lock confirmed removal. Homey could not clear the saved name.'
          : 'The lock confirmed the PIN. Homey could not save the name. Use Save name to try again.';
        throw new PinError(message, status);
      }
      return status;
    });
  }

  async verifyHouseholdPinAndSaveName(slot, pin, name) {
    const label = normalizeName(name);
    if (!label || label === pin) throw new PinError('Enter a name that differs from the PIN.');
    return this.#useNode(async node => {
      try {
        await verifyOccupiedPin(node?.CommandClass.COMMAND_CLASS_USER_CODE, slot, pin);
      } catch {
        throw new PinError(UNVERIFIED_PIN);
      }
      try {
        await this.#saveHouseholdSlotName(slot, label);
      } catch {
        throw new PinError('The lock confirmed the PIN. Homey could not save the name. Use Save name to try again.', 'occupied');
      }
      return 'occupied';
    });
  }

  async renameHouseholdSlot(slot, name) {
    const label = normalizeName(name);
    return this.#useNode(async node => {
      const status = await getSlotStatus(node?.CommandClass.COMMAND_CLASS_USER_CODE, slot);
      if (status !== 'occupied') throw new PinError('Choose an occupied slot to save a name.', status);
      try {
        await this.#saveHouseholdSlotName(slot, label);
      } catch {
        throw new PinError('Homey could not save the name. Try again.', status);
      }
      return status;
    });
  }

  async checkTimedAccess(probe) {
    return this.#useNode(node => diagnoseSchedules(node, undefined, probe), 'clock');
  }

  async syncTimedAccessClock() {
    return this.#useNode(syncClock, 'clock');
  }

  getClockMaintenance() {
    return {
      available: canSyncClock(this.zwaveNode),
      enabled: this.getStoreValue(AUTO_SYNC_KEY) === true,
      lastCheck: this.#lastClockCheck,
    };
  }

  async setClockMaintenance(enabled) {
    if (typeof enabled !== 'boolean') throw new PinError('Choose whether to enable automatic clock sync.');
    return this.#useNode(async node => {
      const previous = this.getStoreValue(AUTO_SYNC_KEY) === true;
      if (previous === enabled) return this.getClockMaintenance();
      if (enabled && !canSyncClock(node)) throw new PinError('Automatic clock sync is unavailable for this Yale module.');
      await this.setStoreValue(AUTO_SYNC_KEY, enabled);
      if (enabled) this.#queueClockCheck(CLOCK_CHECK_AFTER_POWER_MS);
      else this.#stopClockChecks();
      return this.getClockMaintenance();
    }, 'clock');
  }

  #clockChecksEnabled() {
    return this.getStoreValue(AUTO_SYNC_KEY) === true && canSyncClock(this.zwaveNode);
  }

  #stopClockChecks() {
    if (this.#clockTimer) this.homey.clearTimeout(this.#clockTimer.handle);
    this.#clockTimer = this.#clockRetry = this.#lastClockCheck = undefined;
  }

  #queueClockCheck(delay) {
    if (!this.#clockChecksEnabled()) return;
    const due = Date.now() + delay;
    if (this.#clockTimer?.due <= due) return;
    if (this.#clockTimer) this.homey.clearTimeout(this.#clockTimer.handle);
    this.#clockTimer = { due, handle: this.homey.setTimeout(() => {
      this.#clockTimer = undefined;
      return this.#runClockCheck();
    }, delay) };
  }

  async #runClockCheck() {
    if (!this.#clockChecksEnabled()) return;
    if (this.#nodeOperationInProgress) {
      this.#queueClockCheck(CLOCK_RETRY_DELAY_MS);
      return;
    }

    const retry = this.#clockRetry;
    const node = this.zwaveNode;
    const shouldWrite = () => this.zwaveNode === node && this.#clockChecksEnabled();
    let status;
    try {
      const result = await this.#useNode(pairedNode => retry === 'verify' ? verifyClock(pairedNode)
        : syncClock(pairedNode, undefined, { toleranceMs: AUTO_SYNC_TOLERANCE_MS, shouldWrite }), 'clock');
      status = result.status ?? 'unreadable';
    } catch {
      status = 'unreadable';
    }
    if (!shouldWrite()) return;

    this.#lastClockCheck = { status, checkedAt: new Date().toISOString() };
    this.#clockRetry = status === 'unreadable' && !retry ? 'read'
      : status === 'unverified' && retry !== 'verify' ? 'verify' : undefined;
    const delay = this.#clockRetry === 'verify' ? CLOCK_VERIFY_DELAY_MS
      : this.#clockRetry === 'read' ? CLOCK_RETRY_DELAY_MS : CLOCK_CHECK_INTERVAL_MS;
    this.#queueClockCheck(delay);
  }

  async #saveHouseholdSlotName(slot, name) {
    if (name === this.getHouseholdSlotName(slot)) return;
    const key = `householdSlotName${slot}`;
    if (name) await this.setStoreValue(key, name);
    else await this.unsetStoreValue(key);
  }

  async #useNode(operation, type = 'PIN') {
    if (this.#nodeOperationInProgress) throw new PinError(`Another ${this.#nodeOperationInProgress} operation is in progress for this lock.`);

    this.#nodeOperationInProgress = type;
    try {
      return await operation(this.zwaveNode);
    } finally {
      this.#nodeOperationInProgress = undefined;
    }
  }
};
