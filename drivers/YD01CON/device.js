'use strict';

const YaleLockDevice = require('../../lib/yale-lock-device');
const { PinError, getSlotStatus, updateSlot } = require('../../lib/user-code');
const { diagnoseSchedules } = require('../../lib/schedule-diagnostic');

module.exports = class YaleKeylessDevice extends YaleLockDevice {
  #pinOperationInProgress = false;

  async getHouseholdSlotStatus(slot) {
    return this.#useNode(node => getSlotStatus(node?.CommandClass.COMMAND_CLASS_USER_CODE, slot));
  }

  async updateHouseholdSlot(action, slot, pin) {
    return this.#useNode(node => updateSlot(node?.CommandClass.COMMAND_CLASS_USER_CODE, action, slot, pin));
  }

  async checkTimedAccess() {
    return this.#useNode(diagnoseSchedules);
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
