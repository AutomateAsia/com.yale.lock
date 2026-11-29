'use strict';

const byId = id => document.getElementById(id);
const STALE_MS = 48 * 60 * 60_000;

function showMessage(message, name = 'Yale lock battery') {
  byId('name').textContent = name;
  byId('description').textContent = message;
  byId('icon').hidden = byId('level').hidden = byId('checked').hidden = true;
  document.querySelector('.battery-card').dataset.low = 'false';
}

function showReading({ name, timezone, reading }) {
  const { percent, low, checkedAt } = reading;
  const havePercent = Number.isInteger(percent);
  byId('name').textContent = name;
  byId('level').textContent = havePercent ? `${percent}%` : '';
  byId('description').textContent = low ? 'Low battery reported' : 'Four AA batteries';
  byId('level').hidden = byId('icon').hidden = !havePercent;
  byId('charge').style.width = `${havePercent ? percent : 0}%`;
  document.querySelector('.battery-card').dataset.low = String(low);
  const date = new Date(checkedAt);
  const formatter = new Intl.DateTimeFormat(document.documentElement.lang, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone: timezone,
  });
  byId('checked').dateTime = date.toISOString();
  byId('checked').textContent = `Last verified ${formatter.format(date)}${Date.now() - checkedAt > STALE_MS ? ' · stale' : ''}`;
  byId('checked').hidden = false;
}

async function onHomeyReady(homey) {
  homey.ready();
  const deviceId = homey.getSettings().lock?.id;
  if (!deviceId) {
    showMessage('Choose a Yale lock in the widget settings.');
    return;
  }
  const refresh = async () => {
    try {
      const result = await homey.api('GET', '/' + encodeURIComponent(deviceId));
      if (!result.found) showMessage('Choose an available Yale Keyless lock.');
      else if (!result.reading) showMessage('Waiting for a battery report.', result.name);
      else showReading(result);
    } catch {
      showMessage('Battery reading unavailable. Trying again shortly.');
    } finally {
      // This reads the stored sample from Homey without sending a command to the lock.
      setTimeout(refresh, 60_000);
    }
  };
  await refresh();
}
