'use strict';

const { PinError, getSlotStatus } = require('./user-code');
const { matchesDailySchedule, readUserSchedule, writeUserSchedule } = require('./daily-schedule');
const { canSyncClock, diagnoseSchedules } = require('./schedule-diagnostic');

const londonTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function minutes(value) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return NaN;
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

function parseRecurringWindow({ days, starts, ends } = {}) {
  const start = minutes(starts);
  const end = minutes(ends);
  if (!Number.isInteger(days) || days < 1 || days > 0x7f || !Number.isFinite(start) || !(end > start)) {
    throw new PinError('Select one or more days and enter a start and end time on the same day.');
  }
  return { days, hour: Math.floor(start / 60), minute: start % 60, duration: end - start };
}

function londonClockMatches(local, now, toleranceSeconds = 15) {
  if (typeof local !== 'string') return false;
  const seconds = time => minutes(time.slice(0, 5)) * 60 + Number(time.slice(6));
  const difference = Math.abs(seconds(local) - seconds(londonTime.format(now)));
  return Math.min(difference, 86400 - difference) <= toleranceSeconds;
}

async function assertCurrentScheduleClock(node, toleranceMs = 15_000) {
  if (!canSyncClock(node)) throw new PinError('Recurring access is unavailable for this Yale module.');
  const { lockClock: utc } = await diagnoseSchedules(node, undefined, 'clock');
  const utcCheckedAt = Date.now();
  const utcTime = utc?.value ? Date.parse(utc.value.replace(' ', 'T') + 'Z') : NaN;
  const { lockClock: local } = await diagnoseSchedules(node, undefined, 'time');
  if (!(Math.abs(utcCheckedAt - utcTime) <= toleranceMs)
    || !londonClockMatches(local?.value, Date.now(), toleranceMs / 1000)) {
    throw new PinError('The lock clock must match Homey and UK local time before programming a schedule.');
  }
}

function isVerifiedSchedule(report) {
  return report.state === 'configured' || report.state === 'empty';
}

async function inspectRecurringSchedule(node, slot, stored, save) {
  const schedule = canSyncClock(node) ? await readUserSchedule(node, slot) : { state: 'not-exposed' };
  let { lastVerified, pending } = stored;
  let changeConfirmed = false;
  if (isVerifiedSchedule(schedule)) {
    lastVerified = { ...schedule, checkedAt: Date.now() };
    if (pending && matchesDailySchedule(schedule, pending.window)) {
      pending = undefined;
      changeConfirmed = true;
    }
    await save({ lastVerified, pending });
  }
  return { schedule, lastVerified, pending, changeConfirmed };
}

async function changeRecurringSchedule(node, slot, window, expected, stored, save, isConnected) {
  await assertCurrentScheduleClock(node);
  const status = await getSlotStatus(node.CommandClass.COMMAND_CLASS_USER_CODE, slot, 4_000);
  if (status !== 'occupied') throw new PinError('A verified occupied PIN slot is required to edit recurring access.');
  const actual = await readUserSchedule(node, slot, undefined, true);
  if (!isVerifiedSchedule(actual) || !matchesDailySchedule(actual, expected)) {
    throw new PinError('The current schedule differs from your last check. Read the slot again before changing it.');
  }
  const pending = { window, requestedAt: Date.now() };
  await save({ ...stored, pending });
  if (!isConnected()) throw new PinError('Homey lost the paired node. Recheck the schedule before trying again.');
  const confirmed = await writeUserSchedule(node, slot, actual.dayField, window);
  if (!confirmed) return { pending, lastVerified: stored.lastVerified };
  const lastVerified = { state: window ? 'configured' : 'empty', ...window, checkedAt: Date.now() };
  await save({ lastVerified });
  return { schedule: lastVerified, lastVerified, changeConfirmed: true };
}

module.exports = { assertCurrentScheduleClock, changeRecurringSchedule, inspectRecurringSchedule, londonClockMatches, parseRecurringWindow };
