'use strict';

const { READ_TIMEOUT_MS, readReport } = require('./zwave-report');
const UNVERIFIED_PIN = 'Homey could not verify the new PIN. Check the slot and test at the keypad with the door open.';
const UNVERIFIED_REMOVAL = 'Homey could not verify that the PIN was removed. Check the slot and test the old PIN with the door open.';
const UNREADABLE_SLOT = 'Homey could not read the slot. Check the lock and try again.';
const PIN_VERIFICATION_REQUIRED = 'pin-verification-required';
const PIN_VERIFIED_NAME_UNSAVED = 'pin-verified-name-unsaved';
const PIN_VERIFY_TIMEOUT_MS = 4_000;
const PIN_COMPARE_FIRST_READ_MS = 5_000;
const CLEAR_STATUS = 'Available (not set)';

class PinError extends Error {
  constructor(message, status = 'unknown', code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function validateSlot(slot) {
  if (!Number.isInteger(slot) || slot < 1 || slot > 20) {
    throw new PinError('Choose a household slot from 1 to 20.');
  }
}

function validatePin(pin) {
  if (typeof pin !== 'string' || !/^[0-9]{4,10}$/.test(pin)) throw new PinError('Enter a PIN with 4–10 digits.');
}

function reportStatus(report) {
  const status = report['User ID Status'];
  if (typeof status === 'string' && status.toLowerCase() === CLEAR_STATUS.toLowerCase()) return 'free';
  switch (status) {
    case 0:
    case 'Available':
      return 'free';
    case 1:
    case 'Occupied':
      return 'occupied';
    case 2:
    case 254:
    case 'Reserved by Administrator':
    case 'Reserved by administrator':
    case 'Status Not Available':
    case 'Status not available':
      return 'unavailable';
    default:
      return 'unknown';
  }
}

function matchesPin(value, pin) {
  const bytes = value?.type === 'Buffer' ? value.data : value;
  if (typeof bytes === 'string') return bytes === pin;
  if (!(bytes instanceof Uint8Array) && !Array.isArray(bytes)) return false;

  if (bytes.length !== pin.length) return false;
  for (let i = 0; i < pin.length; i += 1) {
    if (bytes[i] !== pin.charCodeAt(i)) return false;
  }
  return true;
}

async function readSlot(userCode, slot, timeoutMs, matches = () => true) {
  try {
    return await readReport(userCode, 'USER_CODE_GET', 'USER_CODE_REPORT', { 'User Identifier': slot }, report => {
      const id = report?.['User Identifier'];
      if (id !== slot && id !== String(slot)) return;
      const status = reportStatus(report);
      if (matches(status, report)) return status;
    }, timeoutMs);
  } catch {
    throw new PinError(UNREADABLE_SLOT);
  }
}

async function getSlotStatus(userCode, slot, timeoutMs = READ_TIMEOUT_MS) {
  validateSlot(slot);
  if (typeof userCode?.USER_CODE_GET !== 'function') {
    throw new PinError('Homey did not find the Z-Wave User Code command class on this lock.');
  }
  return readSlot(userCode, slot, timeoutMs);
}

async function verifyOccupiedPin(userCode, slot, pin, timeoutMs = PIN_VERIFY_TIMEOUT_MS, observe = () => {}) {
  validateSlot(slot);
  validatePin(pin);
  if (typeof userCode?.USER_CODE_GET !== 'function') throw new PinError(UNREADABLE_SLOT);
  return readSlot(userCode, slot, timeoutMs, (status, report) => {
    const matches = status === 'occupied' && matchesPin(report.USER_CODE, pin);
    observe(matches ? 'matches' : status === 'occupied' ? 'occupied-without-match' : status);
    return matches;
  });
}

async function compareOccupiedPin(userCode, slot, pin, timeoutMs = READ_TIMEOUT_MS) {
  validateSlot(slot);
  validatePin(pin);
  if (typeof userCode?.USER_CODE_GET !== 'function') throw new PinError(UNREADABLE_SLOT);
  async function compare(readTimeoutMs) {
    let comparison = 'unverified';
    const status = await readSlot(userCode, slot, readTimeoutMs, (state, report) => {
      if (state !== 'occupied') return true;
      const code = report.USER_CODE;
      const bytes = code?.type === 'Buffer' ? code.data : code;
      const digits = typeof bytes === 'string' ? /^[0-9]{4,10}$/.test(bytes)
        : (bytes instanceof Uint8Array || Array.isArray(bytes)) && bytes.length >= 4 && bytes.length <= 10
          && Array.from(bytes).every(byte => Number.isInteger(byte) && byte >= 48 && byte <= 57);
      if (digits) comparison = matchesPin(code, pin) ? 'matches' : 'different';
      return true;
    });
    return { status, comparison };
  }

  const deadline = Date.now() + timeoutMs;
  try {
    return await compare(Math.min(PIN_COMPARE_FIRST_READ_MS, Math.ceil(timeoutMs * 2 / 3)));
  } catch {
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      try {
        return await compare(remaining);
      } catch {
        // Both read attempts missed a usable report.
      }
    }
    throw new PinError('Homey did not receive a usable reply from the lock. The PIN check is unverified.');
  }
}

async function updateSlot(userCode, action, slot, pin, timeoutMs = READ_TIMEOUT_MS, { followUpRead = false, observe = () => {} } = {}) {
  validateSlot(slot);
  if (action !== 'add' && action !== 'replace' && action !== 'remove') {
    throw new PinError('Choose Add, Replace or Remove.');
  }

  const removing = action === 'remove';
  if (!removing) validatePin(pin);
  if (typeof userCode?.USER_CODE_SET !== 'function') {
    throw new PinError('Homey did not find the Z-Wave User Code write command on this lock.');
  }

  observe({ phase: 'preflight' });
  const before = await getSlotStatus(userCode, slot, timeoutMs);
  observe({ before });
  if (action === 'add' && before !== 'free') {
    throw new PinError('Homey can add a PIN only after the lock reports that the slot is free.', before);
  }
  if (action !== 'add' && before !== 'occupied') {
    throw new PinError('Homey can replace or remove a PIN only after the lock reports that the slot is occupied.', before);
  }

  // Z-Wave User Code v1 clears a single slot with Available and four NUL bytes.
  const code = removing ? Buffer.alloc(4) : Buffer.from(pin, 'ascii');
  const userStatus = removing ? CLEAR_STATUS : 'Occupied';
  observe({ phase: 'sending' });
  try {
    await userCode.USER_CODE_SET({
      'User Identifier': slot,
      'User ID Status': userStatus,
      USER_CODE: code,
    });
    observe({ send: 'submitted' });
  } catch (error) {
    // A transport failure can occur after the lock received the command.
    const message = typeof error?.message === 'string' ? error.message : '';
    observe({ send: /timed? ?out|timeout/i.test(message) ? 'timeout'
      : /invalid|type|argument|parameter/i.test(message) ? 'invalid-command'
        : /no.?ack|no acknowledgement/i.test(message) ? 'no-acknowledgement' : 'send-error' });
  } finally {
    code.fill(0);
  }

  try {
    const readBack = value => observe({ readBack: value });
    observe({ phase: 'read-back', readBack: 'no-usable-report' });
    const verificationTimeout = followUpRead ? Math.min(timeoutMs, PIN_VERIFY_TIMEOUT_MS) : timeoutMs;
    const deadline = Date.now() + verificationTimeout;
    const verify = readTimeoutMs => removing ? readSlot(userCode, slot, readTimeoutMs, status => {
      readBack(status);
      return status === 'free';
    }) : verifyOccupiedPin(userCode, slot, pin, readTimeoutMs, readBack);
    const firstReadTimeout = Math.min(PIN_VERIFY_TIMEOUT_MS, Math.ceil(verificationTimeout / 2));
    try {
      return await verify(firstReadTimeout);
    } catch (firstError) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw firstError;
      observe({ retryingRead: true });
      return await verify(remaining);
    }
  } catch {
    if (removing) throw new PinError(UNVERIFIED_REMOVAL);
    throw new PinError(UNVERIFIED_PIN, 'unknown', PIN_VERIFICATION_REQUIRED);
  }
}

module.exports = { PinError, PIN_VERIFICATION_REQUIRED, PIN_VERIFIED_NAME_UNSAVED, UNVERIFIED_PIN, UNVERIFIED_REMOVAL, UNREADABLE_SLOT,
  compareOccupiedPin, getSlotStatus, updateSlot, validatePin, verifyOccupiedPin };
