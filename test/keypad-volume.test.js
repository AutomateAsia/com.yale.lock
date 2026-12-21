'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { decodeVolume, readVolume, setVolume } = require('../lib/keypad-volume');

const report = value => ({ 'Parameter Number': 1, Level: { Size: 1 }, 'Configuration Value': Buffer.from([value]) });
const current = () => true;

function lock() {
  const sent = [];
  const config = Object.assign(new EventEmitter(), {
    async CONFIGURATION_GET(args) { sent.push(['get', args]); return report(3); },
    async CONFIGURATION_SET(args) { sent.push(['set', args]); },
  });
  const node = { manufacturerId: { value: 297 }, productTypeId: 7, productId: 1,
    CommandClass: { COMMAND_CLASS_CONFIGURATION: config } };
  return { config, node, sent };
}

test('volume accepts only the correct parameter, size and supported modes', () => {
  assert.equal(decodeVolume(report(1)), 'silent');
  assert.equal(decodeVolume({ ...report(2), 'Configuration Value': { type: 'Buffer', data: [2] } }), 'quiet');
  assert.equal(decodeVolume({ 'Parameter Number (Raw)': [1], 'Level (Raw)': [1], 'Configuration Value (Raw)': [3] }), 'loud');
  for (const wrong of [null, {}, report(0), report(4), report(255), { ...report(1), 'Parameter Number': 2 },
    { ...report(1), 'Configuration Value': [0, 1] }, { ...report(1), 'Configuration Value': '1' },
    { ...report(1), Level: { Size: 2 } }, { ...report(1), 'Level (Raw)': [2] }]) {
    assert.equal(decodeVolume(wrong), undefined);
  }
});

test('wrong module, unsupported transport and invalid modes never send commands', async () => {
  const { node, config, sent } = lock();
  for (const value of [undefined, null, 'unknown', '3', 1, 'LOUD', 'constructor', ['quiet']]) {
    await assert.rejects(setVolume(node, value, current), /Choose/);
  }
  for (const other of [null, { ...node, productId: 0 }, { ...node, productTypeId: 46881 }, { ...node, manufacturerId: 1 }]) {
    await assert.rejects(setVolume(other, 'silent', current), /unavailable/);
  }
  delete config.CONFIGURATION_GET;
  await assert.rejects(setVolume(node, 'silent', current), /unavailable/);
  assert.deepEqual(sent, []);
});

test('write exactly one byte to parameter 1 and confirm via GET for each mode', async () => {
  for (const [mode, value] of [['silent', 1], ['quiet', 2], ['loud', 3]]) {
    const { node, config, sent } = lock();
    let level = value === 3 ? 2 : 3;
    config.CONFIGURATION_GET = async args => { sent.push(['get', args]); return report(level); };
    config.CONFIGURATION_SET = async args => { sent.push(['set', args]); level = args['Configuration Value'][0]; };
    assert.equal(await setVolume(node, mode, current), mode);
    assert.equal(await setVolume(node, mode, current), mode);
    const get = ['get', { 'Parameter Number': 1 }];
    assert.deepEqual(sent, [get, ['set', { 'Parameter Number': 1, Level: { Size: 1, Default: false },
      'Configuration Value': Buffer.from([value]) }], get, get]);
    assert.equal(config.listenerCount('report'), 0);
  }
});

test('unreadable preflight or lost pairing stops before writing', async () => {
  const { config, node, sent } = lock();
  config.CONFIGURATION_GET = async () => ({ ...report(1), 'Parameter Number': 2 });
  await assert.rejects(setVolume(node, 'silent', current, 15), /could not read/);
  assert.equal(config.listenerCount('report'), 0);
  let paired = true;
  config.CONFIGURATION_GET = async () => { paired = false; return report(2); };
  await assert.rejects(setVolume(node, 'silent', () => paired), /paired lock changed/);
  assert.deepEqual(sent, []);
});

test('ignores other reports and accepts a delayed GET event after a transport error', async () => {
  const { config, node } = lock();
  config.CONFIGURATION_GET = async () => {
    config.emit('report', { name: 'OTHER' }, report(1));
    config.emit('report', { name: 'CONFIGURATION_REPORT' }, { ...report(1), 'Parameter Number': 3 });
    setImmediate(() => config.emit('report', { name: 'CONFIGURATION_REPORT' }, report(2)));
    throw new Error('Radio timeout');
  };
  assert.equal(await readVolume(node, current, 1000), 'quiet');
  assert.equal(config.listenerCount('report'), 0);
});

test('a missed SET acknowledgement and stale first read only retry GET', async () => {
  const { config, node } = lock();
  let writes = 0;
  const responses = [3, 3, 1];
  config.CONFIGURATION_GET = async () => report(responses.shift());
  config.CONFIGURATION_SET = async () => { writes++; throw new Error('Radio timeout'); };
  assert.equal(await setVolume(node, 'silent', current), 'silent');
  assert.equal(writes, 1);
  assert.equal(config.listenerCount('report'), 0);
});

test('an acknowledgement without matching read-back fails without repeating the write', async () => {
  const { node, sent } = lock();
  await assert.rejects(setVolume(node, 'silent', current), /did not confirm/);
  assert.deepEqual(sent.map(([command]) => command), ['get', 'set', 'get', 'get']);
});

test('an unanswered SET times out and is only confirmed by a subsequent matching live report', async () => {
  const { node, config } = lock();
  let writes = 0;
  config.CONFIGURATION_SET = () => {
    writes++;
    config.CONFIGURATION_GET = async () => report(1);
    return new Promise(() => {});
  };
  assert.equal(await setVolume(node, 'silent', current, 20), 'silent');
  assert.equal(writes, 1);
  assert.equal(config.listenerCount('report'), 0);
});
