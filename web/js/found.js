import { getAppBasePath, readRouteToken, requestJsonOrStatic } from './api-client.js';
import { loadAppSettings } from './app-settings.js';
import { classifyLocationPrecision, requestHighAccuracyPosition } from './geolocation.js';
import { initSettingsModal } from './settings-modal.js';

const portalLink = document.querySelector('a[href="/report"]');
if (portalLink) {
  portalLink.href = `${getAppBasePath()}/report`;
}

const finderCode = readRouteToken('code', 'found');
let attachedCoords = null;

const el = (id) => document.getElementById(id);

function showError(msg) {
  const box = el('finderErrorBox');
  box.textContent = msg;
  box.classList.remove('hidden');
}

function clearError() {
  el('finderErrorBox').classList.add('hidden');
}

async function loadFinderCard() {
  if (!finderCode) {
    el('finderLoadingCard').textContent = 'Missing recovery card code in URL.';
    return;
  }
  try {
    const data = await requestJsonOrStatic(`/api/finder/${encodeURIComponent(finderCode)}`);
    el('finderLoadingCard').classList.add('hidden');
    el('finderCard').classList.remove('hidden');
    el('finderDeviceLabel').textContent = `${data.deviceLabel} (${data.platform})`;
    el('finderOwnerNote').textContent = data.ownerReturnNote;
  } catch (err) {
    el('finderLoadingCard').textContent = err.message;
  }
}

el('attachGpsBtn').addEventListener('click', async () => {
  const btn = el('attachGpsBtn');
  const statusEl = el('finderGpsStatus');
  const { highAccuracyLocation } = loadAppSettings();
  clearError();
  btn.disabled = true;
  statusEl.textContent = highAccuracyLocation
    ? 'Acquiring high-accuracy GPS pin...'
    : 'Acquiring standard location pin...';

  try {
    const res = await requestHighAccuracyPosition({
      enableHighAccuracy: highAccuracyLocation
    });
    if (!res.ok) {
      attachedCoords = null;
      if (res.error.denied) {
        statusEl.textContent =
          res.error.kind === 'insecure_context'
            ? 'HTTPS required for GPS — you can still submit a pickup note below.'
            : 'Location permission denied — you can still submit a pickup note below, or open Location Settings to troubleshoot.';
        btn.textContent = res.error.retryable ? 'Retry GPS Pin (Optional)' : 'Attach My Current GPS Pin (Optional)';
      } else {
        statusEl.textContent = `Could not get location (${res.error.message})`;
        btn.textContent = 'Retry GPS Pin (Optional)';
      }
      return;
    }

    attachedCoords = {
      lat: Number(res.coords.lat.toFixed(6)),
      lng: Number(res.coords.lng.toFixed(6))
    };
    const accLabel = Number.isFinite(res.coords.accuracyMeters)
      ? ` (±${Math.round(res.coords.accuracyMeters)}m)`
      : '';
    const precision = classifyLocationPrecision(res.coords.accuracyMeters);
    statusEl.textContent = precision.isCoarse
      ? `Pin attached: ${attachedCoords.lat}, ${attachedCoords.lng}${accLabel} — coarse network estimate; retry outdoors for exact GPS.`
      : `Pin attached: ${attachedCoords.lat}, ${attachedCoords.lng}${accLabel}`;
    btn.textContent = 'Update GPS Pin (Optional)';
  } finally {
    btn.disabled = false;
  }
});

el('finderForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  clearError();
  el('finderSuccessBox').classList.add('hidden');
  el('submitFinderBtn').disabled = true;

  try {
    const receipt = await requestJsonOrStatic(`/api/finder/${encodeURIComponent(finderCode)}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        finderNote: el('finderNoteInput').value,
        contactHint: el('finderContactInput').value,
        lat: attachedCoords?.lat ?? null,
        lng: attachedCoords?.lng ?? null
      })
    });
    el('finderSuccessBox').textContent = `Sent safely to the owner of ${receipt.deviceLabel} (Report ID: ${receipt.reportId}). Thank you!`;
    el('finderSuccessBox').classList.remove('hidden');
    el('finderForm').reset();
    attachedCoords = null;
    el('attachGpsBtn').textContent = 'Attach My Current GPS Pin (Optional)';
    el('finderGpsStatus').textContent = 'No GPS attached';
  } catch (err) {
    showError(err.message);
  } finally {
    el('submitFinderBtn').disabled = false;
  }
});

initSettingsModal();
loadFinderCard();
