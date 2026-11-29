'use strict';

const YaleLockDevice = require('../../lib/yale-lock-device');
const { PinError, getSlotStatus, updateSlot } = require('../../lib/user-code');
const { diagnoseSchedules, syncClock } = require('../../lib/schedule-diagnostic');

function normalizeName(name) {
  if (typeof name !== 'string' || name.length > 48 || /[\p{Cc}\u2028\u2029]/u.test(name)) {
    throw new PinError('Enter a name of up to 48 characters.');
  }
  return name.trim();
}

module.exports = class YaleKeylessDevice extends YaleLockDevice {
  #pinOperationInProgress = false;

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
      const status = await updateSlot(node?.CommandClass.COMMAND_CLASS_USER_CODE, action, slot, pin);
      try {
        if (action === 'add' || label !== undefined) await this.#saveHouseholdSlotName(slot, label ?? '');
      } catch {
        const message = action === 'remove'
          ? 'The lock confirmed removal. Homey could not clear the saved name.'
          : 'The lock confirmed the PIN. Homey could not save the name. Use Save name to try again.';
        throw new PinError(message, status);
      }
      return status;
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
    return this.#useNode(node => diagnoseSchedules(node, undefined, probe));
  }

  async syncTimedAccessClock() {
    return this.#useNode(syncClock);
  }

  async #saveHouseholdSlotName(slot, name) {
    if (name === this.getHouseholdSlotName(slot)) return;
    const key = `householdSlotName${slot}`;
    if (name) await this.setStoreValue(key, name);
    else await this.unsetStoreValue(key);
  }

  async #useNode(operation) {
    if (this.#pinOperationInProgress) throw new PinError('Another PIN operation is in progress for this lock.');

    this.#pinOperationInProgress = true;
    try {
      return await operation(this.zwaveNode);
    } finally {
      this.#pinOperationInProgress = false;
    }
  }
};
