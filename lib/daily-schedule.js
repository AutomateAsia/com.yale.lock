'use strict';

const { readReport } = require('./zwave-report');

const PILOT_SLOT = 20;
const SCHEDULE_ID = 1;
const COMMAND = 'SCHEDULE_ENTRY_LOCK_DAILY_REPEATING';
const READ_TIMEOUT_MS = 4_000;
const DAY_FIELDS = ['Week Day Bitmask', 'Weekday Bitmask', 'Week Day Bit Mask', 'Week Days'];
const PILOT_RECHECK_DELAYS_MS = [2000, 4000, 4000];

const selectors = slot => ({ 'User Identifier': slot, 'Schedule Slot ID': SCHEDULE_ID });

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
    return await readReport(cc, COMMAND + '_GET', COMMAND + '_REPORT', selectors(slot), report => {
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

function pilotSchedule(window) {
  if (window.programmedSchedule) return window.programmedSchedule;
  // Journals created before the cutoff test used UTC and the full display window.
  const date = new Date(window.startAt);
  return { days: 1 << date.getUTCDay(), hour: date.getUTCHours(), minute: date.getUTCMinutes(),
    duration: (window.endAt - window.startAt) / 60_000 };
}

function matchesDailySchedule(report, schedule) {
  if (!schedule) return report.state === 'empty';
  return report.state === 'configured' && ['days', 'hour', 'minute', 'duration'].every(key => report[key] === schedule[key]);
}

function matchesSchedule(report, window) {
  return matchesDailySchedule(report, pilotSchedule(window));
}

async function writeUserSchedule(node, slot, dayField, schedule, { delays = [], observe = () => {} } = {}) {
  const cc = node?.CommandClass?.COMMAND_CLASS_SCHEDULE_ENTRY_LOCK;
  if (!Number.isInteger(slot) || slot < 1 || slot > 20) return false;
  if (!DAY_FIELDS.includes(dayField) || typeof cc?.[COMMAND + '_SET'] !== 'function') return false;
  const duration = schedule?.duration ?? 0;
  try {
    await cc[COMMAND + '_SET']({ ...selectors(slot), 'Set Action': schedule ? 1 : 0,
      [dayField]: schedule?.days ?? 0, 'Start Hour': schedule?.hour ?? 0, 'Start Minute': schedule?.minute ?? 0,
      'Duration Hour': Math.floor(duration / 60), 'Duration Minute': duration % 60,
    });
    observe({ scheduleSend: 'submitted' });
  } catch (error) {
    // Delivery can precede a transport error. Read back the entry before reporting its state.
    const message = typeof error?.message === 'string' ? error.message : '';
    const scheduleSend = /timed? ?out|timeout/i.test(message) ? 'timeout'
      : /invalid|argument|parameter/i.test(message) ? 'invalid-command' : 'send-error';
    observe({ scheduleSend });
  }
  for (const delay of [0, 0, ...delays]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    const report = await readUserSchedule(node, slot);
    const matches = matchesDailySchedule(report, schedule);
    observe({ scheduleRead: matches ? 'matches' : report.state, scheduleReadReason: report.reason });
    if (matches) return true;
  }
  return false;
}

function writePilotSchedule(node, dayField, window, observe) {
  return writeUserSchedule(node, PILOT_SLOT, dayField, window ? pilotSchedule(window) : null,
    { delays: PILOT_RECHECK_DELAYS_MS, observe });
}

module.exports = { PILOT_SLOT, PILOT_RECHECK_DELAYS_MS, matchesDailySchedule, matchesSchedule, readPilotSchedule, readUserSchedule, writePilotSchedule, writeUserSchedule };
