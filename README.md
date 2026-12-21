Yale Digital Lock

Adds support for Yale Digital Locks

### Keyless Connected keypad volume

On a supported YD-01-CON, open the lock tile and choose **Settings → Advanced settings → Keypad volume**. Choose **Silent**, **Quiet** or **Loud**. Silent mutes ordinary keypad taps. Programming tones may still sound.

- Use **Set keypad volume** in a standard or Advanced Flow to change the level. Homey reads the current level first, skips unnecessary writes and checks the result on the lock.
- Use **Check keypad volume** in Advanced Flow to refresh the setting after a manual change. It returns the current level and a yes/no **Keypad is silent** tag.
- **Not verified** is the initial placeholder. If a change is still being checked, reopen Advanced settings after a few seconds or run the check action before trying again.

Only the securely paired Z-Wave module with identifiers `0x0129 / 0x0007 / 0x0001` supports these controls in this driver. See [YD-01-CON configuration parameter 1](https://manual.zwave.eu/backend/make.php?cert=ZC10-17115874&lang=en&sku=YD-01-CON) and [Yale’s volume instructions on page 18](https://yalehome.co.uk/media/wysiwyg/Keyless_Connected_V0.7.pdf#page=18).

Note
1. YDM3168, YKFCON, YD-01-CON, YDCONL1 (Connexis L1) and YDR446 was added based on request on Github. We do not have the lock for testing. Please log the issues to https://github.com/AutomateAsia/com.yale.lock
2. YFM40, YDM3168 and YDM4109 does not send status update upon locking by thumbturn. This is not a Homey issue as they behave the same as the Z-Wave hub like Vera and FIBARO.
3. Fingerprint unlock does not send status update to any Z-Wave hub. This is not a Homey issue as they behave the same as the Z-Wave hub like Vera and FIBARO.
4. The polling on fixed interval (60s) previously to address point 3 and 4 has been removed as it drains battery on certain models. The setting page will be make available in following releases.
5. Refer to https://h4sh.automate.asia/blogs/guides-and-reviews/decoding-yale-z-Wave-lock-with-homey for more technical details.


Supported Triggers
1. Lock/Unlock by thumb turn (for YDM4109, YDM3168 and YFM40, the lock does not seems to send status update on locking by thumbturn)
2. Lock/Unlock by touchpad
3. Unlock by specific user pin (the lock does not send status update for fingerprint unlock)
4. Lock/Unlock by button (only for YDD424)
5. Autolocked (only for locks that have mechanism to detect door closed, i.e YDD424 has a magnet, YFM40, YDM3168 and YDM4109 has a spring latch)
6. Tamper alarm
7. Battery alarm (Based on Yale's standard 3 levels of battery reporting, not by battery %)
