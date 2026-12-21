'use strict';

const { randomUUID } = require('node:crypto');
const { PinError, UNVERIFIED_PIN, UNVERIFIED_REMOVAL, UNREADABLE_SLOT } = require('./lib/user-code');
const { issueGrant, claimGrant } = require('./lib/pin-sessions');

const handles = new WeakMap();

async function slotResponse(device, slot, operation, fallback) {
  let response;
  try {
    response = { status: await operation() };
  } catch (error) {
    response = error instanceof PinError
      ? { status: error.status, error: error.message }
      : { status: 'unknown', error: fallback };
    if (error instanceof PinError && error.code) response.code = error.code;
  }
  const name = response.status === 'occupied' ? device.getHouseholdSlotName(slot) : '';
  if (name) response.name = name;
  return response;
}

module.exports = {
  startPinSession({ homey, body }) {
    const scope = body?.scope;
    if (scope !== 'read' && scope !== 'write') throw new Error('Unknown PIN session type.');
    return issueGrant(homey.settings, scope);
  },

  async manageHouseholdPins({ homey, body }) {
    const operation = body?.operation;
    const scope = ['update', 'rename', 'verify-pin-name', 'recheck-pin-update', 'compare-pin', 'sync-clock', 'set-clock-maintenance',
      'pilot-start', 'pilot-end', 'set-recurring-access'].includes(operation) ? 'write' : 'read';
    if (!claimGrant(homey.settings, body?.proof, scope)) {
      return { code: 'pin-session-expired', error: 'This PIN session is no longer valid. Try again from Yale Digital Lock app settings.' };
    }

    const driver = homey.drivers.getDriver('YD01CON');
    await driver.ready();
    const locks = driver.getDevices().map(device => {
      if (!handles.has(device)) handles.set(device, randomUUID());
      return { device, id: handles.get(device) };
    });

    if (operation === 'list') return { locks: locks.map(({ id, device }) => ({
      id, name: device.getName(), slotNames: device.getHouseholdSlotNames(), clockMaintenance: device.getClockMaintenance(),
    })) };
    const match = locks.find(lock => lock.id === body.lock);
    if (!match) return { error: 'This Yale lock is no longer selected. Reopen app settings and choose it again.' };

    const { device } = match;
    const { slot } = body;
    if (operation === 'pin-diagnostic') return device.getPinDiagnostics();
    if (operation === 'health') {
      try {
        return await device.checkLockHealth();
      } catch (error) {
        return { error: error instanceof PinError ? error.message : 'Homey could not check lock health.' };
      }
    }
    if (operation === 'compare-pin' || operation === 'slot-schedule') {
      try {
        return operation === 'compare-pin' ? await device.compareHouseholdPin(slot, body.pin) : await device.getHouseholdSchedule(slot);
      } catch (error) {
        return { error: error instanceof PinError ? error.message : 'Homey could not check this slot.' };
      }
    }
    if (operation === 'set-recurring-access') {
      try {
        return { ...await device.setRecurringAccess(slot, body.window, body.expected), editable: true };
      } catch (error) {
        return { error: error instanceof PinError ? error.message : 'Homey could not verify the schedule change. Check the slot before trying again.' };
      }
    }
    if (['pilot-status', 'pilot-start', 'pilot-end'].includes(operation)) {
      try {
        if (operation === 'pilot-start') return await device.startTimedPinPilot(body.pin);
        if (operation === 'pilot-end') return await device.endTimedPinPilot(body.pin);
        return await device.getTimedPinPilot();
      } catch (error) {
        return { error: error instanceof PinError ? error.message : 'Homey could not verify the timed PIN test. Check its status before proceeding.' };
      }
    }
    if (operation === 'status') return slotResponse(device, slot, () => device.getHouseholdSlotStatus(slot), UNREADABLE_SLOT);
    if (operation === 'rename') return slotResponse(device, slot,
      () => device.renameHouseholdSlot(slot, body.name), 'Homey could not save the name. Try again.');
    if (operation === 'update') return slotResponse(device, slot,
      () => device.updateHouseholdSlot(body.action, slot, body.pin, body.name, body.recheck === true ? body.proof : undefined),
      body.action === 'remove' ? UNVERIFIED_REMOVAL : UNVERIFIED_PIN,
    );
    if (operation === 'recheck-pin-update') return slotResponse(device, slot,
      () => device.recheckHouseholdSlot(slot, body.pin, body.receipt), UNREADABLE_SLOT);
    if (operation === 'verify-pin-name') return slotResponse(device, slot,
      () => device.verifyHouseholdPinAndSaveName(slot, body.pin, body.name), UNVERIFIED_PIN);
    if (operation === 'timed') {
      try {
        const result = await device.checkTimedAccess(body.probe);
        return body.probe === 'schedules' ? { ...result, clockMaintenance: device.getClockMaintenance() } : result;
      } catch (error) {
        return { error: error instanceof PinError ? error.message : 'Homey could not check timed access.' };
      }
    }
    if (operation === 'sync-clock') {
      try {
        return await device.syncTimedAccessClock();
      } catch (error) {
        return { error: error instanceof PinError ? error.message : 'Homey could not verify the clock change.' };
      }
    }
    if (operation === 'set-clock-maintenance') {
      try {
        return { clockMaintenance: await device.setClockMaintenance(body.enabled) };
      } catch (error) {
        return { error: error instanceof PinError ? error.message : 'Homey could not save automatic clock sync.' };
      }
    }
    return { error: 'Unknown household PIN operation.' };
  },
};
