import {
  appendApiQueryIfNeeded,
  buildApiUrl,
  buildWsUrl,
  getApiBase,
  getAppBasePath,
  getBuildGoogleClientId,
  getDefaultQrBaseUrl,
  getFirebaseAuthConfig,
  getGoogleClientIdOverride,
  getRemoteSessionToken,
  getStoredGoogleClientIdRaw,
  hasSavedGoogleClientIdOverride,
  isNonJsonStaticResponse,
  isStaticHostingMode,
  setApiBase,
  setGoogleClientId,
  setRemoteSessionToken,
  validateGoogleClientId
} from './api-client.js';
import { buildFirestoreDocumentUrl, fetchLastLocationFromFirestore } from './firestore-adapter.js';
import { loadAppSettings } from './app-settings.js';
import { classifyLocationPrecision } from './geolocation.js';
import { generateQrSvgString } from './qr.js';
import { safeLocalStorage, safeSessionStorage } from './safe-storage.js';
import { initSettingsModal } from './settings-modal.js';
import { STATIC_STORAGE_KEY, createStaticBackend } from './static-preview.js';

const el = (id) => document.getElementById(id);

let devices = [];
let selectedDeviceId = null;
let firestoreOverridePoint = null;
let firestoreSyncTimer = null;
let authState = {
  authenticated: false,
  mode: null,
  requireAuth: true,
  requireMfa: true,
  mfaVerified: false,
  hasRegisteredUsers: false,
  authProviders: {
    local: true,
    googleEnabled: false,
    googleClientId: null,
    firebaseProjectId: null,
    firebaseApiKey: null,
    firebaseAuthDomain: null
  },
  user: null,
  tenants: []
};
let currentAuthTab = 'login';
let googleScriptPromise = null;
let googleInitializedClientId = '';
let pendingMfaChallenge = null;
let personalVaultState = null;
let activeTenantMembers = [];
let staticBackend = null;
let eventSource = null;
let ownerWs = null;
let streamGeneration = 0;
let streamFallbackTimer = null;
let streamReconnectTimer = null;
let mapMode = typeof window.L === 'object' ? 'street' : 'radar';
let leafletMap = null;
let leafletLayerGroup = null;
let activeTileLayer = null;
let activeOverlayLayer = null;
let mountedMapMode = null;
let tileErrorCount = 0;
let osmTileVerified = false;
let qrBaseOrigin = getDefaultQrBaseUrl();

const MAP_BASEMAPS = {
  street: [
    {
      id: 'osm',
      label: 'OpenStreetMap',
      checkOsmBlock: true,
      url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
      options: {
        maxZoom: 19,
        zIndex: 1,
        crossOrigin: 'anonymous',
        referrerPolicy: 'strict-origin-when-cross-origin',
        attribution: '&copy; OpenStreetMap contributors'
      }
    },
    {
      id: 'carto',
      label: 'CARTO Voyager',
      url: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png',
      options: {
        subdomains: 'abcd',
        maxZoom: 19,
        zIndex: 1,
        referrerPolicy: 'strict-origin-when-cross-origin',
        attribution: '&copy; OpenStreetMap contributors &copy; CARTO'
      }
    }
  ],
  satellite: [
    {
      id: 'esri-satellite',
      label: 'Esri Satellite',
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      options: {
        maxZoom: 19,
        maxNativeZoom: 18,
        zIndex: 1,
        referrerPolicy: 'strict-origin-when-cross-origin',
        attribution: 'Tiles &copy; Esri &mdash; Maxar, Earthstar Geographics'
      },
      overlay: {
        url: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager_only_labels/{z}/{x}/{y}.png',
        options: {
          subdomains: 'abcd',
          maxZoom: 19,
          zIndex: 2,
          referrerPolicy: 'strict-origin-when-cross-origin',
          attribution: '&copy; CARTO'
        }
      }
    }
  ]
};

function isLeafletMode() {
  return (mapMode === 'street' || mapMode === 'satellite') && typeof window.L === 'object';
}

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
  if (staticBackend) {
    return staticBackend.request(url, options);
  }
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };
  const remoteToken = getApiBase() ? getRemoteSessionToken() : '';
  if (remoteToken && !headers.Authorization) {
    headers.Authorization = `Bearer ${remoteToken}`;
  }
  const fetchOptions = {
    ...options,
    headers
  };
  if (getApiBase() && !fetchOptions.credentials) {
    fetchOptions.credentials = 'include';
  }
  const res = await fetch(buildApiUrl(url), fetchOptions);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.code || null;
    if ((res.status === 401 || res.status === 403) && data.code === 'OWNER_AUTH_REQUIRED') {
      setRemoteSessionToken('');
      handleSessionExpired();
    }
    throw err;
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
    const emptyBox = document.createElement('div');
    emptyBox.className = 'stack-sm';

    const empty = document.createElement('div');
    empty.className = 'panel-sub';
    empty.textContent = 'No devices in your personal vault yet. Register your phone or spawn a demo simulator device.';

    const demoBtn = document.createElement('button');
    demoBtn.type = 'button';
    demoBtn.className = 'btn btn-sm btn-emerald';
    demoBtn.textContent = 'Load Demo Simulator Device';
    demoBtn.addEventListener('click', async () => {
      demoBtn.disabled = true;
      try {
        const res = await apiFetch('/api/owner/devices/demo', { method: 'POST' });
        upsertDevice(res.device);
        selectedDeviceId = res.device.id;
        renderAll();
        showToast('Loaded Demo Pixel 9 simulator into your private vault.');
      } catch (err) {
        showToast(err.message);
      } finally {
        demoBtn.disabled = false;
      }
    });

    emptyBox.append(empty, demoBtn);
    list.appendChild(emptyBox);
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
function isOsmBlockedTile(img) {
  if (!img || img.naturalWidth !== 256 || img.naturalHeight !== 256) return false;
  try {
    const probe = document.createElement('canvas');
    probe.width = 256;
    probe.height = 48;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.drawImage(img, 0, 0, 256, 48, 0, 0, 256, 48);
    const px = (x, y) => ctx.getImageData(x, y, 1, 1).data;
    const isWhite = (p) => p[0] >= 250 && p[1] >= 250 && p[2] >= 250;
    const isYellow = (p) => p[0] >= 245 && p[1] >= 245 && p[2] <= 15;
    const isDark = (p) => p[0] <= 15 && p[1] <= 15 && p[2] <= 15;
    // Detect OSM's 256x256 "403 Access blocked" tile (white margins + yellow/black left hazard stripe).
    return (
      isWhite(px(4, 10)) &&
      isWhite(px(250, 10)) &&
      isYellow(px(12, 10)) &&
      isDark(px(12, 24)) &&
      isYellow(px(12, 40))
    );
  } catch {
    return false;
  }
}

function clearActiveTileLayers() {
  if (!leafletMap) return;
  if (activeTileLayer) {
    leafletMap.removeLayer(activeTileLayer);
    activeTileLayer = null;
  }
  if (activeOverlayLayer) {
    leafletMap.removeLayer(activeOverlayLayer);
    activeOverlayLayer = null;
  }
}

function mountBasemap(mode, providerIdx = 0) {
  const providers = MAP_BASEMAPS[mode];
  if (!leafletMap || !providers || providerIdx < 0 || providerIdx >= providers.length) return;
  clearActiveTileLayers();
  mountedMapMode = mode;
  tileErrorCount = 0;

  const provider = providers[providerIdx];
  const layer = window.L.tileLayer(provider.url, provider.options);

  if (provider.checkOsmBlock) {
    layer.on('tileload', (evt) => {
      if (osmTileVerified || activeTileLayer !== layer) return;
      if (isOsmBlockedTile(evt.tile)) {
        mountBasemap(mode, providerIdx + 1);
        showToast('OSM tile access blocked — switched to CARTO street map.');
      } else {
        osmTileVerified = true;
      }
    });
  }

  layer.on('tileerror', () => {
    if (activeTileLayer !== layer) return;
    tileErrorCount += 1;
    if (tileErrorCount < 4) return;
    if (providerIdx + 1 < providers.length) {
      mountBasemap(mode, providerIdx + 1);
      showToast(`${provider.label} tiles unavailable — switched to ${providers[providerIdx + 1].label}.`);
    } else if (mode === 'satellite') {
      mapMode = 'street';
      mountBasemap('street', 0);
      syncMapVisibility();
      showToast('Satellite imagery unavailable — switched to Street map.');
    } else if (isLeafletMode()) {
      mapMode = 'radar';
      mountedMapMode = null;
      syncMapVisibility();
      renderRadarMap(getSelectedDevice());
      showToast('Map tiles unavailable offline — switched to Tactical Radar.');
    }
  });

  layer.addTo(leafletMap);
  activeTileLayer = layer;

  if (provider.overlay) {
    activeOverlayLayer = window.L.tileLayer(provider.overlay.url, provider.overlay.options).addTo(leafletMap);
  }
}

function ensureLeaflet() {
  if (typeof window.L !== 'object') return false;
  if (!leafletMap) {
    leafletMap = window.L.map('leafletMap', { zoomControl: true }).setView([17.444, 78.376], 15);
    mountBasemap(isLeafletMode() ? mapMode : 'street', 0);
    leafletLayerGroup = window.L.layerGroup().addTo(leafletMap);
  } else if (isLeafletMode() && mountedMapMode !== mapMode) {
    mountBasemap(mapMode, 0);
  }
  return true;
}

function syncMapVisibility() {
  const leafEl = el('leafletMap');
  const radEl = el('radarCanvas');
  const leafletAvailable = typeof window.L === 'object';
  const showLeaflet = isLeafletMode();

  if (showLeaflet) {
    leafEl.classList.remove('hidden');
    radEl.classList.add('hidden');
    if (leafletMap) {
      leafletMap.invalidateSize();
      setTimeout(() => leafletMap.invalidateSize(), 50);
    }
  } else {
    leafEl.classList.add('hidden');
    radEl.classList.remove('hidden');
  }

  document.querySelectorAll('.map-mode-btn').forEach((btn) => {
    const mode = btn.dataset.mapMode;
    const active = showLeaflet ? mode === mapMode : mode === 'radar';
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.disabled = !leafletAvailable && mode !== 'radar';
  });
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

function getRadarThemePalette() {
  const styles = typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement) : null;
  const pick = (prop, fallback) => styles?.getPropertyValue(prop)?.trim() || fallback;
  const isLight = document.documentElement.getAttribute('data-theme') === 'light';
  return {
    bg: pick('--bg-radar', '#0b0d12'),
    grid: pick('--radar-grid', 'rgba(148, 163, 184, 0.08)'),
    ring: pick('--radar-ring', 'rgba(148, 163, 184, 0.16)'),
    label: pick('--radar-label', '#f3f4f6'),
    muted: pick('--radar-muted', '#9ca3af'),
    caption: pick('--radar-caption', '#6b7280'),
    trail: pick('--accent-primary', '#3b82f6'),
    finderLabel: isLight ? '#6d28d9' : '#e9d5ff'
  };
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

  const palette = getRadarThemePalette();
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = palette.grid;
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
    ctx.fillStyle = palette.muted;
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
    ctx.strokeStyle = palette.ring;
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
    ctx.strokeStyle = palette.trail;
    ctx.lineWidth = 2.5;
    ctx.stroke();

    for (let i = 0; i < trail.length - 1; i += 1) {
      const [x, y] = project(trail[i].lat, trail[i].lng);
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fillStyle = palette.trail;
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
    ctx.fillStyle = palette.finderLabel;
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

    ctx.fillStyle = palette.label;
    ctx.font = '600 12px Inter, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(device?.name || 'Tracked Device', ax + 12, ay - 6);
    ctx.fillStyle = palette.muted;
    ctx.font = '11px monospace';
    ctx.fillText(`${activePoint.lat.toFixed(5)}, ${activePoint.lng.toFixed(5)}`, ax + 12, ay + 10);
  }

  ctx.fillStyle = palette.caption;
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
    el('addressHeadline').textContent = 'Reverse-Geocoded Street Address';
    el('addressSubline').textContent = 'Register or load a demo device to see live telemetry.';
    el('googleMapsLink').href = '#';
    el('appleMapsLink').href = '#';
    el('recoveryConfidenceBadge').textContent = 'STANDBY';
    el('recoverySummaryText').textContent = 'No device selected yet.';
    el('recoveryStatsRow').textContent = '';
    el('dwellHotspotsRow').textContent = '';
    el('resetDemoBtn').classList.add('hidden');
    renderCommandsAndGeofences(null);
    syncMapVisibility();
    if (isLeafletMode()) {
      renderLeafletMap(null);
    } else {
      renderRadarMap(null);
    }
    return;
  }

  el('statStatus').textContent = firestoreOverridePoint
    ? (firestoreSyncTimer ? 'FIRESTORE LIVE' : 'FIRESTORE SYNC')
    : device.status.replaceAll('_', ' ').toUpperCase();

  el('statBattery').textContent = active
    ? `${active.batteryPct !== null && active.batteryPct !== undefined ? `${active.batteryPct}%` : 'N/A'} (${active.eventType.replaceAll('_', ' ')})`
    : 'Awaiting beacon';

  const accSuffix =
    active && Number.isFinite(active.accuracyMeters)
      ? ` (±${Math.round(active.accuracyMeters)}m)`
      : '';
  el('statCoords').textContent = active ? `${active.lat.toFixed(5)}, ${active.lng.toFixed(5)}${accSuffix}` : 'No fix yet';
  el('statLastSeen').textContent = active ? formatTimeAgo(active.ts) : 'Never';

  if (active) {
    const precision = classifyLocationPrecision(active.accuracyMeters);
    const isDemoSeedFix = Boolean(device?.isDemo && !firestoreOverridePoint && String(active.source || '').includes('sim'));
    el('addressHeadline').textContent = active.address?.shortLabel || `${active.lat.toFixed(5)}, ${active.lng.toFixed(5)}`;
    const baseSubline = `${active.address?.formattedAddress || 'Reverse-geocoded coordinate'} • Provider: ${active.address?.provider || active.source}`;
    if (isDemoSeedFix) {
      el('addressSubline').textContent = `${baseSubline} • Demo seed coordinates (open Mobile Beacon, Live Server, or Firestore Sync for real GPS)`;
    } else if (precision.isCoarse) {
      el('addressSubline').textContent = `${baseSubline} • ${precision.hint}`;
    } else {
      el('addressSubline').textContent = baseSubline;
    }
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
  if (isLeafletMode()) {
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
    el('emergencySharesList').replaceChildren();
    el('returnNoteEditor').value = '';
    return;
  }

  if (!el('qrHostInput').value) {
    el('qrHostInput').value = qrBaseOrigin;
  }
  el('returnNoteEditor').value = device.ownerReturnNote || '';
  el('qrDeviceTitle').textContent = `${device.name} (${device.platform})`;
  el('qrReturnNotePreview').textContent = device.ownerReturnNote || '';

  const foundUrl = appendApiQueryIfNeeded(`${qrBaseOrigin.replace(/\/+$/, '')}/found/${encodeURIComponent(device.finderCode)}`);
  el('finderPortalAnchor').href = foundUrl;
  el('finderPortalAnchor').textContent = foundUrl;
  renderSvgInto(el('finderQrContainer'), generateQrSvgString(foundUrl));

  const beaconUrl = buildBeaconPageUrl(device);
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
  } else {
    for (const r of reports) {
      const item = document.createElement('div');
      item.className = 'feed-item';

      const meta = document.createElement('div');
      meta.className = 'feed-meta';
      meta.textContent = `${new Date(r.ts).toLocaleString()} • ${r.id}${r.source === 'public_portal' ? ' • Public Portal' : ''}`;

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
  }

  // Zero-PII Public Lost Alert & Blind Recovery Tags
  const pubAlert = device.publicAlert || {};
  const pubBadge = el('publicAlertStatusBadge');
  if (pubBadge) {
    pubBadge.className = `badge ${pubAlert.enabled ? 'badge-emerald' : 'badge-demo'}`;
    pubBadge.textContent = pubAlert.enabled ? 'PUBLIC BOARD ACTIVE' : 'PRIVATE';
  }
  if (el('pubAlertAreaInput')) el('pubAlertAreaInput').value = pubAlert.coarseArea || '';
  if (el('pubAlertCategorySelect')) el('pubAlertCategorySelect').value = pubAlert.category || 'phone';
  if (el('pubAlertRewardInput')) el('pubAlertRewardInput').value = pubAlert.rewardHint || '';

  const tagsList = el('recoveryTagsList');
  if (tagsList) {
    tagsList.replaceChildren();
    const tags = device.recoveryTags || [];
    if (!tags.length) {
      const empty = document.createElement('div');
      empty.className = 'panel-sub';
      empty.textContent = 'No blind recovery identifiers bound yet.';
      tagsList.appendChild(empty);
    } else {
      for (const t of tags) {
        const item = document.createElement('div');
        item.className = 'feed-item';
        item.style.display = 'flex';
        item.style.justifyContent = 'space-between';
        item.style.alignItems = 'center';
        const txt = document.createElement('span');
        txt.textContent = `${t.tagType.toUpperCase()}: ${t.hint || '***'}`;
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-danger btn-sm';
        delBtn.textContent = 'Remove';
        delBtn.addEventListener('click', async () => {
          try {
            const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/recovery-tags/${encodeURIComponent(t.id)}`, {
              method: 'DELETE'
            });
            upsertDevice(res.device);
            renderAll();
            showToast('Recovery tag removed.');
          } catch (err) {
            showToast(err.message);
          }
        });
        item.append(txt, delBtn);
        tagsList.appendChild(item);
      }
    }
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
      const linkUrl = appendApiQueryIfNeeded(`${qrBaseOrigin.replace(/\/+$/, '')}/watch/${encodeURIComponent(s.token)}`);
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
    el('webhookDeliveriesList').replaceChildren();
    el('webhookUrlInput').value = '';
    el('webhookSecretInput').value = '';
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
            await loadOwnerWorkspace();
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
  let saved = {};
  try {
    const raw = safeLocalStorage.getItem('echotrace_android_checklist');
    const parsed = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      saved = parsed;
    }
  } catch {
    saved = {};
  }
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
      try {
        safeLocalStorage.setItem('echotrace_android_checklist', JSON.stringify(saved));
      } catch {
        // Ignore storage write errors.
      }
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

function renderVaultAndWorkspacesTab() {
  const badge = el('vaultKeyVersionBadge');
  const metaEl = el('vaultMetaSummary');
  const entriesList = el('vaultEntriesList');
  const tenantsList = el('tenantsList');
  const membersList = el('tenantMembersList');
  if (!badge || !metaEl) return;

  const mfaBtn = el('rotateMfaSecretBtn');
  if (mfaBtn) {
    mfaBtn.textContent = authState.user?.mfaEnabled ? 'Rotate TOTP MFA' : 'Enable TOTP MFA';
  }

  if (personalVaultState) {
    badge.className = 'badge badge-emerald';
    badge.textContent = `UNLOCKED • v${personalVaultState.keyVersion}`;
    metaEl.textContent = `Vault ID: ${personalVaultState.vaultId} • X25519 Sealed-Box Public Key: ${personalVaultState.x25519PublicKey.slice(0, 18)}...`;
    const p = personalVaultState.profile || {};
    el('vpFullName').value = p.fullName || '';
    el('vpRecoveryPhone').value = p.recoveryPhone || '';
    el('vpRecoveryEmail').value = p.recoveryEmail || '';
    el('vpHomeDistrict').value = p.homeDistrict || '';
    el('vpEmergencyName').value = p.emergencyContactName || '';
    el('vpEmergencyPhone').value = p.emergencyContactPhone || '';
    el('vpSafetyNote').value = p.medicalSafetyNote || '';

    entriesList.replaceChildren();
    const entries = personalVaultState.entries || [];
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'panel-sub';
      empty.textContent = 'No encrypted recovery proofs stored yet.';
      entriesList.appendChild(empty);
    } else {
      for (const entry of entries) {
        const item = document.createElement('div');
        item.className = 'feed-item';
        item.style.display = 'flex';
        item.style.justifyContent = 'space-between';
        item.style.alignItems = 'center';
        item.style.gap = '8px';

        const info = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = `[${entry.category}] ${entry.title}`;
        const val = document.createElement('div');
        val.className = 'panel-sub';
        val.textContent = entry.secretValue;
        info.append(title, val);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-danger btn-sm';
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', async () => {
          try {
            const res = await apiFetch(`/api/vault/entries/${encodeURIComponent(entry.id)}`, { method: 'DELETE' });
            personalVaultState = res.vault;
            renderVaultAndWorkspacesTab();
            showToast('Vault item deleted.');
          } catch (err) {
            showToast(err.message);
          }
        });
        item.append(info, delBtn);
        entriesList.appendChild(item);
      }
    }
  } else {
    badge.className = 'badge badge-demo';
    badge.textContent = staticBackend ? 'PREVIEW' : 'MFA REQUIRED';
    metaEl.textContent = authState.mode === 'loopback' || staticBackend
      ? 'Individual personal data vaults require standard sign-up and MFA verification on a live backend.'
      : 'Loading individual vault...';
    entriesList?.replaceChildren();
  }

  if (tenantsList) {
    tenantsList.replaceChildren();
    const tList = authState.tenants || [];
    if (!tList.length) {
      const empty = document.createElement('div');
      empty.className = 'panel-sub';
      empty.textContent = 'Sign in with a verified account to view multi-tenant workspaces.';
      tenantsList.appendChild(empty);
    } else {
      for (const t of tList) {
        const item = document.createElement('div');
        item.className = 'feed-item';
        item.style.display = 'flex';
        item.style.justifyContent = 'space-between';
        item.style.alignItems = 'center';
        const info = document.createElement('div');
        info.textContent = `${t.name} (${t.tier}) • Role: ${t.role} • Devices: ${t.deviceCount}`;
        item.appendChild(info);
        if (t.tenantId !== authState.user?.tenantId) {
          const swBtn = document.createElement('button');
          swBtn.type = 'button';
          swBtn.className = 'btn btn-sm btn-primary';
          swBtn.textContent = 'Switch';
          swBtn.addEventListener('click', () => switchActiveTenant(t.tenantId));
          item.appendChild(swBtn);
        } else {
          const activeTag = document.createElement('span');
          activeTag.className = 'badge badge-emerald';
          activeTag.textContent = 'ACTIVE';
          item.appendChild(activeTag);
        }
        tenantsList.appendChild(item);
      }
    }
  }

  if (membersList) {
    membersList.replaceChildren();
    if (!activeTenantMembers.length) {
      const empty = document.createElement('div');
      empty.className = 'panel-sub';
      empty.textContent = 'No workspace members loaded.';
      membersList.appendChild(empty);
    } else {
      for (const m of activeTenantMembers) {
        const item = document.createElement('div');
        item.className = 'feed-item';
        item.style.display = 'flex';
        item.style.justifyContent = 'space-between';
        item.style.alignItems = 'center';
        const info = document.createElement('div');
        info.textContent = `${m.displayName || m.username} (@${m.username}) — ${m.role}`;
        item.appendChild(info);
        if (m.userId !== authState.user?.id && authState.user?.role === 'tenant_admin') {
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'btn btn-danger btn-sm';
          rmBtn.textContent = 'Remove';
          rmBtn.addEventListener('click', async () => {
            try {
              await apiFetch(`/api/tenants/${encodeURIComponent(authState.user.tenantId)}/members/${encodeURIComponent(m.userId)}`, {
                method: 'DELETE'
              });
              await loadPersonalVaultAndWorkspaces();
              showToast('Member removed from workspace.');
            } catch (err) {
              showToast(err.message);
            }
          });
          item.appendChild(rmBtn);
        }
        membersList.appendChild(item);
      }
    }
  }
}

async function loadPersonalVaultAndWorkspaces() {
  if (!authState.authenticated || !authState.user || authState.mode === 'loopback' || staticBackend) {
    renderVaultAndWorkspacesTab();
    return;
  }
  try {
    const [vaultRes, tenantsRes] = await Promise.all([
      apiFetch('/api/vault').catch(() => null),
      apiFetch('/api/tenants').catch(() => null)
    ]);
    if (vaultRes?.vault) {
      personalVaultState = vaultRes.vault;
    }
    if (tenantsRes?.tenants) {
      authState.tenants = tenantsRes.tenants;
    }
    if (authState.user?.tenantId) {
      const memRes = await apiFetch(`/api/tenants/${encodeURIComponent(authState.user.tenantId)}/members`).catch(() => null);
      activeTenantMembers = memRes?.members || [];
    }
  } finally {
    renderVaultAndWorkspacesTab();
  }
}

async function switchActiveTenant(tenantId) {
  if (!tenantId) return;
  try {
    const res = await apiFetch('/api/auth/switch-tenant', {
      method: 'POST',
      body: JSON.stringify({ tenantId })
    });
    if (res.sessionToken && getApiBase()) {
      setRemoteSessionToken(res.sessionToken);
    }
    authState.user = res.user;
    authState.tenants = res.tenants || authState.tenants;
    showDashboardShell();
    await loadOwnerWorkspace();
    showToast(`Switched workspace to ${res.user.tenantName} (${res.user.role}).`);
  } catch (err) {
    showToast(err.message);
  }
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
  renderVaultAndWorkspacesTab();
}

function buildBeaconPageUrl(device) {
  return appendApiQueryIfNeeded(
    `${qrBaseOrigin.replace(/\/+$/, '')}/beacon?id=${encodeURIComponent(device.id)}&token=${encodeURIComponent(device.beaconToken)}`
  );
}

function switchToTab(tabId) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabId);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('hidden', p.id !== tabId);
  });
  if (tabId === 'mapTab') {
    syncMapVisibility();
    if (!isLeafletMode()) renderRadarMap(getSelectedDevice());
  }
  if (tabId === 'privacyTab') {
    refreshEngineMetrics();
  }
  if (tabId === 'vaultWorkspaceTab') {
    loadPersonalVaultAndWorkspaces();
  }
}

/* ---------- Event Listeners & Boot ---------- */
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    switchToTab(btn.dataset.tab);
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

document.querySelectorAll('.map-mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const requested = btn.dataset.mapMode;
    if (requested !== 'radar' && typeof window.L !== 'object') {
      mapMode = 'radar';
      showToast('Leaflet tiles unavailable offline; using Tactical Radar.');
    } else {
      mapMode = requested || 'street';
      if (isLeafletMode() && leafletMap && (mountedMapMode !== mapMode || tileErrorCount >= 4)) {
        if (mapMode === 'street') osmTileVerified = false;
        mountBasemap(mapMode, 0);
      }
    }
    renderTelemetry(getSelectedDevice());
  });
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

async function triggerDeviceExport(format) {
  const device = getSelectedDevice();
  if (!device) return;
  if (staticBackend) {
    staticBackend.downloadExport(device, format);
    return;
  }
  const exportUrl = buildApiUrl(`/api/owner/devices/${encodeURIComponent(device.id)}/export?format=${format}`);
  const remoteToken = getApiBase() ? getRemoteSessionToken() : '';
  if (!remoteToken) {
    window.location.href = exportUrl;
    return;
  }
  try {
    const res = await fetch(exportUrl, {
      headers: { Authorization: `Bearer ${remoteToken}` },
      credentials: 'include'
    });
    if (!res.ok) throw new Error(`Export failed (${res.status})`);
    const blob = await res.blob();
    const dlUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = dlUrl;
    a.download = `${device.id}-export.${format}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(dlUrl), 1000);
  } catch (err) {
    showToast(err.message);
  }
}

el('exportDataBtn').addEventListener('click', () => triggerDeviceExport('json'));
el('exportGeoJsonBtn').addEventListener('click', () => triggerDeviceExport('geojson'));
el('exportGpxBtn').addEventListener('click', () => triggerDeviceExport('gpx'));
el('exportCsvBtn').addEventListener('click', () => triggerDeviceExport('csv'));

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

async function syncFirestoreOnce({ silent = false } = {}) {
  if (!silent) {
    el('fsStatusLabel').textContent = 'Querying Firestore REST API...';
  }
  try {
    const point = await fetchLastLocationFromFirestore({
      projectId: el('fsProjectId').value,
      uid: el('fsUid').value,
      apiKey: el('fsApiKey').value,
      idToken: el('fsIdToken').value
    });
    const geoRes = await apiFetch('/api/geocode/reverse', {
      method: 'POST',
      body: JSON.stringify({ lat: point.lat, lng: point.lng, label: point.addressLabel || undefined })
    }).catch(() => null);
    const resolvedAddr = geoRes?.address;
    const isGenericFallback =
      !resolvedAddr ||
      resolvedAddr.provider === 'static-preview' ||
      resolvedAddr.provider === 'offline-coordinate-fallback';
    if (isGenericFallback && point.addressLabel) {
      point.address = {
        shortLabel: point.addressLabel,
        formattedAddress: `${point.addressLabel} (${point.lat.toFixed(5)}, ${point.lng.toFixed(5)})`,
        provider: 'firestore-device-geocoder',
        mapsLinks: resolvedAddr?.mapsLinks || {
          googleMaps: `https://www.google.com/maps/search/?api=1&query=${point.lat},${point.lng}`,
          appleMaps: `https://maps.apple.com/?ll=${point.lat},${point.lng}`
        }
      };
    } else {
      point.address = resolvedAddr || null;
    }
    firestoreOverridePoint = point;
    const autoLabel = firestoreSyncTimer ? ' (Live 5s sync)' : '';
    el('fsStatusLabel').textContent = `Synced ${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}${autoLabel}`;
    renderTelemetry(getSelectedDevice());
    if (!silent) {
      showToast('Firestore location plotted and synced.');
    }
    return true;
  } catch (err) {
    el('fsStatusLabel').textContent = err.message;
    if (!silent) {
      showToast(err.message);
    }
    return false;
  }
}

function stopFirestoreAutoSync() {
  if (firestoreSyncTimer) {
    clearInterval(firestoreSyncTimer);
    firestoreSyncTimer = null;
  }
  el('fsStopSyncBtn')?.classList.add('hidden');
  renderTelemetry(getSelectedDevice());
}

function startFirestoreAutoSync() {
  stopFirestoreAutoSync();
  el('fsStopSyncBtn')?.classList.remove('hidden');
  firestoreSyncTimer = setInterval(() => {
    syncFirestoreOnce({ silent: true });
  }, 5_000);
}

el('fsStopSyncBtn')?.addEventListener('click', () => {
  stopFirestoreAutoSync();
  el('fsStatusLabel').textContent = 'Auto-sync stopped.';
  showToast('Firestore live auto-sync stopped.');
});

el('firestoreSyncForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const ok = await syncFirestoreOnce({ silent: false });
  if (ok && el('fsAutoSyncCheckbox')?.checked) {
    startFirestoreAutoSync();
  } else if (!el('fsAutoSyncCheckbox')?.checked) {
    stopFirestoreAutoSync();
  }
});

function closeEventStream() {
  streamGeneration += 1;
  if (streamReconnectTimer) {
    clearTimeout(streamReconnectTimer);
    streamReconnectTimer = null;
  }
  if (streamFallbackTimer) {
    clearInterval(streamFallbackTimer);
    streamFallbackTimer = null;
  }
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  if (ownerWs) {
    const ws = ownerWs;
    ownerWs = null;
    ws.close();
  }
}

const FIREBASE_REDIRECT_PENDING_KEY = 'echotrace_fb_redirect_pending';

function getActiveGoogleClientId() {
  const overrideId = getGoogleClientIdOverride();
  if (overrideId) {
    return overrideId;
  }
  if (!staticBackend && authState.authProviders?.googleClientId) {
    const check = validateGoogleClientId(authState.authProviders.googleClientId);
    if (check.valid) return check.clientId;
  }
  return getBuildGoogleClientId();
}

function getServerGoogleAuthStatus() {
  if (staticBackend) {
    return {
      isStatic: true,
      serverGoogleEnabled: true,
      serverClientId: getBuildGoogleClientId() || '',
      serverFirebaseProjectId: ''
    };
  }
  const rawServerId = authState.authProviders?.googleClientId || '';
  const serverCheck = rawServerId ? validateGoogleClientId(rawServerId) : { valid: false, clientId: '' };
  return {
    isStatic: false,
    serverGoogleEnabled: Boolean(authState.authProviders?.googleEnabled),
    serverClientId: serverCheck.valid ? serverCheck.clientId : '',
    serverFirebaseProjectId: String(authState.authProviders?.firebaseProjectId || '').trim()
  };
}

function getActiveFirebaseAuthConfig() {
  if (authState.authProviders?.firebaseProjectId && authState.authProviders?.firebaseApiKey) {
    return {
      projectId: authState.authProviders.firebaseProjectId,
      apiKey: authState.authProviders.firebaseApiKey,
      authDomain: authState.authProviders.firebaseAuthDomain || `${authState.authProviders.firebaseProjectId}.firebaseapp.com`
    };
  }
  return getFirebaseAuthConfig();
}

function loadGoogleIdentityScript() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Browser environment required.'));
  }
  if (window.google?.accounts?.id) {
    return Promise.resolve(window.google.accounts.id);
  }
  if (!googleScriptPromise) {
    googleScriptPromise = new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-echotrace-gis="true"]');
      if (existing) {
        existing.addEventListener('load', () => {
          if (window.google?.accounts?.id) resolve(window.google.accounts.id);
          else reject(new Error('Google Identity Services unavailable.'));
        }, { once: true });
        existing.addEventListener('error', () => reject(new Error('Failed to load Google Sign-In script.')), { once: true });
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.dataset.echotraceGis = 'true';
      script.onload = () => {
        if (window.google?.accounts?.id) {
          resolve(window.google.accounts.id);
        } else {
          googleScriptPromise = null;
          reject(new Error('Google Identity Services did not initialize.'));
        }
      };
      script.onerror = () => {
        googleScriptPromise = null;
        reject(new Error('Could not reach accounts.google.com. Check your connection or ad blocker.'));
      };
      document.head.appendChild(script);
    });
  }
  return googleScriptPromise;
}

async function completeAuthenticatedSession(res, toastMessage) {
  if (res.sessionToken && getApiBase()) {
    setRemoteSessionToken(res.sessionToken);
  }
  pendingMfaChallenge = null;
  authState = {
    ...authState,
    authenticated: true,
    mfaVerified: Boolean(res.mfaVerified ?? authState.mfaVerified),
    mode: staticBackend ? 'static-account' : 'cookie-session',
    hasRegisteredUsers: true,
    user: res.user,
    tenants: res.tenants || []
  };
  showDashboardShell();
  await loadOwnerWorkspace();
  if (toastMessage) {
    showToast(toastMessage);
  }
}

async function submitGoogleAuthPayload(payload) {
  clearAuthError();
  const btn = el('authGoogleBtn');
  if (btn) btn.disabled = true;
  try {
    const wantsMfaAtSignup =
      !staticBackend &&
      authState.requireMfa &&
      currentAuthTab === 'register' &&
      Boolean(el('authRegEnableMfaCheckbox')?.checked);
    const res = await apiFetch('/api/auth/google', {
      method: 'POST',
      body: JSON.stringify({
        ...payload,
        ...(wantsMfaAtSignup ? { enableMfa: true } : { skipMfa: true })
      })
    });
    if (res.mfaRequired && res.mfaToken) {
      el('authGoogleSetupBox')?.classList.add('hidden');
      showMfaChallengePanel({
        mfaToken: res.mfaToken,
        mfaSetup: res.mfaSetup || null,
        mfaEnrollmentRequired: Boolean(res.mfaEnrollmentRequired),
        headline: res.mfaSetup
          ? `Google account connected for ${res.user?.email || res.user?.username}. Complete TOTP MFA enrollment below or skip for now.`
          : `Enter the 6-digit TOTP code from your authenticator app (or backup code) for ${res.user?.email || res.user?.username}.`
      });
      return;
    }
    el('authGoogleSetupBox')?.classList.add('hidden');
    el('authGooglePreviewForm')?.reset();
    const label = res.user?.displayName || res.user?.email || res.user?.username || 'Google User';
    await completeAuthenticatedSession(res, `Signed in with Google as ${label}.`);
  } catch (err) {
    showAuthError(err.message || 'Google sign-in failed.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function formatFirebaseAuthError(err) {
  const code = String(err?.code || '');
  const host = typeof window !== 'undefined' ? window.location?.hostname : '';
  if (code === 'auth/unauthorized-domain') {
    return `Domain "${host || 'this host'}" is not authorized in Firebase Auth. Add it under Firebase Console -> Authentication -> Settings -> Authorized domains.`;
  }
  if (code === 'auth/operation-not-allowed') {
    return 'Google Sign-In is disabled in Firebase Console -> Authentication -> Sign-in method.';
  }
  if (code === 'auth/invalid-api-key') {
    return 'Firebase Web API Key (FIREBASE_API_KEY) is invalid.';
  }
  if (code === 'auth/popup-closed-by-user') {
    return 'Google Sign-In popup was closed before finishing.';
  }
  return err?.message || 'Firebase Google Sign-In failed.';
}

async function getFirebaseAuthInstance(fbCfg) {
  const [{ initializeApp, getApps }, authMod] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/11.1.0/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/11.1.0/firebase-auth.js')
  ]);
  const existing = getApps().find((a) => a.name === 'echotrace-web-auth');
  const app = existing || initializeApp(fbCfg, 'echotrace-web-auth');
  return { fbAuth: authMod.getAuth(app), authMod };
}

async function completePendingFirebaseRedirect() {
  if (safeSessionStorage.getItem(FIREBASE_REDIRECT_PENDING_KEY) !== '1') {
    return false;
  }
  const fbCfg = getActiveFirebaseAuthConfig();
  if (!fbCfg?.apiKey) {
    safeSessionStorage.removeItem(FIREBASE_REDIRECT_PENDING_KEY);
    return false;
  }
  try {
    const { fbAuth, authMod } = await getFirebaseAuthInstance(fbCfg);
    const cred = await authMod.getRedirectResult(fbAuth);
    safeSessionStorage.removeItem(FIREBASE_REDIRECT_PENDING_KEY);
    if (!cred?.user) return false;
    const idToken = await cred.user.getIdToken();
    await submitGoogleAuthPayload({ idToken });
    return Boolean(authState.authenticated);
  } catch (err) {
    safeSessionStorage.removeItem(FIREBASE_REDIRECT_PENDING_KEY);
    showAuthGate({ mode: authState.hasRegisteredUsers ? 'login' : 'register', message: formatFirebaseAuthError(err) });
    return true;
  }
}

async function signInWithFirebaseGooglePopup(fbCfg) {
  const { fbAuth, authMod } = await getFirebaseAuthInstance(fbCfg);
  const provider = new authMod.GoogleAuthProvider();
  try {
    const cred = await authMod.signInWithPopup(fbAuth, provider);
    const idToken = await cred.user.getIdToken();
    await submitGoogleAuthPayload({ idToken });
  } catch (err) {
    if (err?.code === 'auth/popup-blocked' || err?.code === 'auth/operation-not-supported-in-this-environment') {
      safeSessionStorage.setItem(FIREBASE_REDIRECT_PENDING_KEY, '1');
      await authMod.signInWithRedirect(fbAuth, provider);
      return;
    }
    throw new Error(formatFirebaseAuthError(err));
  }
}

function updateGoogleSetupDrawerVisibility({ open = null, preserveInput = false } = {}) {
  const box = el('authGoogleSetupBox');
  if (box) {
    if (open === true) box.classList.remove('hidden');
    else if (open === false) box.classList.add('hidden');
  }

  const hintEl = el('authGoogleSetupHint');
  const originHintEl = el('authGoogleOriginHint');
  const previewForm = el('authGooglePreviewForm');
  const clientInput = el('authGoogleClientIdInput');
  const clearBtn = el('authClearGoogleClientBtn');
  const toggleBtn = el('authToggleGoogleSetupBtn');
  const activeClientId = getActiveGoogleClientId();
  const hasBrowserOverride = hasSavedGoogleClientIdOverride();
  const serverStatus = getServerGoogleAuthStatus();
  const isStatic = serverStatus.isStatic;

  if (clientInput && !preserveInput) {
    clientInput.value = activeClientId;
  }
  clearBtn?.classList.toggle('hidden', !hasBrowserOverride);
  if (toggleBtn) {
    if (hasBrowserOverride) {
      toggleBtn.textContent = 'Change / clear saved Google Client ID';
    } else if (activeClientId) {
      toggleBtn.textContent = 'Google Sign-In setup / fix 401 invalid_client';
    } else {
      toggleBtn.textContent = 'Configure Google OAuth Client ID';
    }
  }
  if (hintEl) {
    const originLabel = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'this server';
    if (isStatic) {
      hintEl.textContent =
        'Use a Google Cloud OAuth 2.0 "Web application" Client ID (*.apps.googleusercontent.com) — or set ECHOTRACE_GOOGLE_CLIENT_ID as a GitHub Actions Repository Variable — or use the Local Google Preview profile below.';
    } else if (!serverStatus.serverGoogleEnabled) {
      hintEl.textContent =
        `Server status: GOOGLE_CLIENT_ID (and FIREBASE_PROJECT_ID) is not configured on ${originLabel}. Add GOOGLE_CLIENT_ID=<your-web-client-id>.apps.googleusercontent.com to your server environment variables (e.g., Render Dashboard -> Environment or .env) and restart/redeploy so the backend can verify Google ID tokens.`;
    } else if (hasBrowserOverride && serverStatus.serverClientId && activeClientId !== serverStatus.serverClientId) {
      hintEl.textContent =
        `Warning: Your saved browser Client ID differs from the server's GOOGLE_CLIENT_ID (${serverStatus.serverClientId}). Both must match for Google sign-in verification to succeed.`;
    } else {
      hintEl.textContent =
        'Use an active Google Cloud OAuth 2.0 "Web application" Client ID (*.apps.googleusercontent.com) matching GOOGLE_CLIENT_ID (or FIREBASE_PROJECT_ID) on your server.';
    }
  }
  if (originHintEl && typeof window !== 'undefined' && window.location?.origin) {
    originHintEl.textContent = `Current origin: ${window.location.origin} — Error 401: invalid_client means Google rejected the Client ID (deleted/wrong project, API key/Android ID instead of Web Client ID, or missing Authorized JavaScript origin).`;
  }
  previewForm?.classList.toggle('hidden', !isStatic);
}

function rescueInvalidStoredGoogleConfig() {
  try {
    const search = typeof window !== 'undefined' && window.location ? window.location.search : '';
    const paramId = new URLSearchParams(search).get('google_client_id');
    if (paramId && paramId.trim()) {
      const paramCheck = validateGoogleClientId(paramId);
      if (!paramCheck.valid) {
        updateGoogleSetupDrawerVisibility({ open: true, preserveInput: true });
        if (el('authGoogleClientIdInput')) {
          el('authGoogleClientIdInput').value = paramId.trim();
        }
        showAuthError(`Invalid ?google_client_id parameter: ${paramCheck.error}`);
        return true;
      }
    }
  } catch {
    // Ignore URL parsing errors.
  }

  const storedRaw = getStoredGoogleClientIdRaw();
  if (!storedRaw) return false;
  const check = validateGoogleClientId(storedRaw);
  if (!check.valid) {
    setGoogleClientId('');
    updateGoogleSetupDrawerVisibility({ open: true, preserveInput: true });
    if (el('authGoogleClientIdInput')) {
      el('authGoogleClientIdInput').value = storedRaw;
    }
    showAuthError(`Cleared invalid saved Google Client ID (${check.error})`);
    return true;
  }
  return false;
}

async function renderGoogleAuthControls() {
  const slot = el('authGoogleGisSlot');
  const fallbackBtn = el('authGoogleBtn');
  const labelEl = el('authGoogleBtnLabel');
  if (!slot || !fallbackBtn) return;

  if (labelEl) {
    labelEl.textContent = currentAuthTab === 'register' ? 'Sign up with Google' : 'Continue with Google';
  }

  const clientId = getActiveGoogleClientId();
  if (!clientId) {
    slot.replaceChildren();
    slot.classList.add('hidden');
    fallbackBtn.classList.remove('hidden');
    return;
  }

  try {
    const gis = await loadGoogleIdentityScript();
    if (el('authGateSection')?.classList.contains('hidden') || getActiveGoogleClientId() !== clientId) return;
    if (googleInitializedClientId !== clientId) {
      gis.initialize({
        client_id: clientId,
        callback: (response) => {
          if (response?.credential) {
            submitGoogleAuthPayload({ idToken: response.credential });
          } else {
            showAuthError('Google sign-in did not return an ID token.');
          }
        },
        auto_select: false
      });
      googleInitializedClientId = clientId;
    }
    const activeTheme = document.documentElement.getAttribute('data-theme') || 'dark';
    const parentWidth = slot.parentElement?.clientWidth || 0;
    slot.replaceChildren();
    gis.renderButton(slot, {
      type: 'standard',
      theme: activeTheme === 'light' ? 'outline' : 'filled_black',
      size: 'large',
      text: currentAuthTab === 'register' ? 'signup_with' : 'continue_with',
      shape: 'rectangular',
      width: parentWidth > 0 ? Math.min(390, Math.max(220, parentWidth)) : 300
    });
    if (slot.childElementCount > 0) {
      slot.classList.remove('hidden');
      fallbackBtn.classList.add('hidden');
    } else {
      slot.classList.add('hidden');
      fallbackBtn.classList.remove('hidden');
    }
  } catch {
    slot.classList.add('hidden');
    fallbackBtn.classList.remove('hidden');
  }
}

function syncRegisterSubmitLabel() {
  const regBtn = el('authRegisterSubmitBtn');
  if (!regBtn) return;
  const mfaChecked = Boolean(el('authRegEnableMfaCheckbox')?.checked);
  regBtn.textContent = !staticBackend && authState.requireMfa && mfaChecked ? 'Create Vault & Setup MFA' : 'Create Account';
}

function setAuthTab(tab) {
  const isRegister = tab === 'register';
  currentAuthTab = isRegister ? 'register' : 'login';
  el('authGoogleSection')?.classList.remove('hidden');
  el('authExtraActions')?.classList.remove('hidden');
  el('authSwitchTabs')?.classList.remove('hidden');
  el('authMfaPanel')?.classList.add('hidden');
  pendingMfaChallenge = null;
  el('authTabLoginBtn').classList.toggle('active', !isRegister);
  el('authTabRegisterBtn').classList.toggle('active', isRegister);
  el('authTabLoginBtn').setAttribute('aria-selected', isRegister ? 'false' : 'true');
  el('authTabRegisterBtn').setAttribute('aria-selected', isRegister ? 'true' : 'false');
  el('authLoginForm').classList.toggle('hidden', isRegister);
  el('authRegisterForm').classList.toggle('hidden', !isRegister);
  el('authRegMfaRow')?.classList.toggle('hidden', Boolean(staticBackend) || !authState.requireMfa);
  const loginBtn = el('authLoginSubmitBtn');
  if (loginBtn) {
    loginBtn.textContent = 'Sign In';
  }
  syncRegisterSubmitLabel();
  clearAuthError();
  renderGoogleAuthControls();
}

function showMfaChallengePanel({
  mfaToken,
  mfaSetup = null,
  mfaEnrollmentRequired = Boolean(mfaSetup),
  allowCancelToDashboard = false,
  headline = ''
}) {
  pendingMfaChallenge = { mfaToken, mfaSetup, mfaEnrollmentRequired, allowCancelToDashboard };
  el('authGateSection')?.classList.remove('hidden');
  el('appShell')?.classList.add('hidden');
  el('authGoogleSection')?.classList.add('hidden');
  el('authGoogleSetupBox')?.classList.add('hidden');
  el('authExtraActions')?.classList.add('hidden');
  el('authSwitchTabs')?.classList.add('hidden');
  el('authLoginForm').classList.add('hidden');
  el('authRegisterForm').classList.add('hidden');
  el('authMfaPanel').classList.remove('hidden');
  el('authMfaSkipBtn')?.classList.toggle('hidden', !mfaEnrollmentRequired || allowCancelToDashboard);
  clearAuthError();

  if (headline) {
    el('authMfaHeadline').textContent = headline;
  }

  const enrollBox = el('authMfaEnrollBox');
  if (mfaSetup) {
    enrollBox.classList.remove('hidden');
    el('authMfaSecretText').textContent = mfaSetup.secretBase32;
    renderSvgInto(el('authMfaQrContainer'), generateQrSvgString(mfaSetup.otpauthUri));
    const codesList = el('authMfaBackupCodesList');
    codesList.replaceChildren();
    for (const code of mfaSetup.backupCodes || []) {
      const span = document.createElement('span');
      span.textContent = code;
      codesList.appendChild(span);
    }
  } else {
    enrollBox.classList.add('hidden');
  }

  el('authMfaCodeInput').value = '';
  setTimeout(() => el('authMfaCodeInput')?.focus(), 0);
}

function showAuthError(message) {
  const box = el('authErrorBox');
  box.textContent = message;
  box.classList.remove('hidden');
}

function clearAuthError() {
  const box = el('authErrorBox');
  box.textContent = '';
  box.classList.add('hidden');
}

function clearWorkspaceState() {
  closeEventStream();
  stopFirestoreAutoSync();
  devices = [];
  selectedDeviceId = null;
  firestoreOverridePoint = null;
  personalVaultState = null;
  activeTenantMembers = [];
  pendingMfaChallenge = null;
  el('newDeviceFormPanel').classList.add('hidden');
  el('auditVerifyStatus').textContent = 'Click "Verify Chain" to check SHA-256 continuity.';
}

function showAuthGate({ mode = 'login', allowCancelLocal = false, message = '' } = {}) {
  closeEventStream();
  el('appShell').classList.add('hidden');
  el('sseStatusPill').classList.add('hidden');
  el('openNewDeviceBtn').classList.add('hidden');
  el('accountControlBar').classList.add('hidden');
  el('authGateSection').classList.remove('hidden');
  el('authFirstRunNotice').classList.toggle('hidden', Boolean(authState.hasRegisteredUsers));
  el('authCancelLocalBtn').classList.toggle('hidden', !allowCancelLocal);

  const isStatic = Boolean(staticBackend);
  el('authTryDemoBtn')?.classList.toggle('hidden', !isStatic);
  el('authUseStaticBtn')?.classList.toggle('hidden', !getApiBase());
  el('authGoogleSetupBox')?.classList.add('hidden');
  const secBadge = el('authSecurityBadge');
  if (secBadge) {
    secBadge.textContent = isStatic ? 'BROWSER VAULT • GOOGLE & LOCAL AUTH' : 'AES-256-GCM INDIVIDUAL VAULT + MFA';
  }
  const subText = el('authSubtitleText');
  if (subText) {
    subText.textContent = isStatic
      ? 'Sign in with Google, sign up with an account stored in this browser, or jump into the interactive demo.'
      : 'Sign in with Google or your EchoTrace account to access your private encrypted recovery vault.';
  }
  const srvInput = el('authServerUrlInput');
  if (srvInput) srvInput.value = getApiBase();
  updateGoogleSetupDrawerVisibility({ open: false });

  setAuthTab(mode);
  rescueInvalidStoredGoogleConfig();
  if (message) {
    showAuthError(message);
  }
  const focusTarget = mode === 'register' ? el('authRegIdentifier') : el('authLoginIdentifier');
  setTimeout(() => focusTarget?.focus(), 0);
}

function showDashboardShell() {
  el('authGateSection').classList.add('hidden');
  el('appShell').classList.remove('hidden');
  el('sseStatusPill').classList.remove('hidden');
  el('openNewDeviceBtn').classList.remove('hidden');
  el('accountControlBar').classList.remove('hidden');

  const isStaticEnv = Boolean(staticBackend);
  const isStaticDemo = isStaticEnv && !authState.user;
  const isStaticAccount = isStaticEnv && Boolean(authState.user);
  const isLoopback = authState.mode === 'loopback';
  const label = isStaticDemo
    ? 'Static Demo'
    : isLoopback
      ? 'Local Mode'
      : (authState.user?.displayName || authState.user?.email || authState.user?.username || 'Owner');
  el('accountIdentityBadge').textContent = label;

  const avatarImg = el('accountAvatarImg');
  if (avatarImg) {
    const avatarUrl = authState.user?.avatarUrl;
    if (avatarUrl && typeof avatarUrl === 'string' && avatarUrl.startsWith('https://')) {
      avatarImg.src = avatarUrl;
      avatarImg.alt = label;
      avatarImg.classList.remove('hidden');
    } else {
      avatarImg.removeAttribute('src');
      avatarImg.classList.add('hidden');
    }
  }

  const providerBadge = el('accountProviderBadge');
  if (providerBadge) {
    const isGoogle = authState.user?.authProvider === 'google';
    providerBadge.classList.toggle('hidden', !isGoogle);
    if (isGoogle) providerBadge.textContent = 'Google';
  }

  const roleBadge = el('accountRoleBadge');
  if (roleBadge) {
    const showRole = !isStaticEnv && !isLoopback && authState.user?.role;
    roleBadge.classList.toggle('hidden', !showRole);
    if (showRole) {
      roleBadge.textContent = authState.user.role;
    }
  }

  const tenantSelect = el('tenantSwitcherSelect');
  if (tenantSelect) {
    const tList = authState.tenants || [];
    tenantSelect.replaceChildren();
    if (!isStaticDemo && !isLoopback && tList.length > 0) {
      for (const t of tList) {
        const opt = document.createElement('option');
        opt.value = t.tenantId;
        opt.textContent = `${t.name} (${t.role})`;
        opt.selected = t.tenantId === authState.user?.tenantId;
        tenantSelect.appendChild(opt);
      }
      tenantSelect.classList.remove('hidden');
    } else {
      tenantSelect.classList.add('hidden');
    }
  }

  el('openAuthGateBtn').textContent = 'Sign In / Sign Up';
  el('openAuthGateBtn').classList.toggle('hidden', !isLoopback && !isStaticDemo);
  el('signOutBtn').classList.toggle('hidden', isLoopback || isStaticDemo);
  el('staticPreviewNotice')?.classList.toggle('hidden', !isStaticEnv);
  el('inlineConnectServerRow')?.classList.add('hidden');
  if (isStaticAccount) {
    el('staticPreviewNotice')?.querySelector('strong') &&
      (el('staticPreviewNotice').querySelector('strong').textContent = 'Static Browser Vault (Signed In)');
  } else if (isStaticDemo) {
    el('staticPreviewNotice')?.querySelector('strong') &&
      (el('staticPreviewNotice').querySelector('strong').textContent = 'Static Preview Mode (Browser-Local Demo)');
  }
}

function handleSessionExpired() {
  if (!authState.authenticated && !el('authGateSection').classList.contains('hidden')) {
    return;
  }
  authState.authenticated = false;
  authState.mode = null;
  authState.user = null;
  clearWorkspaceState();
  showAuthGate({ mode: 'login', message: 'Your session expired. Please sign in again.' });
}

function handleLiveStreamEvent(eventName, payload) {
  if (!payload) return;
  if (eventName === 'device_created' || eventName === 'device_updated') {
    if (payload.device) {
      upsertDevice(payload.device);
      renderAll();
    }
    return;
  }
  if (eventName === 'finder_report' && payload.device) {
    upsertDevice(payload.device);
    renderAll();
    const msg = `Good Samaritan drop-off alert for ${payload.device.name}!`;
    showToast(msg);
    maybeNotifyBrowser('EchoTrace Finder Alert', msg);
    return;
  }
  if (eventName === 'anomaly_alert' && payload.alerts?.[0]) {
    showToast(payload.alerts[0].summary);
    maybeNotifyBrowser('EchoTrace Anomaly Alert', payload.alerts[0].summary);
    return;
  }
  if (eventName === 'offline_alert' && payload.device) {
    upsertDevice(payload.device);
    renderAll();
    const msg = `Watchdog: ${payload.device.name} went offline — dead-reckoning zone activated.`;
    showToast(msg);
    maybeNotifyBrowser('EchoTrace Offline Alert', msg);
    return;
  }
  if (eventName === 'escalation_alert' && payload.device) {
    upsertDevice(payload.device);
    renderAll();
    showToast(`Tier-2 Escalation: ${payload.device.name} entered Lost Mode.`);
    return;
  }
  if (eventName === 'device_deleted' && payload.deviceId) {
    devices = devices.filter((d) => d.id !== payload.deviceId);
    if (selectedDeviceId === payload.deviceId) selectedDeviceId = devices[0]?.id || null;
    renderAll();
  }
}

function startStreamFallbackPolling(generation) {
  if (streamFallbackTimer || staticBackend) return;
  streamFallbackTimer = setInterval(async () => {
    if (generation !== streamGeneration || staticBackend) return;
    try {
      const devRes = await apiFetch('/api/owner/devices');
      devices = devRes.devices || [];
      if (!devices.some((d) => d.id === selectedDeviceId)) {
        selectedDeviceId = devices[0]?.id || null;
      }
      renderAll();
    } catch {
      // Ignore transient poll errors while reconnecting.
    }
  }, 8_000);
}

function stopStreamFallbackPolling() {
  if (streamFallbackTimer) {
    clearInterval(streamFallbackTimer);
    streamFallbackTimer = null;
  }
}

async function connectEventStream() {
  const generation = ++streamGeneration;
  closeEventStream();
  streamGeneration = generation;

  if (staticBackend) {
    el('sseStatusText').textContent = 'Static Preview Active';
    return;
  }

  let streamQuery = '';
  if (getApiBase() && getRemoteSessionToken()) {
    try {
      const tokenRes = await apiFetch('/api/auth/stream-token', { method: 'POST' });
      if (generation !== streamGeneration) return;
      if (tokenRes?.streamToken) {
        streamQuery = `?streamToken=${encodeURIComponent(tokenRes.streamToken)}`;
      }
    } catch {
      if (generation !== streamGeneration) return;
    }
  }

  const sseUrl = buildApiUrl(`/api/events${streamQuery}`);
  const source = new EventSource(sseUrl, getApiBase() && !streamQuery ? { withCredentials: true } : undefined);
  eventSource = source;

  const isWsOpen = () => Boolean(ownerWs && ownerWs.readyState === WebSocket.OPEN);

  source.addEventListener('connected', () => {
    if (generation !== streamGeneration) return;
    stopStreamFallbackPolling();
    el('sseStatusText').textContent = 'Live Recovery Stream Active';
  });
  for (const evtName of [
    'device_created',
    'device_updated',
    'finder_report',
    'anomaly_alert',
    'offline_alert',
    'escalation_alert',
    'device_deleted'
  ]) {
    source.addEventListener(evtName, (evt) => {
      if (generation !== streamGeneration) return;
      try {
        handleLiveStreamEvent(evtName, JSON.parse(evt.data));
      } catch {
        // Ignore malformed SSE payload.
      }
    });
  }
  source.onerror = () => {
    if (generation !== streamGeneration) return;
    if (isWsOpen()) {
      el('sseStatusText').textContent = 'Live Recovery Stream Active (WS)';
      return;
    }
    el('sseStatusText').textContent = 'Reconnecting stream...';
    startStreamFallbackPolling(generation);
    if (getApiBase() && !streamReconnectTimer) {
      streamReconnectTimer = setTimeout(() => {
        streamReconnectTimer = null;
        if (generation === streamGeneration) {
          connectEventStream();
        }
      }, 6_000);
    }
  };

  try {
    const ws = new WebSocket(buildWsUrl(`/ws/owner${streamQuery}`));
    ownerWs = ws;
    ws.addEventListener('open', () => {
      if (generation !== streamGeneration) {
        ws.close();
        return;
      }
      stopStreamFallbackPolling();
      el('sseStatusText').textContent = 'Live Recovery Stream Active';
    });
    ws.addEventListener('message', (evt) => {
      if (generation !== streamGeneration) return;
      try {
        const msg = JSON.parse(evt.data);
        if (msg?.type && msg.type !== 'ws_connected' && msg.type !== 'pong') {
          handleLiveStreamEvent(msg.type, msg);
        }
      } catch {
        // Ignore malformed WS frame.
      }
    });
    ws.addEventListener('close', () => {
      if (ownerWs === ws) {
        ownerWs = null;
      }
      if (generation === streamGeneration && source.readyState !== EventSource.OPEN) {
        startStreamFallbackPolling(generation);
      }
    });
  } catch {
    // WebSocket optional when SSE succeeds.
  }
}

function applyServerApiBase(rawUrl) {
  const normalized = setApiBase(rawUrl);
  if (safeLocalStorage.isMemoryFallback()) {
    const nextUrl = new URL(window.location.href);
    if (normalized) {
      nextUrl.searchParams.set('api', normalized);
    } else {
      nextUrl.searchParams.delete('api');
    }
    window.location.href = nextUrl.toString();
  } else {
    window.location.reload();
  }
}

el('bannerConnectServerBtn')?.addEventListener('click', () => {
  const row = el('inlineConnectServerRow');
  const input = el('inlineApiUrlInput');
  if (!row || !input) return;
  input.value = getApiBase();
  row.classList.toggle('hidden');
  if (!row.classList.contains('hidden')) {
    input.focus();
  }
});

el('inlineApiConnectBtn')?.addEventListener('click', () => {
  const raw = el('inlineApiUrlInput')?.value || '';
  applyServerApiBase(raw);
});

el('bannerOpenFirestoreBtn')?.addEventListener('click', () => {
  switchToTab('pairTab');
  el('fsProjectId')?.focus();
});

el('bannerOpenBeaconBtn')?.addEventListener('click', () => {
  const device = getSelectedDevice();
  if (!device) {
    showToast('Register or select a device first.');
    return;
  }
  const url = buildBeaconPageUrl(device);
  window.open(url, '_blank', 'noopener,noreferrer');
});

el('authTabLoginBtn').addEventListener('click', () => setAuthTab('login'));
el('authTabRegisterBtn').addEventListener('click', () => setAuthTab('register'));
el('switchToRegisterBtn').addEventListener('click', () => setAuthTab('register'));
el('switchToLoginBtn').addEventListener('click', () => setAuthTab('login'));

el('openAuthGateBtn').addEventListener('click', () => {
  showAuthGate({
    mode: authState.hasRegisteredUsers ? 'login' : 'register',
    allowCancelLocal: authState.mode === 'loopback' || authState.mode === 'static'
  });
});

el('authCancelLocalBtn').addEventListener('click', async () => {
  showDashboardShell();
  if (devices.length === 0) {
    await loadOwnerWorkspace();
  } else {
    renderAll();
    connectEventStream();
  }
});

el('authGoogleBtn')?.addEventListener('click', async () => {
  clearAuthError();
  const clientId = getActiveGoogleClientId();
  const fbCfg = getActiveFirebaseAuthConfig();
  if (clientId) {
    try {
      const gis = await loadGoogleIdentityScript();
      await renderGoogleAuthControls();
      gis.prompt((notification) => {
        const suppressed =
          notification?.isNotDisplayed?.() || notification?.isSkippedMoment?.();
        if (!suppressed) return;
        if (fbCfg?.apiKey) {
          signInWithFirebaseGooglePopup(fbCfg).catch((err) => {
            showAuthError(err.message || 'Firebase Google Sign-In failed.');
          });
          return;
        }
        const reason = notification?.getNotDisplayedReason?.() || notification?.getSkippedReason?.() || 'suppressed';
        updateGoogleSetupDrawerVisibility({ open: true });
        showAuthError(
          `Google One Tap prompt unavailable (${reason}). Check your Web Client ID and Authorized JavaScript origin (${window.location.origin}) in Google Cloud Console.`
        );
      });
      return;
    } catch (err) {
      if (!fbCfg?.apiKey) {
        showAuthError(err.message);
        return;
      }
    }
  }
  if (fbCfg?.apiKey) {
    try {
      await signInWithFirebaseGooglePopup(fbCfg);
      return;
    } catch (err) {
      showAuthError(err.message || 'Firebase Google Sign-In failed.');
      return;
    }
  }
  updateGoogleSetupDrawerVisibility({ open: el('authGoogleSetupBox')?.classList.contains('hidden') });
});

el('authToggleGoogleSetupBtn')?.addEventListener('click', () => {
  const box = el('authGoogleSetupBox');
  const willOpen = box ? box.classList.contains('hidden') : true;
  updateGoogleSetupDrawerVisibility({ open: willOpen });
  if (willOpen) {
    el('authGoogleClientIdInput')?.focus();
  }
});

el('authSaveGoogleClientBtn')?.addEventListener('click', async () => {
  clearAuthError();
  const val = el('authGoogleClientIdInput')?.value || '';
  const check = validateGoogleClientId(val);
  if (!check.valid) {
    showAuthError(check.error);
    el('authGoogleClientIdInput')?.focus();
    return;
  }
  setGoogleClientId(check.clientId);
  if (el('authGoogleClientIdInput')) {
    el('authGoogleClientIdInput').value = check.clientId;
  }
  await renderGoogleAuthControls();
  const serverStatus = getServerGoogleAuthStatus();
  if (!serverStatus.isStatic && !serverStatus.serverGoogleEnabled) {
    updateGoogleSetupDrawerVisibility({ open: true });
    showAuthError(
      `Saved Client ID in this browser, but the server at ${window.location.origin} still has GOOGLE_CLIENT_ID unset. Set GOOGLE_CLIENT_ID=${check.clientId} in Render Environment Variables (or .env) and redeploy so token verification succeeds.`
    );
    return;
  }
  if (
    !serverStatus.isStatic &&
    serverStatus.serverClientId &&
    check.clientId !== serverStatus.serverClientId
  ) {
    updateGoogleSetupDrawerVisibility({ open: true });
    showAuthError(
      `Saved browser Client ID differs from the server's GOOGLE_CLIENT_ID (${serverStatus.serverClientId}). Update the server environment variable to match or click Clear Saved ID.`
    );
    return;
  }
  updateGoogleSetupDrawerVisibility({ open: false });
  showToast('Google OAuth Client ID saved. Click the Google button to sign in.');
});

el('authClearGoogleClientBtn')?.addEventListener('click', async () => {
  clearAuthError();
  setGoogleClientId('');
  googleInitializedClientId = '';
  if (el('authGoogleClientIdInput')) {
    el('authGoogleClientIdInput').value = getActiveGoogleClientId();
  }
  await renderGoogleAuthControls();
  updateGoogleSetupDrawerVisibility({ open: true });
  showToast('Cleared saved browser Google OAuth Client ID.');
});

el('authGooglePreviewForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  await submitGoogleAuthPayload({
    email: el('authGooglePreviewEmail').value.trim(),
    displayName: el('authGooglePreviewName').value.trim() || undefined
  });
});

el('authTryDemoBtn')?.addEventListener('click', async () => {
  if (!staticBackend) return;
  try {
    const res = await staticBackend.request('/api/auth/demo', { method: 'POST' });
    authState = res;
    showDashboardShell();
    await loadOwnerWorkspace();
    showToast('Static Demo mode active — interactive demo vault loaded.');
  } catch (err) {
    showAuthError(err.message || 'Unable to start Static Demo.');
  }
});

el('authToggleServerBtn')?.addEventListener('click', () => {
  const box = el('authServerBox');
  if (!box) return;
  box.classList.toggle('hidden');
  if (!box.classList.contains('hidden')) {
    el('authServerUrlInput')?.focus();
  }
});

el('authApplyServerBtn')?.addEventListener('click', () => {
  applyServerApiBase(el('authServerUrlInput')?.value || '');
});

el('authUseStaticBtn')?.addEventListener('click', () => {
  applyServerApiBase('');
});

document.querySelectorAll('.password-toggle-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = el(btn.dataset.toggleTarget);
    if (!target) return;
    const nextType = target.type === 'password' ? 'text' : 'password';
    target.type = nextType;
    btn.textContent = nextType === 'password' ? 'Show' : 'Hide';
  });
});

el('authRegEnableMfaCheckbox')?.addEventListener('change', syncRegisterSubmitLabel);

el('authLoginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  clearAuthError();
  const submitBtn = el('authLoginSubmitBtn');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Signing in...';
  try {
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        identifier: el('authLoginIdentifier').value.trim(),
        password: el('authLoginPassword').value
      })
    });
    if (res.mfaRequired && res.mfaToken) {
      el('authLoginForm').reset();
      showMfaChallengePanel({
        mfaToken: res.mfaToken,
        mfaEnrollmentRequired: Boolean(res.mfaEnrollmentRequired),
        headline: `Enter the 6-digit TOTP code from your authenticator app (or backup recovery code) for ${res.user?.username || 'your account'}.`
      });
      return;
    }
    el('authLoginForm').reset();
    await completeAuthenticatedSession(res, `Signed in as ${res.user.displayName || res.user.username}.`);
  } catch (err) {
    showAuthError(err.message || 'Sign in failed.');
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Sign In';
  }
});

el('authRegisterForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  clearAuthError();
  const password = el('authRegPassword').value;
  const confirm = el('authRegConfirm').value;
  if (password !== confirm) {
    showAuthError('Passwords do not match.');
    return;
  }

  const enableMfa = Boolean(el('authRegEnableMfaCheckbox')?.checked);
  const submitBtn = el('authRegisterSubmitBtn');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Creating account...';
  try {
    const res = await apiFetch('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        username: el('authRegIdentifier').value.trim(),
        displayName: el('authRegDisplayName').value.trim() || undefined,
        tenantName: el('authRegTenantName')?.value.trim() || undefined,
        password,
        enableMfa,
        skipMfa: !enableMfa
      })
    });
    if (res.mfaRequired && res.mfaToken) {
      el('authRegisterForm').reset();
      showMfaChallengePanel({
        mfaToken: res.mfaToken,
        mfaSetup: res.mfaSetup,
        mfaEnrollmentRequired: true,
        headline: `Account created for ${res.user?.username}. Scan the QR code to enable TOTP MFA, or click Skip for now.`
      });
      return;
    }
    el('authRegisterForm').reset();
    await completeAuthenticatedSession(res, `Account created for ${res.user.displayName || res.user.username}.`);
  } catch (err) {
    showAuthError(err.message || 'Account creation failed.');
  } finally {
    submitBtn.disabled = false;
    syncRegisterSubmitLabel();
  }
});

el('authMfaVerifyForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pendingMfaChallenge?.mfaToken) {
    setAuthTab('login');
    return;
  }
  clearAuthError();
  const btn = el('authMfaSubmitBtn');
  btn.disabled = true;
  btn.textContent = 'Verifying MFA...';
  try {
    const res = await apiFetch('/api/auth/mfa/verify', {
      method: 'POST',
      body: JSON.stringify({
        mfaToken: pendingMfaChallenge.mfaToken,
        code: el('authMfaCodeInput').value.trim()
      })
    });
    await completeAuthenticatedSession(
      res,
      `MFA verified (${res.method}). Personal vault unlocked for ${res.user.displayName || res.user.username}.`
    );
  } catch (err) {
    showAuthError(err.message || 'MFA verification failed.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Verify MFA & Unlock Vault';
  }
});

el('authMfaSkipBtn')?.addEventListener('click', async () => {
  if (!pendingMfaChallenge?.mfaToken) {
    setAuthTab('login');
    return;
  }
  clearAuthError();
  const skipBtn = el('authMfaSkipBtn');
  skipBtn.disabled = true;
  try {
    const res = await apiFetch('/api/auth/mfa/skip', {
      method: 'POST',
      body: JSON.stringify({ mfaToken: pendingMfaChallenge.mfaToken })
    });
    await completeAuthenticatedSession(
      res,
      `Signed in as ${res.user.displayName || res.user.username} (MFA skipped — you can enable it anytime in Vault & Workspaces).`
    );
  } catch (err) {
    showAuthError(err.message || 'Could not skip MFA setup.');
  } finally {
    skipBtn.disabled = false;
  }
});

el('authMfaBackBtn')?.addEventListener('click', () => {
  if (pendingMfaChallenge?.allowCancelToDashboard) {
    pendingMfaChallenge = null;
    showDashboardShell();
    renderAll();
    return;
  }
  setAuthTab('login');
});

el('tenantSwitcherSelect')?.addEventListener('change', (e) => {
  switchActiveTenant(e.target.value);
});

el('publicAlertForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const device = getSelectedDevice();
  if (!device) return;
  try {
    const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/public-alert`, {
      method: 'POST',
      body: JSON.stringify({
        enabled: true,
        coarseArea: el('pubAlertAreaInput').value.trim(),
        category: el('pubAlertCategorySelect').value,
        rewardHint: el('pubAlertRewardInput').value.trim()
      })
    });
    upsertDevice(res.device);
    renderAll();
    showToast('Zero-PII public lost device alert published.');
  } catch (err) {
    showToast(err.message);
  }
});

el('withdrawPublicAlertBtn')?.addEventListener('click', async () => {
  const device = getSelectedDevice();
  if (!device) return;
  try {
    const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/public-alert`, {
      method: 'POST',
      body: JSON.stringify({ enabled: false })
    });
    upsertDevice(res.device);
    renderAll();
    showToast('Public lost alert withdrawn.');
  } catch (err) {
    showToast(err.message);
  }
});

el('addRecoveryTagForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const device = getSelectedDevice();
  if (!device) return;
  try {
    const res = await apiFetch(`/api/owner/devices/${encodeURIComponent(device.id)}/recovery-tags`, {
      method: 'POST',
      body: JSON.stringify({
        tagType: el('recTagTypeSelect').value,
        tagValue: el('recTagValueInput').value,
        hint: el('recTagHintInput').value.trim()
      })
    });
    upsertDevice(res.device);
    el('addRecoveryTagForm').reset();
    renderAll();
    showToast('Blind HMAC-SHA256 recovery tag bound to device.');
  } catch (err) {
    showToast(err.message);
  }
});

el('vaultProfileForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await apiFetch('/api/vault/profile', {
      method: 'PUT',
      body: JSON.stringify({
        fullName: el('vpFullName').value,
        recoveryPhone: el('vpRecoveryPhone').value,
        recoveryEmail: el('vpRecoveryEmail').value,
        homeDistrict: el('vpHomeDistrict').value,
        emergencyContactName: el('vpEmergencyName').value,
        emergencyContactPhone: el('vpEmergencyPhone').value,
        medicalSafetyNote: el('vpSafetyNote').value
      })
    });
    personalVaultState = res.vault;
    renderVaultAndWorkspacesTab();
    showToast('Personal recovery profile encrypted inside your individual vault.');
  } catch (err) {
    showToast(err.message);
  }
});

el('vaultEntryForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await apiFetch('/api/vault/entries', {
      method: 'POST',
      body: JSON.stringify({
        category: el('veCategorySelect').value,
        title: el('veTitleInput').value,
        secretValue: el('veSecretInput').value
      })
    });
    personalVaultState = res.vault;
    el('vaultEntryForm').reset();
    renderVaultAndWorkspacesTab();
    showToast('Secret sealed inside your individual AES-256-GCM vault.');
  } catch (err) {
    showToast(err.message);
  }
});

el('rotatePersonalVaultBtn')?.addEventListener('click', async () => {
  try {
    const res = await apiFetch('/api/vault/rotate', { method: 'POST' });
    showToast(`Individual Vault rotated to v${res.keyVersion} (${res.reEncryptedItems} records re-encrypted).`);
    await loadPersonalVaultAndWorkspaces();
  } catch (err) {
    showToast(err.message);
  }
});

el('rotateMfaSecretBtn')?.addEventListener('click', async () => {
  try {
    if (!authState.user?.mfaEnabled) {
      const res = await apiFetch('/api/auth/mfa/enroll', { method: 'POST' });
      showMfaChallengePanel({
        mfaToken: res.mfaToken,
        mfaSetup: res.mfaSetup,
        mfaEnrollmentRequired: true,
        allowCancelToDashboard: true,
        headline: 'Scan the QR code in your authenticator app and enter the 6-digit code to enable TOTP MFA.'
      });
      return;
    }
    const res = await apiFetch('/api/auth/mfa/rotate', { method: 'POST' });
    showToast(`New TOTP secret provisioned: ${res.mfaSetup.secretBase32} (save your ${res.mfaSetup.backupCodes.length} new backup codes).`);
  } catch (err) {
    showToast(err.message);
  }
});

el('createTenantForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await apiFetch('/api/tenants', {
      method: 'POST',
      body: JSON.stringify({ name: el('newTenantNameInput').value.trim(), tier: 'organization' })
    });
    el('createTenantForm').reset();
    await loadPersonalVaultAndWorkspaces();
    showToast(`Workspace "${res.tenant.name}" created. Switching is available in the top bar.`);
  } catch (err) {
    showToast(err.message);
  }
});

el('addTenantMemberForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const tenantId = authState.user?.tenantId;
  if (!tenantId) return;
  try {
    const res = await apiFetch(`/api/tenants/${encodeURIComponent(tenantId)}/members`, {
      method: 'POST',
      body: JSON.stringify({
        identifier: el('memberIdentifierInput').value.trim(),
        role: el('memberRoleSelect').value
      })
    });
    el('addTenantMemberForm').reset();
    await loadPersonalVaultAndWorkspaces();
    showToast(`Assigned ${res.member.role} role to ${res.member.username}.`);
  } catch (err) {
    showToast(err.message);
  }
});

el('signOutBtn').addEventListener('click', async () => {
  try {
    await apiFetch('/api/auth/logout', { method: 'POST' });
  } catch {
    // Proceed with local cleanup even if server logout call failed.
  }
  setRemoteSessionToken('');
  clearWorkspaceState();
  const me = await apiFetch('/api/auth/me').catch(() => ({
    authenticated: false,
    mode: null,
    requireAuth: true,
    hasRegisteredUsers: true,
    user: null
  }));
  authState = {
    ...me,
    authProviders: {
      ...(me.authProviders || {}),
      googleClientId: staticBackend ? (getBuildGoogleClientId() || null) : (me.authProviders?.googleClientId || null)
    }
  };
  if (!me.authenticated) {
    showAuthGate({ mode: 'login' });
    showToast('Signed out of EchoTrace vault.');
  } else {
    showDashboardShell();
    await loadOwnerWorkspace();
    showToast('Signed out to local mode.');
  }
});

async function loadOwnerWorkspace() {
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
  loadPersonalVaultAndWorkspaces();
  connectEventStream();
}

async function activateStaticMode() {
  staticBackend = createStaticBackend();
  const me = await staticBackend.request('/api/auth/me');
  authState = {
    ...me,
    authProviders: {
      ...(me.authProviders || {}),
      googleClientId: getBuildGoogleClientId() || null
    }
  };
  window.addEventListener('storage', async (evt) => {
    if (evt.key !== STATIC_STORAGE_KEY || !staticBackend) return;
    try {
      const devRes = await staticBackend.request('/api/owner/devices');
      devices = devRes.devices || [];
      if (!devices.some((d) => d.id === selectedDeviceId)) {
        selectedDeviceId = devices[0]?.id || null;
      }
      renderAll();
    } catch {
      // Ignore transient storage sync errors.
    }
  });
  if (!authState.authenticated) {
    const handledRedirect = await completePendingFirebaseRedirect();
    if (!handledRedirect) {
      showAuthGate({ mode: authState.hasRegisteredUsers ? 'login' : 'register' });
    }
    return;
  }
  showDashboardShell();
  await loadOwnerWorkspace();
}

async function init() {
  const basePath = getAppBasePath();
  if (el('topPublicPortalLink')) el('topPublicPortalLink').href = appendApiQueryIfNeeded(`${window.location.origin}${basePath}/report`);
  if (el('authPublicPortalLink')) el('authPublicPortalLink').href = appendApiQueryIfNeeded(`${window.location.origin}${basePath}/report`);

  renderChecklist();
  updateFirestoreCurlPreview();

  if (isStaticHostingMode()) {
    await activateStaticMode();
    return;
  }

  const headers = { 'Content-Type': 'application/json' };
  const remoteToken = getApiBase() ? getRemoteSessionToken() : '';
  if (remoteToken) {
    headers.Authorization = `Bearer ${remoteToken}`;
  }
  const authRes = await fetch(buildApiUrl('/api/auth/me'), {
    headers,
    credentials: getApiBase() ? 'include' : 'same-origin'
  });

  if (!getApiBase() && isNonJsonStaticResponse(authRes)) {
    await activateStaticMode();
    return;
  }

  const authJson = await authRes.json().catch(() => ({}));
  if (!authRes.ok) {
    throw new Error(authJson.error || `HTTP ${authRes.status}`);
  }
  authState = authJson;
  if (!authState.authenticated) {
    const handledRedirect = await completePendingFirebaseRedirect();
    if (!handledRedirect) {
      showAuthGate({ mode: authState.hasRegisteredUsers ? 'login' : 'register' });
    }
    return;
  }

  showDashboardShell();
  await loadOwnerWorkspace();
}

window.addEventListener('resize', () => {
  if (!isLeafletMode()) {
    renderRadarMap(getSelectedDevice());
  }
});

window.addEventListener('echotrace:theme-changed', () => {
  if (!isLeafletMode()) {
    renderRadarMap(getSelectedDevice());
  }
  if (!el('authGateSection')?.classList.contains('hidden')) {
    renderGoogleAuthControls();
  }
});

function maybeNotifyBrowser(title, body) {
  try {
    if (!loadAppSettings().desktopNotifications) return;
    if (typeof Notification === 'function' && Notification.permission === 'granted') {
      new Notification(title, { body });
    }
  } catch {
    // Ignore browser notification restrictions.
  }
}

initSettingsModal({
  onToast: (msg) => showToast(msg),
  onStorageReset: async (summary) => {
    renderChecklist();
    googleInitializedClientId = '';
    if (summary.clearedVaultData && staticBackend) {
      try {
        clearWorkspaceState();
        const me = await staticBackend.request('/api/auth/me');
        authState = {
          ...me,
          authProviders: {
            ...(me.authProviders || {}),
            googleClientId: getBuildGoogleClientId() || null
          }
        };
        showAuthGate({ mode: 'register' });
      } catch {
        // Ignore refresh error.
      }
      return;
    }
    if (!el('authGateSection')?.classList.contains('hidden')) {
      await renderGoogleAuthControls();
      updateGoogleSetupDrawerVisibility();
    }
    if (summary.hadApiOverride && !staticBackend) {
      setRemoteSessionToken('');
      showToast('Backend API override cleared. Reloading default server connection...');
      setTimeout(() => {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.delete('api');
        window.location.href = nextUrl.toString();
      }, 650);
    }
  }
});

init().catch((err) => {
  showToast(`Startup error: ${err.message}`);
});
