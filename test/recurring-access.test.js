'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { changeRecurringSchedule, inspectRecurringSchedule, londonClockMatches, parseRecurringWindow } = require('../lib/recurring-access');

test('UK wall time distinguishes GMT, BST and a clock that fell back to UTC', () => {
  assert.equal(londonClockMatches('09:00:00', new Date('2026-01-10T09:00:00Z')), true);
  assert.equal(londonClockMatches('10:00:00', new Date('2026-07-10T09:00:00Z')), true);
  assert.equal(londonClockMatches('09:00:00', new Date('2026-07-10T09:00:00Z')), false);
  assert.equal(londonClockMatches('00:00:01', new Date('2026-07-09T22:59:59Z')), true);
  assert.throws(() => parseRecurringWindow({ days: 0, starts: '09:00', ends: '12:00' }), /Select one or more days/);
  assert.throws(() => parseRecurringWindow({ days: 1, starts: '23:00', ends: '01:00' }), /same day/);
});

test('a pending window survives interruption, uses the right slot and reconciles on exact read-back', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-07-10T09:00:00Z'));
  const slot = 3;
  const window = parseRecurringWindow({ days: 0b00101010, starts: '09:15', ends: '12:45' });
  const requestedFields = { 'User Identifier': slot, 'Schedule Slot ID': 1 };
  let entry = { 'Week Day Bitmask': 0 };
  let writes = 0;
  let current = {};
  const save = async record => { current = record; };
  const command = methods => Object.assign(new EventEmitter(), methods);
  const node = { manufacturerId: 297, productTypeId: 7, productId: 1, CommandClass: {
    COMMAND_CLASS_TIME_PARAMETERS: command({
      async TIME_PARAMETERS_GET() {
        return { Year: 2026, Month: 7, Day: 10, 'Hour UTC': 9, 'Minute UTC': 0, 'Second UTC': 0 };
      },
      async TIME_PARAMETERS_SET() { assert.fail('Schedule editing never sets the clock'); },
    }),
    COMMAND_CLASS_TIME: command({
      async TIME_GET() { return { 'Hour Local Time': 10, 'Minute Local Time': 0, 'Second Local Time': 0 }; },
    }),
    COMMAND_CLASS_USER_CODE: command({
      async USER_CODE_GET() { return { 'User Identifier': slot, 'User ID Status': 'Occupied' }; },
    }),
    COMMAND_CLASS_SCHEDULE_ENTRY_LOCK: command({
      async SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET(fields) {
        assert.deepEqual(fields, requestedFields);
        return { ...fields, ...entry };
      },
      async SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_SET(fields) {
        assert.deepEqual(fields, { ...requestedFields, 'Set Action': 1, 'Week Day Bitmask': 42,
          'Start Hour': 9, 'Start Minute': 15, 'Duration Hour': 3, 'Duration Minute': 30 });
        assert.deepEqual(current.pending.window, window);
        writes += 1;
      },
    }),
  } };

  await inspectRecurringSchedule(node, slot, current, save);
  const result = await changeRecurringSchedule(node, slot, window, null, current, save, () => true);
  assert.equal(result.lastVerified.state, 'empty');
  assert.equal(result.pending.window.duration, 210);
  assert.equal(writes, 1);
  entry = { 'Week Day Bitmask': 42, 'Start Hour': 9, 'Start Minute': 15, 'Duration Hour': 3, 'Duration Minute': 31 };
  assert.equal((await inspectRecurringSchedule(node, slot, current, save)).changeConfirmed, false);
  entry['Duration Minute'] = 30;
  const recovered = await inspectRecurringSchedule(node, slot, current, save);
  assert.equal(recovered.changeConfirmed, true);
  assert.equal(recovered.pending, undefined);
  assert.equal(writes, 1);
  await assert.rejects(changeRecurringSchedule(node, slot, window, null, current, save, () => true), /differs from your last check/);
  assert.equal(writes, 1);
});
