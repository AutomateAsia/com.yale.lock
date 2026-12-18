'use strict';

const { fingerprint, integerField, readReport } = require('./zwave-report');

// ZC10-17115874. Other Yale models can reverse the meanings of 1 and 3.
const MODES = ['silent', 'quiet', 'loud'];
const PARAMETER = 1;
const TIMEOUT_MS = 4_000;
const ACK_WAIT_MS = 750;

function supportsVolume(node) {
  const config = node?.CommandClass?.COMMAND_CLASS_CONFIGURATION;
  return Boolean(config && fingerprint(node) === '0x0129 / 0x0007 / 0x0001'
    && typeof config.CONFIGURATION_GET === 'function' && typeof config.CONFIGURATION_SET === 'function');
}

function decodeVolume(report) {
  if (integerField(report, ['Parameter Number'], 1) !== PARAMETER) return;
  if (report.Level?.Size !== undefined && integerField(report.Level, ['Size'], 1) !== 1) return;
  const rawLevel = integerField(report, ['Level (Raw)'], 1);
  if (rawLevel !== null && (rawLevel & 7) !== 1) return;
  const value = integerField(report, ['Configuration Value'], 1);
  return MODES[value - 1];
}

function assertCurrent(node, isCurrent) {
  if (!supportsVolume(node)) throw new Error('Keypad volume is unavailable on this Yale module.');
  if (!isCurrent()) throw new Error('The paired lock changed. Check the keypad volume again.');
}

async function readVolume(node, isCurrent, timeoutMs = TIMEOUT_MS) {
  assertCurrent(node, isCurrent);
  const mode = await readReport(node.CommandClass.COMMAND_CLASS_CONFIGURATION,
    'CONFIGURATION_GET', 'CONFIGURATION_REPORT', { 'Parameter Number': PARAMETER }, decodeVolume, timeoutMs)
    .catch(() => undefined);
  assertCurrent(node, isCurrent);
  if (!mode) throw new Error('Homey could not read the keypad volume. Try again.');
  return mode;
}

async function setVolume(node, mode, isCurrent, timeoutMs = TIMEOUT_MS) {
  if (!MODES.includes(mode)) throw new Error('Choose Silent, Quiet or Loud.');
  // Require a valid live reading before any write. A repeated Flow can be a read-only check.
  if (await readVolume(node, isCurrent, timeoutMs) === mode) return mode;
  assertCurrent(node, isCurrent);
  const config = node.CommandClass.COMMAND_CLASS_CONFIGURATION;
  // Queue a read promptly even if the sleepy module takes seconds to acknowledge SET.
  let timer;
  try {
    await Promise.race([
      config.CONFIGURATION_SET({
        'Parameter Number': PARAMETER,
        Level: { Size: 1, Default: false },
        'Configuration Value': Buffer.from([MODES.indexOf(mode) + 1]),
      }),
      new Promise(resolve => { timer = setTimeout(resolve, Math.min(timeoutMs, ACK_WAIT_MS)); }),
    ]);
  } catch {
    // A command can reach the lock even if its acknowledgement never reaches Homey.
  } finally {
    clearTimeout(timer);
  }

  // Retry only the read. An acknowledgement or cached Homey setting cannot confirm a change.
  for (const delay of [0, 500]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    assertCurrent(node, isCurrent);
    // The first GET may wait behind the outstanding SET on Homey’s radio queue.
    const actual = await readVolume(node, isCurrent, delay ? timeoutMs : timeoutMs * 1.5).catch(() => undefined);
    if (actual === mode) return mode;
  }
  throw new Error('The lock did not confirm the requested keypad volume. Check the volume before trying again.');
}

module.exports = { supportsVolume, decodeVolume, readVolume, setVolume };
