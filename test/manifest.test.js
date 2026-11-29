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
  assert.equal(manifest.api, undefined);

  const drivers = byId(manifest.drivers);
  assert.equal(manifest.drivers.length, upstream.drivers.length);
  assert.deepEqual(drivers.YD01CON.repair, [{ id: 'household-pin' }]);
  const { repair, ...keyless } = drivers.YD01CON;
  assert.deepEqual({ ...drivers, YD01CON: keyless }, byId(upstream.drivers));

  const expected = { ...upstream.flow, triggers: byId(upstream.flow.triggers) };
  assert.equal(manifest.flow.triggers.length, upstream.flow.triggers.length);
  assert.deepEqual({ ...manifest.flow, triggers: byId(manifest.flow.triggers) }, expected);
}

test('manifest preserves all driver definitions and Flow contracts from the handoff', () => {
  checkContracts(require('../app.json'));
});

test('CLI output preserves contracts and includes the repair view', { skip: !existsSync(builtPath) }, () => {
  checkContracts(require(builtPath));
  const buildDir = join(__dirname, '../.homeybuild');
  assert.equal(existsSync(join(buildDir, 'drivers/YD01CON/repair/household-pin.html')), true);
  assert.equal(existsSync(join(buildDir, 'test')), false);
  assert.equal(existsSync(join(buildDir, 'env.json')), false);
});
