'use strict';

const { readReport } = require('./zwave-report');

const PILOT_SLOT = 20;
const SCHEDULE_ID = 1;
const COMMAND = 'SCHEDULE_ENTRY_LOCK_DAILY_REPEATING';
const READ_TIMEOUT_MS = 4_000;
const DAY_FIELDS = ['Week Day Bitmask', 'Weekday Bitmask', 'Week Day Bit Mask', 'Week Days'];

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

function decodeSchedule(report, slot, includeField) {
  if (!report || byte(report, 'User Identifier') !== slot
    || byte(report, 'Schedule Slot ID') !== SCHEDULE_ID) return;

  const dayField = DAY_FIELDS.find(field => byte(report, field) !== undefined);
  const days = dayField === undefined ? undefined : byte(report, dayField);
  const hour = byte(report, 'Start Hour');
  const minute = byte(report, 'Start Minute');
  const durationHour = byte(report, 'Duration Hour');
  const durationMinute = byte(report, 'Duration Minute');
  const format = includeField ? { dayField } : {};
  if (days === 0) return { state: 'empty', ...format };
  if ([days, hour, minute, durationHour, durationMinute].some(field => field === undefined)) return;
  if (days > 0x7f || hour > 23 || minute > 59 || durationHour > 23 || durationMinute > 59) return;
  const duration = durationHour * 60 + durationMinute;
  if (duration > 0) return { state: 'configured', days, hour, minute, duration, ...format };
}

async function readUserSchedule(node, slot, timeoutMs = READ_TIMEOUT_MS, includeField = false) {
  const cc = node?.CommandClass?.COMMAND_CLASS_SCHEDULE_ENTRY_LOCK;
  if (!Number.isInteger(slot) || slot < 1 || slot > 20) return { state: 'not-exposed' };
  if (typeof cc?.[COMMAND + '_GET'] !== 'function') return { state: 'not-exposed' };
  const fields = new Set();
  try {
    return await readReport(cc, COMMAND + '_GET', COMMAND + '_REPORT', { ...selectors, 'User Identifier': slot }, report => {
      for (const field of Object.keys(report ?? {})) {
        if (/^[A-Za-z ()_-]{1,60}$/.test(field)) fields.add(field);
      }
      return decodeSchedule(report, slot, includeField);
    }, timeoutMs);
  } catch (error) {
    return { state: 'unreadable', reason: fields.size ? 'unexpected-report' : error ? 'request-failed' : 'no-report', fields: [...fields] };
  }
}

function readPilotSchedule(node, timeoutMs, includeField) {
  return readUserSchedule(node, PILOT_SLOT, timeoutMs, includeField);
}

function matchesSchedule(report, window) {
  const date = new Date(window.startAt);
  return report.state === 'configured' && report.days === 1 << date.getUTCDay()
    && report.hour === date.getUTCHours() && report.minute === date.getUTCMinutes()
    && report.duration === (window.endAt - window.startAt) / 60_000;
}

async function writePilotSchedule(node, dayField, window) {
  const cc = node?.CommandClass?.COMMAND_CLASS_SCHEDULE_ENTRY_LOCK;
  if (!DAY_FIELDS.includes(dayField) || typeof cc?.[COMMAND + '_SET'] !== 'function') return false;
  const date = window ? new Date(window.startAt) : null;
  try {
    await cc[COMMAND + '_SET']({ ...selectors, 'Set Action': window ? 1 : 0,
      [dayField]: date ? 1 << date.getUTCDay() : 0,
      'Start Hour': date?.getUTCHours() ?? 0, 'Start Minute': date?.getUTCMinutes() ?? 0,
      'Duration Hour': 0, 'Duration Minute': window ? (window.endAt - window.startAt) / 60_000 : 0,
    });
  } catch {
    // Delivery can precede a transport error. Read back the entry before reporting its state.
  }
  const expected = report => window ? matchesSchedule(report, window) : report.state === 'empty';
  const report = await readPilotSchedule(node);
  if (expected(report)) return true;
  return expected(await readPilotSchedule(node));
}

module.exports = { PILOT_SLOT, matchesSchedule, readPilotSchedule, readUserSchedule, writePilotSchedule };
