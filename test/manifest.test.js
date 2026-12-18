'use strict';

const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const upstream = require('./fixtures/upstream-contracts.json');
const builtPath = join(__dirname, '../.homeybuild/app.json');

function byId(entries) {
  return Object.fromEntries(entries.map(entry => [entry.id, entry]));
}

function checkContracts(manifest) {
  assert.equal(manifest.id, upstream.id);
  assert.equal(manifest.sdk, 3);
  assert.equal(manifest.version, require('../package.json').version);
  assert.deepEqual(manifest.platforms, ['local']);
  assert.deepEqual(manifest.api, {
    startPinSession: { method: 'POST', path: '/household-pins/session' },
    manageHouseholdPins: { method: 'POST', path: '/household-pins' },
  });
  assert.equal(manifest.permissions, undefined);

  const drivers = byId(manifest.drivers);
  assert.equal(manifest.drivers.length, upstream.drivers.length);
  const originalDrivers = byId(upstream.drivers);
  const [setting] = drivers.YD01CON.settings;
  assert.equal(setting.id, 'keypad_volume');
  assert.equal(setting.type, 'dropdown');
  assert.equal(setting.value, 'unknown');
  assert.equal(setting.zwave, undefined); // Only the device handler may send verified writes.
  assert.deepEqual(setting.values.map(option => option.id), ['unknown', 'silent', 'quiet', 'loud']);
  assert.deepEqual(drivers, {
    ...originalDrivers,
    YD01CON: {
      ...originalDrivers.YD01CON,
      capabilities: [...originalDrivers.YD01CON.capabilities, 'measure_battery'],
      settings: [setting],
      energy: { batteries: ['AA', 'AA', 'AA', 'AA'] },
    },
  });
  assert.deepEqual(manifest.widgets['lock-battery'].settings, [
    { id: 'lock', type: 'autocomplete', title: { en: 'Yale lock' } },
  ]);
  assert.deepEqual(manifest.widgets['lock-battery'].api, {
    getReading: { method: 'GET', path: '/:deviceId' },
  });

  const expected = { ...upstream.flow, triggers: byId(upstream.flow.triggers) };
  const { named_slot_unlocked: named, ...existing } = byId(manifest.flow.triggers);
  assert.equal(manifest.flow.triggers.length, upstream.flow.triggers.length + 1);
  for (const id of ['battery_alarm', 'tamper_alarm']) {
    const { titleFormatted, ...contract } = existing[id];
    assert.match(titleFormatted.en, /\[\[alarmtype\]\]/);
    existing[id] = contract;
  }
  const { actions, ...rest } = manifest.flow;
  assert.deepEqual({ ...rest, triggers: existing }, expected);
  const target = { name: 'device', type: 'device', filter: 'driver_id=YD01CON' };
  const { set_keypad_volume: set, check_keypad_volume: check } = byId(actions);
  assert.equal(actions.length, 2);
  assert.equal(set.tokens, undefined); // Preserve standard Flow availability.
  assert.deepEqual(set.args, [target, { name: 'volume', type: 'dropdown', values: setting.values.slice(1) }]);
  assert.deepEqual(check.args, [target]);
  assert.deepEqual(check.tokens.map(({ name, type }) => [name, type]), [['volume', 'string'], ['silent', 'boolean']]);
  assert.deepEqual(named.args, [{ name: 'device', type: 'device', filter: 'driver_id=YD01CON' }]);
  assert.deepEqual(named.tokens.map(({ name, type }) => [name, type]), [['username', 'string'], ['userid', 'number']]);
}

test('manifest preserves all driver definitions and Flow contracts from the handoff', () => {
  checkContracts(require('../app.json'));
});

test('CLI output preserves contracts and includes the app settings view and API', { skip: !existsSync(builtPath) }, () => {
  checkContracts(require(builtPath));
  const buildDir = join(__dirname, '../.homeybuild');
  assert.equal(existsSync(join(buildDir, 'settings/index.html')), true);
  assert.equal(existsSync(join(buildDir, 'settings/manager.css')), true);
  assert.equal(existsSync(join(buildDir, 'settings/manager.js')), true);
  assert.equal(existsSync(join(buildDir, 'api.js')), true);
  for (const entry of ['public/index.html', 'public/battery.js', 'public/battery.css', 'api.js',
    '__assets__/preview-light.png', '__assets__/preview-dark.png']) {
    assert.equal(existsSync(join(buildDir, 'widgets/lock-battery', entry)), true, entry);
  }
  assert.equal(existsSync(join(buildDir, 'test')), false);
  assert.equal(existsSync(join(buildDir, 'scripts')), false);
  assert.equal(existsSync(join(buildDir, '.github')), false);
  assert.equal(existsSync(join(buildDir, 'env.json')), false);
});
