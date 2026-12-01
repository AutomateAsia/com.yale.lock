'use strict';

const { readReport } = require('./zwave-report');
const { PILOT_SLOT, readPilotSchedule } = require('./daily-schedule');
const PROBE_TIMEOUT_MS = 4_000;
const CLOCK_TOLERANCE_MS = 10_000;
const CLOCK_GET = 'TIME_PARAMETERS_GET';
const CLOCK_SET = 'TIME_PARAMETERS_SET';
const CLOCK_REPORT = 'TIME_PARAMETERS_REPORT';

const kinds = {
  weekday: {
    fields: ['Number of Slots Week Day', 'Number of Slots Weekday', 'Number of Week Day Slots', 'numWeekDaySlots'],
    command: 'SCHEDULE_ENTRY_LOCK_WEEK_DAY',
  },
  yearDay: {
    fields: ['Number of Slots Year Day', 'Number of Slots Yearday', 'Number of Year Day Slots', 'numYearDaySlots'],
    command: 'SCHEDULE_ENTRY_LOCK_YEAR_DAY',
  },
  dailyRepeating: {
    fields: ['Number of Slots Daily Repeating', 'Number of Daily Repeating Slots', 'numDailyRepeatingSlots'],
    command: 'SCHEDULE_ENTRY_LOCK_DAILY_REPEATING',
  },
};

function integerField(report, names, size) {
  for (const name of names) {
    const value = report?.[name] ?? report?.[name + ' (Raw)'];
    const max = size === 1 ? 0xff : 0xffff;
    if (Number.isInteger(value) && value >= 0 && value <= max) return value;

    const bytes = value?.type === 'Buffer' ? value.data : value;
    if (bytes?.length === size && (bytes instanceof Uint8Array || Array.isArray(bytes))
      && Array.from(bytes).every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 0xff)) {
      return size === 1 ? bytes[0] : (bytes[0] << 8) | bytes[1];
    }
  }
  return null;
}

function decodeCounts(report) {
  const counts = Object.fromEntries(Object.entries(kinds).map(([key, { fields }]) =>
    [key, integerField(report, fields, 1)]));
  return Object.values(counts).some(count => count !== null) ? counts : undefined;
}

const pad = value => String(value).padStart(2, '0');

function decodeDate(report) {
  const high = integerField(report, ['Year 1', 'Year1', 'year1'], 1);
  const low = integerField(report, ['Year 2', 'Year2', 'year2'], 1);
  const year = integerField(report, ['Year', 'year'], 2) ?? (high === null || low === null ? null : (high << 8) | low);
  const month = integerField(report, ['Month', 'month'], 1);
  const day = integerField(report, ['Day', 'day'], 1);
  if (year === null || year < 1 || year > 9999 || month === null || day === null) return;
  const text = `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}`;
  const date = new Date(text + 'T00:00:00Z');
  if (!Number.isNaN(date.getTime()) && date.toISOString().startsWith(text + 'T')) return text;
}

function decodeTime(report) {
  const properties = report?.Properties1;
  const packed = integerField(report, ['Properties1 (Raw)'], 1);
  const rtcFailure = report?.['RTC Failure'] ?? report?.rtcFailure ?? properties?.['RTC Failure'];
  if (rtcFailure === true || rtcFailure === 1) return;
  const hour = integerField(report, ['Hour UTC', 'Hour Local Time', 'Hour', 'hour'], 1)
    ?? integerField(properties, ['Hour Local Time'], 1)
    ?? (packed !== null && packed <= 0x1f ? packed : null);
  const minute = integerField(report, ['Minute UTC', 'Minute Local Time', 'minuteLocalTime', 'Minute', 'minute'], 1);
  const second = integerField(report, ['Second UTC', 'Second Local Time', 'secondLocalTime', 'Second', 'second'], 1);
  if (hour === null || minute === null || second === null || hour > 23 || minute > 59 || second > 59) return;
  return `${pad(hour)}:${pad(minute)}:${pad(second)}`;
}

function decodeClock(report) {
  const date = decodeDate(report);
  const time = decodeTime(report);
  if (date && time) return `${date} ${time}`;
}

function fingerprint(node) {
  const ids = [node.manufacturerId, node.productTypeId, node.productId].map(id => id?.value ?? id);
  return ids.every(id => Number.isInteger(id) && id >= 0 && id <= 0xffff)
    ? ids.map(id => '0x' + id.toString(16).padStart(4, '0')).join(' / ')
    : null;
}

function canSyncClock(node, clock = node?.CommandClass?.COMMAND_CLASS_TIME_PARAMETERS) {
  return Boolean(node && fingerprint(node) === '0x0129 / 0x0007 / 0x0001'
    && typeof clock?.[CLOCK_GET] === 'function' && typeof clock?.[CLOCK_SET] === 'function');
}

function reportFields(report) {
  if (!report || typeof report !== 'object') return [];
  return Object.keys(report).filter(key => /^[a-z0-9 ()_-]{1,70}$/i.test(key)).slice(0, 30);
}

function clockSample(candidate, keys) {
  const values = {};
  for (const key of keys) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/raw$/, '');
    if (!/^(year[12]?|month|day|(hour|minute|second)(utc|localtime)?|rtcfailure|level|properties1)$/.test(normalized)) continue;
    const value = candidate[key];
    if (typeof value === 'boolean' || Number.isInteger(value) && value >= 0 && value <= 0xffff) values[key] = value;
    const bytes = value?.type === 'Buffer' ? value.data : value;
    if ((Array.isArray(bytes) || bytes instanceof Uint8Array) && bytes.length <= 2
      && Array.from(bytes).every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 0xff)) values[key] = Array.from(bytes);
  }
  return values;
}

async function checkCommand(commandClass, get, report, decode, timeoutMs, details = false) {
  if (typeof commandClass?.[get] !== 'function') return { state: 'not-exposed' };
  const fields = new Set();
  let sample = {};
  try {
    const value = await readReport(commandClass, get, report, {}, candidate => {
      if (details) {
        const keys = reportFields(candidate);
        for (const key of keys) fields.add(key);
        if (keys.length) sample = clockSample(candidate, keys);
      }
      return decode(candidate);
    }, timeoutMs);
    return { state: 'reported', value };
  } catch (error) {
    if (details) return { state: 'unreadable', reason: fields.size ? 'unrecognised-report' : error ? 'request-failed' : 'no-report',
      fields: [...fields], sample, command: get };
    return { state: 'unreadable' };
  }
}

async function readSchedules(node, timeoutMs) {
  const schedule = node.CommandClass?.COMMAND_CLASS_SCHEDULE_ENTRY_LOCK;
  const capabilities = await checkCommand(
    schedule, 'SCHEDULE_ENTRY_TYPE_SUPPORTED_GET', 'SCHEDULE_ENTRY_TYPE_SUPPORTED_REPORT', decodeCounts, timeoutMs,
  );
  const readWrite = Object.fromEntries(Object.entries(kinds).map(([key, { command }]) => [
    key, typeof schedule?.[command + '_GET'] === 'function' && typeof schedule?.[command + '_SET'] === 'function',
  ]));
  const enableCommand = typeof schedule?.SCHEDULE_ENTRY_LOCK_ENABLE_SET === 'function';
  return { fingerprint: fingerprint(node), capabilities, readWrite, enableCommand, clockSyncAvailable: canSyncClock(node) };
}

async function diagnoseSchedules(node, timeoutMs, probe) {
  if (!node) return { error: 'Homey has no paired Z-Wave node for this lock.' };
  const diagnosticTimeout = timeoutMs ?? PROBE_TIMEOUT_MS;
  if (probe === 'schedules') return readSchedules(node, diagnosticTimeout);
  if (probe === 'pilot-schedule') return { pinSlot: PILOT_SLOT, schedule: await readPilotSchedule(node, diagnosticTimeout) };

  const clock = node.CommandClass?.COMMAND_CLASS_TIME_PARAMETERS;
  if (probe === 'clock') return { lockClock: await checkCommand(clock,
    CLOCK_GET, CLOCK_REPORT, decodeClock, diagnosticTimeout, true) };

  const time = node.CommandClass?.COMMAND_CLASS_TIME;
  if (probe === 'time') return { lockClock: await checkCommand(time,
    'TIME_GET', 'TIME_REPORT', decodeTime, diagnosticTimeout, true) };
  if (probe === 'date') {
    const prefix = typeof time?.TIME_DATE_GET === 'function' ? 'TIME_DATE' : 'DATE';
    return { lockClock: await checkCommand(time, `${prefix}_GET`, `${prefix}_REPORT`, decodeDate, diagnosticTimeout, true) };
  }
  if (probe !== undefined) return { error: 'Unknown timed-access check.' };

  const schedules = await readSchedules(node, timeoutMs);
  const lockClock = await checkCommand(clock, CLOCK_GET, CLOCK_REPORT, decodeClock, timeoutMs);
  return { ...schedules, lockClock };
}

function matchesHomeyClock(value, toleranceMs = CLOCK_TOLERANCE_MS) {
  if (!value) return false;
  return Math.abs(Date.parse(value.replace(' ', 'T') + 'Z') - Date.now()) <= toleranceMs;
}

async function verifyClock(node, timeoutMs = PROBE_TIMEOUT_MS) {
  const clock = node?.CommandClass?.COMMAND_CLASS_TIME_PARAMETERS;
  const lockClock = await checkCommand(clock, CLOCK_GET, CLOCK_REPORT, decodeClock, timeoutMs);
  if (matchesHomeyClock(lockClock.value)) return { status: 'synchronised', lockClock };
  return { status: 'unverified', lockClock, error: 'Homey could not verify the clock change. Check the reported clock before trying again.' };
}

async function syncClock(node, timeoutMs = PROBE_TIMEOUT_MS, { toleranceMs, shouldWrite = () => true } = {}) {
  const clock = node?.CommandClass?.COMMAND_CLASS_TIME_PARAMETERS;
  if (!canSyncClock(node, clock)) return { error: 'Clock synchronisation is unavailable for this Yale module.' };

  const previous = await checkCommand(clock, CLOCK_GET, CLOCK_REPORT, decodeClock, timeoutMs);
  if (previous.state !== 'reported') return { status: 'unreadable', error: 'Homey needs a readable lock clock before synchronising.' };
  if (matchesHomeyClock(previous.value, toleranceMs)) return { status: 'current', lockClock: previous };
  if (!shouldWrite()) return { status: 'cancelled' };

  const now = new Date();
  try {
    await clock[CLOCK_SET]({
      Year: now.getUTCFullYear(), Month: now.getUTCMonth() + 1, Day: now.getUTCDate(),
      'Hour UTC': now.getUTCHours(), 'Minute UTC': now.getUTCMinutes(), 'Second UTC': now.getUTCSeconds(),
    });
  } catch {
    // A transport error can follow delivery. Always read back and never retry the write here.
  }
  return verifyClock(node, timeoutMs);
}

module.exports = { canSyncClock, diagnoseSchedules, syncClock, verifyClock };
