'use strict';

const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { PinError, UNVERIFIED_PIN, UNVERIFIED_REMOVAL, UNREADABLE_SLOT } = require('./lib/user-code');

const GRANT_KEYS = { read: 'householdPinReadGrant', write: 'householdPinWriteGrant' };
const GRANT_MS = 5 * 60 * 1000;
const handles = new WeakMap();

function proofDigest(proof) {
  return createHash('sha256').update(proof).digest('hex');
}

function validGrant(homey, proof, scope) {
  if (typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) return false;
  // Homey's app-settings write scope is required to activate a proof. Only its digest is stored.
  const grant = homey.settings.get(GRANT_KEYS[scope]);
  if (typeof grant?.digest !== 'string' || !/^[0-9a-f]{64}$/.test(grant.digest)) return false;
  const age = Date.now() - grant.issuedAt;
  if (!Number.isSafeInteger(grant.issuedAt) || age < 0 || age >= GRANT_MS || grant.scope !== scope) return false;
  return timingSafeEqual(Buffer.from(grant.digest, 'hex'), Buffer.from(proofDigest(proof), 'hex'));
}

async function slotResponse(device, slot, operation, fallback) {
  let response;
  try {
    response = { status: await operation() };
  } catch (error) {
    response = error instanceof PinError
      ? { status: error.status, error: error.message }
      : { status: 'unknown', error: fallback };
  }
  const name = response.status === 'occupied' ? device.getHouseholdSlotName(slot) : '';
  if (name) response.name = name;
  return response;
}

module.exports = {
  startPinSession({ body }) {
    const scope = body?.scope;
    if (scope !== 'read' && scope !== 'write') throw new Error('Unknown PIN session type.');
    const proof = randomBytes(32).toString('hex');
    return { proof, grant: { digest: proofDigest(proof), issuedAt: Date.now(), scope } };
  },

  async manageHouseholdPins({ homey, body }) {
    const operation = body?.operation;
    const scope = operation === 'update' || operation === 'rename' ? 'write' : 'read';
    if (!validGrant(homey, body?.proof, scope)) return { error: 'Open Yale Digital Lock app settings with permission to manage apps and try again.' };
    if (scope === 'write') homey.settings.unset(GRANT_KEYS.write);

    const driver = homey.drivers.getDriver('YD01CON');
    await driver.ready();
    const locks = driver.getDevices().map(device => {
      if (!handles.has(device)) handles.set(device, randomUUID());
      return { device, id: handles.get(device) };
    });

    if (operation === 'list') return { locks: locks.map(({ id, device }) => ({
      id, name: device.getName(), slotNames: device.getHouseholdSlotNames(),
    })) };
    const match = locks.find(lock => lock.id === body.lock);
    if (!match) return { error: 'This Yale lock is no longer selected. Reopen app settings and choose it again.' };

    const { device } = match;
    const { slot } = body;
    if (operation === 'status') return slotResponse(device, slot, () => device.getHouseholdSlotStatus(slot), UNREADABLE_SLOT);
    if (operation === 'rename') return slotResponse(device, slot,
      () => device.renameHouseholdSlot(slot, body.name), 'Homey could not save the name. Try again.');
    if (operation === 'update') return slotResponse(device, slot,
      () => device.updateHouseholdSlot(body.action, slot, body.pin, body.name),
      body.action === 'remove' ? UNVERIFIED_REMOVAL : UNVERIFIED_PIN,
    );
    if (operation === 'timed') {
      try {
        return await device.checkTimedAccess();
      } catch (error) {
        return { error: error instanceof PinError ? error.message : 'Homey could not check timed access.' };
      }
    }
    return { error: 'Unknown household PIN operation.' };
  },
};
