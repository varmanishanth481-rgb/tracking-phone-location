import { buildFirestoreDocumentUrl, fetchLastLocationFromFirestore } from './firestore-adapter.js';
import { generateQrSvgString } from './qr.js';

const el = (id) => document.getElementById(id);

let devices = [];
let selectedDeviceId = null;
let firestoreOverridePoint = null;
let mapMode = typeof window.L === 'object' ? 'leaflet' : 'radar';
let leafletMap = null;
let leafletLayerGroup = null;
let tileErrorCount = 0;
let qrBaseOrigin = window.location.origin;

const ANDROID_CHECKLIST_STEPS = [
  {
    id: 'google_signin',
    title: '1. Verify Google Account Sign-In',
    detail: 'Open Settings → Passwords & accounts and confirm your primary Google account is active on the phone.'
  },
  {
    id: 'global_location',
    title: '2. Turn On Global Location Services',
    detail: 'Open Settings → Location and toggle Use Location ON (and enable Google Location Accuracy).'
  },
  {
    id: 'enable_fmd',
    title: '3. Enable Find My Device',
    detail: 'Open Settings → Security & privacy → Device finders → Find My Device and turn Use Find My Device ON.'
  },
  {
    id: 'offline_network',
    title: '4. Enable Offline Finding (If Available)',
    detail: 'Inside Find My Device settings, select "Find your offline devices" → "With network in high-traffic areas" or "all areas".'
  },
  {
    id: 'maps_timeline',
    title: '5. Activate Google Maps Timeline (Optional)',
    detail: 'Open Google Maps → Profile → Your Timeline to keep encrypted device-backed route history.'
  },
  {
    id: 'lockscreen_qr',
    title: '6. Set Lock-Screen Emergency Return Text / QR',
    detail: 'Settings → Display → Lock screen → Add text on lock screen with your safe Finder Portal short link or QR wallpaper.'
  }
];

function showToast(message) {
  const banner = el('toastBanner');
  banner.textContent = message;
  banner.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => banner.classList.add('hidden'), 3600);
}

function getSelectedDevice() {
  return devices.find((d) => d.id === selectedDeviceId) || devices[0] || null;
}

function formatTimeAgo(iso) {
  if (!iso) return 'Never';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ms).toLocaleString();
}

function renderSvgInto(container, svgString) {
  container.replaceChildren();
  const parsed = new DOMParser().parseFromString(svgString, 'image/svg+xml');
  const svgEl = parsed.documentElement;
  if (svgEl && svgEl.nodeName.toLowerCase() === 'svg') {
    container.appendChild(document.importNode(svgEl, true));
  }
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function upsertDevice(updatedDevice) {
  const idx = devices.findIndex((d) => d.id === updatedDevice.id);
  if (idx >= 0) {
    devices[idx] = updatedDevice;
  } else {
    devices.push(updatedDevice);
  }
  if (!selectedDeviceId) {
    selectedDeviceId = updatedDevice.id;
  }
}

/* ---------- Device Rail ---------- */
function renderDeviceRail() {
  const list = el('deviceList');
  list.replaceChildren();
  el('deviceCountBadge').textContent = String(devices.length);

  if (devices.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'panel-sub';
    empty.textContent = 'No devices registered yet. Click "+ Register Device" above to protect your phone.';
    list.appendChild(empty);
    return;
  }

  for (const d of devices) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `device-card${d.id === selectedDeviceId ? ' active' : ''}`;
    btn.addEventListener('click', () => {
      selectedDeviceId = d.id;
      firestoreOverridePoint = null;
      el('auditVerifyStatus').textContent = 'Click "Verify Chain" to check SHA-256 continuity.';
      renderAll();
    });

    const top = document.createElement('div');
    top.className = 'device-card-top';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'device-name';
    nameSpan.textContent = d.name;

    const badge = document.createElement('span');
    badge.className = `badge badge-${d.status}`;
    badge.textContent = d.status.replaceAll('_', ' ');

    top.append(nameSpan, badge);

    const meta = document.createElement('div');
    meta.className = 'device-meta';
    const platSpan = document.createElement('span');
    platSpan.textContent = `${d.platform}${d.isDemo ? ' • sim' : ''}`;
    const timeSpan = document.createElement('span');
    timeSpan.textContent = d.lastLocation ? formatTimeAgo(d.lastLocation.ts) : 'No beacon yet';
    meta.append(platSpan, timeSpan);

    btn.append(top, meta);
    list.appendChild(btn);
  }
}

/* ---------- Alert Banner ---------- */
function renderAlertBanner(device) {
  const banner = el('activeAlertBanner');
  const textEl = el('activeAlertText');
  const metaEl = el('activeAlertMeta');

  if (!device) {
    banner.classList.add('hidden');
    return;
  }

  if (device.finderReports?.length > 0) {
    const latest = device.finderReports[0];
    banner.className = 'alert-banner alert-emerald';
    textEl.textContent = `Good Samaritan Report (${formatTimeAgo(latest.ts)}): "${latest.finderNote}"`;
    metaEl.textContent = latest.address?.shortLabel || 'Drop-Off Note';
    banner.classList.remove('hidden');
    return;
  }

  if (device.status === 'low_battery_sos') {
    banner.className = 'alert-banner alert-sos';
    textEl.textContent = `LAST-GASP BATTERY SOS (${device.lastLocation?.batteryPct ?? '<10'}%): High-accuracy pre-shutdown fix captured at ${device.lastLocation?.address?.shortLabel || 'last coordinates'}.`;
    metaEl.textContent = 'CRITICAL SOS';
    banner.classList.remove('hidden');
    return;
  }

  if (device.status === 'offline' && device.recoveryZone?.active) {
    banner.className = 'alert-banner alert-offline';
    textEl.textContent = `DEVICE OFFLINE: Dead-reckoning zone projected (${device.recoveryZone.searchRadiusMeters}m radius, ${device.recoveryZone.compassDirection}).`;
    metaEl.textContent = device.recoveryZone.mobilityMode.toUpperCase();
    banner.classList.remove('hidden');
    return;
  }

  banner.classList.add('hidden');
}

/* ---------- Map Rendering (Leaflet + Canvas Radar Fallback) ---------- */
function ensureLeaflet() {
  if (typeof window.L !== 'object') return false;
  if (!leafletMap) {
    leafletMap = window.L.map('leafletMap', { zoomControl: true }).setView([17.444, 78.376], 15);
    const tileLayer = window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors'
    });
    tileLayer.on('tileerror', () => {
      tileErrorCount += 1;
      if (tileErrorCount >= 4 && mapMode === 'leaflet') {
        mapMode = 'radar';
        syncMapVisibility();
        renderRadarMap(getSelectedDevice());
        showToast('Map tiles unavailable offline — switched to Tactical Radar.');
      }
    });
    tileLayer.addTo(leafletMap);
    leafletLayerGroup = window.L.layerGroup().addTo(leafletMap);
  }
  return true;
}

function syncMapVisibility() {
  const leafEl = el('leafletMap');
  const radEl = el('radarCanvas');
  const btn = el('toggleMapModeBtn');

  if (mapMode === 'leaflet' && typeof window.L === 'object') {
    leafEl.classList.remove('hidden');
    radEl.classList.add('hidden');
    btn.textContent = 'Switch to Tactical Radar';
    if (leafletMap) setTimeout(() => leafletMap.invalidateSize(), 50);
  } else {
    leafEl.classList.add('hidden');
    radEl.classList.remove('hidden');
    btn.textContent = typeof window.L === 'object' ? 'Switch to Street Map' : 'Tactical Radar (Offline Ready)';
  }
}

function renderLeafletMap(device) {
  if (!ensureLeaflet() || !leafletLayerGroup) return;
  leafletLayerGroup.clearLayers();

  const boundsPoints = [];
  const activePoint = firestoreOverridePoint || device?.lastLocation;
  const trail = firestoreOverridePoint ? [firestoreOverridePoint] : (device?.trail || []);

  // Safe-zone geofence circles
  if (!firestoreOverridePoint && device?.geofences?.length) {
    for (const gf of device.geofences) {
      if (!gf.active) continue;
      const color = gf.lastState === 'outside' ? '#ef4444' : '#22c55e';
      const circle = window.L.circle([gf.centerLat, gf.centerLng], {
        radius: gf.radiusMeters,
        color,
        weight: 2,
        dashArray: '4 4',
        fillColor: color,
        fillOpacity: 0.08
      }).addTo(leafletLayerGroup);
      circle.bindPopup(`Safe Zone: ${gf.name} (${gf.radiusMeters}m) — ${gf.lastState}`);
      boundsPoints.push([gf.centerLat, gf.centerLng]);
    }
  }

  if (trail.length >= 2) {
    const latlngs = trail.map((p) => [p.lat, p.lng]);
    window.L.polyline(latlngs, { color: '#38bdf8', weight: 3, opacity: 0.85, dashArray: '6 4' }).addTo(leafletLayerGroup);
    for (let i = 0; i < trail.length - 1; i += 1) {
      const p = trail[i];
      window.L.circleMarker([p.lat, p.lng], {
        radius: 4,
        color: '#38bdf8',
        fillColor: '#38bdf8',
        fillOpacity: 0.75
      }).addTo(leafletLayerGroup);
      boundsPoints.push([p.lat, p.lng]);
    }
  }

  const zone = !firestoreOverridePoint ? device?.recoveryZone : null;
  if (zone?.active) {
    if (zone.conePolygon?.length >= 3) {
      window.L.polygon(zone.conePolygon, {
        color: '#f59e0b',
        weight: 2,
        dashArray: '5 5',
        fillColor: '#f59e0b',
        fillOpacity: 0.16
      }).addTo(leafletLayerGroup);
      for (const pt of zone.conePolygon) boundsPoints.push(pt);
    } else if (zone.center) {
      window.L.circle([zone.center.lat, zone.center.lng], {
        radius: zone.searchRadiusMeters,
        color: '#f59e0b',
        weight: 2,
        dashArray: '5 5',
        fillColor: '#f59e0b',
        fillOpacity: 0.14
      }).addTo(leafletLayerGroup);
    }
  }

  if (activePoint) {
    const color =
      device?.status === 'low_battery_sos' || activePoint.eventType === 'last_gasp_sos'
        ? '#ef4444'
        : device?.status === 'offline'
          ? '#f59e0b'
          : '#10b981';

    if (Number.isFinite(activePoint.accuracyMeters) && activePoint.accuracyMeters > 0) {
      window.L.circle([activePoint.lat, activePoint.lng], {
        radius: activePoint.accuracyMeters,
        color,
        weight: 1,
        fillColor: color,
        fillOpacity: 0.12
      }).addTo(leafletLayerGroup);
    }

    const marker = window.L.circleMarker([activePoint.lat, activePoint.lng], {
      radius: 9,
      color: '#ffffff',
      weight: 2,
      fillColor: color,
      fillOpacity: 1
    }).addTo(leafletLayerGroup);

    const popupText = `${device?.name || 'Device'} — ${activePoint.address?.shortLabel || `${activePoint.lat}, ${activePoint.lng}`}`;
    marker.bindPopup(popupText);
    boundsPoints.push([activePoint.lat, activePoint.lng]);
  }

  if (device?.finderReports?.length) {
    for (const r of device.finderReports) {
      if (Number.isFinite(r.lat) && Number.isFinite(r.lng)) {
        const fMarker = window.L.circleMarker([r.lat, r.lng], {
          radius: 8,
          color: '#ffffff',
          weight: 2,
          fillColor: '#a855f7',
          fillOpacity: 0.95
        }).addTo(leafletLayerGroup);
        fMarker.bindPopup(`Finder Pin: ${r.finderNote}`);
        boundsPoints.push([r.lat, r.lng]);
      }
    }
  }

  if (boundsPoints.length === 1) {
    leafletMap.setView(boundsPoints[0], 16);
  } else if (boundsPoints.length > 1) {
    leafletMap.fitBounds(boundsPoints, { padding: [36, 36], maxZoom: 17 });
  }
}

function renderRadarMap(device) {
  const canvas = el('radarCanvas');
  const rect = canvas.parentElement.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const width = Math.max(320, Math.floor(rect.width));
  const height = Math.max(260, Math.floor(rect.height));
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  ctx.fillStyle = '#070c12';
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.08)';
  ctx.lineWidth = 1;
  for (let x = 0; x < width; x += 40) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
  for (let y = 0; y < height; y += 40) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  const activePoint = firestoreOverridePoint || device?.lastLocation;
  const trail = firestoreOverridePoint ? [firestoreOverridePoint] : (device?.trail || []);
  const zone = !firestoreOverridePoint ? device?.recoveryZone : null;
  const geofences = !firestoreOverridePoint ? (device?.geofences || []) : [];
  const finderPins = (device?.finderReports || []).filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lng));

  const allPts = [];
  for (const p of trail) allPts.push([p.lat, p.lng]);
  if (activePoint) allPts.push([activePoint.lat, activePoint.lng]);
  if (zone?.active && zone.conePolygon?.length) {
    for (const c of zone.conePolygon) allPts.push(c);
  }
  for (const gf of geofences) allPts.push([gf.centerLat, gf.centerLng]);
  for (const f of finderPins) allPts.push([f.lat, f.lng]);

  if (allPts.length === 0) {
    ctx.fillStyle = '#94a3b8';
    ctx.font = '14px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('No coordinates recorded yet. Pair a phone or run a simulation.', width / 2, height / 2);
    return;
  }

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  for (const [lat, lng] of allPts) {
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
    minLng = Math.min(minLng, lng);
    maxLng = Math.max(maxLng, lng);
  }

  const latPad = Math.max((maxLat - minLat) * 0.25, 0.0025);
  const lngPad = Math.max((maxLng - minLng) * 0.25, 0.0025);
  minLat -= latPad;
  maxLat += latPad;
  minLng -= lngPad;
  maxLng += lngPad;

  const project = (lat, lng) => {
    const x = 40 + ((lng - minLng) / (maxLng - minLng)) * (width - 80);
    const y = height - 40 - ((lat - minLat) / (maxLat - minLat)) * (height - 80);
    return [x, y];
  };

  // Safe-zone geofences (approximated ring on equirectangular grid)
  const metersPerDegLat = 111_320;
  const pxPerMeter = ((height - 80) / ((maxLat - minLat) * metersPerDegLat));
  for (const gf of geofences) {
    if (!gf.active) continue;
    const [gx, gy] = project(gf.centerLat, gf.centerLng);
    const rPx = Math.max(12, Math.min(260, gf.radiusMeters * pxPerMeter));
    ctx.save();
    ctx.beginPath();
    ctx.arc(gx, gy, rPx, 0, Math.PI * 2);
    ctx.strokeStyle = gf.lastState === 'outside' ? '#ef4444' : '#22c55e';
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = gf.lastState === 'outside' ? 'rgba(239, 68, 68, 0.08)' : 'rgba(34, 197, 94, 0.08)';
    ctx.fill();
    ctx.restore();
  }

  if (activePoint) {
    const [cx, cy] = project(activePoint.lat, activePoint.lng);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
    for (const r of [45, 95, 145]) {
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  if (zone?.active && zone.conePolygon?.length >= 3) {
    ctx.save();
    ctx.beginPath();
    zone.conePolygon.forEach(([lat, lng], idx) => {
      const [x, y] = project(lat, lng);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.fillStyle = 'rgba(245, 158, 11, 0.18)';
    ctx.fill();
    ctx.setLineDash([6, 5]);
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  if (trail.length >= 2) {
    ctx.beginPath();
    trail.forEach((p, idx) => {
      const [x, y] = project(p.lat, p.lng);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    for (let i = 0; i < trail.length - 1; i += 1) {
      const [x, y] = project(trail[i].lat, trail[i].lng);
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#38bdf8';
      ctx.fill();
    }
  }

  for (const r of finderPins) {
    const [fx, fy] = project(r.lat, r.lng);
    ctx.beginPath();
    ctx.arc(fx, fy, 7, 0, Math.PI * 2);
    ctx.fillStyle = '#a855f7';
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#e9d5ff';
    ctx.font = '11px Inter, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('Finder Drop-Off', fx + 10, fy + 4);
  }

  if (activePoint) {
    const [ax, ay] = project(activePoint.lat, activePoint.lng);
    const color =
      device?.status === 'low_battery_sos' || activePoint.eventType === 'last_gasp_sos'
        ? '#ef4444'
        : device?.status === 'offline'
          ? '#f59e0b'
          : '#10b981';

    ctx.beginPath();
    ctx.arc(ax, ay, 16, 0, Math.PI * 2);
    ctx.fillStyle = `${color}33`;
    ctx.fill();

    ctx.beginPath();
    ctx.arc(ax, ay, 8, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = '#f1f5f9';
    ctx.font = '600 12px Inter, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(device?.name || 'Tracked Device', ax + 12, ay - 6);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '11px monospace';
    ctx.fillText(`${activePoint.lat.toFixed(5)}, ${activePoint.lng.toFixed(5)}`, ax + 12, ay + 10);
  }

  ctx.fillStyle = '#64748b';
  ctx.font = '700 11px monospace';
  ctx.textAlign = 'left';
  ctx.fillText('N ↑  TACTICAL RADAR PROJECTION', 14, 22);
}

/* ---------- Main Tabs Rendering ---------- */
function renderCommandsAndGeofences(device) {
  const cmdList = el('commandQueueList');
  const gfList = el('geofenceList');
  const anmList = el('anomalyFeedList');
  cmdList.replaceChildren();
  gfList.replaceChildren();
  anmList.replaceChildren();

  if (!device) return;

  if (!device.commands?.length) {
    const empty = document.createElement('div');
    empty.className = 'panel-sub';
    empty.textContent = 'No remote commands queued yet.';
    cmdList.appendChild(empty);
  } else {
    for (const c of device.commands.slice(0, 6)) {
      const item = document.createElement('div');
      item.className = 'feed-item';
      const meta = document.createElement('div');
      meta.className = 'feed-meta';
      meta.textContent = `${c.commandType.toUpperCase()} • ${c.status.toUpperCase()} • ${formatTimeAgo(c.createdAt)}`;
      item.appendChild(meta);
      if (c.payload?.message) {
        const msg = document.createElement('div');
        msg.textContent = c.payload.message;
        item.appendChild(msg);
      }
      cmdList.appendChild(item);
    }
  }

  if (!device.geofences?.length) {
    const empty = document.createElement('div');
    empty.className = 'panel-sub';
    empty.textContent = 'No Safe-Zone geofences defined.';
    gfList.appendChild(empty);
  } else {
    for (const gf of device.geofences) {
      const item = document.createElement('div');
      item.className = 'feed-item';
      item.style.display = 'flex';
      item.style.justifyContent = 'space-between';
      item.style.alignItems = 'center';
      item.style.gap = '8px';

      const info = document.createElement('div');
      info.textContent = `${gf.name} (${gf.radiusMeters}m) — ${gf.lastState.toUpperCase()}`;

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger btn-sm';
      delBtn.textContent = 'Remove';
      delBtn.addEventListener('click', async () => {
        const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/geofences/${encodeURIComponent(gf.id)}`, {
          method: 'DELETE'
        });
        upsertDevice(res.device);
        renderAll();
      });

      item.append(info, delBtn);
      gfList.appendChild(item);
    }
  }

  if (!device.anomalies?.length) {
    const empty = document.createElement('div');
    empty.className = 'panel-sub';
    empty.textContent = 'No geofence breaches, teleport jumps, or SOS alerts.';
    anmList.appendChild(empty);
  } else {
    for (const anm of device.anomalies.slice(0, 6)) {
      const item = document.createElement('div');
      item.className = 'feed-item';
      const meta = document.createElement('div');
      meta.className = 'feed-meta';
      meta.textContent = `[${anm.severity.toUpperCase()}] ${anm.kind} • ${formatTimeAgo(anm.ts)}`;
      const body = document.createElement('div');
      body.textContent = anm.summary;
      item.append(meta, body);
      anmList.appendChild(item);
    }
  }
}

function renderTelemetry(device) {
  const active = firestoreOverridePoint || device?.lastLocation || null;

  if (!device && !active) {
    el('statStatus').textContent = '—';
    el('statBattery').textContent = '—';
    el('statCoords').textContent = '—';
    el('statLastSeen').textContent = '—';
    renderCommandsAndGeofences(null);
    return;
  }

  el('statStatus').textContent = firestoreOverridePoint
    ? 'FIRESTORE SYNC'
    : device.status.replaceAll('_', ' ').toUpperCase();

  el('statBattery').textContent = active
    ? `${active.batteryPct !== null && active.batteryPct !== undefined ? `${active.batteryPct}%` : 'N/A'} (${active.eventType.replaceAll('_', ' ')})`
    : 'Awaiting beacon';

  el('statCoords').textContent = active ? `${active.lat.toFixed(5)}, ${active.lng.toFixed(5)}` : 'No fix yet';
  el('statLastSeen').textContent = active ? formatTimeAgo(active.ts) : 'Never';

  if (active) {
    el('addressHeadline').textContent = active.address?.shortLabel || `${active.lat.toFixed(5)}, ${active.lng.toFixed(5)}`;
    el('addressSubline').textContent = `${active.address?.formattedAddress || 'Reverse-geocoded coordinate'} • Provider: ${active.address?.provider || active.source}`;
    const links = active.address?.mapsLinks || {
      googleMaps: `https://www.google.com/maps/search/?api=1&query=${active.lat},${active.lng}`,
      appleMaps: `https://maps.apple.com/?ll=${active.lat},${active.lng}`
    };
    el('googleMapsLink').href = links.googleMaps;
    el('appleMapsLink').href = links.appleMaps;
  } else {
    el('addressHeadline').textContent = 'Reverse-Geocoded Street Address';
    el('addressSubline').textContent = 'Waiting for location beacon or Firestore sync...';
    el('googleMapsLink').href = '#';
    el('appleMapsLink').href = '#';
  }

  const zone = device?.recoveryZone;
  const intel = device?.intelligence;
  if (zone?.center) {
    el('recoveryConfidenceBadge').textContent = zone.active ? `${zone.mobilityMode.toUpperCase()} (${zone.confidence})` : 'ONLINE STANDBY';
    el('recoverySummaryText').textContent = zone.summary;
    const kalmanSpeed = intel?.filter ? ` | Kalman Speed: ${intel.filter.smoothedSpeedKmh} km/h` : '';
    el('recoveryStatsRow').textContent =
      `Speed: ${zone.estimatedSpeedKmh} km/h${kalmanSpeed} • Heading: ${zone.compassDirection}${zone.bearingDeg !== null ? ` (${zone.bearingDeg}°)` : ''} • Search Radius: ${zone.searchRadiusMeters} m • Horizon: ${zone.horizonMinutes} min`;
  } else {
    el('recoveryConfidenceBadge').textContent = 'NO FIX';
    el('recoverySummaryText').textContent = zone?.reason || 'Send a check-in or run a simulation to project a recovery zone.';
    el('recoveryStatsRow').textContent = '';
  }

  const hotspots = intel?.hotspots || [];
  el('dwellHotspotsRow').textContent = hotspots.length
    ? `Dwell Hotspots: ${hotspots.map((h) => `${h.label} (${h.dwellMinutes}m, ${h.pointCount} fixes)`).join(' • ')}`
    : '';

  el('resetDemoBtn').classList.toggle('hidden', !device?.isDemo);
  renderCommandsAndGeofences(device);

  syncMapVisibility();
  if (mapMode === 'leaflet' && typeof window.L === 'object') {
    renderLeafletMap(device);
  } else {
    renderRadarMap(device);
  }
}

function renderQrAndFinderTab(device) {
  if (!device) {
    el('qrDeviceTitle').textContent = 'No device selected';
    el('qrReturnNotePreview').textContent = 'Register or select a device to generate a Lock-Screen QR card.';
    el('finderQrContainer').replaceChildren();
    el('beaconQrContainer').replaceChildren();
    el('beaconLinkInput').value = '';
    el('finderPortalAnchor').href = '#';
    el('finderPortalAnchor').textContent = 'No device selected';
    el('finderReportsList').replaceChildren();
    el('finderCountBadge').textContent = '0 reports';
    return;
  }

  if (!el('qrHostInput').value) {
    el('qrHostInput').value = qrBaseOrigin;
  }
  el('returnNoteEditor').value = device.ownerReturnNote || '';
  el('qrDeviceTitle').textContent = `${device.name} (${device.platform})`;
  el('qrReturnNotePreview').textContent = device.ownerReturnNote || '';

  const foundUrl = `${qrBaseOrigin.replace(/\/+$/, '')}/found/${encodeURIComponent(device.finderCode)}`;
  el('finderPortalAnchor').href = foundUrl;
  el('finderPortalAnchor').textContent = foundUrl;
  renderSvgInto(el('finderQrContainer'), generateQrSvgString(foundUrl));

  const beaconUrl = `${qrBaseOrigin.replace(/\/+$/, '')}/beacon?id=${encodeURIComponent(device.id)}&token=${encodeURIComponent(device.beaconToken)}`;
  el('beaconLinkInput').value = beaconUrl;
  el('openBeaconLink').href = beaconUrl;
  renderSvgInto(el('beaconQrContainer'), generateQrSvgString(beaconUrl));

  const list = el('finderReportsList');
  list.replaceChildren();
  const reports = device.finderReports || [];
  el('finderCountBadge').textContent = `${reports.length} report${reports.length === 1 ? '' : 's'}`;

  if (reports.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'panel-sub';
    empty.textContent = 'No Good Samaritan drop-off reports yet. Test it by opening the Finder Portal link or clicking "Simulate Finder QR Drop-Off Pin".';
    list.appendChild(empty);
    return;
  }

  for (const r of reports) {
    const item = document.createElement('div');
    item.className = 'feed-item';

    const meta = document.createElement('div');
    meta.className = 'feed-meta';
    meta.textContent = `${new Date(r.ts).toLocaleString()} • ${r.id}`;

    const body = document.createElement('div');
    body.textContent = r.finderNote;

    item.append(meta, body);
    if (r.contactHint) {
      const hint = document.createElement('div');
      hint.className = 'panel-sub';
      hint.textContent = `Contact hint: ${r.contactHint}`;
      item.appendChild(hint);
    }
    if (r.address?.formattedAddress) {
      const loc = document.createElement('div');
      loc.className = 'panel-sub';
      loc.textContent = `Pickup pin: ${r.address.formattedAddress}`;
      item.appendChild(loc);
    }
    list.appendChild(item);
  }

  // Emergency responder scoped shares
  const shareList = el('emergencySharesList');
  shareList.replaceChildren();
  const shares = device.emergencyShares || [];
  if (!shares.length) {
    const empty = document.createElement('div');
    empty.className = 'panel-sub';
    empty.textContent = 'No active Emergency Responder share links.';
    shareList.appendChild(empty);
  } else {
    for (const s of shares) {
      const item = document.createElement('div');
      item.className = 'feed-item';
      item.style.display = 'flex';
      item.style.justifyContent = 'space-between';
      item.style.alignItems = 'center';
      item.style.gap = '8px';

      const info = document.createElement('div');
      const linkUrl = `${qrBaseOrigin.replace(/\/+$/, '')}/watch/${encodeURIComponent(s.token)}`;
      const a = document.createElement('a');
      a.href = linkUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = `${s.label}${s.pinProtected ? ' 🔒PIN' : ''}`;
      const sub = document.createElement('div');
      sub.className = 'feed-meta';
      sub.textContent = `Views: ${s.viewCount} • Expires ${new Date(s.expiresAt).toLocaleString()}`;
      info.append(a, sub);

      const revBtn = document.createElement('button');
      revBtn.type = 'button';
      revBtn.className = 'btn btn-danger btn-sm';
      revBtn.textContent = 'Revoke';
      revBtn.addEventListener('click', async () => {
        const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/shares/${encodeURIComponent(s.token)}`, {
          method: 'DELETE'
        });
        upsertDevice(res.device);
        renderAll();
      });

      item.append(info, revBtn);
      shareList.appendChild(item);
    }
  }
}

function renderPrivacyTab(device) {
  if (!device) {
    el('consentStatusBadge').className = 'badge badge-demo';
    el('consentStatusBadge').textContent = 'NO DEVICE';
    el('privacyConsentTs').textContent = '—';
    el('privacyInterval').textContent = '—';
    el('auditLogList').replaceChildren();
    return;
  }

  const accepted = Boolean(device.consent?.accepted);
  const badge = el('consentStatusBadge');
  badge.className = `badge ${accepted ? 'badge-online' : 'badge-offline'}`;
  badge.textContent = accepted ? 'EXPLICIT CONSENT ACTIVE' : 'CONSENT NOT ACTIVE';

  el('privacyConsentTs').textContent = accepted
    ? `Accepted ${new Date(device.consent.acceptedAt).toLocaleString()}`
    : device.consent?.revokedAt
      ? `Revoked ${new Date(device.consent.revokedAt).toLocaleString()}`
      : 'Not yet granted';

  el('privacyInterval').textContent = `${device.consent?.intervalSeconds || 300}s (${Math.round((device.consent?.intervalSeconds || 300) / 60)} min balanced)`;
  el('retentionSelect').value = device.retentionMode || 'trail_24h';
  el('webhookUrlInput').value = device.alertWebhookUrl || '';

  const auditList = el('auditLogList');
  auditList.replaceChildren();
  for (const entry of device.auditLog || []) {
    const item = document.createElement('div');
    item.className = 'feed-item';

    const meta = document.createElement('div');
    meta.className = 'feed-meta';
    const shortHash = entry.entryHash ? ` • #${entry.entryHash.slice(0, 10)}` : '';
    meta.textContent = `${new Date(entry.ts).toLocaleString()} • ${entry.action}${shortHash}`;

    const detail = document.createElement('div');
    detail.textContent = entry.detail;

    item.append(meta, detail);
    auditList.appendChild(item);
  }

  const whList = el('webhookDeliveriesList');
  whList.replaceChildren();
  const deliveries = device.webhookDeliveries || [];
  if (!deliveries.length) {
    const empty = document.createElement('div');
    empty.className = 'panel-sub';
    empty.textContent = 'No webhook deliveries queued yet.';
    whList.appendChild(empty);
  } else {
    for (const w of deliveries) {
      const item = document.createElement('div');
      item.className = 'feed-item';
      item.style.display = 'flex';
      item.style.justifyContent = 'space-between';
      item.style.alignItems = 'center';
      item.style.gap = '8px';

      const text = document.createElement('div');
      text.textContent = `${w.eventName} • ${w.status.toUpperCase()} (${w.attempts}/${w.maxAttempts})${w.lastStatusCode ? ` HTTP ${w.lastStatusCode}` : ''}`;
      item.appendChild(text);

      if (w.status === 'dead_letter' || w.status === 'pending') {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn btn-sm';
        retryBtn.textContent = 'Retry';
        retryBtn.addEventListener('click', async () => {
          try {
            await apiFetch(`/api/owner/webhooks/${encodeURIComponent(w.id)}/retry`, { method: 'POST' });
            showToast('Webhook delivery retried.');
            init();
          } catch (err) {
            showToast(err.message);
          }
        });
        item.appendChild(retryBtn);
      }
      whList.appendChild(item);
    }
  }
}

async function refreshEngineMetrics() {
  try {
    const data = await apiFetch('/api/owner/metrics');
    const c = data.database.counts;
    const sizeKb = (data.database.dbSizeBytes / 1024).toFixed(1);
    el('engineMetricsText').textContent =
      `Engine: ${data.database.engine} (${data.database.journalMode}) • DB: ${sizeKb} KB • Points: ${c.locationPoints} • Geofences: ${c.geofences} • Shares: ${c.emergencyShares} • Cache Hits/Misses: ${data.metrics.geocodeCacheHits}/${data.metrics.geocodeCacheMisses} • WS Clients: ${data.websocket.totalWsConnections} • Watchdog Sweeps: ${data.watchdog.sweepsRun}`;
  } catch (err) {
    el('engineMetricsText').textContent = `Metrics unavailable: ${err.message}`;
  }
}

function renderChecklist() {
  const saved = JSON.parse(localStorage.getItem('echotrace_android_checklist') || '{}');
  const container = el('readinessChecklist');
  container.replaceChildren();
  let completed = 0;

  for (const step of ANDROID_CHECKLIST_STEPS) {
    if (saved[step.id]) completed += 1;
    const label = document.createElement('label');
    label.className = 'checklist-item';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(saved[step.id]);
    cb.addEventListener('change', () => {
      saved[step.id] = cb.checked;
      localStorage.setItem('echotrace_android_checklist', JSON.stringify(saved));
      renderChecklist();
    });

    const textWrap = document.createElement('div');
    const title = document.createElement('div');
    title.style.fontWeight = '600';
    title.style.fontSize = '0.86rem';
    title.textContent = step.title;

    const detail = document.createElement('div');
    detail.className = 'panel-sub';
    detail.textContent = step.detail;

    textWrap.append(title, detail);
    label.append(cb, textWrap);
    container.appendChild(label);
  }
  el('checklistProgressBadge').textContent = `${completed} / ${ANDROID_CHECKLIST_STEPS.length} ready`;
}

function updateFirestoreCurlPreview() {
  const projectId = el('fsProjectId').value.trim() || 'YOUR_PROJECT_ID';
  const uid = el('fsUid').value.trim() || 'YOUR_USER_UID';
  const apiKey = el('fsApiKey').value.trim();
  const url = buildFirestoreDocumentUrl({ projectId, uid, apiKey });
  el('fsCurlPreview').textContent =
    `# Equivalent Firestore REST GET (Section 5):\ncurl -H "Authorization: Bearer <FIREBASE_ID_TOKEN>" \\\n  "${url}"`;
}

function renderAll() {
  const device = getSelectedDevice();
  if (device && selectedDeviceId !== device.id) {
    selectedDeviceId = device.id;
  }
  renderDeviceRail();
  renderAlertBanner(device);
  renderTelemetry(device);
  renderQrAndFinderTab(device);
  renderPrivacyTab(device);
}

/* ---------- Event Listeners & Boot ---------- */
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    btn.classList.add('active');
    el(btn.dataset.tab).classList.remove('hidden');
    if (btn.dataset.tab === 'mapTab') {
      syncMapVisibility();
      if (mapMode === 'radar') renderRadarMap(getSelectedDevice());
    }
    if (btn.dataset.tab === 'privacyTab') {
      refreshEngineMetrics();
    }
  });
});

el('openNewDeviceBtn').addEventListener('click', () => el('newDeviceFormPanel').classList.remove('hidden'));
el('closeNewDeviceBtn').addEventListener('click', () => el('newDeviceFormPanel').classList.add('hidden'));

el('newDeviceForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await apiFetch('/api/owner/devices', {
      method: 'POST',
      body: JSON.stringify({
        name: el('devNameInput').value,
        platform: el('devPlatformSelect').value,
        retentionMode: el('devRetentionSelect').value,
        ownerReturnNote: el('devReturnNoteInput').value
      })
    });
    upsertDevice(res.device);
    selectedDeviceId = res.device.id;
    firestoreOverridePoint = null;
    el('newDeviceForm').reset();
    el('newDeviceFormPanel').classList.add('hidden');
    renderAll();
    showToast(`Registered ${res.device.name}. Pair via "Pair Phone & Cloud Sync".`);
  } catch (err) {
    showToast(err.message);
  }
});

document.querySelectorAll('.sim-action-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const device = getSelectedDevice();
    if (!device) return;
    try {
      firestoreOverridePoint = null;
      const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/simulate`, {
        method: 'POST',
        body: JSON.stringify({ action: btn.dataset.action })
      });
      upsertDevice(res.device);
      renderAll();
      showToast(`Simulation "${btn.dataset.action.replaceAll('_', ' ')}" complete.`);
    } catch (err) {
      showToast(err.message);
    }
  });
});

document.querySelectorAll('.cmd-send-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const device = getSelectedDevice();
    if (!device) return;
    try {
      const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/commands`, {
        method: 'POST',
        body: JSON.stringify({ commandType: btn.dataset.cmd })
      });
      upsertDevice(res.device);
      renderAll();
      showToast(`Queued command "${btn.dataset.cmd}".`);
    } catch (err) {
      showToast(err.message);
    }
  });
});

el('sendLockMsgBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  const message = el('cmdLockMsgInput').value.trim();
  if (!device || !message) return;
  try {
    const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/commands`, {
      method: 'POST',
      body: JSON.stringify({ commandType: 'lock_message', message })
    });
    upsertDevice(res.device);
    el('cmdLockMsgInput').value = '';
    renderAll();
    showToast('Queued lock message for device beacon.');
  } catch (err) {
    showToast(err.message);
  }
});

el('geofenceForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const device = getSelectedDevice();
  if (!device) return;
  const anchor = firestoreOverridePoint || device.lastLocation;
  if (!anchor) {
    showToast('Record a location first before centering a Safe Zone here.');
    return;
  }
  try {
    const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/geofences`, {
      method: 'POST',
      body: JSON.stringify({
        name: el('gfNameInput').value,
        centerLat: anchor.lat,
        centerLng: anchor.lng,
        radiusMeters: Number(el('gfRadiusInput').value),
        mode: 'safe_zone'
      })
    });
    upsertDevice(res.device);
    el('gfNameInput').value = '';
    renderAll();
    showToast('Safe-Zone geofence created around latest location.');
  } catch (err) {
    showToast(err.message);
  }
});

el('toggleMapModeBtn').addEventListener('click', () => {
  if (typeof window.L !== 'object') {
    mapMode = 'radar';
    showToast('Leaflet tiles unavailable offline; using Tactical Radar.');
  } else {
    mapMode = mapMode === 'leaflet' ? 'radar' : 'leaflet';
  }
  renderTelemetry(getSelectedDevice());
});

el('copyCoordsBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  const pt = firestoreOverridePoint || device?.lastLocation;
  if (!pt) return;
  try {
    await navigator.clipboard.writeText(`${pt.lat}, ${pt.lng}`);
    showToast(`Copied ${pt.lat}, ${pt.lng}`);
  } catch {
    showToast(`${pt.lat}, ${pt.lng}`);
  }
});

el('applyQrHostBtn').addEventListener('click', () => {
  const val = el('qrHostInput').value.trim();
  if (val) {
    qrBaseOrigin = val.replace(/\/+$/, '');
    renderQrAndFinderTab(getSelectedDevice());
    showToast('Updated QR base URL.');
  }
});

el('saveReturnNoteBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  if (!device) return;
  try {
    const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ ownerReturnNote: el('returnNoteEditor').value })
    });
    upsertDevice(res.device);
    renderAll();
    showToast('Lock-screen return instructions updated.');
  } catch (err) {
    showToast(err.message);
  }
});

el('copyBeaconLinkBtn').addEventListener('click', async () => {
  const val = el('beaconLinkInput').value;
  try {
    await navigator.clipboard.writeText(val);
    showToast('Beacon pairing link copied.');
  } catch {
    showToast('Select and copy the URL field manually.');
  }
});

el('grantConsentBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  if (!device) return;
  const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/consent`, {
    method: 'POST',
    body: JSON.stringify({ accepted: true })
  });
  upsertDevice(res.device);
  renderAll();
  showToast('Explicit consent granted.');
});

el('revokeConsentBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  if (!device) return;
  const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/consent`, {
    method: 'POST',
    body: JSON.stringify({ accepted: false })
  });
  upsertDevice(res.device);
  renderAll();
  showToast('Consent revoked — incoming beacons blocked.');
});

el('saveRetentionBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  if (!device) return;
  const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ retentionMode: el('retentionSelect').value })
  });
  upsertDevice(res.device);
  renderAll();
  showToast(`Retention policy set to ${el('retentionSelect').value}.`);
});

el('exportDataBtn').addEventListener('click', () => {
  const device = getSelectedDevice();
  if (!device) return;
  window.location.href = `/api/owner/devices/${encodeURIComponent(device.id)}/export?format=json`;
});

el('exportGeoJsonBtn').addEventListener('click', () => {
  const device = getSelectedDevice();
  if (!device) return;
  window.location.href = `/api/owner/devices/${encodeURIComponent(device.id)}/export?format=geojson`;
});

el('exportGpxBtn').addEventListener('click', () => {
  const device = getSelectedDevice();
  if (!device) return;
  window.location.href = `/api/owner/devices/${encodeURIComponent(device.id)}/export?format=gpx`;
});

el('exportCsvBtn').addEventListener('click', () => {
  const device = getSelectedDevice();
  if (!device) return;
  window.location.href = `/api/owner/devices/${encodeURIComponent(device.id)}/export?format=csv`;
});

el('rekeyVaultBtn').addEventListener('click', async () => {
  try {
    const res = await apiFetch('/api/owner/vault/rekey', { method: 'POST' });
    showToast(`AES-256-GCM Master Key rotated (${res.reEncryptedRows} encrypted rows re-wrapped).`);
    const devRes = await apiFetch('/api/owner/devices');
    devices = devRes.devices || [];
    renderAll();
  } catch (err) {
    showToast(err.message);
  }
});

el('createShareForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const device = getSelectedDevice();
  if (!device) return;
  try {
    const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/shares`, {
      method: 'POST',
      body: JSON.stringify({
        label: el('shareLabelInput').value,
        ttlHours: Number(el('shareTtlInput').value),
        pin: el('sharePinInput').value || null
      })
    });
    upsertDevice(res.device);
    el('createShareForm').reset();
    el('shareTtlInput').value = '24';
    renderAll();
    showToast('Emergency Responder share link created.');
  } catch (err) {
    showToast(err.message);
  }
});

el('rotateTokenBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  if (!device) return;
  const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/rotate-token`, { method: 'POST' });
  upsertDevice(res.device);
  renderAll();
  showToast('Rotated beacon token. Re-pair active phones with the new QR/URL.');
});

el('rotateFinderBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  if (!device) return;
  const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/rotate-finder-code`, { method: 'POST' });
  upsertDevice(res.device);
  renderAll();
  showToast('Rotated Lock-Screen Finder QR code.');
});

el('saveWebhookBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  if (!device) return;
  try {
    const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        alertWebhookUrl: el('webhookUrlInput').value,
        alertWebhookSecret: el('webhookSecretInput').value
      })
    });
    upsertDevice(res.device);
    renderAll();
    showToast('Outbound webhook settings saved.');
  } catch (err) {
    showToast(err.message);
  }
});

el('testWebhookBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  if (!device) return;
  try {
    const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/webhook/test`, { method: 'POST' });
    showToast(`Test webhook delivered (HTTP ${res.statusCode}).`);
  } catch (err) {
    showToast(`Webhook delivery failed: ${err.message}`);
  }
});

el('verifyAuditBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  if (!device) return;
  try {
    const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/audit/verify`);
    el('auditVerifyStatus').textContent = res.valid
      ? `VERIFIED VALID (${res.totalEntries} SHA-256 hash-chained entries, head #${(res.headHash || '').slice(0, 12)})`
      : `CHAIN INTEGRITY FAILURE at index ${res.brokenIndex}: ${res.reason}`;
  } catch (err) {
    el('auditVerifyStatus').textContent = err.message;
  }
});

el('refreshMetricsBtn').addEventListener('click', refreshEngineMetrics);

el('backupDbBtn').addEventListener('click', async () => {
  try {
    const res = await apiFetch('/api/owner/backup', { method: 'POST' });
    showToast(`SQLite WAL backup saved (${(res.backup.sizeBytes / 1024).toFixed(1)} KB).`);
    refreshEngineMetrics();
  } catch (err) {
    showToast(err.message);
  }
});

el('eraseTrailBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  if (!device) return;
  const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/trail`, {
    method: 'DELETE'
  });
  upsertDevice(res.device);
  firestoreOverridePoint = null;
  renderAll();
  showToast('All location history, anomalies, and finder reports erased.');
});

el('deleteDeviceBtn').addEventListener('click', async () => {
  const device = getSelectedDevice();
  if (!device) return;
  await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}`, { method: 'DELETE' });
  devices = devices.filter((d) => d.id !== device.id);
  selectedDeviceId = devices[0]?.id || null;
  firestoreOverridePoint = null;
  renderAll();
  showToast('Device vault deleted.');
});

['fsProjectId', 'fsUid', 'fsApiKey'].forEach((id) => {
  el(id).addEventListener('input', updateFirestoreCurlPreview);
});

el('firestoreSyncForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  el('fsStatusLabel').textContent = 'Querying Firestore REST API...';
  try {
    const point = await fetchLastLocationFromFirestore({
      projectId: el('fsProjectId').value,
      uid: el('fsUid').value,
      apiKey: el('fsApiKey').value,
      idToken: el('fsIdToken').value
    });
    const geoRes = await apiFetch('/api/geocode/reverse', {
      method: 'POST',
      body: JSON.stringify({ lat: point.lat, lng: point.lng })
    });
    point.address = geoRes.address;
    firestoreOverridePoint = point;
    el('fsStatusLabel').textContent = `Synced ${point.lat}, ${point.lng}`;
    renderTelemetry(getSelectedDevice());
    showToast('Firestore location plotted and reverse-geocoded.');
  } catch (err) {
    el('fsStatusLabel').textContent = err.message;
    showToast(err.message);
  }
});

function connectEventStream() {
  const source = new EventSource('/api/events');
  source.addEventListener('connected', () => {
    el('sseStatusText').textContent = 'Live Recovery Stream Active';
  });
  source.addEventListener('device_created', (evt) => {
    const { device } = JSON.parse(evt.data);
    upsertDevice(device);
    renderAll();
  });
  source.addEventListener('device_updated', (evt) => {
    const { device } = JSON.parse(evt.data);
    upsertDevice(device);
    renderAll();
  });
  source.addEventListener('finder_report', (evt) => {
    const { device } = JSON.parse(evt.data);
    upsertDevice(device);
    renderAll();
    showToast(`Good Samaritan drop-off alert for ${device.name}!`);
  });
  source.addEventListener('anomaly_alert', (evt) => {
    const { alerts } = JSON.parse(evt.data);
    if (alerts?.[0]) showToast(alerts[0].summary);
  });
  source.addEventListener('offline_alert', (evt) => {
    const { device } = JSON.parse(evt.data);
    upsertDevice(device);
    renderAll();
    showToast(`Watchdog: ${device.name} went offline — dead-reckoning zone activated.`);
  });
  source.addEventListener('device_deleted', (evt) => {
    const { deviceId } = JSON.parse(evt.data);
    devices = devices.filter((d) => d.id !== deviceId);
    if (selectedDeviceId === deviceId) selectedDeviceId = devices[0]?.id || null;
    renderAll();
  });
  source.onerror = () => {
    el('sseStatusText').textContent = 'Reconnecting stream...';
  };
}

async function init() {
  renderChecklist();
  updateFirestoreCurlPreview();

  const [devRes, netRes] = await Promise.all([
    apiFetch('/api/owner/devices'),
    apiFetch('/api/owner/network-info').catch(() => ({ port: 4173, lanAddresses: [] }))
  ]);

  devices = devRes.devices || [];
  selectedDeviceId = devices[0]?.id || null;

  const hintsRow = el('lanHintsRow');
  hintsRow.replaceChildren();
  if (netRes.lanAddresses?.length) {
    const label = document.createElement('span');
    label.textContent = 'Detected Wi-Fi LAN origins: ';
    hintsRow.appendChild(label);
    for (const ip of netRes.lanAddresses) {
      const origin = `http://${ip}:${netRes.port}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-sm';
      btn.textContent = origin;
      btn.addEventListener('click', () => {
        el('qrHostInput').value = origin;
        qrBaseOrigin = origin;
        renderQrAndFinderTab(getSelectedDevice());
      });
      hintsRow.appendChild(btn);
    }
  }

  renderAll();
  refreshEngineMetrics();
  connectEventStream();
}

window.addEventListener('resize', () => {
  if (mapMode === 'radar') {
    renderRadarMap(getSelectedDevice());
  }
});

init().catch((err) => {
  showToast(`Startup error: ${err.message}`);
});
