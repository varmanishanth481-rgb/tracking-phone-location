import {
  buildWsUrl,
  getApiBase,
  isUsingStaticFallback,
  requestJsonOrStatic
} from './api-client.js';
import { loadAppSettings } from './app-settings.js';
import {
  classifyLocationPrecision,
  isSecureGeolocationContext,
  observeGeolocationPermissionChange,
  requestHighAccuracyPosition,
  shouldAcceptFixUpdate,
  startHighAccuracyWatch
} from './geolocation.js';
import { initSettingsModal } from './settings-modal.js';
import { STATIC_STORAGE_KEY } from './static-preview.js';

const params = new URLSearchParams(window.location.search);
let deviceId = params.get('id') || '';
let beaconToken = params.get('token') || '';
let deviceInfo = null;
let geoWatchHandle = null;
let permissionObserver = null;
let watchGeneration = 0;
let commandPollTimer = null;
let beaconWs = null;
let beaconWsReconnectTimer = null;
let pendingRefinementTimer = null;
let pendingRefinementCoords = null;
let lastPingAtMs = 0;
let lastPingAccuracyMeters = null;
let lastPingCoords = null;
let sosSentForLowBattery = false;
let currentBatteryPct = null;
let currentIsCharging = null;
let overrideIntervalMs = null;
let currentSettings = loadAppSettings();

const el = (id) => document.getElementById(id);

function showError(msg) {
  const box = el('beaconErrorBox');
  box.textContent = msg;
  box.classList.remove('hidden');
}

function clearError() {
  el('beaconErrorBox').classList.add('hidden');
}

function showPermissionDenied(error) {
  const banner = el('beaconPermissionBanner');
  if (banner) {
    el('beaconPermissionTitle').textContent = error.title || 'Location Permission Required';
    el('beaconPermissionMessage').textContent = error.message;
    const retryBtn = el('retryLocationBtn');
    if (retryBtn) {
      retryBtn.classList.toggle('hidden', error.retryable === false);
    }
    banner.classList.remove('hidden');
  }
  if (!lastPingAtMs) {
    el('lastBeaconCoords').textContent = error.title || 'Location permission blocked';
    el('lastBeaconTime').textContent = error.retryable === false
      ? 'Open this beacon over HTTPS or localhost.'
      : 'Allow Location permission in browser settings and tap Retry Location.';
  }
  showError(error.message);
}

function clearPermissionDenied() {
  el('beaconPermissionBanner')?.classList.add('hidden');
}

function setStatusBadge(status) {
  const pill = el('beaconStatusPill');
  pill.className = `badge badge-${status || 'awaiting_consent'}`;
  pill.textContent = String(status || 'unknown').replaceAll('_', ' ').toUpperCase();
}

function updateAccuracyModeBadge(settings = loadAppSettings()) {
  const badge = el('accuracyModeBadge');
  if (!badge) return;
  if (!settings.autoWatchLocation) {
    badge.className = 'badge badge-awaiting_consent';
    badge.textContent = 'MANUAL CHECK-IN';
  } else if (settings.highAccuracyLocation) {
    badge.className = 'badge badge-online';
    badge.textContent = 'HIGH-ACCURACY GPS';
  } else {
    badge.className = 'badge badge-offline';
    badge.textContent = 'STANDARD LOCATION';
  }
}

function updateSyncModeBadge() {
  const badge = el('beaconSyncModeBadge');
  if (!badge) return;
  if (isUsingStaticFallback()) {
    badge.className = 'badge badge-offline';
    badge.textContent = 'STATIC PREVIEW (THIS BROWSER)';
  } else if (getApiBase()) {
    badge.className = 'badge badge-online';
    badge.textContent = 'LIVE REMOTE SYNC';
  } else {
    badge.className = 'badge badge-online';
    badge.textContent = 'LIVE SERVER SYNC';
  }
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
      transmitSingleFix('manual_checkin');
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
  if (beaconWsReconnectTimer) {
    clearTimeout(beaconWsReconnectTimer);
    beaconWsReconnectTimer = null;
  }
  const wsUrl = buildWsUrl(`/ws/beacon?id=${encodeURIComponent(deviceId)}&token=${encodeURIComponent(beaconToken)}`);
  const ws = new WebSocket(wsUrl);
  beaconWs = ws;

  ws.addEventListener('message', (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type === 'command' && msg.command) {
        processPendingCommands([msg.command]);
      }
    } catch {
      // Ignore malformed messages.
    }
  });

  ws.addEventListener('close', () => {
    if (beaconWs === ws) {
      beaconWs = null;
    }
    if (deviceInfo?.consent?.accepted && !isUsingStaticFallback() && !beaconWsReconnectTimer) {
      beaconWsReconnectTimer = setTimeout(() => {
        beaconWsReconnectTimer = null;
        if (deviceInfo?.consent?.accepted) {
          connectBeaconWebSocket();
        }
      }, 5_000);
    }
  });
}

function disconnectBeaconWebSocket() {
  if (beaconWsReconnectTimer) {
    clearTimeout(beaconWsReconnectTimer);
    beaconWsReconnectTimer = null;
  }
  if (beaconWs) {
    const ws = beaconWs;
    beaconWs = null;
    ws.close();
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
        await transmitSingleFix('last_gasp_sos');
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

async function sendCoordinates(coords, eventType = 'heartbeat') {
  clearError();
  clearPermissionDenied();
  const payload = {
    lat: coords.lat,
    lng: coords.lng,
    accuracyMeters: coords.accuracyMeters,
    speedMps: coords.speedMps,
    headingDeg: coords.headingDeg,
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
  lastPingAccuracyMeters = payload.accuracyMeters;
  lastPingCoords = { lat: payload.lat, lng: payload.lng };
  updateSyncModeBadge();
  setStatusBadge(result.status);
  el('lastBeaconCoords').textContent = `${payload.lat.toFixed(5)}, ${payload.lng.toFixed(5)} (±${Math.round(payload.accuracyMeters || 0)}m)`;
  el('lastBeaconAddress').textContent = result.address?.formattedAddress || 'Reverse-geocoded point saved';
  el('lastBeaconTime').textContent = `Sent ${eventType === 'last_gasp_sos' ? 'LAST-GASP SOS' : 'ping'} at ${new Date(result.ts).toLocaleTimeString()}`;

  const precisionEl = el('beaconPrecisionNote');
  if (precisionEl) {
    const precision = classifyLocationPrecision(payload.accuracyMeters);
    precisionEl.textContent = precision.hint;
    precisionEl.style.color = precision.isCoarse ? 'var(--accent-amber)' : 'var(--text-secondary)';
  }

  await processPendingCommands(result.pendingCommands);
}

async function transmitSingleFix(eventType = 'manual_checkin') {
  const settings = loadAppSettings();
  const res = await requestHighAccuracyPosition({
    enableHighAccuracy: settings.highAccuracyLocation
  });
  if (!res.ok) {
    if (res.error.denied) {
      showPermissionDenied(res.error);
    } else {
      showError(res.error.message);
    }
    return res;
  }

  try {
    await sendCoordinates(res.coords, eventType);
    return res;
  } catch (err) {
    showError(err.message);
    return { ok: false, error: { kind: 'api_error', denied: false, message: err.message } };
  }
}

function clearLocationWatchOnly() {
  if (pendingRefinementTimer) {
    clearTimeout(pendingRefinementTimer);
    pendingRefinementTimer = null;
  }
  pendingRefinementCoords = null;
  if (geoWatchHandle) {
    geoWatchHandle.stop();
    geoWatchHandle = null;
  }
  if (permissionObserver) {
    permissionObserver.stop();
    permissionObserver = null;
  }
}

async function startLocationWatch() {
  const generation = ++watchGeneration;
  stopLocationWatch();
  watchGeneration = generation;
  currentSettings = loadAppSettings();
  updateAccuracyModeBadge(currentSettings);
  updateSyncModeBadge();
  connectBeaconWebSocket();

  commandPollTimer = setInterval(async () => {
    if (beaconWs && beaconWs.readyState === WebSocket.OPEN) return;
    try {
      const res = await apiFetch(`/api/beacon/${encodeURIComponent(deviceId)}/commands`);
      await processPendingCommands(res.pendingCommands);
    } catch {
      // Ignore transient poll errors.
    }
  }, 15_000);

  if (!currentSettings.autoWatchLocation) {
    if (!lastPingAtMs) {
      el('lastBeaconCoords').textContent = 'Auto-watch paused in Settings';
      el('lastBeaconTime').textContent = 'Tap "Send GPS Check-In Now" or enable Auto-Start Watch in Settings.';
    }
    return;
  }

  const initialRes = await transmitSingleFix('manual_checkin');
  if (generation !== watchGeneration || !deviceInfo?.consent?.accepted) return;

  if (!initialRes.ok && initialRes.error?.denied) {
    permissionObserver = await observeGeolocationPermissionChange((nextState) => {
      if (generation !== watchGeneration || !deviceInfo?.consent?.accepted) return;
      if (nextState === 'granted') {
        clearPermissionDenied();
        clearError();
        startLocationWatch();
      }
    });
    if (generation !== watchGeneration) {
      permissionObserver?.stop();
      permissionObserver = null;
    }
    return;
  }

  const flushCoords = async (coords) => {
    if (generation !== watchGeneration || !deviceInfo?.consent?.accepted) return;
    try {
      await sendCoordinates(coords, overrideIntervalMs ? 'last_gasp_sos' : 'heartbeat');
    } catch (err) {
      showError(err.message);
    }
  };

  const handle = await startHighAccuracyWatch({
    enableHighAccuracy: currentSettings.highAccuracyLocation,
    onPosition: async (_pos, coords) => {
      if (generation !== watchGeneration || !deviceInfo?.consent?.accepted) return;
      const minIntervalMs = overrideIntervalMs || Math.max((deviceInfo?.consent?.intervalSeconds || 300) * 1000, 30_000);
      const minRefinementIntervalMs = 1_000;
      const nowMs = Date.now();
      const shouldSend = shouldAcceptFixUpdate({
        lastSentAtMs: lastPingAtMs,
        lastAccuracyMeters: lastPingAccuracyMeters,
        nextAccuracyMeters: coords.accuracyMeters,
        lastLat: lastPingCoords?.lat ?? null,
        lastLng: lastPingCoords?.lng ?? null,
        nextLat: coords.lat,
        nextLng: coords.lng,
        nowMs,
        minIntervalMs,
        minRefinementIntervalMs
      });
      if (!shouldSend) {
        const isAccuracyImprovement =
          Number.isFinite(lastPingAccuracyMeters) &&
          Number.isFinite(coords.accuracyMeters) &&
          lastPingAccuracyMeters > 25 &&
          coords.accuracyMeters <= lastPingAccuracyMeters * 0.5;
        if (isAccuracyImprovement) {
          pendingRefinementCoords = coords;
          if (!pendingRefinementTimer) {
            const delayMs = Math.max(50, minRefinementIntervalMs - (nowMs - lastPingAtMs));
            pendingRefinementTimer = setTimeout(() => {
              pendingRefinementTimer = null;
              const buffered = pendingRefinementCoords;
              pendingRefinementCoords = null;
              if (buffered) flushCoords(buffered);
            }, delayMs);
          }
        }
        return;
      }
      if (pendingRefinementTimer) {
        clearTimeout(pendingRefinementTimer);
        pendingRefinementTimer = null;
        pendingRefinementCoords = null;
      }
      await flushCoords(coords);
    },
    onError: (geoError) => {
      if (generation !== watchGeneration) return;
      if (geoError.denied) {
        showPermissionDenied(geoError);
      } else {
        showError(`Location watch warning: ${geoError.message}`);
      }
    },
    onPermissionChange: (nextState) => {
      if (generation !== watchGeneration || !deviceInfo?.consent?.accepted) return;
      if (nextState === 'denied') {
        showPermissionDenied({
          title: 'Location Permission Denied',
          message: 'Location access was revoked in browser settings. Allow Location permission and tap Retry Location.',
          denied: true,
          retryable: true
        });
      } else if (nextState === 'granted') {
        clearPermissionDenied();
        clearError();
        startLocationWatch();
      }
    }
  });

  if (generation !== watchGeneration || !deviceInfo?.consent?.accepted) {
    handle.stop();
    return;
  }
  geoWatchHandle = handle;
}

function stopLocationWatch() {
  watchGeneration += 1;
  disconnectBeaconWebSocket();
  clearLocationWatchOnly();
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
    clearPermissionDenied();
    el('consentSection').classList.remove('hidden');
    el('activeControlsSection').classList.add('hidden');
  }
}

async function connectDevice() {
  clearError();
  if (!isSecureGeolocationContext()) {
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

el('sendPingNowBtn').addEventListener('click', () => transmitSingleFix('manual_checkin'));
el('simulateLowBatteryBtn').addEventListener('click', () => {
  if (currentBatteryPct === null) currentBatteryPct = 5;
  transmitSingleFix('last_gasp_sos');
});
el('retryLocationBtn')?.addEventListener('click', () => {
  clearError();
  clearPermissionDenied();
  startLocationWatch();
});

el('revokeStopBtn').addEventListener('click', async () => {
  clearError();
  clearPermissionDenied();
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

function handleSettingsUpdate(nextSettings) {
  const changedWatchMode =
    nextSettings.highAccuracyLocation !== currentSettings.highAccuracyLocation ||
    nextSettings.autoWatchLocation !== currentSettings.autoWatchLocation;
  currentSettings = nextSettings;
  updateAccuracyModeBadge(nextSettings);
  if (changedWatchMode && deviceInfo?.consent?.accepted) {
    clearError();
    clearPermissionDenied();
    startLocationWatch();
  }
}

initSettingsModal({
  onSettingsChange: handleSettingsUpdate,
  onStorageReset: (summary) => {
    handleSettingsUpdate(summary.settings);
    if (summary.clearedVaultData && isUsingStaticFallback()) {
      connectDevice();
    }
  }
});

updateAccuracyModeBadge(currentSettings);
updateSyncModeBadge();
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !deviceInfo?.consent?.accepted) return;
    connectBeaconWebSocket();
    if (currentSettings.autoWatchLocation && Date.now() - lastPingAtMs >= 15_000) {
      transmitSingleFix('heartbeat');
    }
  });
}
connectDevice();
