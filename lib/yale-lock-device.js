'use strict';

const Homey = require('homey');

class YaleLockDevice extends Homey.Device {
  #reportListeners = [];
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
          this.#handleAlarm(report);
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

    await this.setAvailable();
    if (typeof doorLock.DOOR_LOCK_OPERATION_GET === 'function') {
      try {
        const report = await doorLock.DOOR_LOCK_OPERATION_GET();
        this.#handleDoorLock(report);
      } catch {
        this.log('Initial lock status is unavailable.');
      }
    }
  }

  onUninit() {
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

  #handleDoorLock(report) {
    if (report && Object.hasOwn(report, 'Door Lock Mode')) {
      this.#updateLocked(report['Door Lock Mode'] === 'Door Secured');
    }
  }

  #updateLocked(locked) {
    this.setCapabilityValue('locked', locked).catch(() => {
      this.error('Could not update the lock state in Homey.');
    });
  }

  #trigger(id, tokens = {}, state = {}) {
    this.homey.flow.getDeviceTriggerCard(id).trigger(this, tokens, state).catch(() => {
      this.error('Could not trigger Yale Flow card', id);
    });
  }

  #handleAlarm(report) {
    const type = Number(report?.['Alarm Type'] ?? report?.['V1 Alarm Type']);
    const rawLevel = report?.['Alarm Level'] ?? report?.['V1 Alarm Level'];
    if (rawLevel === undefined || rawLevel === null) return;

    const level = Number(rawLevel);
    const model = this.driver.id;
    const hasButtons = model === 'YDD424';
    const isRealLiving = model === 'YRD220' || model === 'YRD256';

    switch (type) {
      case 19:
        if (Number.isInteger(level)) this.#trigger('user_unlocked', { userid: level });
        this.#trigger('touchpad_unlocked');
        this.#updateLocked(false);
        break;
      case 21:
        if (level === 1) this.#trigger('manual_locked');
        if (level === 2) this.#trigger('touchpad_locked');
        if (hasButtons && level === 3) this.#trigger('button_locked');
        if (!isRealLiving || level === 1 || level === 2) this.#updateLocked(true);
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
        // The YRD256 public driver reported false for this legacy event.
        this.#updateLocked(model !== 'YRD256');
        break;
      case 161:
        this.#trigger('tamper_alarm', {}, { alarmtype: String(level) });
        break;
      case 167:
      case 168:
      case 169:
        this.#trigger('battery_alarm', {}, { alarmtype: String(type - 166) });
        if (model === 'YFM40') this.#updateLocked(false);
        break;
    }
  }
}

module.exports = YaleLockDevice;
