# Yale Digital Lock household PINs

Development build 1.4.29 for Homey Pro on firmware 13.2.0 or later. The PIN manager and battery tracking are for the Yale Keyless Connected YD-01-CON with a Yale Z-Wave Module 2. The app ID is `com.yale.lock` and the driver ID is `YD01CON`.

**Validation status.** Earlier private same-ID updates retained the paired YD-01-CON and its saved Flows. Version 1.4.29 adds keypad volume control with read-back on the supported module. Verify this build on a paired Homey Pro before wider rollout. Confirm real PIN writes at the keypad with the door open.

## What the fork preserves

The public developer repository still has `master` at `3201e49cbcf0bb6bca284b3aa3e42b30b5d89653`, dated 16 February 2021. The App Store lists 1.4.3 and shows normal lock controls and “Unlocked by user” for the Keyless model. The Store listing exposes card names. The public snapshot supplies the exact IDs, settings, arguments and tokens used for the compatibility tests. I found no authoritative source for Store 1.4.3. [Public source](https://github.com/AutomateAsia/com.yale.lock) · [Yale Digital Lock App Store listing](https://homey.app/en-gb/app/com.yale.lock/Yale-Digital-Lock/)

The fork preserves the ten public driver IDs, `locked`, pairing identifiers, settings and secure inclusion. The Keyless Connected driver adds the battery capability to existing devices in place. The manifest preserves all twelve original custom trigger definitions. “Unlocked by user” still uses `user_unlocked` and emits the numeric `userid` token. The SDK 3 implementation uses Homey’s paired device Z-Wave API and applies the configured alarm severity in the two alarm Flow cards. Open **Household access** through Yale Digital Lock’s **App Settings**. [SDK 3 upgrade guide](https://apps.developer.homey.app/upgrade-guides/upgrading-to-sdk-v3) · [Homey guidance on compatibility](https://apps.developer.homey.app/guides/how-to-breaking-changes)

The manager queries slots 1–20 and shows **Free**, **Occupied**, **Unavailable**, **Unknown**, or **To check**. Each edit first reads the live status. Add requires Free, and Replace and Remove require Occupied. Add and Replace accept 4–10 digits and verify the exact PIN, including leading zeros. Remove clears one slot and requires a Free report for that slot. The app does not log, store or display existing PINs. Keep Z-Wave frame logging off during tests that involve real PINs. Use the securely paired Yale driver. [Homey Z-Wave SDK](https://apps.developer.homey.app/wireless/z-wave) · [Yale Keyless Connected manual](https://yalehome.co.uk/media/wysiwyg/Keyless-manual-2020-1.pdf)

Saved names appear when **Household access** opens. Use **Check all slots** to refresh occupancy and **Occupied** or **Free** to filter the list. Name a PIN as you add it, or select an occupied slot to **Save name** without changing the PIN. An empty name clears the label. Homey stores the name against the paired lock and slot number. If you reassign a slot directly at the keypad, update its label in Homey too.

If the keypad rejects a PIN, select its occupied slot and tap **Verify saved PIN**. Enter the digits privately in Homey. The app compares the lock’s live report and displays the outcome. **Check schedule** reads the same slot’s daily entry. Neither check writes to the lock. Keypad acceptance still requires an open-door physical check.

The view uses authenticated Homey app routes and independent short-lived approvals activated through Homey’s app-settings write permission. Each PIN update or rename consumes its own approval. App settings store a temporary approval marker unrelated to any PIN. Use Homey as an Owner or Manager. [Homey app API authentication](https://apps.developer.homey.app/advanced/web-api) · [Homey user roles](https://support.homey.app/hc/en-us/articles/360012615814-Add-and-manage-user-accounts-on-Homey)

## Keypad volume

Open the lock tile and go to **Settings → Advanced settings → Keypad volume**. Choose **Silent**, **Quiet** or **Loud** and save. Silent mutes ordinary keypad taps. Programming tones can still sound. Wake the keypad to check the result by ear. To restore the previous level, select it here before rolling back the app. The volume lives on the lock.

- **Set keypad volume** is a Then card for standard and Advanced Flows. Select a level. It reads the lock first, skips redundant writes and requires the lock to report the requested level before succeeding.
- **Check keypad volume** is an Advanced Flow Then card. It reads the lock, refreshes the device setting and returns **Keypad volume** (Silent, Quiet or Loud) and **Keypad is silent** (yes/no). Use it after a manual keypad change or when a write is uncertain. [Homey action tags](https://apps.developer.homey.app/the-basics/flow/tokens)
- The dropdown shows the last confirmed level. **Not verified** is the initial placeholder. The app reads the volume at startup on supported devices when no timed test is pending. It never applies a default volume during installation. If Homey says it is still checking, the app keeps listening for confirmation and updates the setting on a late match. Reopen Advanced settings and check the volume before repeating a change.
- Applies only to the securely paired module with identifiers `0x0129 / 0x0007 / 0x0001`. Configuration parameter 1 is one byte. Values 1, 2 and 3 mean Silent, Quiet and Loud respectively. Other Yale models can use the opposite order. [YD-01-CON Z-Wave parameters](https://manual.zwave.eu/backend/make.php?cert=ZC10-17115874&lang=en&sku=YD-01-CON) · [Yale volume instructions, page 18](https://yalehome.co.uk/media/wysiwyg/Keyless_Connected_V0.7.pdf#page=18)

## Build and validate on your computer

Open Terminal in the repository checkout. The app has no npm runtime dependencies. Use Node.js 24 for the pinned Homey CLI.

```sh
node --version
npm install --global homey@4.6.3
homey --version
npm ci
homey app build
homey app validate --level publish
npm test
node scripts/package-fingerprint.js
```

Homey CLI 4.6.3 passed build and publish validation. Run the tests with the built manifest present. GitHub CI runs the same checks and records the staged package fingerprint. [Homey CLI reference](https://apps.developer.homey.app/the-basics/getting-started/homey-cli)

## Before updating an existing Yale device

The CLI uses `clean: false` by default. Homey uses the existing app and driver IDs for device and Flow bindings. The CLI source has no client-side Store-version check in this path. Firmware can still enforce install rules, and Store 1.4.3 can differ from the public source. Homey’s Store update path uses higher version numbers for recovery builds. Acceptance of an in-place DevKit downgrade remains unverified. [Homey CLI install options](https://apps.developer.homey.app/the-basics/getting-started/homey-cli#install-a-homey-app) · [Athom’s app update guidance](https://apps.developer.homey.app/app-store/updates)

1. Confirm the selected Homey, installed Yale app version, original device UUID, driver ID, Z-Wave node ID and secure status. In Homey Developer Tools, use **Devices** and **Z-Wave** for the read-only baseline. Save the existing standard and Advanced Flow IDs and their Yale card bindings, including the `userid` tag in any action or condition that uses it.
2. Make a current Homey Pro backup while the installed Yale app and its pairing are still working. Athom documents coverage for devices, Flows and the Z-Wave network. Apps installed through developer tools are excluded from backup. A full restore affects the hub and uses the backup’s timestamp. [Athom backup contents](https://support.homey.app/hc/en-us/articles/12402204219164-Back-up-and-restore-Homey-Pro)
3. Keep a copy of the preceding build. For a recovery rehearsal, prepare the known-good code with a higher version and the same app and driver IDs. Verify both installs on a spare Homey with a Yale test pairing and representative Flows.

To capture only the matching Flow definitions locally, use `jq` with the original Homey device UUID. Run once with `phase=before` and again with `phase=after` following the update. Keep the files private.

```sh
yale_device_id='REPLACE_WITH_ORIGINAL_DEVICE_UUID'
phase=before
for endpoint in flow advancedflow; do
  homey api raw --path "/api/manager/flow/$endpoint" |
    jq -S --arg id "$yale_device_id" 'with_entries(select(.value | tostring |
      (contains($id) or contains("com.yale.lock"))))' > "$phase-$endpoint.json"
done
```

Compare with `diff -u before-flow.json after-flow.json` and `diff -u before-advancedflow.json after-advancedflow.json`. Review any change in card IDs, arguments, tokens or enabled/broken state. Match the device UUID and node ID separately. [Homey Web API](https://athombv.github.io/node-homey-api/)

## Install and verify

Run these commands from the repository checkout when ready to update the selected hub. Use the default install command and keep the original app and device in place. The `--clean` option deletes paired devices, userdata and settings.

```sh
homey login
homey select
homey select current
homey app install
homey api raw --path /api/manager/apps/app/com.yale.lock
```

Confirm the CLI success message, app version **1.4.29**, and enabled/running state. Check the same Yale tile, device UUID, `YD01CON` driver, node ID and paired security. Open the existing Flows and verify the same device, card and token bindings. With the door open, exercise normal lock/unlock, using both Homey and a known working keypad PIN, and confirm the tile updates and the relevant existing Flows still work. Use a harmless test Flow to observe `userid` if the existing Flows have other effects. Stop before entering any new PIN if a card, the tile or secure communication is missing. [Homey CLI install options](https://apps.developer.homey.app/the-basics/getting-started/homey-cli#install-a-homey-app) · [Homey Z-Wave security](https://support.homey.app/hc/en-us/articles/22063257283100-Z-Wave-security-in-Homey)

If no Yale device exists and the lock is still on SmartThings, use a working master PIN and the Yale module guide. With the door open, start exclusion on SmartThings, or use **Remove Any Node** in Homey Developer Tools if the old hub is unavailable, then enter `master PIN # → 4 # → 3 #` at the lock. Once the lock is unpaired, or if it was already unpaired, start Homey’s Yale Digital Lock **YD-01-CON Smart Living** inclusion, then enter `master PIN # → 4 # → 1 #`. If Homey asks for an S2 PIN, enter the digits from the module’s DSK label locally. Check secure inclusion and the Yale driver before trying the PIN form. If you already recovered the master PIN, use it. If it is still lost, check the reset instructions for your lock revision before moving it. A lock factory reset erases household PINs, cards, tags and fobs. [Yale Z-Wave Module 2 guide, Keyless Connected section](https://yalehome.co.uk/media/wysiwyg/Z-wave-module-manual.pdf) · [Yale Keyless support](https://yalehome.co.uk/support/product-support/keyless/)

## Test one household slot

1. Keep the door open and a known working credential available. In the Homey mobile app, open **More → Apps → Yale Digital Lock**, tap the gear and open **App Settings**. On Homey Web, open **Settings → Yale Digital Lock → Configure**. **Household access** selects your lock automatically when there is one. If there are several, choose the intended lock first. Tap **Check all slots**, or select a slot and tap **Check slot**. A scan stops on a communication error and shows which slots were checked. Check a slot again if its status is **Unknown** or **To check**. [Homey App Settings](https://apps.developer.homey.app/advanced/custom-views/app-settings)
2. Choose a slot that the lock reports as **Free** and that you know you can use for this test. Prefer a free slot from 1–10 for the first trial because Yale’s published remote example uses that range. Enter a temporary PIN and tap **Add PIN**. Wait for confirmation, enter the test PIN followed by `*` at the keypad and turn the outside knob. Confirm that the lock responds and “Unlocked by user” yields the expected numeric slot ID. Keep the test PIN private. [Yale Keyless Connected manual, p. 22](https://yalehome.co.uk/media/wysiwyg/Keyless-manual-2020-1.pdf)
3. Select the same slot and tap **Replace PIN**. Enter a different temporary PIN and tap **Save replacement PIN**, then confirm the slot in the prompt. Homey makes separate read-only checks if Add, Replace or Remove misses its initial confirmation. It waits briefly and tries up to three times when those checks are inconclusive. **New PIN verified** means the lock reported an exact match. If you see **Check the saved PIN**, select **Verify saved PIN** and enter the intended PIN to compare it with the lock’s current code. The comparison only reads the lock. Test the replacement with the door open and check the previous test PIN once. Confirm that your original working credential still works. [Yale Keyless support](https://yalehome.co.uk/support/product-support/keyless/)
4. Select the test slot again, tap **Remove PIN**, and confirm the slot number. Homey should report **Free**. With the door open, test the removed PIN once and verify that the original credential still works. If Homey cannot verify a change, a command may still have reached the lock. Recheck the slot and use the keypad before retrying. To clear the test slot locally if needed, wake the keypad, then enter `master PIN # → 2 # → 3 # → test slot #`. [Yale Keyless support](https://yalehome.co.uk/support/product-support/keyless/)

## Check support for timed PIN access

The YD-01-CON certification with fingerprint `0x0129 / 0x0007 / 0x0001` lists **Schedule Entry Lock v3**. Yale’s manual lists user schedules with the Z-Wave Module 2. Confirm the exact fingerprint and firmware of your paired hardware before drawing conclusions from that certification. A firmware version and secure inclusion details are visible under the device’s Z-Wave settings. [YD-01-CON certification data](https://manual.zwave.eu/backend/make.php?cert=ZC10-17115874&lang=en&sku=YD-01-CON) · [Yale Keyless Connected manual](https://yalehome.co.uk/media/wysiwyg/Keyless-manual-2020-1.pdf) · [Athom’s Z-Wave user manual](https://products.z-wavealliance.org/wp-content/uploads/products/80647/HomeyPro-Z-WaveUserManual-1.5.pdf)


1. Open **More → Apps → Yale Digital Lock → gear → App Settings** in the Homey mobile app. Expand **Timed PIN access** and tap **Check timed access**.
2. Copy the fingerprint, reported schedule slots and lock clock. Include the firmware version from the device’s Z-Wave settings. The check reads schedule capabilities and clock separately. When the clock does not yield a valid full report, it also probes Time and Date. All requests use the paired secure driver and leave PINs, schedules and clock settings untouched.
3. A positive slot count means the lock advertised that schedule type. Look for the corresponding read and write commands to be exposed by Homey. Zero means the lock reported no slots of that type. If Homey shows **Unavailable** or **No readable reply**, the check did not confirm support. Try again with the lock reachable. The combined date and time is reported over Z-Wave as UTC.
4. If this module reports a stale clock, select **Sync lock clock** and confirm. This can shift when any existing timed rules apply. Homey sends its current time once and asks the lock to report it back. If the change is unverified, read the clock again before retrying. The check and sync leave the user codes and schedule entries in place.
5. Once native schedule writing is supported, verify one temporary PIN with the door open and an independent way in. Confirm entry inside the chosen window and rejection outside it while Homey is offline. Confirm that your usual PIN still works. The keypad test verifies lock-side enforcement.

The diagnostic reports schedule support. Homey access windows still require live evidence that the relevant commands work on the paired Yale. For a one-off visit, Yale documents a **24-hour visitor PIN** under **Set/Delete One Day Code**. [Yale Keyless Connected manual, p. 11](https://yalehome.co.uk/media/wysiwyg/Keyless-manual-2020-1.pdf)

### Test one temporary PIN

Keep the door open with another way in. In **Timed PIN access**, select **Check test slot** and confirm slot 20 is free. Enter a fresh PIN and choose **Start timed test**. Homey requires an empty slot and schedule, and checks that the lock's UTC and UK local clocks both agree within five seconds. Start the test after midnight or a UK clock change if the entire test will cross that boundary.

Homey programs the lock to end the window one minute earlier than the displayed cutoff. This tests the possibility that the lock includes its programmed end minute. Continue after **Lock read-back matched** appears. The app shows the end time sent to the lock and the UK keypad check times.

1. Try before the displayed start. Expect rejection.
2. Try inside the window. Expect acceptance.
3. Try 20 seconds before the displayed cutoff. Expect acceptance.
4. Try 20 seconds after the displayed cutoff. Expect rejection.

Record the result of each attempt before clearing the PIN. Let the lock relock between attempts. If the PIN works after cutoff, end the test and record when it happened. Check that your usual PIN still grants entry after cleanup.

Re-enter the temporary PIN and choose **End test and clear slot 20** after the last attempt. Homey also tries automatically two minutes after the window closes. End the test immediately if it behaves unexpectedly. After a restart, Homey can finish cleanup automatically if the lock reports that the PIN is already clear. If the lock still reports a PIN, Homey posts a Timeline notice. Open **Check test slot**, re-enter the temporary PIN privately, and select **End test**. If you need to remove it at the keypad, use the Yale master PIN menu **Delete User Code** for slot 20 only, then recheck the slot and schedule in Homey. Clock corrections are paused until cleanup is verified. [Yale Keyless support](https://yalehome.co.uk/support/product-support/keyless/)

### Verify recovery before enabling recurring access

- With the door open and a known working credential available, interrupt a separate slot 20 pilot by restarting the app on a test hub. Check for a cleanup notice if the temporary PIN remains. Re-enter the PIN privately when prompted and confirm that both the PIN and schedule are clear. Verify the household PINs afterwards.
- Repeat the scheduled acceptance checks in GMT and BST and with Homey offline. Record the exact keypad times, the result after a normal battery change, and whether add, replace or remove changes the schedule on that firmware.
- On a test hub, verify that Owner and Manager accounts with app-setting access can use the PIN manager and that accounts without it cannot approve PIN changes. Check pairing, Flow bindings and one numeric `userid` event after the update. [Homey account roles](https://support.homey.app/hc/en-us/articles/360012615814-Add-and-manage-user-accounts-on-Homey)

## Check the last attempt and lock health

In **Lock health → Check last PIN attempt**, look for the stage, send outcome and lock read-back. Homey keeps only the latest diagnostic in memory and omits the digits. Send confirmation and an exact PIN match are separate. Use a free slot between 2 and 10 for the first plain PIN write test if slot 1 is occupied. Confirm that the temporary PIN works with the door open, then remove it and verify cleanup before starting the timed test. Use **Read battery and clock** for timestamped readings. Homey labels a reading as **Last verified** if a fresh check fails.

## Track battery health

In Homey Dashboards, add **Yale lock battery** from the Apps tab and select the existing Keyless lock. The widget displays the last verified report and its time in Homey’s timezone. It marks readings older than 48 hours as stale. Battery percentage is the lock’s estimate for the four AA batteries together. Homey Insights starts recording the battery capability when the lock reports a percentage after the update. A saved reading from the previous build can appear on the widget with its original time. [Homey Dashboards](https://support.homey.app/hc/en-us/articles/16732145289116-Create-and-manage-Homey-Dashboards) · [Homey battery capabilities](https://apps.developer.homey.app/the-basics/devices/best-practices/battery-status)

Homey listens for battery reports and checks the pack about once a day and after a reported power-up. It defers a background check during an active PIN operation or supervised window and resumes even if the test is waiting for cleanup. **Read battery and clock** requests an on-demand reading. The widget refreshes from the saved report. An explicit low-battery report from the lock adds a Timeline alert. A new reading above 20% re-arms the alert after a low-battery episode. The original Yale **Battery alarm** Flow retains its severity options.

After installing in place, check the existing device and Flows, then read the battery from App Settings. Confirm that the dashboard time and value match and that the battery capability is available in Insights. Check the Timeline alert against a genuine low-battery report when one occurs.

## Trigger a Flow from a named slot

Save a name for an occupied slot and choose **Unlocked by a named keypad slot** as your Flow trigger. Use **Slot name** or numeric **User ID** in a notification. To act for only one person, filter by **User ID** so renaming the slot does not affect the filter. The existing **Unlocked by user** card still emits its numeric **User ID**. Home Assistant’s Z-Wave examples show how to use keypad events and slot IDs in automations. [Home Assistant Z-Wave events](https://www.home-assistant.io/integrations/zwave_js/#events)

### Set up front-door Flows

| Flow | Homey setup |
| --- | --- |
| Named unlock in the Timeline | **Unlocked by a named keypad slot** → Create a Timeline notification using the **Slot name** tag. Use wording such as “The Yale unlocked with [Slot name]’s PIN.” |
| Yale still unlocked | **Unlocked for duration** set to two minutes → Check that the Yale is still unlocked → Create a Timeline notification. |
| Front door ajar | On a contact sensor fitted to the same physical door, choose **Contact alarm turned on for duration** and set it to two minutes → Check that the contact alarm is still on → Create a Timeline notification. |
| Front door check when everyone leaves | In Advanced Flow, use **The last person left home**. If the contact alarm is on, report that the door is ajar. From the other branch, check whether the Yale is unlocked and report that the door is closed but unlocked. |
| Critical battery push | **The battery alarm is set off** with **Critically Low Battery** selected → Send a push notification to the Homey account that should receive it. |

Select the paired devices and notification recipient in your own Homey. The door reminders use the lock and contact readings independently. Check reset-on-relock at the door and verify the critical-battery push when the lock reports that alarm. [Homey Flow](https://support.homey.app/hc/en-us/articles/360009669174-Create-your-first-Flow) · [Homey Advanced Flow](https://homey.app/en-us/features/advanced-flow/)

This build shows the last verified daily schedule for each checked slot. Recurring edits require keypad checks on this module in GMT and BST and a clock recovery test after battery replacement. The app is designed for one window within a day on the chosen weekdays. The lock must enforce it even with Homey offline. Homey reports the module's advertised count separately from the one schedule entry the app checks. [Keymaster access windows](https://github.com/FutureTense/keymaster) · [Yale model certification](https://manual.zwave.eu/backend/make.php?cert=ZC10-17115874&lang=en&sku=YD-01-CON)

The supervised cutoff pilot tests whether an earlier programmed end can support a weekly schedule such as Tuesday from 10 am to noon UK time. Verify the keypad result in GMT and BST and with Homey offline before enabling recurring edits. Verify PIN and schedule cleanup, including recovery after an app restart. At the next normal battery replacement, verify a fresh battery reading, clock recovery and household PIN operation.

### Keep the lock clock in sync

Open **Timed PIN access → Enable automatic sync** and confirm. Homey saves this choice for the selected lock. It reads the clock when enabled, after the app starts, about ten seconds after a reported lock power-up, and every six hours. Homey only writes its current UTC time when the lock reports more than one minute of drift. If the first read fails it tries again about a minute later. If a write cannot be verified immediately, Homey waits and reads again without repeating the write. The settings page shows the result and time of the most recent automatic check. Use **Disable automatic sync** to stop background checks.

After replacing batteries, open **Check timed access** to confirm the lock clock. Use **Sync lock clock** if it has gone stale and the automatic check has not run. The certification for the Keyless Connected says that changing batteries preserves user codes and settings. Yale documents clock loss on power-off for related Z-Wave locks. The power-up report on the exact Keyless hardware still needs a battery-change test. [YD-01-CON certification data](https://manual.zwave.eu/backend/make.php?cert=ZC10-17115874&lang=en&sku=YD-01-CON) · [Yale Z-Wave Plus Integrators Guide](https://support.getvera.com/hc/en-us/article_attachments/360040421394)

## Firmware availability

Homey can install firmware that a compatible Z-Wave driver offers. You start it manually from **More → Settings → Device Updates** or the device’s **Maintenance** settings. This fork has no matched Yale firmware image to offer. The reference certification for the Z-Wave Plus YD-01-CON omits the usual Firmware Update Meta Data command class, and Yale’s Keyless support page does not publish a matching update. Treat a future Yale release as eligible only when it explicitly matches the reported hardware and supports an update through Homey. [Homey device updates](https://support.homey.app/hc/en-us/articles/27220629667356-Update-your-devices-in-Homey) · [Yale Keyless support](https://yalehome.co.uk/support/product-support/keyless/) · [YD-01-CON certification data](https://manual.zwave.eu/backend/make.php?cert=ZC10-17115874&lang=en&sku=YD-01-CON)

## Roll back while keeping Homey data

Keep your previous private source ZIP if you installed an older private build. If your hub accepts an in-place downgrade to that build, run the same default install command from its extracted directory and recheck the device and Flow IDs. PIN changes are stored on the lock and survive an app rollback.

**In-place Store rollback, if supported on your hub.** Keep the app and device installed. Use the Store to install the original app again on the same hub if it offers an in-place install. The Homey Web API also documents the versioned Store install request below. The endpoint alone does not establish that a development build can be replaced by an older Store build. Use this path after verifying it on the spare hub or with Athom.

```sh
homey select current
homey api raw -X POST --path /api/manager/apps/store \
  --body '{"id":"com.yale.lock","version":"1.4.3","waitForInstall":true}'
homey api raw --path /api/manager/apps/app/com.yale.lock
```

Verify Store version **1.4.3**, the original device UUID and node ID, and both kinds of Flow bindings. If the Store refuses or the device disappears, stop before uninstalling, deleting, excluding or resetting the lock. Use the pre-change Homey backup and Athom’s restore process only as a deliberate whole-hub recovery. A restore recovers the backed-up Homey state and requires rechecking it afterwards. Clean up PINs separately on the keypad. [Homey Store install API](https://athombv.github.io/node-homey-api/HomeyAPIV3Local.ManagerApps.html#installFromAppStore) · [Athom restore instructions](https://support.homey.app/hc/en-us/articles/11398378003740-Restore-a-backup-on-Homey-Pro)
