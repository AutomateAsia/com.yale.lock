'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { diagnoseSchedules } = require('../lib/schedule-diagnostic');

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
