'use strict';

const { createHash } = require('node:crypto');

async function getBatteryWidgetLocks(homey) {
  const driver = homey.drivers.getDriver('YD01CON');
  await driver.ready();
  return driver.getDevices().flatMap(device => {
    const data = device.getData();
    const identity = data?.token ?? data?.id;
    if (!(typeof identity === 'string' && identity.length) && !Number.isInteger(identity)) return [];
    const id = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    return [{ id, device }];
  });
}

module.exports = { getBatteryWidgetLocks };
