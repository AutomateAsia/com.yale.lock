'use strict';

const Homey = require('homey');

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
    this.log('Yale Digital Lock is running.');
  }
};
