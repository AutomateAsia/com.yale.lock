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

function volumeFixture() {
  const { device, node, sent, actions } = fixture();
  const levels = [];
  const settings = { keypad_volume: 'silent' };
  let level = 3;
  const config = new EventEmitter();
  node.CommandClass.COMMAND_CLASS_CONFIGURATION = config;
  device.getSetting = key => settings[key];
  device.setSettings = async patch => Object.assign(settings, patch);
  config.CONFIGURATION_GET = async () => ({ 'Parameter Number': 1, 'Configuration Value': Buffer.from([level]) });
  config.CONFIGURATION_SET = async args => { level = args['Configuration Value'][0]; levels.push(level); };
  return { device, config, levels, settings, sent, listeners: actions, node };
}

test('only YD01CON exposes volume and the action choices match the setting', () => {
  const volumes = manifest.drivers.filter(d => d.settings?.some(s => s.id === 'keypad_volume'));
  assert.deepEqual(volumes.map(d => d.id), ['YD01CON']);
  const volume = volumes[0].settings.find(s => s.id === 'keypad_volume');
  assert.equal(volume.value, 'unknown');
  assert.equal(volume.zwave, undefined);
  assert.deepEqual(volume.values.map(item => item.id), ['unknown', 'silent', 'quiet', 'loud']);
  const device = { name: 'device', type: 'device', filter: 'driver_id=YD01CON' };
  const set = manifest.flow.actions.find(a => a.id === 'set_keypad_volume');
  const check = manifest.flow.actions.find(a => a.id === 'check_keypad_volume');
  assert.equal(set.tokens, undefined);
  assert.deepEqual(set.args, [device, { name: 'volume', type: 'dropdown', values: volume.values.slice(1) }]);
  assert.deepEqual(check.args, [device]);
  assert.deepEqual(check.tokens.map(t => [t.name, t.type]), [['volume', 'string'], ['silent', 'boolean']]);
});

test('other YD01CON fingerprints retain lock controls without any configuration traffic', async () => {
  const { node, config, device, levels } = volumeFixture();
  node.productTypeId = 46881;
  node.productId = 33824;
  config.CONFIGURATION_GET = assert.fail;
  await device.onInit();
  assert.equal(device.locked, true);
  await assert.rejects(device.setKeypadVolume('loud'), /unavailable/);
  assert.deepEqual(levels, []);
  device.onUninit();
});

test('startup only reads volume, Advanced settings only act on deliberate changes', async () => {
  const { device, levels, sent, settings } = volumeFixture();
  await device.onInit();
  assert.equal(settings.keypad_volume, 'loud');
  await device.onSettings({ changedKeys: ['other'], newSettings: { keypad_volume: 'silent' } });
  assert.deepEqual(levels, []);
  const change = keypad_volume => device.onSettings({ changedKeys: ['keypad_volume'], newSettings: { keypad_volume } });
  await assert.rejects(change('unknown'), /Choose/);
  assert.match(await change('quiet'), /confirmed.*quiet/);
  assert.deepEqual(levels, [2]);
  assert.equal(settings.keypad_volume, 'loud'); // Homey itself commits the setting after onSettings.
  assert.deepEqual(sent, []);
  device.onUninit();
});

test('volume actions update Advanced settings and return live Advanced Flow tags', async () => {
  const { device, levels, settings, sent, listeners } = volumeFixture();
  await device.onInit();
  const set = listeners.get('set_keypad_volume');
  const check = listeners.get('check_keypad_volume');
  await assert.rejects(set({ device }), /Choose/);
  assert.deepEqual(await check({ device }), { volume: 'Loud', silent: false });
  assert.equal(await set({ device, volume: 'silent' }), true);
  assert.equal(settings.keypad_volume, 'silent');
  assert.deepEqual(await check({ device }), { volume: 'Silent', silent: true });
  assert.deepEqual(levels, [1]);
  assert.deepEqual(sent, []);
  device.onUninit();
});

test('volume operations share the paired node guard and reject unverified writes', async () => {
  const { device, config, settings, levels } = volumeFixture();
  await device.onInit();
  const read = device.checkKeypadVolume();
  await assert.rejects(device.setKeypadVolume('silent'), /operation is in progress/);
  await read;
  config.CONFIGURATION_SET = async () => {};
  await assert.rejects(device.setKeypadVolume('silent'), /did not confirm/);
  assert.equal(settings.keypad_volume, 'loud');
  assert.deepEqual(levels, []);
  device.onUninit();
  await assert.rejects(device.checkKeypadVolume(), /unavailable/);
});

test('a late settings confirmation updates Homey after the UI deadline without repeating SET', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device, config, levels, settings } = volumeFixture();
  await device.onInit();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const get = config.CONFIGURATION_GET;
  let reads = 0;
  config.CONFIGURATION_GET = async () => {
    reads++;
    return reads === 1 ? get() : undefined;
  };
  const change = device.onSettings({ changedKeys: ['keypad_volume'], newSettings: { keypad_volume: 'silent' } });
  const pending = assert.rejects(change, /Still checking/);
  await flush();
  t.mock.timers.tick(6000);
  await flush();
  t.mock.timers.tick(500);
  await flush();
  t.mock.timers.tick(1500);
  await pending;
  assert.equal(settings.keypad_volume, 'loud');
  await assert.rejects(device.setKeypadVolume('silent'), /operation is in progress/);
  config.emit('report', { name: 'CONFIGURATION_REPORT' }, await get());
  await flush();
  assert.equal(settings.keypad_volume, 'silent');
  assert.equal(config.listenerCount('report'), 0);
  assert.deepEqual(levels, [1]);
  device.onUninit();
});
