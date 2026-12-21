'use strict';

const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const YaleLockDevice = require('../../lib/yale-lock-device');
const { PinError, PIN_VERIFICATION_REQUIRED, PIN_VERIFIED_NAME_UNSAVED, UNVERIFIED_PIN, UNVERIFIED_REMOVAL, compareOccupiedPin, getSlotStatus,
  updateSlot, validatePin, verifyOccupiedPin } = require('../../lib/user-code');
const { canSyncClock, diagnoseSchedules, syncClock, verifyClock } = require('../../lib/schedule-diagnostic');
const { PILOT_SLOT, PILOT_RECHECK_DELAYS_MS, matchesSchedule, readPilotSchedule, writePilotSchedule } = require('../../lib/daily-schedule');
const { clockHealth, decodeBattery, readBattery } = require('../../lib/lock-health');
const { supportsVolume, readVolume, setVolume } = require('../../lib/keypad-volume');
const { createPilotWindow } = require('../../lib/pilot-window');
const { assertCurrentScheduleClock, changeRecurringSchedule, inspectRecurringSchedule, parseRecurringWindow } = require('../../lib/recurring-access');

const SETTINGS_WAIT_MS = 8_000;
const AUTO_SYNC_KEY = 'automaticClockSync';
const CLOCK_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const CLOCK_CHECK_AFTER_POWER_MS = 10_000;
const CLOCK_RETRY_DELAY_MS = 60_000;
const CLOCK_VERIFY_DELAY_MS = 15_000;
const PILOT_STARTUP_CHECK_MS = 1_000;
const PILOT_CLEANUP_RETRY_MS = 60_000;
const PILOT_BEFORE_CHECK_MS = 25_000;
const AUTO_SYNC_TOLERANCE_MS = 60_000;
const TIMED_PIN_PILOT = 'timedPinPilot';
const LOCK_HEALTH = 'verifiedLockHealth';
const BATTERY_CAPABILITY = 'measure_battery';
const BATTERY_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
const BATTERY_CHECK_AFTER_POWER_MS = 30_000;
const BATTERY_BUSY_RETRY_MS = 5 * 60_000;
const BATTERY_RECOVERED_ABOVE = 20;
// Enable after keypad enforcement, UK summer/winter time and clock recovery are verified on the exact module.
const RECURRING_ACCESS_VALIDATED = false;
const MINUTE = 60_000;
const PIN_RECHECK_MS = 90_000;
const MAX_PIN_RECHECKS = 3;
const pinRecheckKey = randomBytes(32);

function pinDigest(pin) {
  return createHmac('sha256', pinRecheckKey).update(pin).digest();
}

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
  #pilotRecoveryEnabled = false;
  #lastPinWrite;
  #pendingPinUpdate;
  #lastPilotAttempt;
  #nextPinComparison = 0;
  #batteryTimer;
  #batteryListener;
  #batteryReadInProgress;
  #healthUpdate = Promise.resolve();

  async onInit() {
    await super.onInit();
    this.#pilotRecoveryEnabled = true;
    if (this.getStoreValue(TIMED_PIN_PILOT)) this.#queuePilotCleanup(PILOT_STARTUP_CHECK_MS);
    this.#queueClockCheck(CLOCK_CHECK_AFTER_POWER_MS);
    if (this.zwaveNode) await this.#initBatteryHealth();
    // Never apply a Homey default or a cached volume to the lock on upgrade.
    if (supportsVolume(this.zwaveNode) && !this.getStoreValue(TIMED_PIN_PILOT)) {
      await this.checkKeypadVolume().catch(() => this.error('Could not refresh keypad volume at startup.'));
    }
  }

  onUninit() {
    this.#pilotRecoveryEnabled = false;
    this.#stopClockChecks();
    if (this.#batteryTimer) this.homey.clearTimeout(this.#batteryTimer.handle);
    this.#batteryTimer = undefined;
    if (this.#batteryListener) {
      this.zwaveNode?.CommandClass.COMMAND_CLASS_BATTERY?.removeListener('report', this.#batteryListener);
      this.#batteryListener = undefined;
    }
    this.#forgetPilotPin();
    this.#pendingPinUpdate = undefined;
    super.onUninit();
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
    }, 'keypad volume');
  }

  async checkKeypadVolume() {
    return this.#useNode(async node => {
      const mode = await readVolume(node, () => this.zwaveNode === node);
      await this.#mirrorVolume(mode);
      return mode;
    }, 'keypad volume');
  }

  async #mirrorVolume(mode) {
    if (this.getSetting('keypad_volume') === mode) return;
    try {
      await this.setSettings({ keypad_volume: mode });
    } catch {
      throw new Error(`The lock confirmed ${mode}, but Homey could not refresh Advanced settings.`);
    }
  }

  onPowerApplied() {
    this.#queueClockCheck(CLOCK_CHECK_AFTER_POWER_MS);
    this.#queueBatteryCheck(BATTERY_CHECK_AFTER_POWER_MS);
  }

  onLowBattery() {
    this.#recordHealth({ battery: { state: 'reported', low: true, checkedAt: Date.now() } });
  }

  onKeypadUserUnlocked(slot) {
    if (slot < 1 || slot > 20 || slot === PILOT_SLOT && this.getStoreValue(TIMED_PIN_PILOT)) return;
    const name = this.getHouseholdSlotName(slot);
    if (name) {
      this.homey.flow.getDeviceTriggerCard('named_slot_unlocked').trigger(this, { username: name, userid: slot })
        .catch(() => this.error('Could not trigger the named keypad slot Flow card.'));
    }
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
    this.#assertScheduleSlot(slot);
    return this.#useNode(async node => ({
      ...await this.#inspectSchedule(node, slot),
      editable: RECURRING_ACCESS_VALIDATED && canSyncClock(node) && !this.#isPilotSlotInUse(slot),
    }), 'schedule');
  }

  async setRecurringAccess(slot, window, expected) {
    this.#assertScheduleSlot(slot);
    if (!RECURRING_ACCESS_VALIDATED) throw new PinError('Recurring access is awaiting keypad and clock verification on this module.');
    const requested = window === null ? null : parseRecurringWindow(window);
    if (expected !== null && (!expected || typeof expected !== 'object')) throw new PinError('Check the current schedule first.');
    return this.#useNode(node => {
      this.#assertOutsidePilot(slot);
      const key = `householdSchedule${slot}`;
      return changeRecurringSchedule(node, slot, requested, expected, this.getStoreValue(key) ?? {},
        record => this.setStoreValue(key, record), () => Boolean(node && this.zwaveNode === node));
    }, 'schedule');
  }

  async #inspectSchedule(node, slot) {
    const key = `householdSchedule${slot}`;
    return inspectRecurringSchedule(node, slot, this.getStoreValue(key) ?? {}, async record => {
      try {
        await this.setStoreValue(key, record);
      } catch {
        this.error('Could not save the last verified schedule.');
      }
    });
  }

  #assertScheduleSlot(slot) {
    if (!Number.isInteger(slot) || slot < 1 || slot > 20) throw new PinError('Choose a PIN slot from 1 to 20.');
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

  async updateHouseholdSlot(action, slot, pin, name, receipt) {
    this.#assertOutsidePilot(slot);
    const label = action === 'remove' ? '' : name === undefined ? undefined : normalizeName(name);
    if (label && label === pin) throw new PinError('Enter a name that differs from the PIN.');

    return this.#useNode(async node => {
      this.#pendingPinUpdate = undefined;
      if (receipt && ['add', 'replace', 'remove'].includes(action)) {
        if (action !== 'remove') validatePin(pin);
        this.#pendingPinUpdate = { receipt, action, slot, label, expiresAt: Date.now() + PIN_RECHECK_MS,
          digest: action === 'remove' ? undefined : pinDigest(pin), rechecks: 0 };
      }
      let status;
      try {
        status = await this.#writePin(node, action, slot, pin);
      } catch (error) {
        if (error.code !== PIN_VERIFICATION_REQUIRED) this.#pendingPinUpdate = undefined;
        throw error;
      } finally {
        if (this.#pendingPinUpdate) this.#pendingPinUpdate.trace = this.#lastPinWrite;
      }
      return this.#finishPinUpdate(action, slot, label, status);
    });
  }

  async recheckHouseholdSlot(slot, pin, receipt) {
    this.#assertOutsidePilot(slot);
    const attempt = this.#pendingPinUpdate;
    if (!attempt || attempt.receipt !== receipt || attempt.slot !== slot || Date.now() >= attempt.expiresAt) {
      throw new PinError('Homey could not match this to a recent PIN change. Check the slot for its current state.');
    }
    if (this.#nodeOperationInProgress) {
      throw new PinError('Homey is waiting to recheck the slot.', 'unknown', 'pin-recheck-waiting');
    }
    const removing = attempt.action === 'remove';
    if (!removing) {
      validatePin(pin);
      if (!timingSafeEqual(pinDigest(pin), attempt.digest)) throw new PinError(UNVERIFIED_PIN);
    }
    return this.#useNode(async node => {
      const userCode = node?.CommandClass.COMMAND_CLASS_USER_CODE;
      const trace = attempt.trace;
      trace.rechecks = ++attempt.rechecks;
      trace.followUpRead = 'no-usable-report';
      let status;
      let comparison;
      try {
        if (removing) status = await getSlotStatus(userCode, slot);
        else ({ status, comparison } = await compareOccupiedPin(userCode, slot, pin));
      } catch {
        status = 'unknown';
      }
      trace.followUpRead = status === 'unknown' ? 'no-usable-report' : comparison === 'unverified' ? status : comparison ?? status;
      if (removing ? status === 'free' : comparison === 'matches') {
        this.#pendingPinUpdate = undefined;
        trace.result = 'verified';
        return this.#finishPinUpdate(attempt.action, slot, attempt.label, status);
      }
      const message = removing ? (status === 'occupied' ? 'The lock still reports this slot as occupied.' : UNVERIFIED_REMOVAL)
        : status === 'free' ? 'The lock reports that this slot is free. The new PIN was not confirmed.'
          : comparison === 'different' ? 'The lock reports a different PIN for this slot.' : UNVERIFIED_PIN;
      if (attempt.rechecks < MAX_PIN_RECHECKS) throw new PinError(message, status, 'pin-recheck-retry');
      this.#pendingPinUpdate = undefined;
      throw new PinError(message, status);
    });
  }

  async #finishPinUpdate(action, slot, label, status) {
    try {
      if (action === 'add' || label !== undefined) await this.#saveHouseholdSlotName(slot, label ?? '');
    } catch {
      const message = action === 'remove' ? 'The lock confirmed removal. Homey could not clear the saved name.'
        : 'The lock confirmed the PIN. Homey could not save the name. Use Save name to try again.';
      throw new PinError(message, status, action === 'remove' ? undefined : PIN_VERIFIED_NAME_UNSAVED);
    }
    return status;
  }

  async verifyHouseholdPinAndSaveName(slot, pin, name) {
    this.#assertOutsidePilot(slot);
    const label = normalizeName(name);
    if (!label || label === pin) throw new PinError('Enter a name that differs from the PIN.');
    return this.#useNode(async node => {
      if (this.#pendingPinUpdate?.slot === slot) this.#pendingPinUpdate = undefined;
      try {
        const attempt = this.#lastPinWrite;
        const observe = value => {
          if (attempt?.slot === slot && attempt.action !== 'remove') attempt.followUpRead = value;
        };
        await verifyOccupiedPin(node?.CommandClass.COMMAND_CLASS_USER_CODE, slot, pin, undefined, observe);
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

  getPinDiagnostics() {
    return { write: this.#lastPinWrite, pilot: this.#lastPilotAttempt };
  }

  async #writePin(node, action, slot, pin, timeoutMs) {
    const attempt = {
      action: ['add', 'replace', 'remove'].includes(action) ? action : 'invalid',
      slot: Number.isInteger(slot) && slot >= 1 && slot <= 20 ? slot : undefined,
      startedAt: Date.now(), phase: 'validating',
    };
    this.#lastPinWrite = attempt;
    try {
      const status = await updateSlot(node?.CommandClass.COMMAND_CLASS_USER_CODE, action, slot, pin, timeoutMs,
        { observe: fields => Object.assign(attempt, fields), shouldWrite: () => this.zwaveNode === node });
      attempt.result = 'verified';
      return status;
    } catch (error) {
      attempt.result = attempt.phase === 'read-back' ? 'unverified' : 'stopped-before-write';
      throw error;
    } finally {
      attempt.finishedAt = Date.now();
    }
  }

  async renameHouseholdSlot(slot, name) {
    this.#assertOutsidePilot(slot);
    const label = normalizeName(name);
    return this.#useNode(async node => {
      if (this.#pendingPinUpdate?.slot === slot) this.#pendingPinUpdate = undefined;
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

  getVerifiedHealth() {
    return this.getStoreValue(LOCK_HEALTH) ?? {};
  }

  async checkLockHealth() {
    return this.#useNode(async node => {
      const battery = await this.#sampleBattery(node);
      const { lockClock } = await diagnoseSchedules(node, undefined, 'clock');
      const clock = clockHealth(lockClock);
      await this.#recordHealth({ clock });
      return { battery, clock, lastVerified: this.getVerifiedHealth() };
    }, 'health');
  }

  async #initBatteryHealth() {
    try {
      if (!this.hasCapability(BATTERY_CAPABILITY)) await this.addCapability(BATTERY_CAPABILITY);
    } catch {
      this.error('Could not add the battery capability in Homey.');
    }
    const battery = this.zwaveNode?.CommandClass.COMMAND_CLASS_BATTERY;
    if (!battery) return;
    this.#batteryListener = (command, report) => {
      if (this.#batteryReadInProgress || command?.name !== 'BATTERY_REPORT') return;
      const reading = decodeBattery(report);
      if (reading) this.#recordHealth({ battery: { state: 'reported', ...reading, checkedAt: Date.now() } });
    };
    battery.on('report', this.#batteryListener);
    const haveLevel = this.hasCapability(BATTERY_CAPABILITY)
      && Number.isInteger(this.getCapabilityValue(BATTERY_CAPABILITY));
    const lastChecked = this.getVerifiedHealth().battery?.checkedAt;
    const dueIn = haveLevel && Number.isFinite(lastChecked)
      ? Math.min(BATTERY_CHECK_INTERVAL_MS, BATTERY_CHECK_INTERVAL_MS - (Date.now() - lastChecked))
      : 0;
    this.#queueBatteryCheck(Math.max(BATTERY_CHECK_AFTER_POWER_MS, dueIn));
  }

  #queueBatteryCheck(delay) {
    if (typeof this.zwaveNode?.CommandClass.COMMAND_CLASS_BATTERY?.BATTERY_GET !== 'function') return;
    const due = Date.now() + delay;
    if (this.#batteryTimer?.due <= due) return;
    if (this.#batteryTimer) this.homey.clearTimeout(this.#batteryTimer.handle);
    this.#batteryTimer = { due, handle: this.homey.setTimeout(async () => {
      this.#batteryTimer = undefined;
      if (this.#nodeOperationInProgress || this.#hasActivePilot()) {
        this.#queueBatteryCheck(BATTERY_BUSY_RETRY_MS);
        return;
      }
      try {
        await this.#useNode(node => this.#sampleBattery(node), 'battery');
      } finally {
        this.#queueBatteryCheck(BATTERY_CHECK_INTERVAL_MS);
      }
    }, delay) };
  }

  async #sampleBattery(node) {
    this.#batteryReadInProgress = true;
    let reading;
    try {
      reading = await readBattery(node);
    } finally {
      this.#batteryReadInProgress = false;
    }
    if (node === this.zwaveNode) await this.#recordHealth({ battery: reading });
    return reading;
  }

  #recordHealth({ battery, clock }) {
    const reports = {};
    if (battery?.state === 'reported') reports.battery = battery;
    if (clock?.state === 'reported') reports.clock = clock;
    if (!Object.keys(reports).length) return this.#healthUpdate;
    this.#healthUpdate = this.#healthUpdate.then(async () => {
      const previous = this.getVerifiedHealth();
      const next = { ...previous, ...reports };
      if (reports.battery) {
        // A low percentage reading alone cannot end a warning raised by the lock.
        next.lowBattery = battery.low === true
          || (previous.lowBattery ?? previous.battery?.low ?? false) && !(battery.percent > BATTERY_RECOVERED_ABOVE);
        next.batteryAlertSent = next.lowBattery && previous.batteryAlertSent === true;
      }
      await this.setStoreValue(LOCK_HEALTH, next);
      if (reports.battery) await this.#publishBattery(next);
    }).catch(() => this.error('Could not save the last verified health readings.'));
    return this.#healthUpdate;
  }

  async #publishBattery(health) {
    const { percent } = health.battery;
    if (Number.isInteger(percent) && this.hasCapability(BATTERY_CAPABILITY)
      && this.getCapabilityValue(BATTERY_CAPABILITY) !== percent) {
      await this.setCapabilityValue(BATTERY_CAPABILITY, percent)
        .catch(() => this.error('Could not update the battery level in Homey.'));
    }
    if (!health.lowBattery || health.batteryAlertSent) return;
    try {
      await this.homey.notifications.createNotification({ excerpt: `${this.getName()} reported low battery. Replace its four AA batteries.` });
      await this.setStoreValue(LOCK_HEALTH, { ...health, batteryAlertSent: true });
    } catch {
      this.error('Could not post the low-battery notification in Homey.');
    }
  }

  async syncTimedAccessClock() {
    if (this.getStoreValue(TIMED_PIN_PILOT)) {
      throw new PinError('End the timed PIN test before syncing the lock clock.');
    }
    return this.#useNode(syncClock, 'clock');
  }

  async getTimedPinPilot() {
    const pilot = this.getStoreValue(TIMED_PIN_PILOT);
    if (this.#hasActivePilot(pilot)) return { ...pilot, slot: PILOT_SLOT };
    return this.#useNode(async node => {
      if (pilot) {
        let codeStatus = 'unknown';
        try {
          codeStatus = await getSlotStatus(node?.CommandClass.COMMAND_CLASS_USER_CODE, PILOT_SLOT);
        } catch {
          // The saved test still needs recovery even if the radio is unavailable.
        }
        const schedule = await readPilotSchedule(node);
        const scheduleStatus = schedule.state === 'empty' ? 'empty' : matchesSchedule(schedule, pilot) ? 'test'
          : schedule.state === 'configured' ? 'different' : 'unknown';
        return { slot: PILOT_SLOT, state: 'cleanup-needed', pinRequired: codeStatus === 'occupied', codeStatus, scheduleStatus };
      }
      await this.#checkPilotSlot(node);
      return { state: 'available', slot: PILOT_SLOT };
    }, 'timed PIN test');
  }

  async startTimedPinPilot(pin) {
    validatePin(pin);
    return this.#useNode(async node => {
      const attempt = { phase: 'checking-free-slot', startedAt: Date.now() };
      this.#lastPilotAttempt = attempt;
      if (this.getStoreValue(TIMED_PIN_PILOT)) throw new PinError('End the existing timed PIN test first.');
      const { dayField } = await this.#checkPilotSlot(node);
      attempt.phase = 'checking-clocks';
      await assertCurrentScheduleClock(node, 5_000);
      const pilot = { state: 'preparing', ...createPilotWindow(Date.now()) };
      if (this.zwaveNode !== node) throw new PinError('Homey lost the paired node. Start again when it is available.');
      await this.setStoreValue(TIMED_PIN_PILOT, pilot);
      let mayHaveAdded = false;
      try {
        if (this.zwaveNode !== node) throw new PinError('Homey lost the paired node before sending the PIN.');
        this.#pilotPin = Buffer.from(pin, 'ascii');
        attempt.phase = 'programming-pin';
        try {
          await this.#writePin(node, 'add', PILOT_SLOT, pin);
          mayHaveAdded = true;
        } catch (error) {
          if (error.code !== PIN_VERIFICATION_REQUIRED) throw error;
          mayHaveAdded = true;
          if (!await this.#recheckPilotSlot(node, pin)) throw error;
          this.#lastPinWrite.result = 'verified';
        }
        attempt.phase = 'programming-schedule';
        const observe = fields => Object.assign(attempt, fields);
        if (this.zwaveNode !== node || !await writePilotSchedule(node, dayField, pilot, observe)) {
          throw new PinError('The lock did not return the requested access window.');
        }
        if (this.zwaveNode !== node) throw new PinError('Homey lost the paired node during setup.');
        if (Date.now() >= pilot.startAt - PILOT_BEFORE_CHECK_MS) {
          throw new PinError('Setup took too long for the first keypad check.');
        }
        const ready = { ...pilot, state: 'ready' };
        await this.setStoreValue(TIMED_PIN_PILOT, ready);
        attempt.phase = 'ready';
        this.#queuePilotCleanup(Math.max(1, pilot.cleanupAt - Date.now()));
        return { ...ready, slot: PILOT_SLOT };
      } catch {
        if (this.zwaveNode !== node) {
          throw new PinError('Homey lost the paired node during test setup. Check slot 20 to resume cleanup.');
        }
        const phase = attempt.phase;
        const couldNotVerify = phase === 'programming-schedule'
          ? 'Homey could not verify the test access window.'
          : 'Homey could not verify the temporary PIN.';
        if (!mayHaveAdded || await this.#finishPilotCleanup(node, pilot, pin)) {
          if (!mayHaveAdded) {
            await this.unsetStoreValue(TIMED_PIN_PILOT);
            this.#forgetPilotPin();
          }
          attempt.cleanup = mayHaveAdded ? 'cleared' : 'write-not-needed';
          throw new PinError(mayHaveAdded ? `${couldNotVerify} Slot 20 was cleared.` : 'Homey could not add a test PIN to free slot 20.');
        }
        this.#queuePilotCleanup(PILOT_CLEANUP_RETRY_MS);
        await this.#recordPilotCleanupNeeded(pilot);
        attempt.cleanup = 'unverified';
        throw new PinError(`${couldNotVerify} Slot 20 cleanup is unverified. Check the test slot before proceeding.`);
      }
    }, 'timed PIN test');
  }

  async endTimedPinPilot(pin) {
    if (pin) validatePin(pin);
    return this.#useNode(async node => {
      const pilot = this.getStoreValue(TIMED_PIN_PILOT);
      if (!pilot) throw new PinError('There is no timed PIN test to end.');
      if (!await this.#finishPilotCleanup(node, pilot, pin)) {
        await this.#recordPilotCleanupNeeded(pilot);
        throw new PinError('Homey could not clear and verify slot 20. Re-enter the test PIN or clear slot 20 at the keypad.');
      }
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
      if (!node || this.zwaveNode !== node) return false;
      const userCode = node.CommandClass.COMMAND_CLASS_USER_CODE;
      const status = await getSlotStatus(userCode, PILOT_SLOT);
      if (status === 'occupied') {
        if (!pin) return false;
        try {
          await verifyOccupiedPin(userCode, PILOT_SLOT, pin);
        } catch {
          if (!await this.#recheckPilotSlot(node, pin)) return false;
        }
        if (this.zwaveNode !== node) return false;
        try {
          await updateSlot(userCode, 'remove', PILOT_SLOT, undefined, undefined, { shouldWrite: () => this.zwaveNode === node });
        } catch {
          if (!await this.#recheckPilotSlot(node)) return false;
        }
      } else if (status !== 'free') return false;
      const schedule = await readPilotSchedule(node, undefined, true);
      if (this.zwaveNode !== node) return false;
      if (schedule.state === 'empty') return true;
      if (!matchesSchedule(schedule, pilot) || !await writePilotSchedule(node, schedule.dayField, null)) return false;
      return this.zwaveNode === node && await getSlotStatus(userCode, PILOT_SLOT) === 'free';
    } catch {
      return false;
    }
  }

  async #recheckPilotSlot(node, pin) {
    const userCode = node.CommandClass.COMMAND_CLASS_USER_CODE;
    for (const delay of PILOT_RECHECK_DELAYS_MS) {
      await new Promise(resolve => setTimeout(resolve, delay));
      if (this.zwaveNode !== node) return false;
      try {
        if (pin) {
          const { status, comparison } = await compareOccupiedPin(userCode, PILOT_SLOT, pin);
          if (this.#lastPilotAttempt?.phase === 'programming-pin' && this.#lastPinWrite?.result === 'unverified') {
            this.#lastPinWrite.followUpRead = comparison === 'unverified' ? status : comparison;
          }
          if (comparison === 'matches') return true;
        } else if (await getSlotStatus(userCode, PILOT_SLOT) === 'free') return true;
      } catch {
        // Read the persisted slot again after transient transport errors.
      }
    }
    return false;
  }

  #hasActivePilot(pilot = this.getStoreValue(TIMED_PIN_PILOT)) {
    return Boolean(this.#pilotPin && pilot && ['preparing', 'ready'].includes(pilot.state) && Date.now() < pilot.cleanupAt);
  }

  async #finishPilotCleanup(node, pilot, pin) {
    if (!await this.#clearPilot(node, pilot, pin) || this.zwaveNode !== node) return false;
    await this.unsetStoreValue(TIMED_PIN_PILOT);
    this.#forgetPilotPin();
    this.#queueClockCheck(CLOCK_CHECK_AFTER_POWER_MS);
    return true;
  }

  async #recordPilotCleanupNeeded(pilot) {
    const pending = { ...pilot, state: 'cleanup-needed' };
    if (pilot.state !== pending.state) await this.setStoreValue(TIMED_PIN_PILOT, pending);
    if (pending.cleanupAlerted) return;
    try {
      await this.homey.notifications.createNotification({
        excerpt: 'Yale timed PIN cleanup needs attention. Check test slot 20 in Yale Digital Lock app settings.',
      });
      await this.setStoreValue(TIMED_PIN_PILOT, { ...pending, cleanupAlerted: true });
    } catch {
      this.error('Could not record the timed PIN cleanup notification.');
    }
  }

  #queuePilotCleanup(delay, retry = false) {
    if (!this.#pilotRecoveryEnabled) return;
    if (this.#pilotTimer) this.homey.clearTimeout(this.#pilotTimer);
    this.#pilotTimer = this.homey.setTimeout(() => {
      this.#pilotTimer = undefined;
      return this.#expirePilot(retry);
    }, delay);
  }

  async #expirePilot(retry) {
    if (!this.#pilotRecoveryEnabled) return;
    if (this.#nodeOperationInProgress) {
      this.#queuePilotCleanup(PILOT_CLEANUP_RETRY_MS, retry);
      return;
    }
    try {
      const cleared = await this.#useNode(async node => {
        const pilot = this.getStoreValue(TIMED_PIN_PILOT);
        if (!pilot || await this.#finishPilotCleanup(node, pilot, this.#pilotPin?.toString('ascii'))) return true;
        await this.#recordPilotCleanupNeeded(pilot);
        return false;
      }, 'timed PIN cleanup');
      if (cleared) return;
    } catch {
      this.error('Could not finish timed PIN cleanup.');
    }
    if (retry) this.#forgetPilotPin();
    else this.#queuePilotCleanup(PILOT_CLEANUP_RETRY_MS, true);
  }

  #forgetPilotPin() {
    if (this.#pilotTimer) this.homey.clearTimeout(this.#pilotTimer);
    this.#pilotTimer = undefined;
    this.#pilotPin?.fill(0);
    this.#pilotPin = undefined;
  }

  #assertOutsidePilot(slot) {
    if (this.#isPilotSlotInUse(slot)) throw new PinError('End the timed PIN test before changing slot 20.');
  }

  #isPilotSlotInUse(slot) {
    return slot === PILOT_SLOT && Boolean(this.getStoreValue(TIMED_PIN_PILOT));
  }

  getClockMaintenance() {
    return {
      available: canSyncClock(this.zwaveNode),
      enabled: this.getStoreValue(AUTO_SYNC_KEY) === true,
      lastCheck: this.#lastClockCheck,
      pausedForPilot: Boolean(this.getStoreValue(TIMED_PIN_PILOT)),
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
    if (this.#nodeOperationInProgress || this.#hasActivePilot()) {
      this.#queueClockCheck(CLOCK_RETRY_DELAY_MS);
      return;
    }

    const retry = this.#clockRetry;
    const node = this.zwaveNode;
    const stillEnabled = () => this.zwaveNode === node && this.#clockChecksEnabled();
    const paused = Boolean(this.getStoreValue(TIMED_PIN_PILOT));
    let status;
    try {
      const result = await this.#useNode(async pairedNode => {
        const reading = await (paused || retry === 'verify' ? verifyClock(pairedNode)
          : syncClock(pairedNode, undefined, { toleranceMs: AUTO_SYNC_TOLERANCE_MS, shouldWrite: stillEnabled }));
        if (reading.lockClock?.state === 'reported' && stillEnabled()) {
          await this.#recordHealth({ clock: clockHealth(reading.lockClock) });
        }
        return reading;
      }, 'clock');
      status = paused ? 'paused' : result.status ?? 'unreadable';
    } catch {
      status = 'unreadable';
    }
    if (!stillEnabled()) return;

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
