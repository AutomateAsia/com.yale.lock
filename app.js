'use strict';

const Homey = require('homey');
const { getBatteryWidgetLocks } = require('./lib/battery-widget');

module.exports = class YaleDigitalLockApp extends Homey.App {
  onInit() {
    for (const id of ['tamper_alarm', 'battery_alarm']) {
      this.homey.flow.getDeviceTriggerCard(id).registerRunListener((args, state) =>
        typeof state?.alarmtype === 'string' && args?.alarmtype === state.alarmtype);
    }
    this.homey.flow.getActionCard('set_keypad_volume').registerRunListener(async ({ device, volume }) => {
      await device.setKeypadVolume(volume);
      return true;
    });
    this.homey.flow.getActionCard('check_keypad_volume').registerRunListener(async ({ device }) => {
      const mode = await device.checkKeypadVolume();
      return { volume: mode[0].toUpperCase() + mode.slice(1), silent: mode === 'silent' };
    });
    this.homey.dashboards.getWidget('lock-battery').registerSettingAutocompleteListener('lock', async query => {
      const devices = await getBatteryWidgetLocks(this.homey);
      const needle = query.trim().toLowerCase();
      return devices.map(({ id, device }) => ({ id, name: device.getName() }))
        .filter(({ name }) => name.toLowerCase().includes(needle));
    });
    this.log('Yale Digital Lock is running.');
  }
};
