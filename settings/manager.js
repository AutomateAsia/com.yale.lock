'use strict';

async function onHomeyReady(Homey) {
  const get = id => document.getElementById('yale-' + id);
  const lock = get('lock');
  const scan = get('scan');
  const list = get('slots');
  const editor = get('editor');
  const selection = get('selection');
  const form = get('pin-form');
  const name = get('name');
  const pin = get('pin');
  const check = get('check');
  const verify = get('verify');
  const slotSchedule = get('slot-schedule');
  const schedulePanel = get('schedule-panel');
  const scheduleResult = get('schedule-result');
  const scheduleLast = get('schedule-last');
  const scheduleForm = get('schedule-form');
  const scheduleStart = get('schedule-start');
  const scheduleEnd = get('schedule-end');
  const scheduleClear = get('schedule-clear');
  const scheduleDays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const dayFields = scheduleDays.map((_, index) => get('day-' + index));
  const save = get('save');
  const replace = get('replace');
  const remove = get('remove');
  const cancel = get('cancel');
  const back = get('back');
  const message = get('message');
  const feedback = get('feedback');
  const replacementResult = get('replacement-result');
  const replacementTitle = get('replacement-title');
  const replacementDetail = get('replacement-detail');
  const replacementVerify = get('replacement-verify');
  const timedCheck = get('timed-check');
  const timedResult = get('timed-result');
  const clockSync = get('clock-sync');
  const clockMaintenancePanel = get('clock-maintenance');
  const clockMaintenanceToggle = get('clock-maintenance-toggle');
  const clockMaintenanceStatus = get('clock-maintenance-status');
  const healthCheck = get('health-check');
  const healthResult = get('health-result');
  const writeCheck = get('write-check');
  const writeResult = get('write-result');
  const pilotCheck = get('pilot-check');
  const pilotForm = get('pilot-form');
  const pilotPin = get('pilot-pin');
  const pilotAction = get('pilot-action');
  const pilotStatus = get('pilot-status');
  const pilotPlan = get('pilot-plan');
  const labels = { unchecked: 'To check', occupied: 'Occupied', free: 'Free', unknown: 'Unknown', unavailable: 'Unavailable' };
  const rows = { unchecked: 'Check slot to see status', occupied: 'No name', free: 'Available for a new PIN', unknown: 'Check again', unavailable: 'Slot unavailable' };
  const filters = ['all', 'occupied', 'free'];
  const slots = new Map();
  const namesByLock = new Map();
  const nameDraftsByLock = new Map();
  const clockMaintenanceByLock = new Map();
  let selected = null;
  let filter = 'all';
  let replacing = false;
  let verifying = false;
  let replacementState;
  let currentSchedule;
  let busy = false;
  let scanning = false;
  let stopScan = false;
  let readSession;
  let pilotState;

  function api(path, body) {
    return new Promise((resolve, reject) => {
      Homey.api('POST', path, body, (error, result) => error ? reject(error) : resolve(result));
    });
  }

  async function authorize(scope) {
    const { proof, settingKey, grant } = await api('/household-pins/session', { scope });
    await new Promise((resolve, reject) => {
      Homey.set(settingKey, grant, error => error ? reject(error) : resolve());
    });
    return { proof, issuedAt: Date.now() };
  }

  async function read(operation, data) {
    if (!readSession || Date.now() - readSession.issuedAt >= 4 * 60 * 1000) readSession = await authorize('read');
    const request = { operation, lock: lock.value, ...data };
    const result = await api('/household-pins', { ...request, proof: readSession.proof });
    if (result.code === 'pin-session-expired') {
      readSession = await authorize('read');
      return api('/household-pins', { ...request, proof: readSession.proof });
    }
    return result;
  }

  function confirm(message) {
    return new Promise((resolve, reject) => {
      Homey.confirm(message, (error, accepted) => error ? reject(error) : resolve(accepted));
    });
  }

  function resetEditor() {
    replacing = false;
    verifying = false;
    pin.value = '';
    name.value = nameDraftsByLock.get(lock.value)?.get(selected) ?? slots.get(selected)?.name ?? '';
  }

  function resetSlots() {
    const names = namesByLock.get(lock.value);
    for (const [number, slot] of slots) {
      slot.status = 'unchecked';
      slot.name = names?.[number] ?? '';
    }
  }

  function selectSlot(number) {
    selected = number;
    resetEditor();
    clearReplacementResult();
    schedulePanel.hidden = true;
    feedback.textContent = '';
    render();
    if (window.matchMedia('(max-width: 719px)').matches) editor.scrollIntoView({ block: 'start' });
    selection.focus({ preventScroll: true });
  }

  function clearReplacementResult() {
    replacementState = undefined;
    replacementResult.hidden = true;
  }

  function showReplacementResult(state, title, detail) {
    replacementState = state;
    replacementResult.setAttribute('data-state', state);
    replacementResult.hidden = false;
    replacementTitle.textContent = title;
    replacementDetail.textContent = detail;
  }

  function focusReplacementResult() {
    replacementResult.scrollIntoView({ block: 'nearest' });
    replacementTitle.focus({ preventScroll: true });
  }

  function span(className, text = '') {
    const item = document.createElement('span');
    item.className = className;
    item.textContent = text;
    return item;
  }

  for (let number = 1; number <= 20; number += 1) {
    const button = document.createElement('button');
    const title = span('slot-name');
    const badge = span('slot-state');
    button.type = 'button';
    button.className = 'slot-row';
    button.append(span('slot-number', String(number).padStart(2, '0')), title, badge);
    list.append(button);
    slots.set(number, { button, title, badge, status: 'unchecked', name: '' });
    button.addEventListener('click', () => { if (!busy) selectSlot(number); });
  }

  function renderSlots() {
    const counts = { occupied: 0, free: 0, unchecked: 0 };
    let visible = 0;
    for (const [number, slot] of slots) {
      const { button, title, badge, status, name } = slot;
      const countKey = status === 'occupied' || status === 'free' ? status : 'unchecked';
      counts[countKey] += 1;
      title.textContent = name || rows[status];
      badge.textContent = labels[status];
      badge.className = 'slot-state ' + status;
      button.setAttribute('aria-label', `Slot ${number}, ${name ? name + ', ' : ''}${labels[status]}`);
      button.setAttribute('aria-pressed', String(selected === number));
      button.disabled = busy;
      button.hidden = filter !== 'all' && status !== filter;
      if (!button.hidden) visible += 1;
    }
    for (const [kind, count] of Object.entries(counts)) get(kind + '-count').textContent = String(count);
    for (const kind of filters) {
      const button = get('filter-' + kind);
      button.setAttribute('aria-pressed', String(filter === kind));
      button.disabled = busy;
    }
    const empty = get('empty');
    empty.hidden = visible > 0;
    if (visible === 0) {
      empty.textContent = `No ${filter} slots found.` + (counts.unchecked ? ' Check remaining slots to see more.' : '');
    }
  }

  function renderEditor() {
    const slot = slots.get(selected);
    const status = slot?.status;
    const occupied = status === 'occupied';
    const free = status === 'free';
    const pinVisible = free || replacing || verifying;
    editor.className = 'panel editor' + (slot ? ' selected' : '');
    get('slot-number').hidden = !slot;
    get('slot-number').textContent = slot ? `Slot ${selected} · ${labels[status]}` : '';
    selection.textContent = occupied ? slot.name || 'Name this PIN'
      : free ? 'Add a PIN' : slot ? 'Check this slot' : 'Manage a slot';
    get('description').textContent = verifying ? 'Compare the PIN you enter with the code the lock reports.' : occupied
      ? 'The name is saved in Homey for this slot.'
      : free ? 'Give this PIN a name so you can find it later.'
        : slot ? 'Read the slot from the lock to see the available actions.'
          : 'Select a slot to check its status or make a change.';
    get('name-label').textContent = pinVisible ? 'Name (optional)' : 'Name';
    get('name-field').hidden = verifying;
    form.hidden = !occupied && !free && !verifying;
    get('pin-field').hidden = !pinVisible;
    get('pin-label').textContent = verifying ? 'PIN to check' : 'New PIN';
    get('pin-hint').textContent = verifying ? 'Enter the 4–10 digits you used at the keypad.' : '4–10 digits. Test at the keypad with the door open.';
    pin.required = pinVisible;
    save.textContent = verifying ? 'Check PIN' : replacing ? 'Save replacement PIN' : free ? 'Add PIN' : 'Save name';
    cancel.hidden = !replacing && !verifying;
    get('slot-actions').hidden = !slot || pinVisible;
    slotSchedule.hidden = replace.hidden = remove.hidden = !occupied;
    replacementVerify.hidden = replacementState !== 'check' || verifying;
    replacementVerify.disabled = busy;
    verify.hidden = !occupied || !replacementVerify.hidden;
    back.hidden = !slot;
    for (const control of [check, verify, slotSchedule, replace, remove, name, pin, save, cancel, back]) control.disabled = busy;
  }

  function render() {
    renderSlots();
    renderEditor();
    scan.textContent = scanning ? 'Stop checking' : 'Check all slots';
    scan.disabled = busy && (!scanning || stopScan);
    lock.disabled = timedCheck.disabled = clockSync.disabled = busy;
    clockMaintenanceToggle.disabled = busy;
    healthCheck.disabled = busy;
    get('schedule-fields').disabled = get('schedule-save').disabled = scheduleClear.disabled = busy;
    pilotCheck.disabled = pilotPin.disabled = pilotAction.disabled = busy;
  }

  function showPilot(result) {
    pilotState = result.state;
    pilotForm.hidden = !['available', 'ready', 'cleanup-needed'].includes(pilotState);
    pilotPlan.hidden = true;
    pilotPlan.textContent = '';
    const cleanupWithoutPin = pilotState === 'cleanup-needed' && result.pinRequired === false;
    pilotPin.hidden = get('pilot-pin-label').hidden = cleanupWithoutPin;
    pilotPin.required = !cleanupWithoutPin;
    pilotAction.textContent = pilotState === 'available' ? 'Start timed test' : 'End test and clear slot 20';
    if (result.error) pilotStatus.textContent = result.error;
    else if (pilotState === 'available') pilotStatus.textContent = 'Slot 20 and its test schedule are free.';
    else if (pilotState === 'cleared') pilotStatus.textContent = 'Homey confirmed slot 20 is free and its test schedule is empty.';
    else if (pilotState === 'preparing') pilotStatus.textContent = 'Homey is still verifying the temporary PIN and schedule. Check the test slot again before using the keypad.';
    else if (pilotState === 'ready') {
      const time = new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Europe/London', timeZoneName: 'short',
      }).format;
      const { startAt, endAt, programmedEndAt, cleanupAt } = result;
      const programmed = programmedEndAt ? ` Yale received ${time(programmedEndAt)} as the end time for this test.` : '';
      pilotStatus.textContent = `Lock read-back matched. Test window ${time(startAt)} to ${time(endAt)}.${programmed} Keep the door open and let the lock relock between attempts.`;
      const steps = [
        [startAt - 25_000, 'Try before the window. Expect rejection.'],
        [startAt + 60_000, 'Try inside the window. Expect acceptance.'],
        [endAt - 20_000, 'Try just before the displayed cutoff. Expect acceptance.'],
        [endAt + 20_000, 'Try just after the displayed cutoff. Expect rejection. Verify cleanup after this attempt.'],
        [cleanupAt, 'Automatic cleanup is due while Homey is running.'],
      ];
      for (const [at, instruction] of steps) {
        const step = document.createElement('li');
        step.textContent = `${time(at)} · ${instruction}`;
        pilotPlan.append(step);
      }
      pilotPlan.hidden = false;
    } else {
      const code = { free: 'Slot 20 PIN is clear.', occupied: 'Slot 20 still has a PIN.' }[result.codeStatus]
        ?? 'Homey could not verify the PIN status.';
      const schedule = { empty: 'The test schedule is clear.', test: 'The test schedule is still on the lock.',
        different: 'The lock reports a different schedule. Homey leaves it in place.' }[result.scheduleStatus]
        ?? 'Homey could not verify the schedule.';
      const instruction = result.pinRequired ? 'Re-enter the temporary test PIN and end the test.'
        : result.codeStatus === 'free' ? 'End the test to finish verification.' : 'Check the test slot again when the lock is reachable.';
      pilotStatus.textContent = [code, schedule, instruction].join(' ');
    }
  }

  function showClockMaintenance(maintenance) {
    clockMaintenanceByLock.set(lock.value, maintenance);
    clockMaintenancePanel.hidden = !maintenance?.available && !maintenance?.enabled;
    if (clockMaintenancePanel.hidden) return;
    clockMaintenanceToggle.textContent = maintenance.enabled ? 'Disable automatic sync' : 'Enable automatic sync';
    const check = maintenance.lastCheck;
    const statuses = {
      current: 'Clock within one minute of Homey',
      synchronised: 'Clock synchronised and verified',
      unreadable: 'Homey could not read the lock clock',
      unverified: 'Homey could not verify the clock change',
    };
    clockMaintenanceStatus.textContent = !maintenance.enabled ? 'Automatic sync is off.'
      : maintenance.pausedForPilot ? 'Clock corrections are paused until slot 20 cleanup is verified.'
        : !maintenance.available ? 'Automatic sync is on. The lock clock is currently unavailable.'
        : check ? `${statuses[check.status]} · ${new Date(check.checkedAt).toLocaleString()}`
          : 'Automatic sync is on. Waiting for the first check.';
  }

  function showState(number, result) {
    const slot = slots.get(number);
    slot.status = Object.hasOwn(labels, result.status) ? result.status : 'unknown';
    if (slot.status === 'occupied' || slot.status === 'free' || slot.status === 'unavailable') {
      slot.name = slot.status === 'occupied' && typeof result.name === 'string' ? result.name : '';
      namesByLock.get(lock.value)[number] = slot.name;
    }
    const drafts = nameDraftsByLock.get(lock.value);
    if (slot.status === 'occupied' && slot.name === drafts.get(number)) drafts.delete(number);
    if (number === selected) resetEditor();
    render();
  }

  async function readStatus(slot) {
    try {
      const result = await read('status', { slot });
      showState(slot, result);
      return result.error;
    } catch {
      showState(slot, {});
      return 'Homey could not read the slot. Check the lock and try again.';
    }
  }

  for (const kind of filters) {
    get('filter-' + kind).addEventListener('click', () => {
      if (busy) return;
      filter = kind;
      render();
    });
  }

  back.addEventListener('click', () => {
    const button = slots.get(selected).button;
    selected = null;
    resetEditor();
    clearReplacementResult();
    schedulePanel.hidden = true;
    feedback.textContent = '';
    render();
    if (button.hidden) get('filter-' + filter).focus();
    else button.focus();
  });

  scan.addEventListener('click', async () => {
    if (scanning) {
      stopScan = true;
      message.textContent = 'Finishing the current slot check.';
      render();
      return;
    }
    if (busy) return;
    busy = scanning = true;
    stopScan = false;
    feedback.textContent = '';
    pin.value = '';
    resetSlots();
    filter = 'all';
    resetEditor();
    render();

    let checked = 0;
    let error;
    try {
      for (const slot of slots.keys()) {
        if (stopScan) break;
        message.textContent = `Checking slot ${slot} of 20…`;
        error = await readStatus(slot);
        if (error) break;
        checked += 1;
      }
      message.textContent = (error ? error + ' ' : '') + `Checked ${checked} of 20 slots.`;
    } finally {
      busy = scanning = false;
      render();
    }
  });

  check.addEventListener('click', async () => {
    if (busy || selected === null) return;
    busy = true;
    feedback.textContent = `Checking slot ${selected}…`;
    render();
    try {
      const error = await readStatus(selected);
      const status = slots.get(selected).status;
      const hasDraft = nameDraftsByLock.get(lock.value).has(selected);
      if (error) feedback.textContent = error;
      else if (hasDraft && status === 'occupied') {
        feedback.textContent = 'This slot is occupied. Test the PIN with the door open, then choose Save name to keep your draft.';
      } else {
        feedback.textContent = `The lock reports this slot is ${labels[status].toLowerCase()}.`;
      }
    } finally {
      busy = false;
      render();
    }
  });

  replace.addEventListener('click', () => {
    replacing = true;
    clearReplacementResult();
    feedback.textContent = '';
    render();
    pin.focus();
  });

  function beginPinCheck() {
    if (busy || selected === null) return;
    verifying = true;
    feedback.textContent = '';
    render();
    pin.focus();
  }

  verify.addEventListener('click', beginPinCheck);
  replacementVerify.addEventListener('click', beginPinCheck);

  function formatScheduleTime(minutes) {
    return [Math.floor(minutes / 60), minutes % 60].map(value => String(value).padStart(2, '0')).join(':');
  }

  function describeSchedule(schedule) {
    if (schedule.state === 'empty') return 'No daily entry in schedule slot 1.';
    const start = schedule.hour * 60 + schedule.minute;
    const end = start + schedule.duration;
    const days = [1, 2, 3, 4, 5, 6, 0].filter(index => schedule.days & (1 << index)).map(index => scheduleDays[index]);
    return `${days.join(', ')} · ${formatScheduleTime(start)}–${formatScheduleTime(end % 1440)}${end >= 1440 ? ' next day' : ''}`;
  }

  function showSchedule(result) {
    schedulePanel.hidden = false;
    const { schedule, lastVerified, pending } = result;
    const confirmed = schedule?.state === 'configured' || schedule?.state === 'empty';
    currentSchedule = confirmed ? schedule : undefined;
    scheduleResult.textContent = result.error ?? (pending
      ? 'The last change is unconfirmed. Check the schedule before relying on it.'
      : confirmed ? describeSchedule(schedule) : 'Homey could not read the current schedule.');
    if (confirmed && result.changeConfirmed) scheduleResult.textContent = `Change verified. ${describeSchedule(schedule)}`;
    if (confirmed && !pending && result.editable === false) {
      scheduleResult.textContent += ' Editing awaits keypad and clock verification on this module.';
    }
    scheduleLast.textContent = lastVerified
      ? `Last verified ${new Date(lastVerified.checkedAt).toLocaleString()}${(!confirmed || pending) ? ' · ' + describeSchedule(lastVerified) : ''}`
      : '';
    scheduleForm.hidden = !(result.editable && confirmed);
    if (scheduleForm.hidden) return;
    const configured = schedule.state === 'configured';
    const start = configured ? schedule.hour * 60 + schedule.minute : 0;
    const end = start + (schedule.duration ?? 0);
    for (const [index, input] of dayFields.entries()) input.checked = Boolean(schedule.days & (1 << index));
    scheduleStart.value = configured ? formatScheduleTime(start) : '';
    scheduleEnd.value = configured && end < 1440 ? formatScheduleTime(end) : '';
    scheduleClear.hidden = !configured;
  }

  slotSchedule.addEventListener('click', async () => {
    if (busy || selected === null) return;
    busy = true;
    showSchedule({ error: `Checking the schedule for slot ${selected}…` });
    render();
    try {
      showSchedule(await read('slot-schedule', { slot: selected }));
    } catch {
      showSchedule({ error: `Homey could not verify the schedule for slot ${selected}.` });
    } finally {
      busy = false;
      render();
    }
  });

  async function saveSchedule(window) {
    if (busy || selected === null || scheduleForm.hidden || !currentSchedule) return;
    busy = true;
    render();
    try {
      const prompt = window ? `Save this recurring access window for slot ${selected}?`
        : `Remove the access window for slot ${selected}? The PIN may be accepted at any time afterwards.`;
      if (!await confirm(prompt)) return;
      const { days, hour, minute, duration } = currentSchedule;
      const expected = currentSchedule.state === 'configured' ? { days, hour, minute, duration } : null;
      showSchedule({ error: 'Waiting for the lock to confirm the schedule…' });
      showSchedule(await writeSlot({ operation: 'set-recurring-access', slot: selected, window, expected }));
    } catch {
      showSchedule({ error: 'Homey could not verify the change. Check the schedule before trying again.' });
    } finally {
      busy = false;
      render();
    }
  }

  scheduleForm.addEventListener('submit', event => {
    event.preventDefault();
    const days = dayFields.reduce((mask, input, index) => input.checked ? mask | (1 << index) : mask, 0);
    return saveSchedule({ days, starts: scheduleStart.value, ends: scheduleEnd.value });
  });
  scheduleClear.addEventListener('click', () => saveSchedule(null));

  cancel.addEventListener('click', () => {
    const focus = verifying ? (replacementState === 'check' ? replacementVerify : verify) : replace;
    resetEditor();
    feedback.textContent = '';
    render();
    focus.focus();
  });

  async function writeSlot(request) {
    const { proof } = await authorize('write');
    return api('/household-pins', { lock: lock.value, proof, ...request });
  }

  async function updateAndRecheck(request, showProgress) {
    const { proof } = await authorize('write');
    const lockId = lock.value;
    let result;
    try {
      result = await api('/household-pins', { ...request, lock: lockId, proof, recheck: true });
    } catch {
      // A lost response can leave the original write in progress on Homey.
    }
    if (result && result.code !== 'pin-verification-required') return result;

    showProgress();
    let delay = 2000;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, delay));
      result = await writeSlot({ operation: 'recheck-pin-update', slot: request.slot, pin: request.pin, receipt: proof });
      if (result.code === 'pin-recheck-retry') delay = 4000;
      else if (result.code === 'pin-recheck-waiting') delay = 2000;
      else return result;
    }
    throw new Error('The follow-up PIN check timed out.');
  }

  async function comparePin() {
    const request = { operation: 'compare-pin', slot: selected, pin: pin.value };
    const checkingReplacement = Boolean(replacementState);
    pin.value = '';
    busy = true;
    if (checkingReplacement) showReplacementResult('pending', 'Checking saved PIN…', `Waiting for the lock to report slot ${selected}.`);
    else feedback.textContent = 'Checking the PIN against the lock…';
    render();
    let comparison;
    let detail;
    let status;
    try {
      const result = await writeSlot(request);
      comparison = result.error ? undefined : result.comparison;
      if (!result.error) status = result.status;
      if (result.error) detail = result.error;
      else if (comparison === 'matches') detail = `The entered PIN matches the code stored in slot ${selected}.`;
      else if (comparison === 'different') detail = `The code stored in slot ${selected} differs from the PIN you entered.`;
      else if (result.status === 'free') detail = `The lock reports that slot ${selected} is free.`;
      else detail = 'Homey could not verify the PIN from the lock’s report.';
    } catch {
      detail = 'Homey could not verify the PIN. Check the lock’s connection and try again.';
    } finally {
      delete request.pin;
      busy = false;
      if (checkingReplacement) {
        if (comparison === 'matches') showReplacementResult('verified', 'Entered PIN matches', detail);
        else showReplacementResult('check', comparison === 'different' ? 'Entered PIN differs' : 'Check the saved PIN', detail);
      } else feedback.textContent = detail;
      if (checkingReplacement && (status === 'occupied' || status === 'free')) {
        showState(selected, { status, name: slots.get(selected).name });
      } else {
        resetEditor();
        render();
      }
      if (checkingReplacement) focusReplacementResult();
      else verify.focus();
    }
  }

  async function changeSlot(action) {
    const slot = selected;
    const renaming = action === 'rename';
    const targetStatus = action === 'remove' ? 'free' : 'occupied';
    const request = { operation: renaming ? 'rename' : 'update', slot };
    const drafts = nameDraftsByLock.get(lock.value);
    let focusAfter = selection;
    if (!renaming) request.action = action;
    if (action !== 'remove') request.name = name.value.trim();
    if (action === 'add' || action === 'replace') request.pin = pin.value;
    pin.value = '';
    busy = true;
    render();

    try {
      if (action === 'remove' && !await confirm(`Remove the PIN in slot ${slot}?`)) return;
      if (action === 'replace' && !await confirm(`Replace the existing PIN in slot ${slot}?`)) {
        focusAfter = pin;
        return;
      }
      if (request.name !== undefined && request.name !== request.pin) drafts.set(slot, request.name);
      if (action === 'replace') {
        showReplacementResult('pending', 'Verifying new PIN…', `Waiting for the lock to confirm slot ${slot}.`);
        replacementVerify.hidden = true;
        replacementResult.scrollIntoView({ block: 'nearest' });
      } else {
        if (action === 'remove') {
          clearReplacementResult();
          schedulePanel.hidden = true;
        }
        feedback.textContent = renaming ? 'Saving name…' : `Waiting for the lock to confirm slot ${slot}…`;
      }
      const result = renaming ? await writeSlot(request) : await updateAndRecheck(request, () => {
        const message = `Reading slot ${slot} again to confirm the change…`;
        if (action === 'replace') replacementDetail.textContent = message;
        else feedback.textContent = message;
      });
      if (!result.error && result.status !== targetStatus) throw new Error();
      if (!result.error) drafts.delete(slot);
      if (filter !== 'all' && filter !== result.status) filter = 'all';
      showState(slot, result);
      if (action === 'replace') {
        const nameUnsaved = result.status === 'occupied' && result.code === 'pin-verified-name-unsaved';
        if (!result.error || nameUnsaved) {
          const detail = `The lock returned an exact match for the new PIN in slot ${slot}. Test it at the keypad with the door open.`;
          showReplacementResult('verified', 'New PIN verified', nameUnsaved
            ? `${detail} Use Save name to retry saving the slot name.` : detail);
        } else {
          const draftNote = drafts.get(slot) ? ' Your name draft is kept in this tab.' : '';
          showReplacementResult('check', 'Check the saved PIN', `${result.error}${draftNote}`);
        }
      } else if (result.error) {
        feedback.textContent = drafts.get(slot) ? `${result.error} Your name draft is kept in this tab.` : result.error;
      } else if (renaming) {
        feedback.textContent = request.name ? 'Name saved.' : 'Name cleared.';
      } else if (action === 'remove') {
        feedback.textContent = 'The lock reports this slot is free. Test the old PIN with the door open.';
      } else {
        feedback.textContent = result.name ? 'PIN verified and name saved. Test at the keypad with the door open.'
          : 'PIN verified. Test at the keypad with the door open.';
      }
    } catch {
      if (!renaming) showState(slot, {});
      if (action === 'replace') {
        showReplacementResult('check', 'Check the saved PIN', `Homey could not confirm the replacement in slot ${slot}. Verify the saved PIN before replacing it again.`);
      } else {
        feedback.textContent = renaming
          ? 'Homey could not verify that the name was saved. Check the slot and try again.'
          : 'Homey could not verify the change. Check the slot and test at the keypad with the door open.';
        if (drafts.get(slot)) feedback.textContent += ' Your name draft is kept in this tab.';
      }
    } finally {
      delete request.pin;
      busy = false;
      render();
      if (action === 'replace' && replacementState) focusReplacementResult();
      else focusAfter.focus({ preventScroll: true });
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (busy) return;
    const status = slots.get(selected)?.status;
    if (verifying && selected !== null) return comparePin();
    if (status === 'free') return changeSlot('add');
    if (status === 'occupied') return changeSlot(replacing ? 'replace' : 'rename');
  });

  remove.addEventListener('click', () => {
    if (!busy && slots.get(selected)?.status === 'occupied') return changeSlot('remove');
  });

  function showHealth(health) {
    healthResult.textContent = '';
    const addLine = text => {
      const line = document.createElement('li');
      line.textContent = text;
      healthResult.append(line);
    };
    if (health.error) {
      addLine(health.error);
      return;
    }
    for (const [kind, label] of [['battery', 'Battery'], ['clock', 'Clock']]) {
      const current = health[kind];
      const last = current?.state === 'reported' ? current : health.lastVerified?.[kind];
      if (!last) {
        addLine(`${label} · ${current?.state === 'not-exposed' ? 'Unavailable through Homey' : 'No readable reply'}`);
        continue;
      }
      const drift = Math.abs(last.driftSeconds);
      const value = kind === 'battery' ? (last.low || health.lastVerified?.lowBattery ? 'Low battery warning' : `${last.percent}%`)
        : drift <= 60 ? 'Within one minute of Homey' : `${drift} seconds ${last.driftSeconds > 0 ? 'fast' : 'slow'}`;
      const prefix = current?.state === 'reported' ? '' : 'No current reading. Last verified ';
      addLine(`${label} · ${prefix}${value} · ${new Date(last.checkedAt).toLocaleString()}`);
    }
  }

  healthCheck.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    render();
    showHealth({ error: 'Reading battery and clock from the lock…' });
    try {
      showHealth(await read('health'));
    } catch {
      showHealth({ error: 'Homey could not check lock health.' });
    } finally {
      busy = false;
      render();
    }
  });

  writeCheck.addEventListener('click', async () => {
    const lockId = lock.value;
    writeCheck.disabled = true;
    try {
      const { error, write, pilot } = await read('pin-diagnostic');
      if (lock.value !== lockId) return;
      const labels = { preflight: 'Checking slot', sending: 'Sending to the lock', 'read-back': 'Reading back from the lock',
        submitted: 'Homey sent the command', timeout: 'The send timed out', 'invalid-command': 'Homey rejected the command',
        'no-acknowledgement': 'No acknowledgement', 'send-error': 'The send failed',
        'occupied-without-match': 'The occupied slot did not return an exact match',
        'no-usable-report': 'No usable report', matches: 'Exact match', verified: 'Verified',
        unverified: 'Unverified', 'stopped-before-write': 'Stopped before writing',
        'checking-free-slot': 'Checking free slot 20', 'checking-clocks': 'Checking clocks',
        'programming-pin': 'Programming temporary PIN', 'programming-schedule': 'Programming access window', ready: 'Ready',
        cleared: 'Slot 20 cleared' };
      const pinDetails = write ? [`Slot ${write.slot}`, ...[write.result, write.phase, write.send, write.followUpRead ?? write.readBack]
        .filter(Boolean).map(value => labels[value] ?? value)].join(' · ') : '';
      const pilotDetails = pilot ? ['Timed test', ...[pilot.phase, pilot.cleanup].filter(Boolean)
        .map(value => labels[value] ?? value)].join(' · ') : '';
      writeResult.textContent = error ?? ([pinDetails, pilotDetails].filter(Boolean).join('. ') || 'No PIN attempt recorded since the app started.');
    } catch {
      if (lock.value === lockId) writeResult.textContent = 'Homey could not read the last PIN attempt.';
    } finally {
      writeCheck.disabled = false;
    }
  });

  timedCheck.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    pin.value = '';
    clockSync.hidden = true;
    timedResult.textContent = 'Reading the lock’s schedule capabilities and clock…';
    render();
    try {
      const result = await read('timed', { probe: 'schedules' });
      if (result.clockMaintenance) showClockMaintenance(result.clockMaintenance);
      if (result.error) {
        timedResult.textContent = result.error;
        return;
      }
      const statusLabels = { 'not-exposed': 'Unavailable through this Homey driver', unreadable: 'No readable reply' };
      const reasonLabels = { 'no-report': 'No matching reply', 'unrecognised-report': 'Reply received; clock value could not be read',
        'request-failed': 'Homey could not complete the request' };
      const lines = [`Z-Wave fingerprint ${result.fingerprint ?? 'Unknown'}`];
      if (result.capabilities.state === 'reported') {
        const labels = { weekday: 'Weekday', yearDay: 'Date range', dailyRepeating: 'Daily repeating' };
        for (const [kind, label] of Object.entries(labels)) {
          const count = result.capabilities.value[kind];
          const commands = result.readWrite[kind] ? 'read and write commands exposed' : 'read or write command unavailable';
          lines.push(`${label} — reported count ${count ?? 'unreported'}, ${commands}`);
        }
        if (result.capabilities.value.dailyRepeating > 0) lines.push('Homey checks one daily entry per PIN (schedule slot 1).');
        lines.push(`Enable schedule command ${result.enableCommand ? 'exposed' : 'unavailable'}`);
      } else {
        lines.push(`Schedule capabilities — ${statusLabels[result.capabilities.state]}`);
      }
      const clock = await read('timed', { probe: 'clock' });
      const describe = reply => reply.error ?? reply.lockClock.value ?? reasonLabels[reply.lockClock.reason] ?? statusLabels[reply.lockClock.state];
      lines.push(`Lock clock (UTC) — ${describe(clock)}`);
      clockSync.hidden = !result.clockSyncAvailable || clock.lockClock?.state !== 'reported';
      if (clock.lockClock?.state !== 'reported') {
        const time = await read('timed', { probe: 'time' });
        const date = await read('timed', { probe: 'date' });
        lines.push(`Separate time read — ${describe(time)}`, `Separate date read — ${describe(date)}`);
      }
      timedResult.textContent = lines.join('\n');
    } catch {
      timedResult.textContent = 'Homey could not check timed access. Try again with the lock reachable.';
    } finally {
      busy = false;
      render();
    }
  });

  clockSync.addEventListener('click', async () => {
    if (busy || clockSync.hidden) return;
    busy = true;
    pin.value = '';
    render();
    try {
      if (!await confirm('Set the lock clock from Homey? This can shift any timed access rules already stored on the lock.')) return;
      timedResult.textContent = 'Checking and synchronising the lock clock…';
      const { proof } = await authorize('write');
      const result = await api('/household-pins', { operation: 'sync-clock', lock: lock.value, proof });
      if (!result.error && !['current', 'synchronised'].includes(result.status)) throw new Error();
      const description = result.error ?? (result.status === 'current' ? 'Lock clock already matches Homey.' : 'Lock clock verified after synchronisation.');
      const clock = result.lockClock?.value;
      timedResult.textContent = clock ? `${description}\nLock clock (UTC) — ${clock}` : description;
    } catch {
      timedResult.textContent = 'Homey could not verify the clock change. Check timed access to read the clock again.';
    } finally {
      busy = false;
      render();
    }
  });

  clockMaintenanceToggle.addEventListener('click', async () => {
    const maintenance = clockMaintenanceByLock.get(lock.value);
    if (busy || clockMaintenancePanel.hidden || !maintenance) return;
    const enabled = !maintenance.enabled;
    pin.value = '';
    busy = true;
    render();
    try {
      if (enabled && !await confirm('Enable automatic clock sync? A correction can shift any timed access rules already stored on the lock.')) return;
      const { proof } = await authorize('write');
      const result = await api('/household-pins', { operation: 'set-clock-maintenance', lock: lock.value, enabled, proof });
      if (!result.clockMaintenance) {
        clockMaintenanceStatus.textContent = result.error ?? 'Homey could not save automatic clock sync.';
        return;
      }
      showClockMaintenance(result.clockMaintenance);
    } catch {
      clockMaintenanceStatus.textContent = 'Homey could not verify that the setting was saved. Check timed access to refresh it.';
    } finally {
      busy = false;
      render();
    }
  });

  pilotCheck.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    pilotPin.value = '';
    pilotPlan.hidden = true;
    pilotStatus.textContent = 'Checking slot 20…';
    render();
    try { showPilot(await read('pilot-status')); }
    catch { showPilot({ error: 'Homey could not read the test slot. Check again with the lock reachable.' }); }
    finally { busy = false; render(); }
  });

  pilotForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || pilotForm.hidden) return;
    const starting = pilotState === 'available';
    const request = { operation: starting ? 'pilot-start' : 'pilot-end', pin: pilotPin.value };
    pilotPin.value = '';
    busy = true;
    render();
    try {
      const prompt = starting ? 'Start the test on free slot 20? Keep the door open until the test is cleared.' : 'Remove the temporary PIN from slot 20 and erase its test schedule?';
      if (!await confirm(prompt)) return;
      pilotStatus.textContent = starting ? 'Programming and checking slot 20…' : 'Clearing and checking slot 20…';
      showPilot(await writeSlot(request));
    } catch {
      showPilot({ error: 'Homey could not verify the request. Check the test slot before proceeding.' });
    } finally {
      delete request.pin;
      busy = false;
      render();
    }
  });

  lock.addEventListener('change', () => {
    selected = null;
    resetSlots();
    filter = 'all';
    resetEditor();
    clearReplacementResult();
    schedulePanel.hidden = true;
    message.textContent = 'Check the lock to see which slots are in use.';
    feedback.textContent = timedResult.textContent = '';
    healthResult.textContent = '';
    writeResult.textContent = '';
    clockSync.hidden = true;
    pilotForm.hidden = true;
    pilotPlan.hidden = true;
    pilotState = undefined;
    pilotPin.value = pilotStatus.textContent = '';
    showClockMaintenance(clockMaintenanceByLock.get(lock.value));
    render();
  });

  window.addEventListener('pagehide', () => { stopScan = true; });
  clockSync.hidden = true;
  clockMaintenancePanel.hidden = true;
  render();
  Homey.ready();
  const connection = get('connection');
  connection.textContent = 'Finding your paired Yale locks…';
  try {
    const result = await read('list');
    if (result.error) {
      connection.textContent = result.error;
      return;
    }
    for (const entry of result.locks) {
      namesByLock.set(entry.id, { ...entry.slotNames });
      nameDraftsByLock.set(entry.id, new Map());
      clockMaintenanceByLock.set(entry.id, entry.clockMaintenance);
      const option = document.createElement('option');
      option.value = entry.id;
      option.textContent = entry.name;
      lock.append(option);
    }
    if (!result.locks.length) {
      connection.textContent = 'Pair a Yale YD-01-CON to manage its household PINs.';
      return;
    }
    lock.value = result.locks[0].id;
    showClockMaintenance(clockMaintenanceByLock.get(lock.value));
    resetSlots();
    render();
    get('lock-picker').hidden = result.locks.length === 1;
    connection.textContent = result.locks.length === 1 ? result.locks[0].name : '';
    get('controls').hidden = editor.hidden = false;
  } catch {
    connection.textContent = 'Homey could not open PIN management. Open app settings with an account that can manage apps and try again.';
  }
}
