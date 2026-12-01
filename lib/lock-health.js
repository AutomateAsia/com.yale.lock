'use strict';

const { readReport } = require('./zwave-report');

function decodeBattery(report) {
  const raw = report?.['Battery Level (Raw)'] ?? report?.['Battery Level'] ?? report?.level;
  const bytes = raw?.type === 'Buffer' ? raw.data : raw;
  const value = bytes?.length === 1 ? bytes[0] : raw;
  if (value === 0xff || value === 'Low Battery Warning') return { low: true };
  if (Number.isInteger(value) && value >= 0 && value <= 100) return { percent: value };
}

async function readBattery(node) {
  if (!node) return { state: 'unreadable' };
  const battery = node?.CommandClass?.COMMAND_CLASS_BATTERY;
  if (typeof battery?.BATTERY_GET !== 'function') return { state: 'not-exposed' };
  try {
    const result = await readReport(battery, 'BATTERY_GET', 'BATTERY_REPORT', {}, decodeBattery, 4_000);
    return { state: 'reported', ...result, checkedAt: Date.now() };
  } catch {
    return { state: 'unreadable' };
  }
}

function clockHealth(report, checkedAt = Date.now()) {
  if (!report) return { state: 'unreadable' };
  if (report.state !== 'reported') return { state: report.state };
  const reportedAt = Date.parse(report.value.replace(' ', 'T') + 'Z');
  return { state: 'reported', driftSeconds: Math.round((reportedAt - checkedAt) / 1000), checkedAt };
}

module.exports = { clockHealth, decodeBattery, readBattery };
