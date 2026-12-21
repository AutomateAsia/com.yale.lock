'use strict';

const { PinError } = require('./user-code');

const MINUTE = 60_000;
const londonDate = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function londonWallMinute(at) {
  const fields = Object.fromEntries(londonDate.formatToParts(at)
    .filter(part => part.type !== 'literal').map(({ type, value }) => [type, Number(value)]));
  const { year, month, day, hour, minute } = fields;
  return new Date(Date.UTC(year, month - 1, day, hour, minute));
}

function createPilotWindow(now) {
  const startAt = (Math.ceil(now / MINUTE) + 3) * MINUTE;
  const endAt = startAt + 3 * MINUTE;
  const programmedEndAt = endAt - MINUTE;
  const cleanupAt = endAt + 2 * MINUTE;
  const localNow = londonWallMinute(now);
  const localCleanup = londonWallMinute(cleanupAt);
  const expectedElapsed = cleanupAt - Math.floor(now / MINUTE) * MINUTE;
  if (localNow.getUTCDate() !== localCleanup.getUTCDate() || localCleanup - localNow !== expectedElapsed) {
    throw new PinError('Start the test after midnight or the UK clock change so the full test stays in one local day.');
  }

  // The physical test measures whether Yale includes the programmed end minute.
  const localStart = londonWallMinute(startAt);
  const programmedSchedule = {
    days: 1 << localStart.getUTCDay(),
    hour: localStart.getUTCHours(),
    minute: localStart.getUTCMinutes(),
    duration: (programmedEndAt - startAt) / MINUTE,
  };
  return { startAt, endAt, programmedEndAt, cleanupAt, programmedSchedule };
}

module.exports = { createPilotWindow };
