'use strict';

const Homey = require('homey');

const UNVERIFIED_LOCK_STATE = 'Homey could not verify the lock status. Check the lock.';
const ACCESS_CONTROL = 0x06;
const MANUAL_LOCK = 0x01;
const MANUAL_UNLOCK = 0x02;

function notificationByte(value) {
  const bytes = value?.type === 'Buffer' ? value.data : value;
  if ((bytes instanceof Uint8Array || Array.isArray(bytes)) && bytes.length === 1) return bytes[0];
  return typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) : value;
}

class YaleLockDevice extends Homey.Device {
  #reportListeners = [];
  #lockStateRevision = 0;
  #statusWarning;
  #warningUpdate = Promise.resolve();
  zwaveNode = null;

  async onInit() {
    try {
      this.zwaveNode = await this.homey.zwave.getNode(this);
    } catch {
      await this.setUnavailable('Homey could not reach the paired Z-Wave node.');
      return;
    }

    const commands = this.zwaveNode.CommandClass;
    const alarmClasses = new Set([commands.COMMAND_CLASS_ALARM, commands.COMMAND_CLASS_NOTIFICATION]);
    for (const commandClass of alarmClasses) {
      this.#listen(commandClass, (command, report) => {
        if (command?.name === 'ALARM_REPORT' || command?.name === 'NOTIFICATION_REPORT') {
          this.#handleAlarm(report, command.name === 'NOTIFICATION_REPORT');
        }
      });
    }

    const doorLock = commands.COMMAND_CLASS_DOOR_LOCK;
    if (typeof doorLock?.DOOR_LOCK_OPERATION_SET !== 'function') {
      await this.setUnavailable('Homey did not find the Door Lock command class. Check secure Z-Wave inclusion.');
      return;
    }

    this.#listen(doorLock, (command, report) => {
      if (command?.name === 'DOOR_LOCK_OPERATION_REPORT') this.#handleDoorLock(report);
    });
    this.registerCapabilityListener('locked', locked => doorLock.DOOR_LOCK_OPERATION_SET({
      'Door Lock Mode': locked ? 'Door Secured' : 'Door Unsecured',
    }));

    const revision = this.#lockStateRevision;
    await this.setAvailable();
    const report = await this.#readInitialDoorLock(doorLock);
    if (revision === this.#lockStateRevision) this.#handleDoorLock(report);
  }

  onUninit() {
    this.#lockStateRevision += 1;
    for (const [commandClass, listener] of this.#reportListeners) {
      commandClass.removeListener('report', listener);
    }
    this.#reportListeners = [];
    this.zwaveNode = null;
  }

  #listen(commandClass, listener) {
    if (!commandClass) return;
    commandClass.on('report', listener);
    this.#reportListeners.push([commandClass, listener]);
  }

  async #readInitialDoorLock(doorLock) {
    try {
      return await doorLock.DOOR_LOCK_OPERATION_GET?.();
    } catch {
      return undefined;
    }
  }

  #handleDoorLock(report) {
    const mode = report?.['Door Lock Mode'];
    switch (typeof mode === 'string' ? mode.trim().toLowerCase() : mode) {
      case 'door secured':
      case 0xff:
        this.#updateLocked(true);
        break;
      case 'door unsecured':
      case 'door unsecured with timeout':
      case 0x00:
      case 0x01:
        this.#updateLocked(false);
        break;
      default:
        this.#lockStateRevision += 1;
        this.#setStatusWarning(true);
    }
  }

  #setStatusWarning(unverified) {
    if (this.#statusWarning === unverified) return;
    this.#statusWarning = unverified;
    // Queue warning changes so a delayed warning cannot outlive a newer confirmed status.
    this.#warningUpdate = this.#warningUpdate
      .then(() => unverified ? this.setWarning(UNVERIFIED_LOCK_STATE) : this.unsetWarning())
      .catch(() => {
        if (this.#statusWarning === unverified) this.#statusWarning = undefined;
        this.error('Could not update the lock status warning in Homey.');
      });
  }

  #updateLocked(locked) {
    this.#lockStateRevision += 1;
    this.#setStatusWarning(false);
    this.setCapabilityValue('locked', locked).catch(() => {
      this.error('Could not update the lock state in Homey.');
    });
  }

  #trigger(id, tokens = {}, state = {}) {
    this.homey.flow.getDeviceTriggerCard(id).trigger(this, tokens, state).catch(() => {
      this.error('Could not trigger Yale Flow card', id);
    });
  }

  #handleAccessControl(report) {
    const type = notificationByte(report?.['Notification Type (Raw)'] ?? report?.['Notification Type']);
    if (type !== ACCESS_CONTROL && type !== 'Access Control') return;
    const event = notificationByte(report['Event (Raw)'] ?? report.Event);
    if (event !== MANUAL_LOCK && event !== MANUAL_UNLOCK) return;
    const locked = event === MANUAL_LOCK;
    this.#trigger(locked ? 'manual_locked' : 'manual_unlocked');
    this.#updateLocked(locked);
  }

  #handleAlarm(report, notification) {
    const type = Number(report?.['Alarm Type'] ?? report?.['V1 Alarm Type']);
    const rawLevel = report?.['Alarm Level'] ?? report?.['V1 Alarm Level'];
    if (rawLevel === undefined || rawLevel === null) {
      if (notification) this.#handleAccessControl(report);
      return;
    }

    const level = Number(rawLevel);
    const model = this.driver.id;
    const hasButtons = model === 'YDD424';
    const isRealLiving = model === 'YRD220' || model === 'YRD256';

    switch (type) {
      case 19:
        if (Number.isInteger(level)) {
          this.#trigger('user_unlocked', { userid: level });
          this.onKeypadUserUnlocked?.(level);
        }
        this.#trigger('touchpad_unlocked');
        this.#updateLocked(false);
        break;
      case 21:
        if (level === 1) this.#trigger('manual_locked');
        if (level === 2) this.#trigger('touchpad_locked');
        if (hasButtons && level === 3) this.#trigger('button_locked');
        if (!isRealLiving || level === 1 || level === 2) this.#updateLocked(true);
        else if (notification) this.#handleAccessControl(report);
        break;
      case 22:
        if (level !== 2 || isRealLiving) this.#trigger('manual_unlocked');
        else if (hasButtons) this.#trigger('button_unlocked');
        this.#updateLocked(false);
        break;
      case 24:
        this.#trigger('homey_locked');
        this.#updateLocked(true);
        break;
      case 25:
        this.#trigger('homey_unlocked');
        this.#updateLocked(false);
        break;
      case 27:
        if (model === 'YRD220') break;
        if (level === 1 || model === 'YRD256') this.#trigger('auto_locked');
        this.#updateLocked(true);
        break;
      case 0x82:
        if (level === 0) this.onPowerApplied?.();
        break;
      case 161:
        this.#trigger('tamper_alarm', {}, { alarmtype: String(level) });
        break;
      case 167:
      case 168:
      case 169:
        this.#trigger('battery_alarm', {}, { alarmtype: String(type - 166) });
        this.onLowBattery?.();
        break;
      default:
        if (notification) this.#handleAccessControl(report);
    }
  }
}

module.exports = YaleLockDevice;
