'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { diagnoseSchedules, syncClock } = require('../lib/schedule-diagnostic');
const { matchesSchedule, readUserSchedule, writePilotSchedule } = require('../lib/daily-schedule');
const { createPilotWindow } = require('../lib/pilot-window');

test('pilot programs a two-minute native window and tests a three-minute UK window in GMT and BST', () => {
  for (const [date, utcHour] of [['2026-12-01', '09'], ['2026-07-07', '08']]) {
    const window = createPilotWindow(Date.parse(`${date}T${utcHour}:56:45Z`));
    assert.deepEqual(window.programmedSchedule, { days: 4, hour: 10, minute: 0, duration: 2 });
    assert.equal(window.endAt - window.startAt, 180_000);
    assert.equal(window.endAt - window.programmedEndAt, 60_000);
    assert.equal(window.cleanupAt - window.endAt, 120_000);
    const report = { state: 'configured', ...window.programmedSchedule };
    assert.equal(matchesSchedule(report, window), true);
    assert.equal(matchesSchedule({ ...report, duration: 3 }, window), false);
  }
  assert.throws(() => createPilotWindow(Date.parse('2026-07-07T22:55:00Z')), /after midnight/);
  assert.throws(() => createPilotWindow(Date.parse('2026-03-29T00:55:00Z')), /clock change/);
  assert.throws(() => createPilotWindow(Date.parse('2026-10-25T00:55:00Z')), /clock change/);
});

test('reads the schedule for the requested household slot only', async () => {
  const schedule = Object.assign(new EventEmitter(), {
    async SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET(fields) {
      assert.deepEqual(fields, { 'User Identifier': 1, 'Schedule Slot ID': 1 });
      return { ...fields, 'Week Day Bitmask': 0 };
    },
  });
  assert.deepEqual(await readUserSchedule(nodeWith(schedule), 1, 10), { state: 'empty' });
  assert.deepEqual(await readUserSchedule(nodeWith(schedule), 0, 10), { state: 'not-exposed' });
});

test('pilot schedule reads only slot 20 and checks the returned schedule identifiers', async () => {
  const schedule = Object.assign(new EventEmitter(), {
    async SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET(fields) {
      assert.deepEqual(fields, { 'User Identifier': 20, 'Schedule Slot ID': 1 });
      this.emit('report', { name: 'SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_REPORT' },
        { 'User Identifier': 1, 'Schedule Slot ID': 1, 'Week Day Bitmask': 0 });
      return { 'User Identifier (Raw)': Buffer.from([20]), 'Schedule Slot ID': 1, 'Week Day Bitmask': 0 };
    },
    SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_SET: () => assert.fail('A pilot check must not write'),
  });
  assert.deepEqual(await diagnoseSchedules(nodeWith(schedule), 10, 'pilot-schedule'),
    { pinSlot: 20, schedule: { state: 'empty' } });
  schedule.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET = async () => ({ 'User Identifier': 1, 'Schedule Slot ID': 1,
    'Week Day Bitmask': 0, 'Private Data': 1421 });
  const unknown = await diagnoseSchedules(nodeWith(schedule), 5, 'pilot-schedule');
  assert.equal(unknown.schedule.reason, 'unexpected-report');
  assert.doesNotMatch(JSON.stringify(unknown), /1421/);
});

test('the original pilot journal remains readable and preserves an exact schedule match for recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const startAt = Date.parse('2026-11-29T22:30:00Z');
  let saved;
  let writes = 0;
  let reads = 0;
  const trace = {};
  const schedule = Object.assign(new EventEmitter(), {
    async SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_SET(fields) {
      assert.deepEqual(fields, { 'User Identifier': 20, 'Schedule Slot ID': 1, 'Set Action': 1,
        'Week Day Bitmask': 1, 'Start Hour': 22, 'Start Minute': 30, 'Duration Hour': 0, 'Duration Minute': 3 });
      writes += 1;
      saved = fields;
    },
    async SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET(fields) {
      assert.deepEqual(fields, { 'User Identifier': 20, 'Schedule Slot ID': 1 });
      reads += 1;
      return reads < 3 ? { ...fields, 'Week Day Bitmask': 0 } : saved;
    },
  });
  const writing = writePilotSchedule(nodeWith(schedule), 'Week Day Bitmask', { startAt, endAt: startAt + 180000 },
    fields => Object.assign(trace, fields));
  await new Promise(setImmediate);
  assert.equal(trace.scheduleRead, 'empty');
  t.mock.timers.tick(2000);
  assert.equal(await writing, true);
  assert.equal(trace.scheduleSend, 'submitted');
  assert.equal(trace.scheduleRead, 'matches');
  assert.equal(writes, 1);
});

const COUNT_GET = 'SCHEDULE_ENTRY_TYPE_SUPPORTED_GET';
const COUNT_REPORT = 'SCHEDULE_ENTRY_TYPE_SUPPORTED_REPORT';
const CLOCK_GET = 'TIME_PARAMETERS_GET';
const CLOCK_REPORT = 'TIME_PARAMETERS_REPORT';

function nodeWith(schedule, time) {
  return {
    manufacturerId: { value: 297 },
    productTypeId: { value: 7 },
    productId: { value: 1 },
    CommandClass: {
      COMMAND_CLASS_SCHEDULE_ENTRY_LOCK: schedule,
      COMMAND_CLASS_TIME_PARAMETERS: time,
    },
  };
}

test('only probes supported slot counts and clock and reports Homey command availability', async () => {
  const calls = [];
  const schedule = Object.assign(new EventEmitter(), {
    async [COUNT_GET]() {
      calls.push(COUNT_GET);
      return { 'Number of Slots Week Day': 0, 'Number of Slots Year Day': 1, 'Number of Slots Daily Repeating (Raw)': Buffer.from([7]).toJSON(), ignored: 'private' };
    },
    SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET: () => assert.fail('Unexpected schedule read'),
    SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_SET: () => assert.fail('No schedule writes are allowed'),
    SCHEDULE_ENTRY_LOCK_ENABLE_SET: () => assert.fail('No schedule writes are allowed'),
  });
  const clock = Object.assign(new EventEmitter(), {
    async [CLOCK_GET]() {
      calls.push(CLOCK_GET);
      return { 'Year (Raw)': Buffer.from([0x07, 0xea]), Month: 11, Day: 29, Hour: 18, Minute: 30, Second: 4 };
    },
    TIME_PARAMETERS_SET: () => assert.fail('No clock writes are allowed'),
  });
  assert.deepEqual(await diagnoseSchedules(nodeWith(schedule, clock), 10), {
    fingerprint: '0x0129 / 0x0007 / 0x0001',
    capabilities: { state: 'reported', value: { weekday: 0, yearDay: 1, dailyRepeating: 7 } },
    lockClock: { state: 'reported', value: '2026-11-29 18:30:04' },
    readWrite: { weekday: false, yearDay: false, dailyRepeating: true },
    enableCommand: true,
    clockSyncAvailable: true,
  });
  assert.deepEqual(calls, [COUNT_GET, CLOCK_GET]);
  assert.equal(schedule.listenerCount('report'), 0);
  assert.equal(clock.listenerCount('report'), 0);
});

test('uses the matching report event for the query and distinguishes zero from unreported counts', async () => {
  const schedule = Object.assign(new EventEmitter(), {
    async [COUNT_GET]() {
      this.emit('report', { name: CLOCK_REPORT }, { numWeekDaySlots: 6, numYearDaySlots: 2 });
      this.emit('report', { name: COUNT_REPORT }, { numWeekDaySlots: 0, numYearDaySlots: 0 });
    },
  });
  const result = await diagnoseSchedules(nodeWith(schedule), 10);
  assert.deepEqual(result.capabilities, { state: 'reported', value: { weekday: 0, yearDay: 0, dailyRepeating: null } });
  assert.deepEqual(result.lockClock, { state: 'not-exposed' });
});

test('returns useful states for unpaired devices, absent SDK commands and an unreadable report', async () => {
  assert.match((await diagnoseSchedules(null)).error, /no paired Z-Wave node/);
  assert.deepEqual((await diagnoseSchedules(nodeWith())).capabilities, { state: 'not-exposed' });
  const schedule = Object.assign(new EventEmitter(), {
    async [COUNT_GET]() {
      return { 'Number of Slots Week Day (Raw)': [256], 'Number of Slots Year Day': -1, numDailyRepeatingSlots: '7' };
    },
  });
  const clock = Object.assign(new EventEmitter(), {
    async [CLOCK_GET]() {
      return { Year: 2026, Month: 2, Day: 29, Hour: 18, Minute: 30, Second: 4 };
    },
  });
  const result = await diagnoseSchedules(nodeWith(schedule, clock), 5);
  assert.deepEqual(result.capabilities, { state: 'unreadable' });
  assert.deepEqual(result.lockClock, { state: 'unreadable' });
  assert.equal(schedule.listenerCount('report'), 0);
  assert.equal(clock.listenerCount('report'), 0);
});

test('returns an unreadable state without disclosing transport error contents', async () => {
  const schedule = Object.assign(new EventEmitter(), {
    async [COUNT_GET]() { throw new Error('secret payload'); },
  });
  const result = await diagnoseSchedules(nodeWith(schedule), 10);
  assert.deepEqual(result.capabilities, { state: 'unreadable' });
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test('separate probes accept a split year and distinguish a silent clock from an invalid report', async () => {
  const calls = [];
  const clock = Object.assign(new EventEmitter(), {
    async [CLOCK_GET]() {
      calls.push(CLOCK_GET);
      return { 'Year 1': 7, 'Year 2 (Raw)': [234], Month: 11, Day: 29, Hour: 20, Minute: 1, Second: 4 };
    },
  });
  const node = nodeWith(undefined, clock);
  assert.deepEqual(await diagnoseSchedules(node, 10, 'clock'), { lockClock: { state: 'reported', value: '2026-11-29 20:01:04' } });
  assert.deepEqual(calls, [CLOCK_GET]);
  clock[CLOCK_GET] = async () => ({ 'Year 1': 0, 'Year 2': 0, Month: 0, secret: 'not copied' });
  const bad = await diagnoseSchedules(node, 5, 'clock');
  assert.equal(bad.lockClock.reason, 'unrecognised-report');
  assert.deepEqual(bad.lockClock.sample, { 'Year 1': 0, 'Year 2': 0, Month: 0 });
  assert.doesNotMatch(JSON.stringify(bad), /not copied/);
  clock[CLOCK_GET] = async () => undefined;
  assert.equal((await diagnoseSchedules(node, 5, 'clock')).lockClock.reason, 'no-report');
  clock[CLOCK_GET] = async () => { throw new Error('redacted'); };
  assert.equal((await diagnoseSchedules(node, 5, 'clock')).lockClock.reason, 'request-failed');
  assert.equal(clock.listenerCount('report'), 0);
});

test('Time and Date use their own requests and matching report shapes', async () => {
  const calls = [];
  const split = Object.assign(new EventEmitter(), {
    async TIME_GET() { calls.push('time'); return { 'Hour Local Time': 20, 'Minute Local Time': 15, 'Second Local Time': 2 }; },
    async DATE_GET() { calls.push('date'); return { 'Year 1': 7, 'Year 2': 234, Month: 11, Day: 29 }; },
  });
  const node = nodeWith();
  node.CommandClass.COMMAND_CLASS_TIME = split;
  assert.deepEqual(await diagnoseSchedules(node, 10, 'time'), { lockClock: { state: 'reported', value: '20:15:02' } });
  assert.deepEqual(await diagnoseSchedules(node, 10, 'date'), { lockClock: { state: 'reported', value: '2026-11-29' } });
  assert.deepEqual(calls, ['time', 'date']);
});

test('decodes Homey’s Time Parameters UTC fields and its packed local time hour', async () => {
  const clock = Object.assign(new EventEmitter(), {
    async [CLOCK_GET]() {
      return { Year: 2000, Month: 1, Day: 4, 'Hour UTC': 10, 'Minute UTC (Raw)': [25], 'Second UTC': 15 };
    },
  });
  const split = Object.assign(new EventEmitter(), {
    async TIME_GET() { return { 'Properties1 (Raw)': [10], 'Minute Local Time': 25, 'Second Local Time': 15 }; },
  });
  const node = nodeWith(undefined, clock);
  node.CommandClass.COMMAND_CLASS_TIME = split;
  assert.deepEqual(await diagnoseSchedules(node, 10, 'clock'), { lockClock: { state: 'reported', value: '2000-01-04 10:25:15' } });
  assert.deepEqual(await diagnoseSchedules(node, 10, 'time'), { lockClock: { state: 'reported', value: '10:25:15' } });

  split.TIME_GET = async () => ({ Properties1: { 'Hour Local Time': 10, 'RTC Failure': 1 }, 'Minute Local Time': 25, 'Second Local Time': 15 });
  assert.equal((await diagnoseSchedules(node, 5, 'time')).lockClock.reason, 'unrecognised-report');
});

test('synchronises only the supported Yale fingerprint and verifies the exact UTC calendar fields', async () => {
  const calls = [];
  let report = { Year: 2000, Month: 1, Day: 4, 'Hour UTC': 10, 'Minute UTC': 25, 'Second UTC': 15 };
  const clock = Object.assign(new EventEmitter(), {
    async [CLOCK_GET]() { calls.push('read'); return report; },
    async TIME_PARAMETERS_SET(time) { calls.push('write'); report = time; },
  });
  const node = nodeWith(undefined, clock);
  assert.match((await syncClock({ ...node, productId: 0 }, 10)).error, /unavailable/);
  assert.deepEqual(calls, []);
  const result = await syncClock(node, 10);
  assert.equal(result.status, 'synchronised');
  assert.deepEqual(calls, ['read', 'write', 'read']);
  assert.deepEqual(Object.keys(report), ['Year', 'Month', 'Day', 'Hour UTC', 'Minute UTC', 'Second UTC']);
  assert.ok(Math.abs(Date.parse(result.lockClock.value.replace(' ', 'T') + 'Z') - Date.now()) < 3_000);
  assert.equal((await syncClock(node, 10)).status, 'current');
  assert.deepEqual(calls, ['read', 'write', 'read', 'read']);
});

test('requires a valid clock before writing and never retries an unverified write', async () => {
  let writes = 0;
  const clock = Object.assign(new EventEmitter(), {
    async [CLOCK_GET]() { return undefined; },
    async TIME_PARAMETERS_SET() { writes += 1; throw new Error('private transport detail'); },
  });
  const node = nodeWith(undefined, clock);
  assert.match((await syncClock(node, 5)).error, /needs a readable lock clock/);
  assert.equal(writes, 0);
  clock[CLOCK_GET] = async () => ({ Year: 2000, Month: 1, Day: 4, Hour: 10, Minute: 25, Second: 15 });
  const result = await syncClock(node, 10);
  assert.equal(result.status, 'unverified');
  assert.equal(result.lockClock.value, '2000-01-04 10:25:15');
  assert.doesNotMatch(JSON.stringify(result), /private transport detail/);
  assert.equal(writes, 1);
});
