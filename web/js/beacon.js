import {
  buildWsUrl,
  isUsingStaticFallback,
  requestJsonOrStatic
} from './api-client.js';
import { STATIC_STORAGE_KEY } from './static-preview.js';

const params = new URLSearchParams(window.location.search);
let deviceId = params.get('id') || '';
let beaconToken = params.get('token') || '';
let deviceInfo = null;
let watchId = null;
let commandPollTimer = null;
let beaconWs = null;
let lastPingAtMs = 0;
let sosSentForLowBattery = false;
let currentBatteryPct = null;
let currentIsCharging = null;
let overrideIntervalMs = null;

const el = (id) => document.getElementById(id);

function showError(msg) {
  const box = el('beaconErrorBox');
  box.textContent = msg;
  box.classList.remove('hidden');
}

function clearError() {
  el('beaconErrorBox').classList.add('hidden');
}

function setStatusBadge(status) {
  const pill = el('beaconStatusPill');
  pill.className = `badge badge-${status || 'awaiting_consent'}`;
  pill.textContent = String(status || 'unknown').replaceAll('_', ' ').toUpperCase();
}

async function apiFetch(url, options = {}) {
  return requestJsonOrStatic(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'x-beacon-token': beaconToken,
      ...(options.headers || {})
    }
  });
}

function playRecoveryTone() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    [0, 0.35, 0.7].forEach((offset) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.18, ctx.currentTime + offset);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + offset + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + offset);
      osc.stop(ctx.currentTime + offset + 0.26);
    });
  } catch {
    // Ignore autoplay restriction if user has not interacted yet.
  }
}

async function processPendingCommands(commands) {
  if (!Array.isArray(commands) || commands.length === 0) return;
  const banner = el('remoteCommandBanner');

  for (const cmd of commands) {
    let ackNote = 'Executed on web beacon';
    if (cmd.commandType === 'ring') {
      playRecoveryTone();
      el('remoteCommandTitle').textContent = 'Owner Triggered Recovery Ring';
      el('remoteCommandBody').textContent = cmd.payload?.message || 'Playing audio recovery alert on this device.';
      banner.className = 'alert-banner alert-sos';
      banner.classList.remove('hidden');
    } else if (cmd.commandType === 'high_freq_sos') {
      overrideIntervalMs = 30_000;
      el('remoteCommandTitle').textContent = 'High-Frequency 30s SOS Mode Enabled';
      el('remoteCommandBody').textContent = 'Accelerated beacon updates active.';
      banner.className = 'alert-banner alert-sos';
      banner.classList.remove('hidden');
      ackNote = 'Switched to 30s interval';
    } else if (cmd.commandType === 'normal_mode') {
      overrideIntervalMs = null;
      el('remoteCommandTitle').textContent = 'Balanced Interval Restored';
      el('remoteCommandBody').textContent = 'Returned to battery-saving schedule.';
      banner.className = 'alert-banner alert-info';
      banner.classList.remove('hidden');
    } else if (cmd.commandType === 'lock_message') {
      el('remoteCommandTitle').textContent = 'Message from Device Owner';
      el('remoteCommandBody').textContent = cmd.payload?.message || 'Please return this device.';
      banner.className = 'alert-banner alert-emerald';
      banner.classList.remove('hidden');
    } else if (cmd.commandType === 'request_checkin') {
      transmitSingleFix('manual_checkin', true);
    }

    if (beaconWs && beaconWs.readyState === WebSocket.OPEN) {
      beaconWs.send(JSON.stringify({ type: 'command_ack', commandId: cmd.id, note: ackNote }));
    } else {
      try {
        await apiFetch(`/api/beacon/${encodeURIComponent(deviceId)}/commands/${encodeURIComponent(cmd.id)}/ack`, {
          method: 'POST',
          body: JSON.stringify({ note: ackNote })
        });
      } catch {
        // Non-fatal ACK retry failure.
      }
    }
  }
}

function connectBeaconWebSocket() {
  if (isUsingStaticFallback()) return;
  if (beaconWs || !deviceId || !beaconToken) return;
  const wsUrl = buildWsUrl(`/ws/beacon?id=${encodeURIComponent(deviceId)}&token=${encodeURIComponent(beaconToken)}`);
  beaconWs = new WebSocket(wsUrl);

  beaconWs.addEventListener('message', (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type === 'command' && msg.command) {
        processPendingCommands([msg.command]);
      }
    } catch {
      // Ignore malformed messages.
    }
  });

  beaconWs.addEventListener('close', () => {
    beaconWs = null;
  });
}

function disconnectBeaconWebSocket() {
  if (beaconWs) {
    beaconWs.close();
    beaconWs = null;
  }
}

async function refreshBattery() {
  if (!('getBattery' in navigator)) {
    el('batteryBadge').textContent = 'Battery API N/A';
    return;
  }
  try {
    const battery = await navigator.getBattery();
    const update = async () => {
      currentBatteryPct = Math.round(battery.level * 100);
      currentIsCharging = Boolean(battery.charging);
      el('batteryBadge').textContent = `Battery: ${currentBatteryPct}%${currentIsCharging ? ' ⚡' : ''}`;

      if (
        deviceInfo?.consent?.accepted &&
        !currentIsCharging &&
        currentBatteryPct <= 10 &&
        !sosSentForLowBattery
      ) {
        sosSentForLowBattery = true;
        await transmitSingleFix('last_gasp_sos', true);
      } else if (currentBatteryPct > 15 || currentIsCharging) {
        sosSentForLowBattery = false;
      }
    };

    await update();
    battery.addEventListener('levelchange', update);
    battery.addEventListener('chargingchange', update);
  } catch {
    el('batteryBadge').textContent = 'Battery N/A';
  }
}

async function sendCoordinates(pos, eventType = 'heartbeat') {
  clearError();
  const payload = {
    lat: pos.coords.latitude,
    lng: pos.coords.longitude,
    accuracyMeters: pos.coords.accuracy,
    speedMps: Number.isFinite(pos.coords.speed) && pos.coords.speed >= 0 ? pos.coords.speed : null,
    headingDeg: Number.isFinite(pos.coords.heading) && pos.coords.heading >= 0 ? pos.coords.heading : null,
    batteryPct: currentBatteryPct,
    isCharging: currentIsCharging,
    source: 'web-beacon',
    eventType
  };

  const result = await apiFetch(`/api/beacon/${encodeURIComponent(deviceId)}/ping`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });

  lastPingAtMs = Date.now();
  setStatusBadge(result.status);
  el('lastBeaconCoords').textContent = `${payload.lat.toFixed(5)}, ${payload.lng.toFixed(5)} (±${Math.round(payload.accuracyMeters || 0)}m)`;
  el('lastBeaconAddress').textContent = result.address?.formattedAddress || 'Reverse-geocoded point saved';
  el('lastBeaconTime').textContent = `Sent ${eventType === 'last_gasp_sos' ? 'LAST-GASP SOS' : 'ping'} at ${new Date(result.ts).toLocaleTimeString()}`;

  await processPendingCommands(result.pendingCommands);
}

function transmitSingleFix(eventType = 'manual_checkin', highAccuracy = true) {
  return new Promise((resolve) => {
    if (!('geolocation' in navigator)) {
      showError('Geolocation API is not available in this browser.');
      resolve();
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          await sendCoordinates(pos, eventType);
        } catch (err) {
          showError(err.message);
        }
        resolve();
      },
      (geoErr) => {
        showError(`GPS unavailable (${geoErr.message}). Enable browser location permission.`);
        resolve();
      },
      { enableHighAccuracy: highAccuracy, timeout: 10_000, maximumAge: 15_000 }
    );
  });
}

function startLocationWatch() {
  stopLocationWatch();
  connectBeaconWebSocket();

  if (!('geolocation' in navigator)) {
    showError('Geolocation is unsupported in this browser.');
    return;
  }

  transmitSingleFix('manual_checkin', false);

  watchId = navigator.geolocation.watchPosition(
    async (pos) => {
      const minIntervalMs = overrideIntervalMs || Math.max((deviceInfo?.consent?.intervalSeconds || 300) * 1000, 30_000);
      if (Date.now() - lastPingAtMs < minIntervalMs) return;
      try {
        await sendCoordinates(pos, overrideIntervalMs ? 'last_gasp_sos' : 'heartbeat');
      } catch (err) {
        showError(err.message);
      }
    },
    (geoErr) => {
      showError(`Location watch warning: ${geoErr.message}`);
    },
    { enableHighAccuracy: false, maximumAge: 60_000, timeout: 20_000 }
  );

  commandPollTimer = setInterval(async () => {
    if (beaconWs && beaconWs.readyState === WebSocket.OPEN) return;
    try {
      const res = await apiFetch(`/api/beacon/${encodeURIComponent(deviceId)}/commands`);
      await processPendingCommands(res.pendingCommands);
    } catch {
      // Ignore transient poll errors.
    }
  }, 15_000);
}

function stopLocationWatch() {
  disconnectBeaconWebSocket();
  if (watchId !== null && 'geolocation' in navigator) {
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }
  if (commandPollTimer) {
    clearInterval(commandPollTimer);
    commandPollTimer = null;
  }
}

function renderBeaconView() {
  el('pairingPromptCard').classList.add('hidden');
  el('beaconMainCard').classList.remove('hidden');

  el('beaconDeviceName').textContent = deviceInfo.name;
  el('beaconDeviceMeta').textContent = `Platform: ${deviceInfo.platform} • Retention: ${deviceInfo.retentionMode} • Interval: ${deviceInfo.consent.intervalSeconds}s`;
  setStatusBadge(deviceInfo.status);

  if (deviceInfo.consent?.accepted) {
    el('consentSection').classList.add('hidden');
    el('activeControlsSection').classList.remove('hidden');
    startLocationWatch();
  } else {
    stopLocationWatch();
    el('consentSection').classList.remove('hidden');
    el('activeControlsSection').classList.add('hidden');
  }
}

async function connectDevice() {
  clearError();
  if (!window.isSecureContext) {
    showError('Heads up: Mobile browsers require HTTPS (or localhost) to allow Geolocation API access. For phone testing over Wi-Fi, expose this port via HTTPS.');
  }
  if (!deviceId || !beaconToken) {
    el('pairingPromptCard').classList.remove('hidden');
    el('beaconMainCard').classList.add('hidden');
    setStatusBadge('awaiting_consent');
    return;
  }
  try {
    deviceInfo = await apiFetch(`/api/beacon/${encodeURIComponent(deviceId)}/info`);
    renderBeaconView();
    await refreshBattery();
  } catch (err) {
    el('pairingPromptCard').classList.remove('hidden');
    el('beaconMainCard').classList.add('hidden');
    showError(err.message);
  }
}

el('connectManualBtn').addEventListener('click', () => {
  deviceId = el('manualDeviceId').value.trim();
  beaconToken = el('manualBeaconToken').value.trim();
  connectDevice();
});

el('consentCheckbox').addEventListener('change', (e) => {
  el('acceptConsentBtn').disabled = !e.target.checked;
});

el('acceptConsentBtn').addEventListener('click', async () => {
  clearError();
  try {
    const res = await apiFetch(`/api/beacon/${encodeURIComponent(deviceId)}/consent`, {
      method: 'POST',
      body: JSON.stringify({ accepted: true })
    });
    deviceInfo.consent = res.consent;
    deviceInfo.status = res.status;
    renderBeaconView();
  } catch (err) {
    showError(err.message);
  }
});

el('sendPingNowBtn').addEventListener('click', () => transmitSingleFix('manual_checkin', true));
el('simulateLowBatteryBtn').addEventListener('click', () => {
  if (currentBatteryPct === null) currentBatteryPct = 5;
  transmitSingleFix('last_gasp_sos', true);
});

el('revokeStopBtn').addEventListener('click', async () => {
  clearError();
  stopLocationWatch();
  try {
    const res = await apiFetch(`/api/beacon/${encodeURIComponent(deviceId)}/consent`, {
      method: 'POST',
      body: JSON.stringify({ accepted: false })
    });
    deviceInfo.consent = res.consent;
    deviceInfo.status = res.status;
    el('consentCheckbox').checked = false;
    el('acceptConsentBtn').disabled = true;
    renderBeaconView();
  } catch (err) {
    showError(err.message);
  }
});

window.addEventListener('storage', async (evt) => {
  if (evt.key !== STATIC_STORAGE_KEY || !isUsingStaticFallback() || !deviceId || !beaconToken) return;
  try {
    const res = await apiFetch(`/api/beacon/${encodeURIComponent(deviceId)}/commands`);
    await processPendingCommands(res.pendingCommands);
  } catch {
    // Ignore transient sync failures.
  }
});

connectDevice();
