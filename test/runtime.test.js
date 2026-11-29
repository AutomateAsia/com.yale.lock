'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const Module = require('node:module');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const manifest = require('../app.json');
const { reports, outcomes } = require('./fixtures/upstream-alarm-events.json');
const { UNVERIFIED_PIN } = require('../lib/user-code');

class FakeHomeyDevice {
  async setCapabilityValue(id, value) {
    assert.equal(id, 'locked');
    this.states.push(value);
  }

  registerCapabilityListener(id, callback) {
    assert.equal(id, 'locked');
    this.setLocked = callback;
  }

  async setAvailable() { this.available = true; }
  async setUnavailable(message) { this.unavailable = message; }
  log(...data) { this.logs.push(data); }
  error(...data) { this.logs.push(data); }
  setStoreValue(...data) { this.writes.push(data); }
  setSettings(...data) { this.writes.push(data); }
}

const routes = new Map();
let App;
let RepairDriver;
const sdk = { Device: FakeHomeyDevice, Driver: class {}, App: class {} };
const load = Module._load;
Module._load = function (name, ...args) {
  return name === 'homey' ? sdk : load.call(this, name, ...args);
};
try {
  for (const { id } of manifest.drivers) routes.set(id, require('../drivers/' + id + '/device'));
  App = require('../app');
  RepairDriver = require('../drivers/YD01CON/driver');
} finally {
  Module._load = load;
}

function simulate(id, { userCode, notification = false, bootReport, unreachable = false } = {}) {
  const device = new (routes.get(id))();
  const alarm = new EventEmitter();
  const door = new EventEmitter();
  const sent = [];
  const cards = [];
  const flow = {
    getDeviceTriggerCard(card) {
      assert.ok(manifest.flow.triggers.some(trigger => trigger.id === card), card);
      return { async trigger(target, tokens, state) {
        assert.equal(target, device);
        cards.push({ id: card, tokens, state });
      } };
    },
  };
  door.DOOR_LOCK_OPERATION_SET = async request => { sent.push(request); };
  door.DOOR_LOCK_OPERATION_GET = async () => bootReport;
  device.driver = { id };
  device.logs = [];
  device.writes = [];
  device.states = [];
  device.homey = {
    flow,
    zwave: { async getNode(target) {
      assert.equal(target, device);
      if (unreachable) throw new Error('Missing paired node');
      return { CommandClass: {
        COMMAND_CLASS_DOOR_LOCK: door,
        [notification ? 'COMMAND_CLASS_NOTIFICATION' : 'COMMAND_CLASS_ALARM']: alarm,
        COMMAND_CLASS_USER_CODE: userCode,
      } };
    } },
  };
  return { device, alarm, door, cards, sent };
}

for (const { drivers, events } of outcomes) {
  for (const driver of drivers) {
    test(driver + ' preserves the upstream alarm-to-Flow and lock state behavior', async () => {
      const { device, alarm, cards } = simulate(driver);
      await device.onInit();
      assert.equal(typeof device.updateHouseholdSlot === 'function', driver === 'YD01CON');
      for (const [index, report] of reports.entries()) {
        cards.length = 0;
        device.states.length = 0;
        alarm.emit('report', { name: 'ALARM_REPORT' }, report);
        assert.deepEqual(cards, events[index].cards, JSON.stringify(report));
        const locked = events[index].locked;
        assert.deepEqual(device.states, locked === null ? [] : [locked], JSON.stringify(report));
      }
      device.onUninit();
      assert.equal(alarm.listenerCount('report'), 0);
    });
  }
}

test('writes locked and unlocked and reads Door Lock state through the normal device SDK', async () => {
  const { device, door, sent } = simulate('YD01CON', { bootReport: { 'Door Lock Mode': 'Door Secured' } });
  await device.onInit();
  assert.equal(device.available, true);
  assert.deepEqual(device.states, [true]);
  await device.setLocked(true);
  await device.setLocked(false);
  assert.deepEqual(sent, [{ 'Door Lock Mode': 'Door Secured' }, { 'Door Lock Mode': 'Door Unsecured' }]);
  door.emit('report', { name: 'OTHER_REPORT' }, { 'Door Lock Mode': 'Door Unsecured' });
  door.emit('report', { name: 'DOOR_LOCK_OPERATION_REPORT' }, { 'Door Lock Mode': 'Door Unsecured' });
  assert.deepEqual(device.states, [true, false]);
  device.onUninit();
  assert.equal(door.listenerCount('report'), 0);
});

test('routes a v1-style notification through Unlocked by user with numeric userid', async () => {
  const { device, alarm, cards } = simulate('YD01CON', { notification: true });
  await device.onInit();
  alarm.emit('report', { name: 'NOTIFICATION_REPORT' }, { 'V1 Alarm Type': '19', 'V1 Alarm Level': '7' });
  assert.deepEqual(cards, [
    { id: 'user_unlocked', tokens: { userid: 7 }, state: {} },
    { id: 'touchpad_unlocked', tokens: {}, state: {} },
  ]);
  assert.deepEqual(device.states, [false]);
});

test('alarm dropdowns select the configured severity', () => {
  const listeners = new Map();
  const app = new App();
  app.log = () => {};
  app.homey = { flow: { getDeviceTriggerCard: id => ({
    registerRunListener: callback => listeners.set(id, callback),
  }) } };
  app.onInit();
  assert.deepEqual([...listeners.keys()], ['tamper_alarm', 'battery_alarm']);
  for (const matches of listeners.values()) {
    assert.equal(matches({ alarmtype: '2' }, { alarmtype: '2' }), true);
    assert.equal(matches({ alarmtype: '1' }, { alarmtype: '2' }), false);
    assert.equal(matches({ alarmtype: '1' }), false);
    assert.equal(matches({}), false);
  }
});

function repairHandlers(device) {
  const handlers = new Map();
  new RepairDriver().onRepair({ setHandler: (id, callback) => handlers.set(id, callback) }, device);
  assert.deepEqual([...handlers.keys()], ['get_household_slot_status', 'update_household_slot', 'check_timed_access']);
  return handlers;
}

function workingUserCode() {
  const command = new EventEmitter();
  const slots = new Map([[1, Buffer.from('003501')]]);
  command.USER_CODE_SET = async fields => {
    const slot = fields['User Identifier'];
    if (fields['User ID Status'] === 'Available') slots.delete(slot);
    else slots.set(slot, Buffer.from(fields.USER_CODE));
  };
  command.USER_CODE_GET = async ({ 'User Identifier': slot }) => ({
    'User Identifier': slot,
    'User ID Status': slots.has(slot) ? 'Occupied' : 'Available',
    USER_CODE: slots.get(slot),
  });
  return command;
}

test('repair sessions serialize reads and writes per lock and never store or send existing PINs to the form', async () => {
  const userCode = workingUserCode();
  const setPin = userCode.USER_CODE_SET;
  const entered = Promise.withResolvers();
  const barrier = Promise.withResolvers();
  userCode.USER_CODE_SET = async fields => {
    entered.resolve();
    await barrier.promise;
    await setPin(fields);
  };
  const { device } = simulate('YD01CON', { userCode });
  const other = simulate('YD01CON', { userCode: workingUserCode() }).device;
  await device.onInit();
  await other.onInit();
  const session1 = repairHandlers(device);
  const session2 = repairHandlers(device);
  assert.deepEqual(await session1.get('get_household_slot_status')({ slot: 1 }), { status: 'occupied' });

  const first = session1.get('update_household_slot')({ action: 'add', slot: 7, pin: '004207' });
  await entered.promise;
  assert.deepEqual(await session2.get('check_timed_access')(), {
    error: 'Another PIN operation is in progress for this lock.',
  });
  assert.deepEqual(await session2.get('get_household_slot_status')({ slot: 7 }), {
    status: 'unknown', error: 'Another PIN operation is in progress for this lock.',
  });
  assert.deepEqual(await session2.get('update_household_slot')({ action: 'add', slot: 8, pin: '005208' }), {
    status: 'unknown', error: 'Another PIN operation is in progress for this lock.',
  });
  assert.deepEqual(await repairHandlers(other).get('update_household_slot')({ action: 'add', slot: 8, pin: '005208' }), {
    status: 'occupied',
  });
  barrier.resolve();
  assert.deepEqual(await first, { status: 'occupied' });
  assert.deepEqual(await session2.get('update_household_slot')({ action: 'replace', slot: 7, pin: '006307' }), {
    status: 'occupied',
  });
  userCode.USER_CODE_SET = async () => { throw new Error('Frame contained 004207'); };
  assert.deepEqual(await session2.get('update_household_slot')({ action: 'replace', slot: 7, pin: '004207' }), {
    status: 'unknown', error: UNVERIFIED_PIN,
  });
  assert.deepEqual(device.writes, []);
  assert.deepEqual(device.logs, []);
});

test('an unreachable paired node stays unavailable and offers a safe repair error', async () => {
  const { device } = simulate('YD01CON', { unreachable: true });
  await device.onInit();
  assert.match(device.unavailable, /could not reach/);
  assert.match((await repairHandlers(device).get('get_household_slot_status')({ slot: 7 })).error, /User Code command class/);
  assert.match((await repairHandlers(device).get('check_timed_access')()).error, /no paired Z-Wave node/);
});

function renderForm(emit, confirm = async () => true) {
  class Element {
    attributes = {};
    children = [];
    listeners = {};
    value = '';
    textContent = '';

    setAttribute(name, value) { this.attributes[name] = value; }
    append(child) { this.children.push(child); }
    addEventListener(event, handler) { this.listeners[event] = handler; }
    fire(event) { return this.listeners[event]?.({ preventDefault() {} }); }
  }

  const html = readFileSync(join(__dirname, '../drivers/YD01CON/repair/household-pin.html'), 'utf8');
  assert.match(html, /type="password"/);
  const ids = [...html.matchAll(/\bid="(yale-[^"]+)"/g)].map(match => match[1]);
  const elements = new Map(ids.map(id => [id, new Element()]));
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { getElementById: id => elements.get(id), createElement: () => new Element() },
    window: new Element(),
    Homey: { emit, confirm },
  });
  return id => elements.get('yale-' + id);
}

test('the repair form lists all slot states and adds, replaces and removes from the selected slot', async () => {
  const { device } = simulate('YD01CON', { userCode: workingUserCode() });
  await device.onInit();
  const handlers = repairHandlers(device);
  const byRequest = [];
  const confirmations = [];
  const element = renderForm(async (name, request) => {
    if (name === 'update_household_slot') {
      byRequest.push([request.action, request.slot, request.pin]);
      assert.equal(element('pin').value, '');
    }
    return handlers.get(name)(request);
  }, async prompt => { confirmations.push(prompt); return true; });

  const buttons = element('slots').children;
  assert.equal(buttons.length, 20);
  assert.equal(buttons[19].attributes['aria-label'], 'Slot 20, Unchecked');
  await element('scan').fire('click');
  assert.equal(element('message').textContent, 'Checked 20 of 20 slots.');
  assert.equal(buttons[0].attributes['aria-label'], 'Slot 1, Occupied');
  assert.equal(buttons[6].attributes['aria-label'], 'Slot 7, Free');
  buttons[6].fire('click');
  assert.equal(element('save').textContent, 'Add PIN');
  assert.equal(element('remove').hidden, true);
  element('pin').value = '004207';
  await element('pin-form').fire('submit');
  assert.equal(buttons[6].attributes['aria-label'], 'Slot 7, Occupied');
  assert.equal(element('save').textContent, 'Replace PIN');
  element('pin').value = '006307';
  await element('pin-form').fire('submit');
  await element('remove').fire('click');
  assert.deepEqual(byRequest, [['add', 7, '004207'], ['replace', 7, '006307'], ['remove', 7, undefined]]);
  assert.deepEqual(confirmations, ['Replace the existing PIN in slot 7?', 'Remove the PIN in slot 7?']);
  assert.equal(buttons[6].attributes['aria-label'], 'Slot 7, Free');
  assert.equal(await device.getHouseholdSlotStatus(1), 'occupied');
  assert.doesNotMatch(element('message').textContent, /004207|006307|003501/);
});

test('the repair form leaves unread slots disabled for edits and obeys a cancelled removal', async () => {
  const element = renderForm(async (name, { slot }) => {
    assert.equal(name, 'get_household_slot_status');
    if (slot === 2) throw new Error('SDK leaked 004207');
    return { status: 'occupied' };
  }, async () => false);
  await element('scan').fire('click');
  const buttons = element('slots').children;
  assert.equal(buttons[1].attributes['aria-label'], 'Slot 2, Unknown');
  assert.equal(buttons[2].attributes['aria-label'], 'Slot 3, Unchecked');
  assert.doesNotMatch(element('message').textContent, /004207/);
  buttons[1].fire('click');
  assert.equal(element('pin-form').hidden, true);
  assert.equal(element('remove').hidden, true);
  buttons[0].fire('click');
  await element('remove').fire('click');
  assert.equal(buttons[0].attributes['aria-label'], 'Slot 1, Occupied');
});

test('timed access button shows the read-only driver result without asking for a PIN', async () => {
  const { device } = simulate('YD01CON');
  await device.onInit();
  const schedule = new EventEmitter();
  schedule.SCHEDULE_ENTRY_TYPE_SUPPORTED_GET = async () => ({ numWeekDaySlots: 0, numYearDaySlots: 1, numDailyRepeatingSlots: 7 });
  device.zwaveNode.CommandClass.COMMAND_CLASS_SCHEDULE_ENTRY_LOCK = schedule;
  const handlers = repairHandlers(device);
  const element = renderForm(async (name, request) => {
    assert.equal(name, 'check_timed_access');
    assert.equal(request, undefined);
    return handlers.get(name)();
  });
  await element('timed-check').fire('click');
  assert.match(element('timed-result').textContent, /Weekday — 0 slots per PIN/);
  assert.match(element('timed-result').textContent, /Daily repeating — 7 slots per PIN/);
  assert.match(element('timed-result').textContent, /Lock clock — Unavailable/);
});
