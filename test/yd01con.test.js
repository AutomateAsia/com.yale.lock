'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { test } = require('node:test');

const manifest = require('../app.json');
const load = Module._load;
let Device;
let App;
try {
  Module._load = function (id, ...args) {
    if (id === 'homey') return { Device: class {}, App: class {} };
    return load.call(this, id, ...args);
  };
  Device = require('../drivers/YD01CON/device');
  App = require('../app');
} finally {
  Module._load = load;
}

function fixture() {
  const device = new Device();
  const alarm = new EventEmitter();
  const sent = [];
  const door = Object.assign(new EventEmitter(), {
    async DOOR_LOCK_OPERATION_GET() { return { 'Door Lock Mode': 'Door Secured' }; },
    async DOOR_LOCK_OPERATION_SET(request) { sent.push(request); },
  });
  const node = { manufacturerId: 297, productTypeId: 7, productId: 1, CommandClass: {
    COMMAND_CLASS_DOOR_LOCK: door, COMMAND_CLASS_ALARM: alarm, COMMAND_CLASS_NOTIFICATION: alarm,
  } };
  const actions = new Map();
  const filters = new Map();
  const events = [];
  const homey = {
    zwave: { async getNode(target) { assert.equal(target, device); return node; } },
    flow: {
      getActionCard: id => ({ registerRunListener: fn => actions.set(id, fn) }),
      getDeviceTriggerCard: id => ({
        registerRunListener: fn => filters.set(id, fn),
        async trigger(target, tokens, state) { events.push({ id, tokens, state }); },
      }),
    },
  };
  Object.assign(device, {
    homey, driver: { id: 'YD01CON' },
    registerCapabilityListener(key, listener) { assert.equal(key, 'locked'); this.setLocked = listener; },
    async setCapabilityValue(key, value) { assert.equal(key, 'locked'); this.locked = value; },
    async setAvailable() { this.available = true; },
    async unsetWarning() { this.warning = null; },
    async setWarning(value) { this.warning = value; },
    error: assert.fail,
  });
  const app = Object.assign(new App(), { homey, log() {} });
  app.onInit();
  return { device, alarm, node, door, events, actions, filters, sent };
}

test('secure YD01CON keeps ordinary lock control and the original numeric user tag', async () => {
  const driver = manifest.drivers.find(d => d.id === 'YD01CON');
  assert.equal(driver.zwave.requireSecure, true);
  assert.deepEqual(driver.capabilities, ['locked']);
  const { device, alarm, events, door, sent } = fixture();
  await device.onInit();
  assert.equal(device.available, true);
  assert.equal(device.locked, true);
  await device.setLocked(false);
  await device.setLocked(true);
  assert.deepEqual(sent.map(r => r['Door Lock Mode']), ['Door Unsecured', 'Door Secured']);
  for (const [name, prefix] of [['ALARM_REPORT', ''], ['NOTIFICATION_REPORT', 'V1 ']]) {
    events.length = 0;
    alarm.emit('report', { name }, { [prefix + 'Alarm Type']: '19', [prefix + 'Alarm Level']: '7' });
    assert.deepEqual(events, [
      { id: 'user_unlocked', tokens: { userid: 7 }, state: {} },
      { id: 'touchpad_unlocked', tokens: {}, state: {} },
    ]);
    assert.equal(device.locked, false);
  }
  device.onUninit();
  assert.equal(alarm.listenerCount('report'), 0);
  assert.equal(door.listenerCount('report'), 0);
});

test('existing alarms and manual, touchpad, Homey and relock events keep their meanings', async () => {
  const { device, alarm, events, filters } = fixture();
  await device.onInit();
  for (const [type, level, expected, locked, alarmtype] of [
    [21, 1, 'manual_locked', true], [21, 2, 'touchpad_locked', true],
    [22, 1, 'manual_unlocked', false], [24, 1, 'homey_locked', true],
    [25, 1, 'homey_unlocked', false], [27, 1, 'auto_locked', true],
    [161, 2, 'tamper_alarm', true, '2'], [167, 0, 'battery_alarm', true, '1'],
    [168, 0, 'battery_alarm', true, '2'], [169, 0, 'battery_alarm', true, '3'],
  ]) {
    events.length = 0;
    alarm.emit('report', { name: 'ALARM_REPORT' }, { 'Alarm Type': type, 'Alarm Level': level });
    assert.deepEqual(events.map(e => e.id), [expected]);
    assert.equal(device.locked, locked);
    if (alarmtype) {
      assert.equal(filters.get(expected)({ alarmtype }, events[0].state), true);
      assert.equal(filters.get(expected)({ alarmtype: 'other' }, events[0].state), false);
    }
  }
  device.onUninit();
});
