'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { compareOccupiedPin, getSlotStatus, updateSlot, verifyOccupiedPin, UNVERIFIED_PIN, UNVERIFIED_REMOVAL, UNREADABLE_SLOT } = require('../lib/user-code');

const PIN = '004207';

test('compares a supplied PIN with live read-back without returning digits or writing', async () => {
  const compare = code => compareOccupiedPin(lock(async () => report(1, 'Occupied', code),
    () => assert.fail('Must not write')), 1, PIN, 10);
  assert.deepEqual(await compare(Buffer.from(PIN)), { status: 'occupied', comparison: 'matches' });
  assert.deepEqual(await compare('704207'), { status: 'occupied', comparison: 'different' });
  assert.deepEqual(await compare('******'), { status: 'occupied', comparison: 'unverified' });
});

test('retries a missed PIN comparison read once without writing', async () => {
  let reads = 0;
  const userCode = lock(async fields => {
    assert.deepEqual(fields, { 'User Identifier': 1 });
    reads += 1;
    return reads === 1 ? undefined : report(1, 'Occupied', Buffer.from(PIN));
  }, () => assert.fail('Must not write'));
  assert.deepEqual(await compareOccupiedPin(userCode, 1, PIN, 60), { status: 'occupied', comparison: 'matches' });
  assert.equal(reads, 2);
  assert.equal(userCode.listenerCount('report'), 0);
});

test('stops after a second read error and does not expose the radio error details', async () => {
  let reads = 0;
  const userCode = lock(async () => { reads += 1; throw new Error(PIN); });
  await assert.rejects(compareOccupiedPin(userCode, 1, PIN, 30), error =>
    error.message.includes('PIN check is unverified') && !error.message.includes(PIN));
  assert.equal(reads, 2);
});

function report(slot, status, code) {
  return { 'User Identifier': slot, 'User ID Status': status, USER_CODE: code };
}

function lock(get, set = async () => {}) {
  const userCode = new EventEmitter();
  userCode.USER_CODE_GET = get;
  userCode.USER_CODE_SET = set;
  return userCode;
}

test('classifies free, occupied, unsupported and unknown slots without returning PIN data', async () => {
  const bySlot = [
    [1, 'Available', 'free'],
    [2, 'Available (not set)', 'free'],
    [3, 0, 'free'],
    [4, 'Occupied', 'occupied'],
    [5, 1, 'occupied'],
    [6, 'Reserved by administrator', 'unavailable'],
    [7, 2, 'unavailable'],
    [8, 'Status not available', 'unavailable'],
    [9, 254, 'unavailable'],
    [10, 3, 'unknown'],
    [20, undefined, 'unknown'],
  ];
  for (const [slot, wireStatus, expected] of bySlot) {
    const userCode = lock(async fields => {
      assert.deepEqual(fields, { 'User Identifier': slot });
      return report(slot, wireStatus, PIN);
    }, () => assert.fail('A read must not write'));
    assert.equal(await getSlotStatus(userCode, slot), expected);
    assert.equal(userCode.listenerCount('report'), 0);
  }
});

test('adds and replaces with ASCII PINs, checks slot state first and clears the outgoing buffer', async () => {
  for (const [action, before, slot, pin] of [['add', 0, 1, '0001'], ['replace', 1, 20, '0987654321']]) {
    const trace = [];
    let buffer;
    const userCode = lock(async fields => {
      trace.push('get');
      assert.deepEqual(fields, { 'User Identifier': slot });
      return buffer ? report(slot, 'Occupied', pin) : report(slot, before, '1234');
    }, async fields => {
      trace.push('set');
      assert.deepEqual(fields, report(slot, 'Occupied', Buffer.from(pin, 'ascii')));
      buffer = fields.USER_CODE;
    });
    assert.equal(await updateSlot(userCode, action, slot, pin), 'occupied');
    assert.deepEqual(trace, ['get', 'set', 'get']);
    assert.deepEqual(buffer, Buffer.alloc(pin.length));
    assert.equal(userCode.listenerCount('report'), 0);
  }
});

test('accepts a typed report for the correct slot after ignoring unrelated data', async () => {
  let readCount = 0;
  const userCode = lock(async () => {
    if (++readCount === 1) return report(7, 'Available');
    const matching = report('7', 1, Buffer.from(PIN, 'ascii').toJSON());
    userCode.emit('report', { name: 'USER_CODE_SET' }, matching);
    userCode.emit('report', { name: 'USER_CODE_REPORT' }, report(8, 1, PIN));
    userCode.emit('report', { name: 'USER_CODE_REPORT' }, matching);
  });
  assert.equal(await updateSlot(userCode, 'add', 7, PIN), 'occupied');
  assert.equal(userCode.listenerCount('report'), 0);
});

test('retries verification when a successful write yields no usable first read, without writing again', async () => {
  let writes = 0;
  let reads = 0;
  const observations = {};
  const userCode = lock(async () => {
    reads += 1;
    if (reads === 1) return report(2, 'Available');
    if (reads === 2) return undefined;
    return report(2, 'Occupied', Buffer.from(PIN));
  }, async () => { writes += 1; });
  const options = { observe: fields => Object.assign(observations, fields) };
  assert.equal(await updateSlot(userCode, 'add', 2, PIN, 60, options), 'occupied');
  assert.equal(writes, 1);
  assert.equal(reads, 3);
  assert.equal(observations.retryingRead, true);
  assert.equal(observations.readBack, 'matches');
});

test('removes one occupied slot using the v1 clear encoding and exact free read-back', async () => {
  let cleared = false;
  const writes = [];
  const userCode = lock(async ({ 'User Identifier': slot }) =>
    report(slot, slot === 7 && cleared ? 'Available' : 'Occupied', slot === 7 && cleared ? undefined : PIN),
  async fields => {
    writes.push({ ...fields, USER_CODE: Buffer.from(fields.USER_CODE) });
    cleared = true;
  });
  assert.equal(await updateSlot(userCode, 'remove', 7), 'free');
  assert.deepEqual(writes, [report(7, 'Available (not set)', Buffer.alloc(4))]);
  assert.equal(await getSlotStatus(userCode, 8), 'occupied');
});

test('validates slot and PIN before any radio call and rejects bulk or invalid requests', async () => {
  const fail = () => assert.fail('Invalid input must not use Z-Wave');
  const userCode = lock(fail, fail);
  for (const slot of [0, 21, -1, 1.5, '7', null, NaN]) {
    await assert.rejects(getSlotStatus(userCode, slot), /slot from 1 to 20/);
    await assert.rejects(updateSlot(userCode, 'remove', slot), /slot from 1 to 20/);
  }
  for (const pin of [1234, '000', '01234567890', ' 0000', '0000\n', '000x', '１２３４', null]) {
    await assert.rejects(updateSlot(userCode, 'add', 7, pin), /4–10 digits/);
  }
  await assert.rejects(updateSlot(userCode, 'clear_all', 7), /Choose Add, Replace or Remove/);
  await assert.rejects(getSlotStatus(undefined, 7), /User Code command class/);
});

test('checks current state for every change and refuses unexpected, reserved or unknown slots', async () => {
  for (const [action, status, expected] of [
    ['add', 1, 'occupied'], ['replace', 0, 'free'], ['remove', 0, 'free'],
    ['add', 2, 'unavailable'], ['replace', 254, 'unavailable'], ['remove', 4, 'unknown'],
  ]) {
    const userCode = lock(async () => report(7, status), () => assert.fail('Unsafe write'));
    await assert.rejects(updateSlot(userCode, action, 7, PIN), { status: expected });
  }
});

test('rejects wrong slot, wrong status, padding and incorrect code during read-back', async () => {
  for (const reply of [
    undefined, report(8, 1, PIN), report(7, 0, PIN), report(7, 1, '04207'),
    report(7, 1, PIN + '\u0000'), report(7, 1, { type: 'Buffer', data: [304, 48, 52, 50, 48, 55] }),
  ]) {
    let written = false;
    const userCode = lock(async () => written ? reply : report(7, 0), async () => { written = true; });
    await assert.rejects(updateSlot(userCode, 'add', 7, PIN, 5), { message: UNVERIFIED_PIN, status: 'unknown' });
    assert.equal(userCode.listenerCount('report'), 0);
  }
});

test('an unverified removal never succeeds and does not issue a second write', async () => {
  for (const reply of [undefined, report(7, 1), report(8, 0), report(7, 254)]) {
    let writes = 0;
    const userCode = lock(async () => writes ? reply : report(7, 1), async () => { writes += 1; });
    await assert.rejects(updateSlot(userCode, 'remove', 7, undefined, 5), {
      message: UNVERIFIED_REMOVAL, status: 'unknown',
    });
    assert.equal(writes, 1);
    assert.equal(userCode.listenerCount('report'), 0);
  }
});

test('redacts transport failures and leaves a failed preflight read without a write', async () => {
  const fail = async () => { throw new Error('Radio frame ' + PIN); };
  const unreadable = lock(fail, () => assert.fail('Unsafe write'));
  await assert.rejects(getSlotStatus(unreadable, 7, 10), { message: UNREADABLE_SLOT, status: 'unknown' });
  await assert.rejects(updateSlot(unreadable, 'replace', 7, PIN, 10), { message: UNREADABLE_SLOT, status: 'unknown' });
  assert.equal(unreadable.listenerCount('report'), 0);

  const unwritable = lock(async () => report(7, 0), fail);
  await assert.rejects(updateSlot(unwritable, 'add', 7, PIN, 5), { message: UNVERIFIED_PIN, status: 'unknown' });
  assert.equal(unwritable.listenerCount('report'), 0);
});

test('verifies an applied PIN when the SET reply is lost', async () => {
  let writes = 0;
  const userCode = lock(async () => writes ? report(7, 1, Buffer.from(PIN)) : report(7, 0), async () => {
    writes += 1;
    throw new Error('Lost write reply');
  });
  assert.equal(await updateSlot(userCode, 'add', 7, PIN, 5), 'occupied');
  assert.equal(writes, 1);
});

test('ignores a report from before the requested read and times out on a wrong slot', async () => {
  const userCode = lock(async () => report(8, 0));
  const reading = getSlotStatus(userCode, 7, 5);
  userCode.emit('report', { name: 'USER_CODE_REPORT' }, report(7, 0));
  await assert.rejects(reading, { message: UNREADABLE_SLOT, status: 'unknown' });
  assert.equal(userCode.listenerCount('report'), 0);
});

test('a late GET result cannot change the observation after a verification timeout', async () => {
  const late = Promise.withResolvers();
  const userCode = lock(() => late.promise);
  const observations = [];
  await assert.rejects(verifyOccupiedPin(userCode, 7, PIN, 5, value => observations.push(value)),
    { message: UNREADABLE_SLOT, status: 'unknown' });
  late.resolve(report(7, 1, PIN));
  await new Promise(setImmediate);
  assert.deepEqual(observations, []);
  assert.equal(userCode.listenerCount('report'), 0);
});

test('accepts the exact report after a rejected request while the read window is still open', async () => {
  const userCode = lock(async () => { throw new Error('Radio response was delayed'); });
  const check = verifyOccupiedPin(userCode, 7, PIN, 100);
  await new Promise(setImmediate);
  userCode.emit('report', { name: 'USER_CODE_REPORT' }, report(8, 1, PIN));
  userCode.emit('report', { name: 'USER_CODE_REPORT' }, report(7, 1, PIN));
  assert.equal(await check, 'occupied');
  assert.equal(userCode.listenerCount('report'), 0);
});

test('does not write a PIN when the paired node is replaced during preflight', async () => {
  const userCode = lock(async () => report(7, 0), () => assert.fail('Write after losing the node'));
  await assert.rejects(updateSlot(userCode, 'add', 7, PIN, 100, { shouldWrite: () => false }), /lost the paired node/);
});
