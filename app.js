'use strict';

const Homey = require('homey');

module.exports = class YaleDigitalLockApp extends Homey.App {
  onInit() {
    for (const id of ['tamper_alarm', 'battery_alarm']) {
      this.homey.flow.getDeviceTriggerCard(id).registerRunListener((args, state) =>
        typeof state?.alarmtype === 'string' && args?.alarmtype === state.alarmtype);
    }
    this.log('Yale Digital Lock is running.');
  }
};
