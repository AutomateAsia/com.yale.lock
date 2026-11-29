'use strict';

const Homey = require('homey');
const { PinError, UNVERIFIED_PIN, UNVERIFIED_REMOVAL, UNREADABLE_SLOT } = require('../../lib/user-code');

async function slotResponse(operation, fallback) {
  try {
    return { status: await operation() };
  } catch (error) {
    if (error instanceof PinError) return { status: error.status, error: error.message };
    return { status: 'unknown', error: fallback };
  }
}

module.exports = class YaleKeylessDriver extends Homey.Driver {
  onRepair(session, device) {
    session.setHandler('get_household_slot_status', request => slotResponse(
      () => device.getHouseholdSlotStatus(request?.slot),
      UNREADABLE_SLOT,
    ));
    session.setHandler('update_household_slot', request => slotResponse(
      () => device.updateHouseholdSlot(request?.action, request?.slot, request?.pin),
      request?.action === 'remove' ? UNVERIFIED_REMOVAL : UNVERIFIED_PIN,
    ));
    session.setHandler('check_timed_access', async () => {
      try {
        return await device.checkTimedAccess();
      } catch (error) {
        return { error: error instanceof PinError ? error.message : 'Homey could not check timed access.' };
      }
    });
  }
};
