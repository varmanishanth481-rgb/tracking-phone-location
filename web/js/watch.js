import { buildApiUrl, buildWsUrl, isNonJsonStaticResponse, readRouteToken } from './api-client.js';

const shareToken = readRouteToken('token', 'watch');
let unlockToken = '';
let watchWs = null;

const el = (id) => document.getElementById(id);

function renderSharePayload(data) {
  el('watchLoadingCard').classList.add('hidden');

  if (data.locked) {
    el('watchPinCard').classList.remove('hidden');
    el('watchContent').classList.add('hidden');
    el('watchStatusBadge').className = 'badge badge-offline';
    el('watchStatusBadge').textContent = 'PIN LOCKED';
    el('watchPinMeta').textContent = `${data.shareLabel} • ${data.deviceLabel} (${data.platform}) • Expires ${new Date(data.expiresAt).toLocaleString()}`;
    return;
  }

  el('watchPinCard').classList.add('hidden');
  el('watchContent').classList.remove('hidden');

  const d = data.device;
  el('watchStatusBadge').className = `badge badge-${d.status}`;
  el('watchStatusBadge').textContent = d.status.replaceAll('_', ' ').toUpperCase();
  el('watchDeviceTitle').textContent = `${d.name} (${d.platform})`;
  el('watchShareMeta').textContent = `${data.shareLabel} • Expires ${new Date(data.expiresAt).toLocaleString()}`;

  el('watchStatusVal').textContent = d.status.replaceAll('_', ' ').toUpperCase();
  const loc = d.lastLocation;
  el('watchBatteryVal').textContent = loc?.batteryPct !== null && loc?.batteryPct !== undefined ? `${loc.batteryPct}%` : 'N/A';
  el('watchCoordsVal').textContent = loc ? `${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)}` : 'No fix yet';
  el('watchTimeVal').textContent = loc ? new Date(loc.ts).toLocaleString() : 'Never';

  el('watchAddressText').textContent = loc?.address?.formattedAddress || 'Awaiting coordinate fix';
  el('watchZoneText').textContent = d.recoveryZone?.summary || '';

  if (loc) {
    el('watchGoogleLink').href = loc.address?.mapsLinks?.googleMaps || `https://www.google.com/maps/search/?api=1&query=${loc.lat},${loc.lng}`;
    el('watchAppleLink').href = loc.address?.mapsLinks?.appleMaps || `https://maps.apple.com/?ll=${loc.lat},${loc.lng}`;
  }

  const hsList = el('watchHotspotsList');
  hsList.replaceChildren();
  const hotspots = d.intelligence?.hotspots || [];
  if (hotspots.length === 0) {
    const p = document.createElement('div');
    p.className = 'panel-sub';
    p.textContent = 'No extended dwell clusters detected yet.';
    hsList.appendChild(p);
  } else {
    for (const h of hotspots) {
      const item = document.createElement('div');
      item.className = 'feed-item';
      item.textContent = `${h.label} — stopped ${h.dwellMinutes} min (${h.pointCount} fixes)`;
      hsList.appendChild(item);
    }
  }

  const fList = el('watchFinderList');
  fList.replaceChildren();
  if (!d.finderReports?.length) {
    const p = document.createElement('div');
    p.className = 'panel-sub';
    p.textContent = 'No finder drop-off pins received.';
    fList.appendChild(p);
  } else {
    for (const r of d.finderReports) {
      const item = document.createElement('div');
      item.className = 'feed-item';
      item.textContent = `${new Date(r.ts).toLocaleString()}: ${r.finderNote}`;
      fList.appendChild(item);
    }
  }

  connectWatchWs();
}

function connectWatchWs() {
  if (watchWs) return;
  const wsUrl = buildWsUrl(`/ws/watch?token=${encodeURIComponent(shareToken)}`);
  watchWs = new WebSocket(wsUrl);
  watchWs.addEventListener('message', (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.device) {
        renderSharePayload({
          locked: false,
          shareLabel: el('watchShareMeta').textContent.split(' • ')[0],
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          device: msg.device
        });
      }
    } catch {
      // Ignore malformed frames.
    }
  });
}

async function loadWatch() {
  if (!shareToken) {
    el('watchLoadingCard').textContent = 'Missing responder share token in URL.';
    return;
  }
  try {
    const headers = unlockToken ? { 'x-watch-unlock': unlockToken } : {};
    const res = await fetch(buildApiUrl(`/api/watch/${encodeURIComponent(shareToken)}`), { headers });
    if (isNonJsonStaticResponse(res)) {
      throw new Error('Static hosting detected. Connect a live EchoTrace server (?api=https://your-server) to view live responder shares.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    renderSharePayload(data);
  } catch (err) {
    el('watchLoadingCard').textContent = err.message;
  }
}

el('watchPinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  el('watchPinError').classList.add('hidden');
  try {
    const res = await fetch(buildApiUrl(`/api/watch/${encodeURIComponent(shareToken)}/unlock`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: el('watchPinInput').value })
    });
    if (isNonJsonStaticResponse(res)) {
      throw new Error('Static hosting detected. Connect a live EchoTrace server (?api=https://your-server).');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Unlock failed.');
    unlockToken = data.unlockToken || '';
    renderSharePayload(data);
  } catch (err) {
    el('watchPinError').textContent = err.message;
    el('watchPinError').classList.remove('hidden');
  }
});

loadWatch();
