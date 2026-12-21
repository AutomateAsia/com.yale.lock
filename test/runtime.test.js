'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const Module = require('node:module');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const manifest = require('../app.json');
const pinApi = require('../api');
const batteryWidget = require('../widgets/lock-battery/api');
const { reports, outcomes } = require('./fixtures/upstream-alarm-events.json');
const { UNVERIFIED_PIN } = require('../lib/user-code');

class FakeHomeyDevice {
  store = new Map();
  capabilities = new Map([['locked', null]]);
  addedCapabilities = [];

  async setCapabilityValue(id, value) {
    assert.ok(this.hasCapability(id), id);
    this.capabilities.set(id, value);
    if (id === 'locked') this.states.push(value);
  }
  hasCapability(id) { return this.capabilities.has(id); }
  getCapabilityValue(id) { return this.capabilities.get(id); }
  async addCapability(id) { this.addedCapabilities.push(id); this.capabilities.set(id, null); }

  registerCapabilityListener(id, callback) {
    assert.equal(id, 'locked');
    this.setLocked = callback;
  }

  async setAvailable() { this.available = true; }
  async setUnavailable(message) { this.unavailable = message; }
  async setWarning(message) { this.warning = message; }
  async unsetWarning() { this.warning = undefined; }
  getName() { return 'Yale Keyless'; }
  getData() { return this.data; }
  log(...data) { this.logs.push(data); }
  error(...data) { this.logs.push(data); }
  getStoreValue(key) { return this.store.get(key); }
  async setStoreValue(key, value) { this.writes.push([key, value]); this.store.set(key, value); }
  async unsetStoreValue(key) { this.writes.push([key]); this.store.delete(key); }
  setSettings(...data) { this.writes.push(data); }
}

const routes = new Map();
let App;
const sdk = { Device: FakeHomeyDevice, App: class {} };
const load = Module._load;
Module._load = function (name, ...args) {
  return name === 'homey' ? sdk : load.call(this, name, ...args);
};
try {
  for (const { id } of manifest.drivers) routes.set(id, require('../drivers/' + id + '/device'));
  App = require('../app');
} finally {
  Module._load = load;
}

function simulate(id, { userCode, battery, notification = false, bootReport, unreachable = false } = {}) {
  const device = new (routes.get(id))();
  const alarm = new EventEmitter();
  const door = new EventEmitter();
  const sent = [];
  const cards = [];
  const notifications = [];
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
    notifications: { async createNotification(event) { notifications.push(event); } },
    zwave: { async getNode(target) {
      assert.equal(target, device);
      if (unreachable) throw new Error('Missing paired node');
      return { CommandClass: {
        COMMAND_CLASS_DOOR_LOCK: door,
        [notification ? 'COMMAND_CLASS_NOTIFICATION' : 'COMMAND_CLASS_ALARM']: alarm,
        COMMAND_CLASS_USER_CODE: userCode,
        COMMAND_CLASS_BATTERY: battery,
      } };
    } },
  };
  return { device, alarm, door, cards, sent, notifications };
}

for (const { drivers, events } of outcomes) {
  for (const driver of drivers) {
    test(driver + ' retains legacy alarm Flows and reports the expected lock state', async () => {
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

test('uncertain Door Lock reports keep the last confirmed state and warn until a recognised report', async () => {
  const { device, door } = simulate('YD01CON', { bootReport: { 'Door Lock Mode': 'Door Unknown' } });
  await device.onInit();
  await new Promise(setImmediate);
  assert.deepEqual(device.states, []);
  assert.match(device.warning, /could not verify the lock status/);

  const report = mode => door.emit('report', { name: 'DOOR_LOCK_OPERATION_REPORT' }, { 'Door Lock Mode': mode });
  report(0xff);
  await new Promise(setImmediate);
  assert.equal(device.warning, undefined);
  report(0xfe);
  report('Door Unsecured for inside Door Handles');
  report(null);
  await new Promise(setImmediate);
  assert.deepEqual(device.states, [true]);
  assert.match(device.warning, /could not verify the lock status/);
  report('Door Unsecured with Timeout');
  await new Promise(setImmediate);
  assert.deepEqual(device.states, [true, false]);
  assert.equal(device.warning, undefined);
});

test('a fresh Door Lock event takes precedence over a delayed startup reply', async () => {
  const { device, door } = simulate('YD01CON');
  door.DOOR_LOCK_OPERATION_GET = async () => {
    door.emit('report', { name: 'DOOR_LOCK_OPERATION_REPORT' }, { 'Door Lock Mode': 'Door Secured' });
    return { 'Door Lock Mode': 'Door Unsecured' };
  };
  await device.onInit();
  assert.deepEqual(device.states, [true]);
  assert.equal(device.warning, undefined);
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

test('YRD256 accepts standard manual reports and uses the legacy event once when both are present', async () => {
  const { device, alarm, cards } = simulate('YRD256', { notification: true });
  await device.onInit();
  const notify = report => alarm.emit('report', { name: 'NOTIFICATION_REPORT' }, report);
  notify({ 'Notification Type (Raw)': Buffer.from([6]), Event: 2 });
  notify({ 'Notification Type': 'Access Control', 'Event (Raw)': [1], 'V1 Alarm Type': 21, 'V1 Alarm Level': 1 });
  notify({ 'Notification Type': 'Access Control', Event: 2, 'V1 Alarm Type': 0, 'V1 Alarm Level': 0 });
  notify({ 'Notification Type': 'Home Security', Event: 1 });
  assert.deepEqual(cards.map(card => card.id), ['manual_unlocked', 'manual_locked', 'manual_unlocked']);
  assert.deepEqual(device.states, [false, true, false]);
});

test('alarm dropdowns select the configured severity', () => {
  const listeners = new Map();
  const app = new App();
  app.log = () => {};
  app.homey = {
    flow: {
      getDeviceTriggerCard: id => ({ registerRunListener: callback => listeners.set(id, callback) }),
      getActionCard: () => ({ registerRunListener() {} }),
    },
    dashboards: { getWidget: () => ({ registerSettingAutocompleteListener() {} }) },
  };
  app.onInit();
  assert.deepEqual([...listeners.keys()], ['tamper_alarm', 'battery_alarm']);
  for (const matches of listeners.values()) {
    assert.equal(matches({ alarmtype: '2' }, { alarmtype: '2' }), true);
    assert.equal(matches({ alarmtype: '1' }, { alarmtype: '2' }), false);
    assert.equal(matches({ alarmtype: '1' }), false);
    assert.equal(matches({}), false);
  }
});

function appSettings(devices) {
  const settings = new Map();
  const homey = {
    settings: { get: key => settings.get(key), getKeys: () => [...settings.keys()], unset: key => settings.delete(key) },
    drivers: { getDriver(id) {
      assert.equal(id, 'YD01CON');
      return { ready: async () => {}, getDevices: () => devices };
    } },
  };
  const call = async (path, body) => path === '/household-pins/session'
    ? pinApi.startPinSession({ homey, body })
    : pinApi.manageHouseholdPins({ homey, body });
  return { call, settings };
}

async function pinManager(...devices) {
  const { call, settings } = appSettings(devices);
  const read = await call('/household-pins/session', { scope: 'read' });
  settings.set(read.settingKey, read.grant);
  const { locks } = await call('/household-pins', { operation: 'list', proof: read.proof });
  return async (operation, data, index = 0) => {
    let proof = read.proof;
    if (operation === 'update' || operation === 'rename' || operation === 'verify-pin-name') {
      const write = await call('/household-pins/session', { scope: 'write' });
      settings.set(write.settingKey, write.grant);
      proof = write.proof;
    }
    return call('/household-pins', { operation, proof, lock: locks[index].id, ...data });
  };
}

function workingUserCode() {
  const command = new EventEmitter();
  const slots = new Map([[1, Buffer.from('003501')]]);
  command.USER_CODE_SET = async fields => {
    const slot = fields['User Identifier'];
    if (['Available', 'Available (not set)'].includes(fields['User ID Status'])) slots.delete(slot);
    else slots.set(slot, Buffer.from(fields.USER_CODE));
  };
  command.USER_CODE_GET = async ({ 'User Identifier': slot }) => ({
    'User Identifier': slot,
    'User ID Status': slots.has(slot) ? 'Occupied' : 'Available',
    USER_CODE: slots.get(slot),
  });
  return command;
}

test('app settings serialize reads and writes per lock and never store or send existing PINs to the form', async () => {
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
  const manage = await pinManager(device, other);
  assert.deepEqual(await manage('status', { slot: 1 }), { status: 'occupied' });

  const first = manage('update', { action: 'add', slot: 7, pin: '004207' });
  await entered.promise;
  assert.deepEqual(await manage('timed'), {
    error: 'Another PIN operation is in progress for this lock.',
  });
  assert.deepEqual(await manage('status', { slot: 7 }), {
    status: 'unknown', error: 'Another PIN operation is in progress for this lock.',
  });
  assert.deepEqual(await manage('update', { action: 'add', slot: 8, pin: '005208' }), {
    status: 'unknown', error: 'Another PIN operation is in progress for this lock.',
  });
  assert.deepEqual(await manage('update', { action: 'add', slot: 8, pin: '005208' }, 1), {
    status: 'occupied',
  });
  barrier.resolve();
  assert.deepEqual(await first, { status: 'occupied' });
  assert.deepEqual(await manage('update', { action: 'replace', slot: 7, pin: '006307' }), {
    status: 'occupied',
  });
  const getCode = userCode.USER_CODE_GET;
  let radioFailed = false;
  userCode.USER_CODE_SET = async () => { radioFailed = true; throw new Error('Frame contained 004207'); };
  userCode.USER_CODE_GET = async fields => {
    if (radioFailed) throw new Error('No verification reply');
    return getCode(fields);
  };
  assert.deepEqual(await manage('update', { action: 'replace', slot: 7, pin: '004207' }), {
    status: 'unknown', error: UNVERIFIED_PIN, code: 'pin-verification-required',
  });
  assert.deepEqual(device.writes, []);
  assert.deepEqual(device.logs, []);
});

test('an unreachable paired node stays unavailable and offers a safe PIN manager error', async () => {
  const { device } = simulate('YD01CON', { unreachable: true });
  await device.onInit();
  assert.match(device.unavailable, /could not reach/);
  const manage = await pinManager(device);
  assert.match((await manage('status', { slot: 7 })).error, /User Code command class/);
  assert.match((await manage('timed')).error, /no paired Z-Wave node/);
});

test('PIN API requires a fresh app-settings grant to write and consumes it before dispatch', async () => {
  const { device } = simulate('YD01CON', { userCode: workingUserCode() });
  await device.onInit();
  const { call, settings } = appSettings([device]);
  const read = await call('/household-pins/session', { scope: 'read' });
  assert.equal((await call('/household-pins', { operation: 'list', proof: read.proof })).code, 'pin-session-expired');
  settings.set(read.settingKey, read.grant);
  const { locks } = await call('/household-pins', { operation: 'list', proof: read.proof });
  const change = { operation: 'update', lock: locks[0].id, action: 'add', slot: 9, pin: '007936' };
  assert.equal((await call('/household-pins', { ...change, proof: read.proof })).code, 'pin-session-expired');
  assert.equal((await call('/household-pins', { ...change, operation: 'rename', name: 'Alex', proof: read.proof })).code,
    'pin-session-expired');
  assert.equal((await call('/household-pins', { ...change, operation: 'verify-pin-name', name: 'Alex', proof: read.proof })).code,
    'pin-session-expired');
  assert.equal((await call('/household-pins', { ...change, operation: 'recheck-pin-update', proof: read.proof })).code,
    'pin-session-expired');
  assert.equal((await call('/household-pins', { ...change, operation: 'compare-pin', proof: read.proof })).code,
    'pin-session-expired');
  assert.equal((await call('/household-pins', { operation: 'sync-clock', lock: change.lock, proof: read.proof })).code,
    'pin-session-expired');
  assert.equal((await call('/household-pins', { operation: 'set-clock-maintenance', lock: change.lock, enabled: true, proof: read.proof })).code,
    'pin-session-expired');
  for (const operation of ['pilot-start', 'pilot-end']) {
    assert.equal((await call('/household-pins', { operation, lock: change.lock, pin: '007936', proof: read.proof })).code,
      'pin-session-expired');
  }
  const write = await call('/household-pins/session', { scope: 'write' });
  const request = { ...change, proof: write.proof };
  assert.equal((await call('/household-pins', request)).code, 'pin-session-expired');
  settings.set(write.settingKey, write.grant);
  assert.deepEqual(await call('/household-pins', request), { status: 'occupied' });
  assert.equal(settings.has(write.settingKey), false);
  assert.equal((await call('/household-pins', request)).code, 'pin-session-expired');
  settings.set(write.settingKey, write.grant);
  assert.equal((await call('/household-pins', request)).code, 'pin-session-expired');
  assert.doesNotMatch(JSON.stringify([...settings.values()]), /007936/);
});

test('concurrent settings sessions retain separate read approvals and stale approvals expire', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { device } = simulate('YD01CON', { userCode: workingUserCode() });
  await device.onInit();
  const { call, settings } = appSettings([device]);
  const first = await call('/household-pins/session', { scope: 'read' });
  const second = await call('/household-pins/session', { scope: 'read' });
  const abandoned = await call('/household-pins/session', { scope: 'read' });
  for (const issued of [first, second, abandoned]) settings.set(issued.settingKey, issued.grant);
  assert.notEqual(first.settingKey, second.settingKey);
  const list = proof => call('/household-pins', { operation: 'list', proof });
  assert.equal((await list(first.proof)).locks.length, 1);
  assert.equal((await list(second.proof)).locks.length, 1);
  assert.equal((await list(first.proof)).locks.length, 1);
  assert.deepEqual([...settings.keys()], [abandoned.settingKey]);

  now += 300001;
  assert.equal((await list(first.proof)).code, 'pin-session-expired');
  assert.equal((await list(abandoned.proof)).code, 'pin-session-expired');
  await call('/household-pins/session', { scope: 'read' });
  assert.equal(settings.has(abandoned.settingKey), false);
});

test('a named YD01CON keypad slot adds name and numeric ID while keeping the original event', async () => {
  const { device, alarm, cards } = simulate('YD01CON', { userCode: workingUserCode() });
  await device.onInit();
  await device.renameHouseholdSlot(1, 'Family');
  alarm.emit('report', { name: 'ALARM_REPORT' }, { 'Alarm Type': 19, 'Alarm Level': 1 });
  assert.deepEqual(cards, [
    { id: 'user_unlocked', tokens: { userid: 1 }, state: {} },
    { id: 'named_slot_unlocked', tokens: { username: 'Family', userid: 1 }, state: undefined },
    { id: 'touchpad_unlocked', tokens: {}, state: {} },
  ]);
});

test('the last PIN attempt distinguishes a send error from a mismatching read without exposing digits', async () => {
  const userCode = workingUserCode();
  userCode.USER_CODE_SET = async () => { throw new Error('Command timed out with sample digits 006307'); };
  const { device } = simulate('YD01CON', { userCode });
  await device.onInit();
  const manage = await pinManager(device);
  // The first radio read after a SET is allowed to wait for a matching report.
  const read = userCode.USER_CODE_GET;
  let reads = 0;
  userCode.USER_CODE_GET = async fields => {
    if (++reads > 1) {
      userCode.emit('report', { name: 'USER_CODE_REPORT' }, await read(fields));
      throw new Error('No further report');
    }
    return read(fields);
  };
  assert.match((await manage('update', { action: 'replace', slot: 1, pin: '006307' })).error, /could not verify/);
  const { write } = await manage('pin-diagnostic');
  assert.equal(write.slot, 1);
  assert.equal(write.send, 'timeout');
  assert.equal(write.readBack, 'occupied-without-match');
  assert.equal(write.result, 'unverified');
  assert.doesNotMatch(JSON.stringify(write), /006307|003501/);
});

test('names are stored per device, survive app sessions, and can change without a PIN write', async () => {
  const userCode = workingUserCode();
  const setPin = userCode.USER_CODE_SET;
  let pinWrites = 0;
  userCode.USER_CODE_SET = async fields => { pinWrites += 1; await setPin(fields); };
  const { device } = simulate('YD01CON', { userCode });
  const other = simulate('YD01CON', { userCode: workingUserCode() }).device;
  await Promise.all([device.onInit(), other.onInit()]);
  const firstSession = await pinManager(device, other);
  const result = await firstSession('rename', { slot: 1, name: '  Zoë  ' });
  assert.deepEqual(result, { status: 'occupied', name: 'Zoë' });
  assert.equal(pinWrites, 0);
  assert.deepEqual(await firstSession('status', { slot: 1 }, 1), { status: 'occupied' });
  assert.match((await firstSession('rename', { slot: 2, name: 'Guest' })).error, /occupied slot/);

  const reopened = await pinManager(device);
  assert.deepEqual(await reopened('status', { slot: 1 }), result);
  assert.deepEqual(await reopened('update', { action: 'replace', slot: 1, pin: '004207' }), result);
  assert.deepEqual(await reopened('update', { action: 'remove', slot: 1 }), { status: 'free' });
  assert.equal(device.store.size, 0);
  assert.equal(pinWrites, 2);
  assert.doesNotMatch(JSON.stringify(device.writes), /004207|003501/);
});

test('the lock can confirm a PIN even if saving its name fails, and the name can be retried separately', async () => {
  const { device } = simulate('YD01CON', { userCode: workingUserCode() });
  await device.onInit();
  const manage = await pinManager(device);
  const setStoreValue = device.setStoreValue.bind(device);
  device.setStoreValue = async () => { throw new Error('Storage unavailable'); };
  const result = await manage('update', { action: 'add', slot: 2, pin: '001408', name: 'Guest' });
  assert.equal(result.status, 'occupied');
  assert.match(result.error, /lock confirmed the PIN/);
  assert.equal(result.code, 'pin-verified-name-unsaved');
  assert.deepEqual(await manage('status', { slot: 2 }), { status: 'occupied' });
  device.setStoreValue = setStoreValue;
  assert.deepEqual(await manage('rename', { slot: 2, name: 'Guest' }), { status: 'occupied', name: 'Guest' });
});

async function renderForm(call, confirm = async () => true, settings = new Map()) {
  class Element {
    attributes = {};
    children = [];
    listeners = {};
    value = '';
    textContent = '';

    setAttribute(name, value) { this.attributes[name] = value; }
    append(...children) { this.children.push(...children); }
    focus() { this.focused = true; }
    scrollIntoView(options) { this.scrollOptions = options; }
    addEventListener(event, handler) { this.listeners[event] = handler; }
    fire(event) { return this.listeners[event]?.({ preventDefault() {} }); }
  }

  const html = readFileSync(join(__dirname, '../settings/index.html'), 'utf8');
  assert.match(html, /type="password"/);
  const ids = [...html.matchAll(/\bid="(yale-[^"]+)"/g)].map(match => match[1]);
  const elements = new Map(ids.map(id => [id, new Element()]));
  const script = readFileSync(join(__dirname, '../settings/manager.js'), 'utf8');
  const onHomeyReady = runInNewContext(script + '\nonHomeyReady;', {
    document: { getElementById: id => elements.get(id), createElement: () => new Element() },
    window: Object.assign(new Element(), { matchMedia: () => ({ matches: false }) }),
    setTimeout: callback => queueMicrotask(callback),
  });
  await onHomeyReady({
    ready() {},
    set(key, value, callback) { settings.set(key, value); callback(); },
    api(method, path, request, callback) {
      assert.equal(method, 'POST');
      Promise.resolve().then(() => call(path, request)).then(result => callback(null, result), callback);
    },
    confirm(prompt, callback) { confirm(prompt).then(accepted => callback(null, accepted), callback); },
  });
  return id => elements.get('yale-' + id);
}

test('the settings form verifies an existing PIN privately and leaves the slot unchanged', async () => {
  const userCode = workingUserCode();
  userCode.USER_CODE_SET = () => assert.fail('Checking must not write a PIN');
  const { device } = simulate('YD01CON', { userCode });
  await device.onInit();
  const { call, settings } = appSettings([device]);
  const element = await renderForm(call, undefined, settings);
  element('slots').children[0].fire('click');
  await element('check').fire('click');
  element('verify').fire('click');
  assert.equal(element('name-field').hidden, true);
  element('pin').value = '003501';
  await element('pin-form').fire('submit');
  assert.match(element('feedback').textContent, /matches the code stored in slot 1/);
  assert.equal(element('pin').value, '');
  assert.deepEqual(device.writes, []);
  assert.deepEqual(device.logs, []);
  await assert.rejects(device.compareHouseholdPin(1, '003501'), /Wait a minute/);
});

test('the settings form lists all slot states and adds, replaces and removes from the selected slot', async () => {
  const { device } = simulate('YD01CON', { userCode: workingUserCode() });
  await device.onInit();
  await device.renameHouseholdSlot(1, 'Family');
  const { call, settings } = appSettings([device]);
  const byRequest = [];
  const confirmations = [];
  const element = await renderForm(async (path, request) => {
    if (request.operation === 'update') {
      byRequest.push([request.action, request.slot, request.pin]);
      assert.equal(element('pin').value, '');
    }
    if (request.operation === 'rename') assert.equal(request.pin, undefined);
    return call(path, request);
  }, async prompt => { confirmations.push(prompt); return true; }, settings);

  const buttons = element('slots').children;
  assert.equal(buttons.length, 20);
  assert.equal(buttons[0].attributes['aria-label'], 'Slot 1, Family, To check');
  assert.equal(buttons[19].attributes['aria-label'], 'Slot 20, To check');
  await element('scan').fire('click');
  assert.equal(element('message').textContent, 'Checked 20 of 20 slots.');
  assert.equal(buttons[0].attributes['aria-label'], 'Slot 1, Family, Occupied');
  assert.equal(buttons[6].attributes['aria-label'], 'Slot 7, Free');
  assert.equal(element('occupied-count').textContent, '1');
  assert.equal(element('free-count').textContent, '19');
  element('filter-free').fire('click');
  assert.equal(buttons[0].hidden, true);
  assert.equal(buttons[6].hidden, false);
  buttons[6].fire('click');
  assert.equal(element('save').textContent, 'Add PIN');
  assert.equal(element('remove').hidden, true);
  element('name').value = 'Alex';
  element('pin').value = '004207';
  await element('pin-form').fire('submit');
  assert.equal(buttons[6].attributes['aria-label'], 'Slot 7, Alex, Occupied');
  assert.equal(element('save').textContent, 'Save name');
  assert.equal(element('pin-field').hidden, true);
  element('name').value = 'Dog walker';
  await element('pin-form').fire('submit');
  assert.equal(buttons[6].attributes['aria-label'], 'Slot 7, Dog walker, Occupied');
  element('replace').fire('click');
  assert.equal(element('pin-field').hidden, false);
  element('pin').value = '006307';
  await element('pin-form').fire('submit');
  assert.equal(buttons[6].attributes['aria-label'], 'Slot 7, Dog walker, Occupied');
  assert.equal(element('replacement-result').hidden, false);
  assert.equal(element('replacement-result').attributes['data-state'], 'verified');
  assert.equal(element('replacement-result').scrollOptions.block, 'nearest');
  assert.equal(element('replacement-title').textContent, 'New PIN verified');
  assert.equal(element('replacement-title').focused, true);
  assert.match(element('replacement-detail').textContent, /exact match.*slot 7/);
  assert.doesNotMatch(element('replacement-detail').textContent, /006307/);
  assert.equal(element('replacement-verify').hidden, true);
  await element('remove').fire('click');
  assert.equal(element('replacement-result').hidden, true);
  assert.deepEqual(byRequest, [['add', 7, '004207'], ['replace', 7, '006307'], ['remove', 7, undefined]]);
  assert.deepEqual(confirmations, ['Replace the existing PIN in slot 7?', 'Remove the PIN in slot 7?']);
  assert.equal(buttons[6].attributes['aria-label'], 'Slot 7, Free');
  assert.equal(await device.getHouseholdSlotStatus(1), 'occupied');
  assert.doesNotMatch(element('message').textContent, /004207|006307|003501/);
});

test('when the automatic replacement check is inconclusive, the PIN can still be checked privately', async () => {
  const userCode = workingUserCode();
  const setCode = userCode.USER_CODE_SET;
  let writes = 0;
  userCode.USER_CODE_SET = async fields => { writes += 1; await setCode(fields); };
  const { device } = simulate('YD01CON', { userCode });
  await device.onInit();
  const { call, settings } = appSettings([device]);
  const element = await renderForm(async (path, request) => {
    if (request.operation === 'recheck-pin-update') return { status: 'unknown', error: UNVERIFIED_PIN };
    const result = await call(path, request);
    if (request.operation === 'update') throw new Error('Lost response');
    return result;
  }, undefined, settings);
  element('slots').children[0].fire('click');
  await element('check').fire('click');
  element('replace').fire('click');
  element('pin').value = '006307';
  await element('pin-form').fire('submit');
  assert.equal(element('slot-number').textContent, 'Slot 1 · Unknown');
  assert.equal(element('replacement-result').attributes['data-state'], 'check');
  assert.equal(element('replacement-title').textContent, 'Check the saved PIN');
  assert.equal(element('replacement-verify').hidden, false);
  assert.equal(element('pin').value, '');
  element('replacement-verify').fire('click');
  assert.equal(element('pin-form').hidden, false);
  assert.equal(element('save').textContent, 'Check PIN');
  element('pin').value = '006307';
  await element('pin-form').fire('submit');
  assert.equal(element('replacement-result').attributes['data-state'], 'verified');
  assert.equal(element('replacement-title').textContent, 'Entered PIN matches');
  assert.equal(element('slot-number').textContent, 'Slot 1 · Occupied');
  assert.doesNotMatch(element('replacement-detail').textContent, /006307/);
  assert.equal(element('pin').value, '');
  assert.equal(writes, 1);
  assert.deepEqual(device.logs, []);
});

test('the automatic check waits for a write that outlasts its app-settings request', async () => {
  const userCode = workingUserCode();
  const setCode = userCode.USER_CODE_SET;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let writes = 0;
  userCode.USER_CODE_SET = async fields => {
    writes += 1;
    entered.resolve();
    await release.promise;
    return setCode(fields);
  };
  const { device } = simulate('YD01CON', { userCode });
  await device.onInit();
  const { call, settings } = appSettings([device]);
  let update;
  async function intercept(path, request) {
    if (request.operation === 'update') {
      update = call(path, request);
      await entered.promise;
      throw new Error('App settings lost the reply');
    }
    const result = await call(path, request);
    if (result.code === 'pin-recheck-waiting') {
      release.resolve();
      await update;
    }
    return result;
  }
  const element = await renderForm(intercept, undefined, settings);
  element('slots').children[1].fire('click');
  await element('check').fire('click');
  element('pin').value = '006307';
  await element('pin-form').fire('submit');
  assert.equal(writes, 1);
  assert.equal(element('slot-number').textContent, 'Slot 2 · Occupied');
  assert.match(element('feedback').textContent, /PIN verified/);
});

test('a follow-up read requires the same slot, authorization receipt and PIN from the original change', async () => {
  const userCode = workingUserCode();
  const getCode = userCode.USER_CODE_GET;
  let reads = 0;
  userCode.USER_CODE_GET = async fields => { reads += 1; return getCode(fields); };
  const { device } = simulate('YD01CON', { userCode });
  await device.onInit();
  await device.updateHouseholdSlot('add', 2, '006307', '', 'original-proof');
  const before = reads;
  await assert.rejects(device.recheckHouseholdSlot(1, '006307', 'original-proof'), /recent PIN change/);
  await assert.rejects(device.recheckHouseholdSlot(2, '006307', 'different-proof'), /recent PIN change/);
  await assert.rejects(device.recheckHouseholdSlot(2, '006308', 'original-proof'), /could not verify/);
  assert.equal(reads, before);
  assert.equal(await device.recheckHouseholdSlot(2, '006307', 'original-proof'), 'occupied');
  await assert.rejects(device.recheckHouseholdSlot(2, '006307', 'original-proof'), /recent PIN change/);
  assert.equal(reads, before + 1);
});

test('the replacement result keeps an exact PIN match visible when Homey cannot save the name', async () => {
  const { device } = simulate('YD01CON', { userCode: workingUserCode() });
  await device.onInit();
  device.setStoreValue = async () => { throw new Error('Storage unavailable'); };
  const { call, settings } = appSettings([device]);
  const element = await renderForm(call, undefined, settings);
  element('slots').children[0].fire('click');
  await element('check').fire('click');
  element('replace').fire('click');
  element('name').value = 'Family';
  element('pin').value = '006307';
  await element('pin-form').fire('submit');
  assert.equal(element('replacement-title').textContent, 'New PIN verified');
  assert.match(element('replacement-detail').textContent, /Use Save name to retry/);
  assert.equal(element('name').value, 'Family');
});

test('named Add, Replace and Remove recover after another missed recheck, with one radio write each', async () => {
  const userCode = workingUserCode();
  const getCode = userCode.USER_CODE_GET;
  const setCode = userCode.USER_CODE_SET;
  let writes = 0;
  let missedReads = 0;
  userCode.USER_CODE_SET = async fields => {
    writes += 1;
    missedReads = writes === 3 ? 3 : 4;
    await setCode(fields);
  };
  userCode.USER_CODE_GET = async fields => {
    if (missedReads > 0) { missedReads -= 1; throw new Error('Immediate read missed'); }
    return getCode(fields);
  };
  const { device } = simulate('YD01CON', { userCode });
  await device.onInit();
  const { call, settings } = appSettings([device]);
  const rechecked = [];
  const element = await renderForm(async (path, request) => {
    if (request.operation === 'recheck-pin-update') {
      rechecked.push(request.slot);
      const message = writes === 2 ? element('replacement-detail') : element('feedback');
      assert.match(message.textContent, /Reading slot 2 again/);
    }
    return call(path, request);
  }, undefined, settings);
  const slot = element('slots').children[1];
  slot.fire('click');
  await element('check').fire('click');
  element('name').value = 'Alex';
  element('pin').value = '001408';
  await element('pin-form').fire('submit');
  assert.equal(writes, 1);
  assert.equal(slot.attributes['aria-label'], 'Slot 2, Alex, Occupied');
  assert.match(element('feedback').textContent, /PIN verified and name saved/);
  assert.equal(element('pin').value, '');
  assert.doesNotMatch(JSON.stringify(device.writes), /001408/);
  const nextSession = await pinManager(device);
  assert.deepEqual(await nextSession('status', { slot: 2 }), { status: 'occupied', name: 'Alex' });
  element('replace').fire('click');
  element('name').value = 'Robin';
  element('pin').value = '003170';
  await element('pin-form').fire('submit');
  assert.equal(element('replacement-title').textContent, 'New PIN verified');
  assert.equal(device.getHouseholdSlotName(2), 'Robin');
  await element('remove').fire('click');
  assert.match(element('feedback').textContent, /slot is free/);
  assert.equal(device.getHouseholdSlotName(2), '');
  assert.equal(writes, 3);
  assert.deepEqual(rechecked, [2, 2, 2, 2, 2, 2]);
  assert.doesNotMatch(JSON.stringify({ settings: [...settings.values()], diagnostics: device.getPinDiagnostics(), logs: device.logs }), /001408|003170/);
});

test('a named PIN can still be verified more than two seconds into the first read', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const userCode = workingUserCode();
  const setCode = userCode.USER_CODE_SET;
  const getCode = userCode.USER_CODE_GET;
  const checking = Promise.withResolvers();
  const report = Promise.withResolvers();
  let wrote = false;
  let verificationReads = 0;
  userCode.USER_CODE_SET = async fields => { await setCode(fields); wrote = true; };
  userCode.USER_CODE_GET = async fields => {
    if (!wrote) return getCode(fields);
    verificationReads += 1;
    checking.resolve();
    return report.promise;
  };
  const { device } = simulate('YD01CON', { userCode });
  await device.onInit();
  const updating = device.updateHouseholdSlot('add', 2, '001408', 'Alex');
  await checking.promise;
  t.mock.timers.tick(3000);
  report.resolve(await getCode({ 'User Identifier': 2 }));
  assert.equal(await updating, 'occupied');
  assert.equal(verificationReads, 1);
  assert.equal(device.getHouseholdSlotName(2), 'Alex');
});

test('the settings page keeps a name draft across a lost response, slot recheck and rename', async () => {
  const { device } = simulate('YD01CON', { userCode: workingUserCode() });
  await device.onInit();
  const { call, settings } = appSettings([device]);
  const element = await renderForm(async (path, request) => {
    if (request.operation === 'update') {
      await call(path, { ...request, name: '' });
      throw new Error('Lost response');
    }
    if (request.operation === 'recheck-pin-update') throw new Error('Lost recheck response');
    return call(path, request);
  }, undefined, settings);
  const slot = element('slots').children[1];
  slot.fire('click');
  await element('check').fire('click');
  element('name').value = 'Guest';
  element('pin').value = '002408';
  await element('pin-form').fire('submit');
  assert.match(element('feedback').textContent, /name draft is kept/);
  assert.equal(element('pin').value, '');
  await element('check').fire('click');
  assert.equal(element('name').value, 'Guest');
  assert.equal(slot.attributes['aria-label'], 'Slot 2, Occupied');
  await element('pin-form').fire('submit');
  assert.equal(slot.attributes['aria-label'], 'Slot 2, Guest, Occupied');
  assert.equal(element('feedback').textContent, 'Name saved.');
});

test('the settings form leaves unread slots disabled for edits and obeys a cancelled removal', async () => {
  const element = await renderForm(async (path, { operation, slot }) => {
    if (path === '/household-pins/session') return { proof: 'sample', settingKey: 'sample-key', grant: true };
    if (operation === 'list') return { locks: [{ id: 'yale', name: 'Yale' }] };
    assert.equal(operation, 'status');
    if (slot === 2) throw new Error('SDK leaked 004207');
    return { status: 'occupied' };
  }, async () => false);
  await element('scan').fire('click');
  const buttons = element('slots').children;
  assert.equal(buttons[1].attributes['aria-label'], 'Slot 2, Unknown');
  assert.equal(buttons[2].attributes['aria-label'], 'Slot 3, To check');
  assert.doesNotMatch(element('message').textContent, /004207/);
  buttons[1].fire('click');
  assert.equal(element('pin-form').hidden, true);
  assert.equal(element('remove').hidden, true);
  buttons[0].fire('click');
  await element('remove').fire('click');
  assert.equal(buttons[0].attributes['aria-label'], 'Slot 1, Occupied');
});

test('the settings view renews an expired read session once and never repeats a PIN change', async () => {
  let readGrants = 0;
  let readAttempts = 0;
  let writeAttempts = 0;
  const element = await renderForm(async (path, { operation, scope, proof }) => {
    if (path === '/household-pins/session') {
      const token = scope === 'read' ? `read-${++readGrants}` : 'write-1';
      return { proof: token, settingKey: token, grant: true };
    }
    if (operation === 'list') return { locks: [{ id: 'yale', name: 'Yale' }] };
    if (operation === 'status') {
      readAttempts += 1;
      return proof === 'read-1' ? { code: 'pin-session-expired' } : { status: 'free' };
    }
    assert.equal(operation, 'update');
    writeAttempts += 1;
    return { code: 'pin-session-expired', error: 'Session expired.' };
  });
  element('slots').children[0].fire('click');
  await element('check').fire('click');
  assert.equal(element('slots').children[0].attributes['aria-label'], 'Slot 1, Free');
  assert.equal(readGrants, 2);
  assert.equal(readAttempts, 2);
  element('pin').value = '004207';
  await element('pin-form').fire('submit');
  assert.equal(writeAttempts, 1);
  assert.equal(element('feedback').textContent, 'Session expired.');
});

test('timed access button shows the read-only driver result without asking for a PIN', async () => {
  const { device } = simulate('YD01CON');
  await device.onInit();
  const schedule = new EventEmitter();
  schedule.SCHEDULE_ENTRY_TYPE_SUPPORTED_GET = async () => ({ numWeekDaySlots: 0, numYearDaySlots: 1, numDailyRepeatingSlots: 7 });
  device.zwaveNode.CommandClass.COMMAND_CLASS_SCHEDULE_ENTRY_LOCK = schedule;
  const { call, settings } = appSettings([device]);
  const element = await renderForm(async (path, request) => {
    if (path === '/household-pins' && request.operation !== 'list') {
      assert.equal(request.operation, 'timed');
      assert.equal(request.pin, undefined);
    }
    return call(path, request);
  }, undefined, settings);
  await element('timed-check').fire('click');
  assert.match(element('timed-result').textContent, /Weekday — reported count 0/);
  assert.match(element('timed-result').textContent, /Daily repeating — reported count 7/);
  assert.match(element('timed-result').textContent, /one daily entry per PIN/);
  assert.match(element('timed-result').textContent, /Lock clock \(UTC\) — Unavailable/);
  assert.equal(element('clock-sync').hidden, true);
});

test('clock sync requires an explicit confirmation and shows the lock’s verified UTC clock', async () => {
  const { device } = simulate('YD01CON');
  await device.onInit();
  Object.assign(device.zwaveNode, { manufacturerId: 297, productTypeId: 7, productId: 1 });
  let time = { Year: 2000, Month: 1, Day: 4, 'Hour UTC': 10, 'Minute UTC': 25, 'Second UTC': 15 };
  let writes = 0;
  device.zwaveNode.CommandClass.COMMAND_CLASS_TIME_PARAMETERS = Object.assign(new EventEmitter(), {
    async TIME_PARAMETERS_GET() { return time; },
    async TIME_PARAMETERS_SET(fields) { time = fields; writes += 1; },
  });
  const { call, settings } = appSettings([device]);
  let accepted = false;
  const element = await renderForm(call, async () => accepted, settings);
  assert.equal(element('clock-sync').hidden, true);
  await element('timed-check').fire('click');
  assert.match(element('timed-result').textContent, /2000-01-04 10:25:15/);
  assert.equal(element('clock-sync').hidden, false);
  await element('clock-sync').fire('click');
  assert.equal(writes, 0);
  accepted = true;
  await element('clock-sync').fire('click');
  assert.equal(writes, 1);
  assert.match(element('timed-result').textContent, /Lock clock verified after synchronisation/);
});

function simulateClockMaintenance(options) {
  const fixture = simulate('YD01CON', options);
  const { device } = fixture;
  const getNode = device.homey.zwave.getNode;
  const timers = new Map();
  const clock = new EventEmitter();
  device.homey.zwave.getNode = async target => {
    const node = await getNode(target);
    Object.assign(node, { manufacturerId: 297, productTypeId: 7, productId: 1 });
    node.CommandClass.COMMAND_CLASS_TIME_PARAMETERS = clock;
    return node;
  };
  device.homey.setTimeout = (callback, delay) => {
    const handle = Symbol();
    timers.set(handle, { callback, delay });
    return handle;
  };
  device.homey.clearTimeout = handle => timers.delete(handle);
  const pending = () => [...timers.values()].map(entry => entry.delay);
  const runCheck = async delay => {
    if (delay === undefined) assert.equal(timers.size, 1);
    const timer = [...timers.entries()].find(([, entry]) => delay === undefined || entry.delay === delay);
    assert.ok(timer, 'Expected scheduled check');
    const [handle, { callback }] = timer;
    timers.delete(handle);
    await callback();
  };
  return { ...fixture, clock, pending, runCheck };
}

function clockFields(time) {
  return { Year: time.getUTCFullYear(), Month: time.getUTCMonth() + 1, Day: time.getUTCDate(),
    'Hour UTC': time.getUTCHours(), 'Minute UTC': time.getUTCMinutes(), 'Second UTC': time.getUTCSeconds() };
}

test('health shows real battery and clock readings and keeps the last verified battery when the lock stops replying', async () => {
  const { device, clock } = simulateClockMaintenance();
  await device.onInit();
  clock.TIME_PARAMETERS_GET = async () => clockFields(new Date());
  const battery = Object.assign(new EventEmitter(), { async BATTERY_GET() { return { 'Battery Level (Raw)': [82] }; } });
  device.zwaveNode.CommandClass.COMMAND_CLASS_BATTERY = battery;
  const manage = await pinManager(device);
  const initial = await manage('health');
  assert.equal(initial.battery.percent, 82);
  assert.equal(initial.clock.state, 'reported');
  battery.BATTERY_GET = async () => { throw new Error('No battery reply'); };
  const current = await manage('health');
  assert.equal(current.battery.state, 'unreadable');
  assert.deepEqual(current.lastVerified.battery, initial.battery);
  assert.equal(battery.listenerCount('report'), 0);
});

test('updates an existing Yale with a read-only battery widget and defers collection while a timed test is active', async () => {
  let gets = 0;
  const battery = Object.assign(new EventEmitter(), {
    async BATTERY_GET() { gets += 1; return { 'Battery Level (Raw)': [87] }; },
  });
  const { device, pending, runCheck } = simulateClockMaintenance({ battery });
  device.data = { token: 'simulated-pairing-token' };
  const stored = { state: 'reported', percent: 90, checkedAt: Date.now() - 1000 };
  device.store.set('verifiedLockHealth', { battery: stored });
  await device.onInit();
  assert.deepEqual(device.addedCapabilities, ['measure_battery']);
  assert.equal(device.hasCapability('locked'), true);
  assert.deepEqual(pending(), [30_000]);

  const widgetHomey = {
    drivers: { getDriver(id) {
      assert.equal(id, 'YD01CON');
      return { async ready() {}, getDevices: () => [device] };
    } },
    clock: { getTimezone: () => 'Europe/London' },
  };
  let findLock;
  const app = new App();
  app.log = () => {};
  app.homey = {
    ...widgetHomey,
    flow: {
      getDeviceTriggerCard: () => ({ registerRunListener() {} }),
      getActionCard: () => ({ registerRunListener() {} }),
    },
    dashboards: { getWidget(id) {
      assert.equal(id, 'lock-battery');
      return { registerSettingAutocompleteListener(setting, search) {
        assert.equal(setting, 'lock');
        findLock = search;
      } };
    } },
  };
  app.onInit();
  const [selected] = await findLock('keyless');
  assert.equal(selected.name, 'Yale Keyless');
  assert.match(selected.id, /^[0-9a-f]{64}$/);
  assert.deepEqual(await findLock('other'), []);
  const widget = deviceId => batteryWidget.getReading({ homey: widgetHomey, params: { deviceId } });
  assert.deepEqual(await widget(selected.id), {
    found: true, name: 'Yale Keyless', timezone: 'Europe/London',
    reading: { percent: 90, low: false, checkedAt: stored.checkedAt },
  });
  assert.deepEqual(await widget('another-device'), { found: false });
  assert.equal(gets, 0);
  assert.equal(device.getCapabilityValue('measure_battery'), null);
  device.store.set('timedPinPilot', { state: 'ready' });
  await runCheck();
  assert.equal(gets, 1);
  assert.equal(device.getCapabilityValue('measure_battery'), 87);
  assert.equal((await widget(selected.id)).reading.percent, 87);
  assert.deepEqual(pending(), [24 * 60 * 60_000]);
  device.onUninit();
  assert.deepEqual(pending(), []);
  assert.equal(battery.listenerCount('report'), 0);
});

test('low-battery reports alert once until recovery, alongside the original Yale alarm Flow', async () => {
  const battery = new EventEmitter();
  const { device, alarm, cards, notifications } = simulate('YD01CON', { battery });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const report = value => battery.emit('report', { name: 'BATTERY_REPORT' }, { 'Battery Level (Raw)': [value] });
  await device.onInit();
  report(90);
  await settle();
  assert.equal(device.getCapabilityValue('measure_battery'), 90);
  report(0xff);
  report(0xff);
  await settle();
  assert.equal(notifications.length, 1);
  assert.equal(device.getVerifiedHealth().battery.low, true);
  assert.equal(device.getCapabilityValue('measure_battery'), 90);

  device.onUninit();
  await device.onInit();
  report(15);
  alarm.emit('report', { name: 'ALARM_REPORT' }, { 'Alarm Type': 168, 'Alarm Level': 0 });
  await settle();
  assert.equal(notifications.length, 1);
  assert.equal(device.getCapabilityValue('measure_battery'), 15);
  assert.equal(device.getVerifiedHealth().lowBattery, true);
  assert.deepEqual(cards.at(-1), { id: 'battery_alarm', tokens: {}, state: { alarmtype: '2' } });
  report(95);
  await settle();
  assert.equal(device.getVerifiedHealth().lowBattery, false);
  report(0xff);
  await settle();
  assert.equal(notifications.length, 2);
  assert.deepEqual(device.addedCapabilities, ['measure_battery']);
  device.onUninit();
});

test('automatic clock sync is opt-in and checks after startup, periodically, and on the Yale power-up report', async () => {
  const { device, clock, alarm, cards, pending, runCheck } = simulateClockMaintenance();
  let report = clockFields(new Date(Date.now() - 30_000));
  let reads = 0;
  let writes = 0;
  clock.TIME_PARAMETERS_GET = async () => { reads += 1; return report; };
  clock.TIME_PARAMETERS_SET = async fields => { writes += 1; report = fields; };
  const powerReport = { 'Alarm Type': 0x82, 'Alarm Level': 0 };
  await device.onInit();
  assert.equal(device.getClockMaintenance().enabled, false);
  alarm.emit('report', { name: 'ALARM_REPORT' }, powerReport);
  assert.deepEqual(pending(), []);
  await device.setClockMaintenance(true);
  assert.deepEqual(pending(), [10_000]);
  await runCheck();
  assert.equal(reads, 1);
  assert.equal(writes, 0);
  assert.equal(device.getClockMaintenance().lastCheck.status, 'current');
  assert.deepEqual(pending(), [6 * 60 * 60_000]);

  alarm.emit('report', { name: 'ALARM_REPORT' }, { 'Alarm Type': 0x82, 'Alarm Level': 1 });
  assert.deepEqual(pending(), [6 * 60 * 60_000]);
  report = clockFields(new Date('2000-01-04T10:25:15Z'));
  alarm.emit('report', { name: 'ALARM_REPORT' }, powerReport);
  alarm.emit('report', { name: 'ALARM_REPORT' }, powerReport);
  assert.deepEqual(pending(), [10_000]);
  await runCheck();
  assert.equal(reads, 3);
  assert.equal(writes, 1);
  assert.equal(cards.length, 0);
  assert.equal(device.getClockMaintenance().lastCheck.status, 'synchronised');
  await runCheck();
  assert.equal(writes, 1);
  assert.deepEqual(pending(), [6 * 60 * 60_000]);
  device.onUninit();
  assert.deepEqual(pending(), []);
  await device.onInit();
  assert.deepEqual(pending(), [10_000]);
  await device.setClockMaintenance(false);
  assert.deepEqual(pending(), []);
});

test('automatic clock sync handles missed reports and reads without writing during cleanup', async () => {
  const { device, clock, pending, runCheck } = simulateClockMaintenance();
  const stale = clockFields(new Date('2000-01-04T10:25:15Z'));
  let report;
  let reads = 0;
  let writes = 0;
  clock.TIME_PARAMETERS_GET = async () => {
    reads += 1;
    if (reads === 1 || reads === 3) throw new Error('Radio did not respond');
    return reads === 2 ? stale : report;
  };
  clock.TIME_PARAMETERS_SET = async fields => { writes += 1; report = fields; };
  await device.onInit();
  await device.setClockMaintenance(true);
  await runCheck();
  assert.equal(device.getClockMaintenance().lastCheck.status, 'unreadable');
  assert.equal(writes, 0);
  assert.deepEqual(pending(), [60_000]);
  await runCheck();
  assert.equal(device.getClockMaintenance().lastCheck.status, 'unverified');
  assert.equal(writes, 1);
  assert.deepEqual(pending(), [15_000]);
  await runCheck();
  assert.equal(device.getClockMaintenance().lastCheck.status, 'synchronised');
  assert.equal(writes, 1);
  assert.deepEqual(pending(), [6 * 60 * 60_000]);
  device.store.set('timedPinPilot', { state: 'ready' });
  await runCheck();
  assert.equal(reads, 5);
  assert.equal(writes, 1);
  assert.equal(device.getClockMaintenance().lastCheck.status, 'paused');
  assert.deepEqual(pending(), [6 * 60 * 60_000]);
  device.store.delete('timedPinPilot');
  device.onUninit();
});

test('the settings page confirms enabling automatic clock sync and persists the choice for this lock', async () => {
  const { device, clock, pending } = simulateClockMaintenance();
  clock.TIME_PARAMETERS_GET = async () => clockFields(new Date());
  clock.TIME_PARAMETERS_SET = async () => assert.fail('Toggling automatic sync must not directly write to the lock');
  await device.onInit();
  const { call, settings } = appSettings([device]);
  let accepted = false;
  const element = await renderForm(call, async () => accepted, settings);
  const toggle = element('clock-maintenance-toggle');
  assert.equal(element('clock-maintenance').hidden, false);
  assert.equal(toggle.textContent, 'Enable automatic sync');
  await toggle.fire('click');
  assert.equal(device.getClockMaintenance().enabled, false);
  accepted = true;
  await toggle.fire('click');
  assert.equal(toggle.textContent, 'Disable automatic sync');
  assert.equal(device.getClockMaintenance().enabled, true);
  assert.deepEqual(pending(), [10_000]);
  await toggle.fire('click');
  assert.equal(device.getClockMaintenance().enabled, false);
  assert.deepEqual(pending(), []);
});

async function simulateTimedPinPilot(t) {
  const now = Date.parse('2026-11-29T20:20:45Z');
  t.mock.method(Date, 'now', () => now);
  const fixture = simulateClockMaintenance();
  const { device, clock } = fixture;
  clock.TIME_PARAMETERS_GET = async () => clockFields(new Date(now));
  clock.TIME_PARAMETERS_SET = async () => assert.fail('The test must not reset the lock clock');
  await device.onInit();
  const commands = device.zwaveNode.CommandClass;
  const code = workingUserCode();
  const setCode = code.USER_CODE_SET;
  const writes = [];
  code.USER_CODE_SET = async fields => {
    assert.equal(fields['User Identifier'], 20);
    writes.push(fields['User ID Status']);
    await setCode(fields);
  };
  commands.COMMAND_CLASS_USER_CODE = code;
  commands.COMMAND_CLASS_TIME = Object.assign(new EventEmitter(), {
    async TIME_GET() { return { 'Hour Local Time': 20, 'Minute Local Time': 20, 'Second Local Time': 45 }; },
  });
  let saved = {};
  const schedule = Object.assign(new EventEmitter(), {
    async SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET(fields) {
      assert.deepEqual(fields, { 'User Identifier': 20, 'Schedule Slot ID': 1 });
      return { ...fields, 'Week Day Bitmask': 0, ...saved };
    },
    async SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_SET(fields) {
      assert.equal(fields['User Identifier'], 20);
      assert.equal(fields['Schedule Slot ID'], 1);
      assert.equal((await code.USER_CODE_GET({ 'User Identifier': 20 }))['User ID Status'], fields['Set Action'] ? 'Occupied' : 'Available');
      saved = fields;
    },
  });
  commands.COMMAND_CLASS_SCHEDULE_ENTRY_LOCK = schedule;
  return { ...fixture, now, writes, schedule };
}

test('timed PIN pilot programs the earlier cutoff and cleans up only the free test slot with exact read-back', async t => {
  const { device, writes, pending, now, schedule } = await simulateTimedPinPilot(t);
  assert.deepEqual(await device.getTimedPinPilot(), { state: 'available', slot: 20 });
  const result = await device.startTimedPinPilot('004207');
  assert.equal(result.state, 'ready');
  assert.equal(result.startAt, Date.parse('2026-11-29T20:24:00Z'));
  assert.equal(result.endAt, result.startAt + 180_000);
  assert.equal(result.programmedEndAt, result.endAt - 60_000);
  assert.equal((await schedule.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET({
    'User Identifier': 20, 'Schedule Slot ID': 1,
  }))['Duration Minute'], 2);
  assert.deepEqual(pending(), [result.cleanupAt - now]);
  assert.equal(await device.getHouseholdSlotStatus(1), 'occupied');
  assert.equal(await device.getHouseholdSlotStatus(20), 'occupied');
  await assert.rejects(device.updateHouseholdSlot('remove', 20), /End the timed PIN test/);
  await assert.rejects(device.syncTimedAccessClock(), /End the timed PIN test before syncing/);
  assert.doesNotMatch(JSON.stringify(device.writes), /004207/);
  assert.deepEqual(await device.endTimedPinPilot('004207'), { state: 'cleared', slot: 20 });
  assert.deepEqual(writes, ['Occupied', 'Available (not set)']);
  assert.equal(await device.getHouseholdSlotStatus(20), 'free');
  assert.deepEqual(await device.getTimedPinPilot(), { state: 'available', slot: 20 });
});

test('the pilot rejects a clock outside its five-second tolerance and recurring edits remain gated', async t => {
  const { device, writes } = await simulateTimedPinPilot(t);
  device.zwaveNode.CommandClass.COMMAND_CLASS_TIME.TIME_GET = async () =>
    ({ 'Hour Local Time': 20, 'Minute Local Time': 20, 'Second Local Time': 39 });
  await assert.rejects(device.startTimedPinPilot('004207'), /lock clock must match/);
  await assert.rejects(device.setRecurringAccess(1, { days: 4, starts: '10:00', ends: '12:00' }, null), /awaiting keypad/);
  assert.deepEqual(writes, []);
  assert.equal(device.getStoreValue('timedPinPilot'), undefined);
});

test('the settings page displays separate programmed and keypad cutoff times', async t => {
  const { device } = await simulateTimedPinPilot(t);
  const { call, settings } = appSettings([device]);
  const element = await renderForm(call, undefined, settings);
  await element('pilot-check').fire('click');
  element('pilot-pin').value = '004207';
  await element('pilot-form').fire('submit');
  assert.match(element('pilot-status').textContent, /20:24:00 GMT to 20:27:00 GMT/);
  assert.match(element('pilot-status').textContent, /Yale received 20:26:00 GMT/);
  assert.equal(element('pilot-plan').hidden, false);
  const instructions = element('pilot-plan').children.map(item => item.textContent);
  assert.match(instructions[2], /20:26:40 GMT.*Expect acceptance/);
  assert.match(instructions[3], /20:27:20 GMT.*Expect rejection/);
  assert.equal(element('pilot-pin').value, '');
  element('pilot-pin').value = '004207';
  await element('pilot-form').fire('submit');
  assert.equal(element('pilot-plan').hidden, true);
  assert.match(element('pilot-status').textContent, /slot 20 is free/);
});

test('an unverified schedule rolls back the temporary PIN and leaves slot 1 occupied', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device, writes, schedule } = await simulateTimedPinPilot(t);
  schedule.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_SET = async () => { throw new Error('Schedule not accepted'); };
  const start = assert.rejects(device.startTimedPinPilot('004207'), /Slot 20 was cleared/);
  for (const delay of [2000, 4000, 4000]) {
    await new Promise(setImmediate);
    t.mock.timers.tick(delay);
  }
  await start;
  assert.equal(device.getPinDiagnostics().pilot.phase, 'programming-schedule');
  assert.equal(device.getPinDiagnostics().pilot.scheduleSend, 'send-error');
  assert.equal(device.getPinDiagnostics().pilot.scheduleRead, 'empty');
  assert.equal(device.getPinDiagnostics().pilot.cleanup, 'cleared');
  assert.deepEqual(writes, ['Occupied', 'Available (not set)']);
  assert.equal(await device.getHouseholdSlotStatus(20), 'free');
  assert.equal(await device.getHouseholdSlotStatus(1), 'occupied');
});

test('the timed PIN pilot rechecks slow add and remove results without repeating either write', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device, writes } = await simulateTimedPinPilot(t);
  const userCode = device.zwaveNode.CommandClass.COMMAND_CLASS_USER_CODE;
  const originalRead = userCode.USER_CODE_GET;
  const originalSet = userCode.USER_CODE_SET;
  let missedReads = 0;
  userCode.USER_CODE_SET = async fields => {
    await originalSet(fields);
    missedReads = fields['User ID Status'] === 'Occupied' ? 4 : 2;
  };
  userCode.USER_CODE_GET = async fields => {
    if (fields['User Identifier'] === 20 && missedReads > 0) {
      missedReads -= 1;
      throw new Error('Radio reply missed');
    }
    return originalRead(fields);
  };
  const settle = () => new Promise(setImmediate);
  const finish = async operation => {
    let done = false;
    void operation.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; !done && i < 90; i += 1) {
      t.mock.timers.tick(1000);
      await settle();
    }
    assert.equal(done, true);
    return operation;
  };
  const starting = device.startTimedPinPilot('004207');
  await settle();
  assert.deepEqual(writes, ['Occupied']);
  assert.equal((await device.getTimedPinPilot()).state, 'preparing');
  assert.equal((await finish(starting)).state, 'ready');
  assert.equal(device.getPinDiagnostics().write.followUpRead, 'matches');
  const clearing = device.endTimedPinPilot('004207');
  await settle();
  assert.deepEqual(writes, ['Occupied', 'Available (not set)']);
  assert.deepEqual(await finish(clearing), { state: 'cleared', slot: 20 });
  assert.equal((await device.getTimedPinPilot()).state, 'available');
  assert.equal(await device.getHouseholdSlotStatus(1), 'occupied');
});

test('recovery can finish a pilot after the PIN was removed and the app lost the temporary secret', async t => {
  const { device, writes, runCheck, pending, notifications } = await simulateTimedPinPilot(t);
  await device.startTimedPinPilot('004207');
  const node = device.zwaveNode;
  await node.CommandClass.COMMAND_CLASS_USER_CODE.USER_CODE_SET({ 'User Identifier': 20, 'User ID Status': 'Available' });
  device.onUninit();
  device.homey.zwave.getNode = async () => node;
  await device.onInit();
  const pilot = await device.getTimedPinPilot();
  assert.equal(pilot.state, 'cleanup-needed');
  assert.equal(pilot.pinRequired, false);
  assert.deepEqual(pending(), [1000]);
  await runCheck();
  assert.deepEqual(await device.getTimedPinPilot(), { state: 'available', slot: 20 });
  assert.deepEqual(writes, ['Occupied', 'Available']);
  assert.deepEqual(notifications, []);
});

test('startup alerts once for an occupied test slot and resumes with the temporary PIN entered privately', async t => {
  const { device, writes, runCheck, notifications } = await simulateTimedPinPilot(t);
  const pin = '004207';
  await device.startTimedPinPilot(pin);
  const node = device.zwaveNode;
  device.homey.zwave.getNode = async () => node;
  device.onUninit();
  await device.onInit();
  await runCheck();
  assert.deepEqual(await device.getTimedPinPilot(), {
    state: 'cleanup-needed', slot: 20, pinRequired: true, codeStatus: 'occupied', scheduleStatus: 'test',
  });
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].excerpt, /cleanup needs attention/);
  await runCheck();
  assert.equal(notifications.length, 1);
  assert.deepEqual(writes, ['Occupied']);
  assert.doesNotMatch(JSON.stringify([device.writes, device.logs, notifications]), /004207/);
  assert.deepEqual(await device.endTimedPinPilot(pin), { state: 'cleared', slot: 20 });
  assert.equal(await device.getHouseholdSlotStatus(1), 'occupied');
});

test('startup clears an interrupted preparation when the PIN and schedule are both empty', async t => {
  const { device, writes, schedule, now, runCheck, notifications } = await simulateTimedPinPilot(t);
  await device.setStoreValue('timedPinPilot', { state: 'preparing', cleanupAt: now + 120_000 });
  schedule.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_SET = async () => assert.fail('No schedule to erase');
  const node = device.zwaveNode;
  device.homey.zwave.getNode = async () => node;
  device.onUninit();
  await device.onInit();
  await runCheck();
  assert.equal(device.getStoreValue('timedPinPilot'), undefined);
  assert.deepEqual(writes, []);
  assert.deepEqual(notifications, []);
});

test('startup reads the clock without correcting it while a different schedule needs attention', async t => {
  const { device, schedule, clock, runCheck, writes, now } = await simulateTimedPinPilot(t);
  const report = await device.startTimedPinPilot('004207');
  const node = device.zwaveNode;
  await node.CommandClass.COMMAND_CLASS_USER_CODE.USER_CODE_SET({ 'User Identifier': 20, 'User ID Status': 'Available' });
  const selectors = { 'User Identifier': 20, 'Schedule Slot ID': 1 };
  const otherSchedule = { ...await schedule.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET(selectors), 'Start Hour': 9 };
  schedule.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET = async () => otherSchedule;
  schedule.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_SET = async () => assert.fail('Unrelated schedule was changed');
  clock.TIME_PARAMETERS_GET = async () => clockFields(new Date(now - 120_000));
  await device.setStoreValue('automaticClockSync', true);
  device.homey.zwave.getNode = async () => node;
  device.onUninit();
  await device.onInit();
  await runCheck(1000);
  await runCheck(10_000);
  assert.equal(device.getClockMaintenance().lastCheck.status, 'paused');
  assert.equal(device.getVerifiedHealth().clock.driftSeconds, -120);
  assert.deepEqual(await device.getTimedPinPilot(), {
    slot: 20, state: 'cleanup-needed', pinRequired: false, codeStatus: 'free', scheduleStatus: 'different',
  });
  assert.equal(device.getStoreValue('timedPinPilot').startAt, report.startAt);
  assert.deepEqual(writes, ['Occupied', 'Available']);
});

test('an update can clean up an older pilot recorded with the full window', async t => {
  const { device, schedule, writes } = await simulateTimedPinPilot(t);
  const startAt = Date.parse('2026-11-29T20:24:00Z');
  const endAt = startAt + 180_000;
  const selectors = { 'User Identifier': 20, 'Schedule Slot ID': 1 };
  const previous = { 'Week Day Bitmask': 1, 'Start Hour': 20, 'Start Minute': 24,
    'Duration Hour': 0, 'Duration Minute': 3 };
  const set = schedule.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_SET;
  const get = schedule.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET;
  let erased = false;
  schedule.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET = fields => erased
    ? get(fields) : { ...fields, ...previous };
  schedule.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_SET = async fields => {
    assert.equal(fields['Set Action'], 0);
    erased = true;
    await set(fields);
  };
  device.store.set('timedPinPilot', { state: 'ready', startAt, endAt, cleanupAt: endAt + 120_000 });
  const status = await device.getTimedPinPilot();
  assert.equal(status.state, 'cleanup-needed');
  assert.equal(status.pinRequired, false);
  assert.deepEqual(await device.endTimedPinPilot(''), { state: 'cleared', slot: 20 });
  assert.deepEqual(writes, []);
  assert.equal((await schedule.SCHEDULE_ENTRY_LOCK_DAILY_REPEATING_GET(selectors))['Week Day Bitmask'], 0);
});

function volumeFixture() {
  const { device, sent } = simulate('YD01CON');
  const config = new EventEmitter();
  const levels = [];
  const settings = { keypad_volume: 'silent' };
  const listeners = new Map();
  let level = 3;
  const getNode = device.homey.zwave.getNode;
  device.homey.zwave.getNode = async target => {
    const node = await getNode(target);
    node.CommandClass.COMMAND_CLASS_CONFIGURATION = config;
    return { ...node, manufacturerId: 297, productTypeId: 7, productId: 1 };
  };
  device.getSetting = key => settings[key];
  device.setSettings = async patch => Object.assign(settings, patch);
  config.CONFIGURATION_GET = async () => ({ 'Parameter Number': 1, 'Configuration Value': Buffer.from([level]) });
  config.CONFIGURATION_SET = async args => { level = args['Configuration Value'][0]; levels.push(level); };
  const app = new App();
  app.log = () => {};
  app.homey = {
    flow: {
      getDeviceTriggerCard: () => ({ registerRunListener() {} }),
      getActionCard: id => ({ registerRunListener: listener => listeners.set(id, listener) }),
    },
    dashboards: { getWidget: () => ({ registerSettingAutocompleteListener() {} }) },
  };
  app.onInit();
  return { device, config, levels, settings, sent, listeners };
}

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
  assert.deepEqual(device.writes, []);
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
  assert.deepEqual(device.writes, []);
  device.onUninit();
});

test('volume operations share the paired node guard and reject unverified writes', async () => {
  const { device, config, settings, levels } = volumeFixture();
  await device.onInit();
  const read = device.checkKeypadVolume();
  await assert.rejects(device.setKeypadVolume('silent'), /operation is in progress/);
  await assert.rejects(device.getHouseholdSlotStatus(1), /operation is in progress/);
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
