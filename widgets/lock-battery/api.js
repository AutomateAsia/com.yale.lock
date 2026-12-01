'use strict';

const { getBatteryWidgetLocks } = require('../../lib/battery-widget');

module.exports = {
  async getReading({ homey, params }) {
    const entry = (await getBatteryWidgetLocks(homey)).find(item => item.id === params.deviceId);
    if (!entry) return { found: false };

    const { device } = entry;
    const health = device.getVerifiedHealth();
    const { battery } = health;
    return {
      found: true,
      name: device.getName(),
      timezone: homey.clock.getTimezone(),
      reading: battery?.state === 'reported' && Number.isSafeInteger(battery.checkedAt) ? {
        percent: Number.isInteger(battery.percent) ? battery.percent : null,
        low: battery.low === true || health.lowBattery === true,
        checkedAt: battery.checkedAt,
      } : null,
    };
  },
};
