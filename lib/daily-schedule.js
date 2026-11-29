'use strict';

const { readReport } = require('./zwave-report');

const PILOT_SLOT = 20;
const SCHEDULE_ID = 1;
const COMMAND = 'SCHEDULE_ENTRY_LOCK_DAILY_REPEATING';
const READ_TIMEOUT_MS = 4_000;

const selectors = { 'User Identifier': PILOT_SLOT, 'Schedule Slot ID': SCHEDULE_ID };

function byte(report, ...keys) {
  for (const key of keys) {
    let value = report[key + ' (Raw)'] ?? report[key];
    if (value?.type === 'Buffer') value = value.data;
    if (value?.length === 1 && (Array.isArray(value) || value instanceof Uint8Array)) value = value[0];
    if (typeof value === 'string' && /^\d{1,3}$/.test(value)) value = Number(value);
    if (Number.isInteger(value) && value >= 0 && value <= 0xff) return value;
  }
}

function decodeSchedule(report) {
  if (!report || byte(report, 'User Identifier') !== PILOT_SLOT
    || byte(report, 'Schedule Slot ID') !== SCHEDULE_ID) return;

  const days = byte(report, 'Week Day Bitmask', 'Weekday Bitmask', 'Week Day Bit Mask', 'Week Days');
  const hour = byte(report, 'Start Hour');
  const minute = byte(report, 'Start Minute');
  const durationHour = byte(report, 'Duration Hour');
  const durationMinute = byte(report, 'Duration Minute');
  if (days === 0) return { state: 'empty' };
  if ([days, hour, minute, durationHour, durationMinute].some(field => field === undefined)) return;
  if (days > 0x7f || hour > 23 || minute > 59 || durationHour > 23 || durationMinute > 59) return;
  const duration = durationHour * 60 + durationMinute;
  if (duration > 0) return { state: 'configured', days, hour, minute, duration };
}

async function readPilotSchedule(node, timeoutMs = READ_TIMEOUT_MS) {
  const cc = node?.CommandClass?.COMMAND_CLASS_SCHEDULE_ENTRY_LOCK;
  if (typeof cc?.[COMMAND + '_GET'] !== 'function') return { state: 'not-exposed' };
  const fields = new Set();
  try {
    return await readReport(cc, COMMAND + '_GET', COMMAND + '_REPORT', { ...selectors }, report => {
      for (const field of Object.keys(report ?? {})) {
        if (/^[A-Za-z ()_-]{1,60}$/.test(field)) fields.add(field);
      }
      return decodeSchedule(report);
    }, timeoutMs);
  } catch (error) {
    return { state: 'unreadable', reason: fields.size ? 'unexpected-report' : error ? 'request-failed' : 'no-report', fields: [...fields] };
  }
}

module.exports = { PILOT_SLOT, readPilotSchedule };
