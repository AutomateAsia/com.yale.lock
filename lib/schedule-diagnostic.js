'use strict';

const { readReport } = require('./zwave-report');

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

function decodeClock(report) {
  const year = integerField(report, ['Year', 'year'], 2);
  const parts = [
    integerField(report, ['Month', 'month'], 1),
    integerField(report, ['Day', 'day'], 1),
    integerField(report, ['Hour', 'hour'], 1),
    integerField(report, ['Minute', 'minute'], 1),
    integerField(report, ['Second', 'second'], 1),
  ];
  if (year === null || year < 1 || year > 9999 || parts.some(value => value === null)) return;

  const [month, day, hour, minute, second] = parts;
  const pad = value => String(value).padStart(2, '0');
  const text = `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}`;
  const date = new Date(text + 'Z');
  // Validate the calendar fields without assigning a timezone to the lock's clock.
  if (Number.isNaN(date.getTime()) || !date.toISOString().startsWith(text + '.')) return;
  return text.replace('T', ' ');
}

function fingerprint(node) {
  const ids = [node.manufacturerId, node.productTypeId, node.productId].map(id => id?.value ?? id);
  return ids.every(id => Number.isInteger(id) && id >= 0 && id <= 0xffff)
    ? ids.map(id => '0x' + id.toString(16).padStart(4, '0')).join(' / ')
    : null;
}

async function checkCommand(commandClass, get, report, decode, timeoutMs) {
  if (typeof commandClass?.[get] !== 'function') return { state: 'not-exposed' };
  try {
    const value = await readReport(commandClass, get, report, {}, decode, timeoutMs);
    return { state: 'reported', value };
  } catch {
    return { state: 'unreadable' };
  }
}

async function diagnoseSchedules(node, timeoutMs) {
  if (!node) return { error: 'Homey has no paired Z-Wave node for this lock.' };

  const schedule = node.CommandClass?.COMMAND_CLASS_SCHEDULE_ENTRY_LOCK;
  const clock = node.CommandClass?.COMMAND_CLASS_TIME_PARAMETERS;
  const capabilities = await checkCommand(
    schedule, 'SCHEDULE_ENTRY_TYPE_SUPPORTED_GET', 'SCHEDULE_ENTRY_TYPE_SUPPORTED_REPORT', decodeCounts, timeoutMs,
  );
  const lockClock = await checkCommand(clock, 'TIME_PARAMETERS_GET', 'TIME_PARAMETERS_REPORT', decodeClock, timeoutMs);

  const readWrite = Object.fromEntries(Object.entries(kinds).map(([key, { command }]) => [
    key, typeof schedule?.[command + '_GET'] === 'function' && typeof schedule?.[command + '_SET'] === 'function',
  ]));
  const enableCommand = typeof schedule?.SCHEDULE_ENTRY_LOCK_ENABLE_SET === 'function';
  return { fingerprint: fingerprint(node), capabilities, lockClock, readWrite, enableCommand };
}

module.exports = { diagnoseSchedules };
