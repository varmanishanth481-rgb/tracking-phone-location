import { getAppBasePath, requestJsonOrStatic } from './api-client.js';
import { loadAppSettings } from './app-settings.js';
import { classifyLocationPrecision, requestHighAccuracyPosition } from './geolocation.js';
import { initSettingsModal } from './settings-modal.js';

const el = (id) => document.getElementById(id);
let attachedCoords = null;

function initNavLinks() {
  const base = getAppBasePath();
  const backLink = el('backToDashboardLink');
  if (backLink) {
    backLink.href = `${base}/`;
  }
}

function showError(msg) {
  const box = el('pubErrorBox');
  box.textContent = msg;
  box.classList.remove('hidden');
}

function clearError() {
  el('pubErrorBox').classList.add('hidden');
}

el('pubAttachGpsBtn').addEventListener('click', async () => {
  const btn = el('pubAttachGpsBtn');
  const statusEl = el('pubGpsStatus');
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
      statusEl.textContent = res.error.denied
        ? 'Location permission denied — you can still submit with a coarse area or note.'
        : `Could not get GPS (${res.error.message})`;
      return;
    }
    attachedCoords = {
      lat: Number(res.coords.lat.toFixed(6)),
      lng: Number(res.coords.lng.toFixed(6))
    };
    const precision = classifyLocationPrecision(res.coords.accuracyMeters);
    const accLabel = Number.isFinite(res.coords.accuracyMeters) ? ` (±${Math.round(res.coords.accuracyMeters)}m)` : '';
    statusEl.textContent = precision.isCoarse
      ? `Coarse pin attached: ${attachedCoords.lat}, ${attachedCoords.lng}${accLabel}`
      : `Pin attached: ${attachedCoords.lat}, ${attachedCoords.lng}${accLabel}`;
    btn.textContent = 'Update GPS Pin (Optional)';
  } finally {
    btn.disabled = false;
  }
});

el('publicReportForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  clearError();
  el('pubSuccessBox').classList.add('hidden');
  el('pubSubmitBtn').disabled = true;

  try {
    const receipt = await requestJsonOrStatic('/api/public/reports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reportType: el('pubReportType').value,
        category: el('pubCategory').value,
        identifierCode: el('pubIdentifierInput').value.trim(),
        coarseArea: el('pubCoarseArea').value.trim(),
        finderNote: el('pubFinderNote').value.trim(),
        contactHint: el('pubContactHint').value.trim(),
        lat: attachedCoords?.lat ?? null,
        lng: attachedCoords?.lng ?? null
      })
    });

    const box = el('pubSuccessBox');
    box.replaceChildren();
    const title = document.createElement('strong');
    title.textContent = 'Encrypted Public Report Accepted';
    const meta = document.createElement('div');
    meta.style.fontSize = '0.82rem';
    meta.textContent = `Tracking Code: ${receipt.trackingCode} • Claim Secret: ${receipt.claimSecret}`;
    const note = document.createElement('div');
    note.style.fontSize = '0.78rem';
    note.textContent = receipt.privacyNotice;
    box.append(title, meta, note);
    box.classList.remove('hidden');

    el('pubTrackCodeInput').value = receipt.trackingCode;
    el('pubClaimSecretInput').value = receipt.claimSecret;
    el('publicReportForm').reset();
    attachedCoords = null;
    el('pubAttachGpsBtn').textContent = 'Attach My Current GPS Pin (Optional)';
    el('pubGpsStatus').textContent = 'No GPS attached';
  } catch (err) {
    showError(err.message);
  } finally {
    el('pubSubmitBtn').disabled = false;
  }
});

el('pubStatusForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = el('pubTrackCodeInput').value.trim();
  const secret = el('pubClaimSecretInput').value.trim();
  const statusEl = el('pubStatusResult');
  statusEl.textContent = 'Checking status...';
  try {
    const data = await requestJsonOrStatic(`/api/public/reports/${encodeURIComponent(code)}`, {
      headers: { 'x-report-claim-secret': secret }
    });
    statusEl.textContent = `Status: ${data.status} • Type: ${data.reportType} • Category: ${data.deviceCategory}${data.coarseArea ? ` • Area: ${data.coarseArea}` : ''} (${new Date(data.receivedAt).toLocaleString()})`;
  } catch (err) {
    statusEl.textContent = err.message;
  }
});

async function loadPublicAlerts() {
  const listEl = el('pubAlertsList');
  listEl.textContent = 'Loading anonymized lost device alerts...';
  try {
    const area = encodeURIComponent(el('pubFilterArea').value.trim());
    const category = encodeURIComponent(el('pubFilterCategory').value);
    const data = await requestJsonOrStatic(`/api/public/alerts?area=${area}&category=${category}`);
    const alerts = data.alerts || [];
    listEl.replaceChildren();
    if (alerts.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'panel-sub';
      empty.textContent = 'No active public lost device alerts match your filter.';
      listEl.appendChild(empty);
      return;
    }

    for (const item of alerts) {
      const card = document.createElement('div');
      card.className = 'feed-item';

      const top = document.createElement('div');
      top.className = 'feed-item-top';
      const title = document.createElement('strong');
      title.textContent = `${item.deviceLabel} (${item.platform})`;
      const badge = document.createElement('span');
      badge.className = 'badge badge-offline';
      badge.textContent = `${item.category} • ${item.coarseArea || 'Area undisclosed'}`;
      top.append(title, badge);

      const note = document.createElement('div');
      note.style.fontSize = '0.82rem';
      note.style.marginTop = '4px';
      note.textContent = item.safeReturnNote;

      const actions = document.createElement('div');
      actions.className = 'row-wrap';
      actions.style.marginTop = '8px';
      if (item.rewardHint) {
        const reward = document.createElement('span');
        reward.className = 'badge badge-emerald';
        reward.textContent = item.rewardHint;
        actions.appendChild(reward);
      }

      const foundBtn = document.createElement('button');
      foundBtn.type = 'button';
      foundBtn.className = 'btn btn-sm btn-emerald';
      foundBtn.textContent = 'I Found This Device';
      foundBtn.addEventListener('click', () => {
        el('pubReportType').value = 'found_device';
        el('pubCategory').value = item.category || 'phone';
        el('pubIdentifierInput').value = item.finderCode || '';
        el('pubCoarseArea').value = item.coarseArea || '';
        el('pubFinderNote').focus();
      });
      actions.appendChild(foundBtn);

      card.append(top, note, actions);
      listEl.appendChild(card);
    }
  } catch (err) {
    listEl.textContent = err.message;
  }
}

el('pubAlertFilterForm').addEventListener('submit', (e) => {
  e.preventDefault();
  loadPublicAlerts();
});
el('pubRefreshAlertsBtn').addEventListener('click', loadPublicAlerts);

initNavLinks();
initSettingsModal();
loadPublicAlerts();
