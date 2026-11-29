'use strict';

const YaleLockDevice = require('../../lib/yale-lock-device');
const { PinError, PIN_VERIFICATION_REQUIRED, PIN_VERIFIED_NAME_UNSAVED, UNVERIFIED_PIN, compareOccupiedPin, getSlotStatus,
  updateSlot, validatePin, verifyOccupiedPin } = require('../../lib/user-code');
const { canSyncClock, diagnoseSchedules, syncClock, verifyClock } = require('../../lib/schedule-diagnostic');
const { PILOT_SLOT, matchesSchedule, readPilotSchedule, readUserSchedule, writePilotSchedule } = require('../../lib/daily-schedule');

const AUTO_SYNC_KEY = 'automaticClockSync';
const CLOCK_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const CLOCK_CHECK_AFTER_POWER_MS = 10_000;
const CLOCK_RETRY_DELAY_MS = 60_000;
const CLOCK_VERIFY_DELAY_MS = 15_000;
const AUTO_SYNC_TOLERANCE_MS = 60_000;
const TIMED_PIN_PILOT = 'timedPinPilot';
const MINUTE = 60_000;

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
  #pilotPin;
  #pilotTimer;
  #nextPinComparison = 0;

  async onInit() {
    await super.onInit();
    this.#queueClockCheck(CLOCK_CHECK_AFTER_POWER_MS);
  }

  onUninit() {
    this.#stopClockChecks();
    this.#forgetPilotPin();
    super.onUninit();
  }

  onPowerApplied() {
    this.#queueClockCheck(CLOCK_CHECK_AFTER_POWER_MS);
  }

  async getHouseholdSlotStatus(slot) {
    return this.#useNode(node => getSlotStatus(node?.CommandClass.COMMAND_CLASS_USER_CODE, slot));
  }

  async compareHouseholdPin(slot, pin) {
    return this.#useNode(node => {
      if (Date.now() < this.#nextPinComparison) throw new PinError('Wait a minute before checking another PIN.');
      this.#nextPinComparison = Date.now() + MINUTE;
      return compareOccupiedPin(node?.CommandClass.COMMAND_CLASS_USER_CODE, slot, pin);
    });
  }

  async getHouseholdSchedule(slot) {
    return this.#useNode(async node => ({ schedule: canSyncClock(node) ? await readUserSchedule(node, slot) : { state: 'not-exposed' } }));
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
    this.#assertOutsidePilot(slot);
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
        throw new PinError(message, status, action === 'remove' ? undefined : PIN_VERIFIED_NAME_UNSAVED);
      }
      return status;
    });
  }

  async verifyHouseholdPinAndSaveName(slot, pin, name) {
    this.#assertOutsidePilot(slot);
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
        throw new PinError('The lock confirmed the PIN. Homey could not save the name. Use Save name to try again.',
          'occupied', PIN_VERIFIED_NAME_UNSAVED);
      }
      return 'occupied';
    });
  }

  async renameHouseholdSlot(slot, name) {
    this.#assertOutsidePilot(slot);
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

  async getTimedPinPilot() {
    const pilot = this.getStoreValue(TIMED_PIN_PILOT);
    if (pilot) return { ...pilot, slot: PILOT_SLOT, state: this.#pilotPin ? pilot.state : 'cleanup-needed' };
    return this.#useNode(async node => {
      await this.#checkPilotSlot(node);
      return { state: 'available', slot: PILOT_SLOT };
    }, 'timed PIN test');
  }

  async startTimedPinPilot(pin) {
    validatePin(pin);
    return this.#useNode(async node => {
      if (this.getStoreValue(TIMED_PIN_PILOT)) throw new PinError('End the existing timed PIN test first.');
      const { dayField } = await this.#checkPilotSlot(node);
      const clock = (await diagnoseSchedules(node, undefined, 'clock')).lockClock?.value;
      const local = (await diagnoseSchedules(node, undefined, 'time')).lockClock?.value;
      const now = Date.now();
      const utc = clock ? Date.parse(clock.replace(' ', 'T') + 'Z') : NaN;
      const localTime = clock && local ? Date.parse(clock.slice(0, 10) + 'T' + local + 'Z') : NaN;
      if (!(Math.abs(now - utc) <= 15_000 && Math.abs(now - localTime) <= 15_000)) {
        throw new PinError('Check timed access and sync the lock clock before starting this GMT test.');
      }
      const startAt = (Math.ceil(now / MINUTE) + 3) * MINUTE;
      const endAt = startAt + 3 * MINUTE;
      const cleanupAt = endAt + 2 * MINUTE;
      if (new Date(now).getUTCDate() !== new Date(cleanupAt).getUTCDate()) {
        throw new PinError('Start the timed PIN test after midnight GMT.');
      }
      if (this.zwaveNode !== node) throw new PinError('Homey lost the paired node. Start again when it is available.');
      const pilot = { state: 'preparing', startAt, endAt, cleanupAt };
      await this.setStoreValue(TIMED_PIN_PILOT, pilot);
      this.#pilotPin = Buffer.from(pin, 'ascii');
      let mayHaveAdded = false;
      try {
        try {
          await updateSlot(node.CommandClass.COMMAND_CLASS_USER_CODE, 'add', PILOT_SLOT, pin, 4_000);
          mayHaveAdded = true;
        } catch (error) {
          if (error.code !== PIN_VERIFICATION_REQUIRED) throw error;
          mayHaveAdded = true;
          await verifyOccupiedPin(node.CommandClass.COMMAND_CLASS_USER_CODE, PILOT_SLOT, pin);
        }
        if (this.zwaveNode !== node || !await writePilotSchedule(node, dayField, pilot)) {
          throw new PinError('The lock did not return the requested access window.');
        }
        const ready = { ...pilot, state: 'ready' };
        await this.setStoreValue(TIMED_PIN_PILOT, ready);
        this.#pilotTimer = this.homey.setTimeout(() => this.#expirePilot(), Math.max(1, cleanupAt - Date.now()));
        return { ...ready, slot: PILOT_SLOT };
      } catch {
        if (!mayHaveAdded || this.zwaveNode === node && await this.#clearPilot(node, pilot, pin)) {
          await this.unsetStoreValue(TIMED_PIN_PILOT);
          this.#forgetPilotPin();
          throw new PinError(mayHaveAdded ? 'Homey could not verify the test. Slot 20 was cleared.' : 'Homey could not add a test PIN to free slot 20.');
        }
        await this.setStoreValue(TIMED_PIN_PILOT, { ...pilot, state: 'cleanup-needed' });
        this.#forgetPilotPin();
        throw new PinError('Homey could not verify the test or clear slot 20. Use End test before relying on the lock.');
      }
    }, 'timed PIN test');
  }

  async endTimedPinPilot(pin) {
    validatePin(pin);
    return this.#useNode(async node => {
      const pilot = this.getStoreValue(TIMED_PIN_PILOT);
      if (!pilot) throw new PinError('There is no timed PIN test to end.');
      if (!await this.#clearPilot(node, pilot, pin)) {
        throw new PinError('Homey could not clear and verify slot 20. Re-enter the test PIN or clear slot 20 at the keypad.');
      }
      await this.unsetStoreValue(TIMED_PIN_PILOT);
      this.#forgetPilotPin();
      return { state: 'cleared', slot: PILOT_SLOT };
    }, 'timed PIN test');
  }

  async #checkPilotSlot(node) {
    if (!canSyncClock(node) || typeof node.CommandClass.COMMAND_CLASS_SCHEDULE_ENTRY_LOCK?.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_SET !== 'function') {
      throw new PinError('Timed PIN testing is unavailable on this Yale module.');
    }
    const status = await getSlotStatus(node.CommandClass.COMMAND_CLASS_USER_CODE, PILOT_SLOT, 4_000);
    if (status !== 'free' || this.getHouseholdSlotName(PILOT_SLOT)) throw new PinError('Slot 20 must be verified free and unnamed.');
    const schedule = await readPilotSchedule(node, undefined, true);
    if (schedule.state !== 'empty') throw new PinError('Homey could not verify an empty schedule for free slot 20.');
    return schedule;
  }

  async #clearPilot(node, pilot, pin) {
    try {
      if (!canSyncClock(node) || this.zwaveNode !== node) return false;
      const userCode = node.CommandClass.COMMAND_CLASS_USER_CODE;
      const status = await getSlotStatus(userCode, PILOT_SLOT, 4_000);
      if (status === 'occupied') {
        await verifyOccupiedPin(userCode, PILOT_SLOT, pin);
        if (this.zwaveNode !== node) return false;
        await updateSlot(userCode, 'remove', PILOT_SLOT, undefined, 4_000);
      } else if (status !== 'free') return false;
      const schedule = await readPilotSchedule(node, undefined, true);
      if (schedule.state === 'empty') return true;
      return this.zwaveNode === node && matchesSchedule(schedule, pilot)
        && await writePilotSchedule(node, schedule.dayField, null);
    } catch {
      return false;
    }
  }

  async #expirePilot() {
    this.#pilotTimer = undefined;
    try {
      if (this.#pilotPin) await this.endTimedPinPilot(this.#pilotPin.toString('ascii'));
    } catch {
      this.#forgetPilotPin();
    }
  }

  #forgetPilotPin() {
    if (this.#pilotTimer) this.homey.clearTimeout(this.#pilotTimer);
    this.#pilotTimer = undefined;
    this.#pilotPin?.fill(0);
    this.#pilotPin = undefined;
  }

  #assertOutsidePilot(slot) {
    if (slot === PILOT_SLOT && this.getStoreValue(TIMED_PIN_PILOT)) throw new PinError('End the timed PIN test before changing slot 20.');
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
