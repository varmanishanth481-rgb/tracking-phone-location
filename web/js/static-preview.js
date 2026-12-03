import { createSafeStorage } from './safe-storage.js';

export const STATIC_STORAGE_KEY = 'echotrace_static_vault_v1';
const STORAGE_KEY = STATIC_STORAGE_KEY;

function destinationPoint(lat, lng, bearingDeg, distanceMeters) {
  const R = 6_371_000;
  const brng = (bearingDeg * Math.PI) / 180;
  const lat1 = (lat * Math.PI) / 180;
  const lng1 = (lng * Math.PI) / 180;
  const dR = distanceMeters / R;
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(dR) + Math.cos(lat1) * Math.sin(dR) * Math.cos(brng)
  );
  const lng2 =
    lng1 +
    Math.atan2(
      Math.sin(brng) * Math.sin(dR) * Math.cos(lat1),
      Math.cos(dR) - Math.sin(lat1) * Math.sin(lat2)
    );
  return {
    lat: Number(((lat2 * 180) / Math.PI).toFixed(6)),
    lng: Number(((lng2 * 180) / Math.PI).toFixed(6))
  };
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6_371_000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function makeAddress(lat, lng, label) {
  return {
    shortLabel: label || `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
    formattedAddress: label
      ? `${label} (${lat.toFixed(5)}, ${lng.toFixed(5)})`
      : `Coordinate ${lat.toFixed(5)}, ${lng.toFixed(5)}`,
    provider: 'static-preview',
    mapsLinks: {
      googleMaps: `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`,
      appleMaps: `https://maps.apple.com/?ll=${lat},${lng}`
    }
  };
}

function makeConePolygon(lat, lng, bearingDeg, radiusMeters) {
  const pts = [[lat, lng]];
  const start = bearingDeg - 35;
  const end = bearingDeg + 35;
  for (let b = start; b <= end; b += 10) {
    const p = destinationPoint(lat, lng, (b + 360) % 360, radiusMeters);
    pts.push([p.lat, p.lng]);
  }
  pts.push([lat, lng]);
  return pts;
}

function buildSeedDevice() {
  const now = Date.now();
  const baseLat = 17.4442;
  const baseLng = 78.3769;
  const p1 = {
    lat: baseLat,
    lng: baseLng,
    accuracyMeters: 12,
    batteryPct: 68,
    isCharging: false,
    speedMps: 1.4,
    headingDeg: 52,
    eventType: 'heartbeat',
    source: 'static-sim',
    ts: new Date(now - 9 * 60_000).toISOString(),
    address: makeAddress(baseLat, baseLng, 'Demo Seed — Mindspace Cyber Towers, HITEC City')
  };
  const pt2 = destinationPoint(baseLat, baseLng, 52, 110);
  const p2 = {
    ...pt2,
    accuracyMeters: 9,
    batteryPct: 64,
    isCharging: false,
    speedMps: 1.5,
    headingDeg: 55,
    eventType: 'heartbeat',
    source: 'static-sim',
    ts: new Date(now - 3 * 60_000).toISOString(),
    address: makeAddress(pt2.lat, pt2.lng, 'Demo Seed — Madhapur Main Rd, Hyderabad')
  };

  return {
    id: 'dev_demo_static_01',
    uid: 'static-demo',
    name: 'Demo Pixel 9 Pro',
    platform: 'android',
    retentionMode: 'trail_24h',
    status: 'online',
    isDemo: true,
    lostMode: false,
    beaconToken: 'etb_static_preview_token',
    finderCode: 'find_static_demo',
    ownerReturnNote: 'If found, please scan this QR or leave a safe pickup note for the owner.',
    alertWebhookUrl: '',
    consent: {
      accepted: true,
      acceptedAt: new Date(now - 3_600_000).toISOString(),
      revokedAt: null,
      intervalSeconds: 300
    },
    lastLocation: p2,
    trail: [p1, p2],
    geofences: [
      {
        id: 'gf_static_home',
        name: 'Office Campus',
        centerLat: baseLat,
        centerLng: baseLng,
        radiusMeters: 350,
        mode: 'safe_zone',
        active: true,
        lastState: 'inside'
      }
    ],
    commands: [],
    anomalies: [],
    finderReports: [],
    emergencyShares: [],
    webhookDeliveries: [],
    intelligence: {
      filter: { smoothedSpeedKmh: 5.2 },
      hotspots: [
        { label: 'Mindspace Cyber Towers', dwellMinutes: 14, pointCount: 3 }
      ]
    },
    recoveryZone: {
      active: false,
      center: { lat: p2.lat, lng: p2.lng },
      mobilityMode: 'walking',
      confidence: 'high',
      estimatedSpeedKmh: 5.4,
      bearingDeg: 55,
      compassDirection: 'NE',
      searchRadiusMeters: 180,
      horizonMinutes: 5,
      summary: 'Device is online in Static Preview Mode. Use the Field Scenario Simulator to test offline dead-reckoning and 4% SOS.'
    },
    auditLog: [
      {
        ts: new Date(now - 3_600_000).toISOString(),
        action: 'STATIC_PREVIEW_INITIALIZED',
        detail: 'Initialized browser-local demo vault for GitHub Pages static deployment.',
        entryHash: 'static0000000001'
      }
    ]
  };
}

function appendAudit(device, action, detail) {
  device.auditLog = device.auditLog || [];
  device.auditLog.unshift({
    ts: new Date().toISOString(),
    action,
    detail,
    entryHash: Math.random().toString(16).slice(2, 14).padEnd(12, '0')
  });
}

function updateGeofencesState(device) {
  const loc = device.lastLocation;
  if (!loc) return;
  for (const gf of device.geofences || []) {
    if (!gf.active) continue;
    const dist = haversineMeters(gf.centerLat, gf.centerLng, loc.lat, loc.lng);
    const nextState = dist <= gf.radiusMeters ? 'inside' : 'outside';
    if (gf.lastState === 'inside' && nextState === 'outside') {
      device.anomalies.unshift({
        id: `anm_${Date.now()}`,
        kind: 'geofence_exit',
        severity: 'high',
        ts: new Date().toISOString(),
        summary: `Left Safe Zone "${gf.name}" (${Math.round(dist)}m from center).`
      });
    }
    gf.lastState = nextState;
  }
}

function buildExportPayload(device, format) {
  const points = device.trail?.length ? device.trail : (device.lastLocation ? [device.lastLocation] : []);
  if (format === 'geojson') {
    return {
      mime: 'application/geo+json',
      filename: `${device.id}.geojson`,
      body: JSON.stringify({
        type: 'FeatureCollection',
        features: points.map((p) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
          properties: { ts: p.ts, batteryPct: p.batteryPct, eventType: p.eventType }
        }))
      }, null, 2)
    };
  }
  if (format === 'gpx') {
    const trkpts = points
      .map((p) => `      <trkpt lat="${p.lat}" lon="${p.lng}"><time>${p.ts}</time></trkpt>`)
      .join('\n');
    return {
      mime: 'application/gpx+xml',
      filename: `${device.id}.gpx`,
      body: `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="EchoTrace Static">\n  <trk><name>${device.name}</name><trkseg>\n${trkpts}\n  </trkseg></trk>\n</gpx>`
    };
  }
  if (format === 'csv') {
    const rows = ['timestamp,latitude,longitude,accuracy_m,battery_pct,event_type'];
    for (const p of points) {
      rows.push(`${p.ts},${p.lat},${p.lng},${p.accuracyMeters ?? ''},${p.batteryPct ?? ''},${p.eventType ?? ''}`);
    }
    return { mime: 'text/csv', filename: `${device.id}.csv`, body: rows.join('\n') };
  }
  return {
    mime: 'application/json',
    filename: `${device.id}-gdpr.json`,
    body: JSON.stringify(device, null, 2)
  };
}

const STATIC_EMAIL_RX = /^[^\s@]{1,64}@[^\s@]{1,120}\.[^\s@]{2,}$/;
const STATIC_HANDLE_RX = /^[a-z0-9._-]{3,40}$/;

function randomHex(len = 16) {
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(Math.ceil(len / 2));
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, len);
  }
  return Math.random().toString(16).slice(2).padEnd(len, '0').slice(0, len);
}

async function sha256HexWithFallback(text) {
  const raw = String(text || '');
  if (globalThis.crypto?.subtle && typeof TextEncoder === 'function') {
    try {
      const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      // Fallback below if subtle digest is unavailable.
    }
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

async function hashStaticPassword(password, salt = randomHex(16)) {
  const digest = await sha256HexWithFallback(`${salt}:${password}`);
  return `sha256$${salt}$${digest}`;
}

async function verifyStaticPassword(password, storedHash) {
  if (typeof storedHash !== 'string' || !storedHash.startsWith('sha256$')) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const candidate = await hashStaticPassword(password, parts[1]);
  return candidate === storedHash;
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    let jsonStr = '';
    if (typeof atob === 'function') {
      const bin = atob(padded);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      jsonStr = typeof TextDecoder === 'function' ? new TextDecoder().decode(bytes) : bin;
    } else if (typeof Buffer === 'function') {
      jsonStr = Buffer.from(padded, 'base64').toString('utf8');
    } else {
      return null;
    }
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

function sanitizeStaticUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    email: user.email || null,
    displayName: user.displayName || null,
    role: 'tenant_admin',
    tenantId: user.tenantId,
    tenantName: user.tenantName,
    authProvider: user.authProvider || 'local',
    avatarUrl: user.avatarUrl || null,
    mfaEnabled: false,
    createdAt: user.createdAt
  };
}

export function createStaticBackend({ storage = createSafeStorage('localStorage') } = {}) {
  const loadState = () => {
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.devices)) {
          return {
            devices: parsed.devices,
            users: Array.isArray(parsed.users) ? parsed.users : [],
            activeUserId: typeof parsed.activeUserId === 'string' ? parsed.activeUserId : null,
            demoSession: Boolean(parsed.demoSession),
            publicReports: Array.isArray(parsed.publicReports) ? parsed.publicReports : []
          };
        }
      }
    } catch {
      // Ignore storage read errors.
    }
    return {
      devices: [buildSeedDevice()],
      users: [],
      activeUserId: null,
      demoSession: false,
      publicReports: []
    };
  };

  let state = loadState();

  const persist = () => {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignore storage quota errors.
    }
  };

  const getActiveUser = () => {
    if (!state.activeUserId) return null;
    return state.users.find((u) => u.id === state.activeUserId) || null;
  };

  const getVisibleDevices = () => {
    const activeUser = getActiveUser();
    if (activeUser) {
      return state.devices.filter((d) => d.uid === activeUser.id);
    }
    if (state.demoSession) {
      return state.devices.filter((d) => !d.uid || d.uid === 'static-demo');
    }
    return state.devices;
  };

  const buildAuthMePayload = () => {
    const activeUser = getActiveUser();
    const cleanUser = sanitizeStaticUser(activeUser);
    return {
      authenticated: Boolean(cleanUser || state.demoSession),
      mode: cleanUser ? 'static-account' : state.demoSession ? 'static' : 'static',
      requireAuth: true,
      requireMfa: false,
      mfaVerified: Boolean(cleanUser),
      mfaRequired: false,
      hasRegisteredUsers: state.users.length > 0,
      authProviders: {
        local: true,
        googleEnabled: true,
        staticPreview: true
      },
      user: cleanUser,
      tenants: cleanUser
        ? [
            {
              tenantId: cleanUser.tenantId,
              name: cleanUser.tenantName,
              tier: 'personal',
              role: 'tenant_admin',
              deviceCount: state.devices.filter((d) => d.uid === cleanUser.id).length
            }
          ]
        : []
    };
  };

  const findDevice = (id) => {
    const dev = state.devices.find((d) => d.id === id);
    if (!dev) throw new Error('Device not found.');
    return dev;
  };

  const verifyBeacon = (id, headers = {}) => {
    const dev = findDevice(id);
    const token = headers['x-beacon-token'] || headers['X-Beacon-Token'] || '';
    if (!token || token !== dev.beaconToken) {
      throw new Error('Invalid or rotated beacon token.');
    }
    return dev;
  };

  const findShare = (shareToken) => {
    for (const dev of state.devices) {
      const share = (dev.emergencyShares || []).find((s) => s.token === shareToken);
      if (share) {
        if (share.expiresAt && Date.parse(share.expiresAt) < Date.now()) {
          throw new Error('This emergency share link has expired.');
        }
        return { dev, share };
      }
    }
    throw new Error('Emergency share link not found or revoked.');
  };

  async function request(apiPath, options = {}) {
    state = loadState();
    const method = (options.method || 'GET').toUpperCase();
    const body = options.body ? JSON.parse(options.body) : {};
    const headers = options.headers || {};
    const cleanPath = apiPath.split('?')[0];

    /* ---------- Static Mode Auth Endpoints (Browser-Local Vault) ---------- */
    if (cleanPath === '/api/auth/me' && method === 'GET') {
      return buildAuthMePayload();
    }

    if (cleanPath === '/api/auth/demo' && method === 'POST') {
      state.activeUserId = null;
      state.demoSession = true;
      if (!state.devices.some((d) => !d.uid || d.uid === 'static-demo')) {
        state.devices.unshift(buildSeedDevice());
      }
      persist();
      return buildAuthMePayload();
    }

    if (cleanPath === '/api/auth/logout' && method === 'POST') {
      state.activeUserId = null;
      state.demoSession = false;
      persist();
      return { loggedOut: true };
    }

    if (cleanPath === '/api/auth/register' && method === 'POST') {
      const cleanId = String(body.username || body.identifier || body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!cleanId) {
        throw new Error('Username or email is required.');
      }
      if (cleanId.includes('@') ? !STATIC_EMAIL_RX.test(cleanId) : !STATIC_HANDLE_RX.test(cleanId)) {
        throw new Error('Enter a valid email or 3-40 character username (a-z, 0-9, . _ -).');
      }
      if (password.length < 8 || password.length > 256) {
        throw new Error('Password must be 8-256 characters.');
      }
      if (state.users.some((u) => u.username === cleanId || (u.email && u.email === cleanId))) {
        throw new Error('An account with that username or email already exists.');
      }
      const userId = `usr_static_${randomHex(10)}`;
      const displayName = String(body.displayName || '').trim() || null;
      const tenantName = String(body.tenantName || '').trim() || `${displayName || cleanId}'s Browser Vault`;
      const userRecord = {
        id: userId,
        username: cleanId,
        email: cleanId.includes('@') ? cleanId : null,
        displayName,
        tenantId: `ten_static_${randomHex(8)}`,
        tenantName,
        authProvider: 'local',
        avatarUrl: null,
        passwordHash: await hashStaticPassword(password),
        createdAt: new Date().toISOString()
      };
      state.users.push(userRecord);
      state.activeUserId = userId;
      state.demoSession = false;
      persist();
      const cleanUser = sanitizeStaticUser(userRecord);
      return {
        authenticated: true,
        mfaRequired: false,
        user: cleanUser,
        tenants: buildAuthMePayload().tenants
      };
    }

    if (cleanPath === '/api/auth/login' && method === 'POST') {
      const cleanId = String(body.identifier || body.username || body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const found = state.users.find((u) => u.username === cleanId || (u.email && u.email === cleanId));
      if (!found || !(await verifyStaticPassword(password, found.passwordHash))) {
        throw new Error('Invalid username/email or password.');
      }
      state.activeUserId = found.id;
      state.demoSession = false;
      persist();
      const cleanUser = sanitizeStaticUser(found);
      return {
        authenticated: true,
        mfaRequired: false,
        user: cleanUser,
        tenants: buildAuthMePayload().tenants
      };
    }

    if (cleanPath === '/api/auth/google' && method === 'POST') {
      let email = '';
      let sub = '';
      let displayName = null;
      let avatarUrl = null;
      let provider = 'google';

      const rawToken = body.idToken || body.credential || '';
      if (rawToken) {
        const claims = decodeJwtPayload(rawToken);
        if (!claims || typeof claims.email !== 'string' || !STATIC_EMAIL_RX.test(claims.email.toLowerCase())) {
          throw new Error('Invalid Google ID token payload.');
        }
        const nowSec = Math.floor(Date.now() / 1000);
        if (typeof claims.exp === 'number' && claims.exp <= nowSec - 60) {
          throw new Error('Google sign-in token expired. Please try again.');
        }
        if (claims.email_verified === false || claims.email_verified === 'false') {
          throw new Error('Google account email must be verified.');
        }
        email = claims.email.trim().toLowerCase();
        sub = String(claims.sub || `g_${email}`).trim();
        displayName = typeof claims.name === 'string' ? claims.name.trim().slice(0, 60) : null;
        avatarUrl = typeof claims.picture === 'string' && claims.picture.startsWith('https://') ? claims.picture : null;
      } else {
        email = String(body.email || '').trim().toLowerCase();
        if (!STATIC_EMAIL_RX.test(email)) {
          throw new Error('Enter a valid Google email address.');
        }
        sub = String(body.sub || `preview_google_${email}`).trim();
        displayName = String(body.displayName || '').trim().slice(0, 60) || email.split('@')[0];
        provider = 'google-preview';
      }

      let existing = state.users.find((u) => (u.googleSub && u.googleSub === sub) || u.email === email || u.username === email);
      let isNewUser = false;
      if (existing) {
        existing.googleSub = existing.googleSub || sub;
        existing.displayName = existing.displayName || displayName;
        existing.avatarUrl = avatarUrl || existing.avatarUrl || null;
        existing.authProvider = existing.authProvider || 'google';
      } else {
        isNewUser = true;
        existing = {
          id: `usr_static_${randomHex(10)}`,
          username: email,
          email,
          displayName: displayName || email.split('@')[0],
          tenantId: `ten_static_${randomHex(8)}`,
          tenantName: `${displayName || email.split('@')[0]}'s Private Vault`,
          authProvider: 'google',
          googleSub: sub,
          avatarUrl,
          passwordHash: 'oauth:google',
          createdAt: new Date().toISOString()
        };
        state.users.push(existing);
      }

      state.activeUserId = existing.id;
      state.demoSession = false;
      persist();
      const cleanUser = sanitizeStaticUser(existing);
      return {
        authenticated: true,
        mfaRequired: false,
        isNewUser,
        provider,
        user: cleanUser,
        tenants: buildAuthMePayload().tenants
      };
    }

    if (cleanPath === '/api/owner/devices' && method === 'GET') {
      return { devices: getVisibleDevices() };
    }

    if (cleanPath === '/api/owner/network-info' && method === 'GET') {
      return { port: 4173, lanAddresses: [] };
    }

    if (cleanPath === '/api/owner/metrics' && method === 'GET') {
      const visible = getVisibleDevices();
      const totalPts = visible.reduce((acc, d) => acc + (d.trail?.length || 0), 0);
      const totalGf = visible.reduce((acc, d) => acc + (d.geofences?.length || 0), 0);
      const totalShares = visible.reduce((acc, d) => acc + (d.emergencyShares?.length || 0), 0);
      return {
        database: {
          engine: typeof storage.isMemoryFallback === 'function' && storage.isMemoryFallback()
            ? 'in-memory'
            : 'browser-localStorage',
          journalMode: 'static-preview',
          dbSizeBytes: JSON.stringify(state).length,
          counts: { locationPoints: totalPts, geofences: totalGf, emergencyShares: totalShares }
        },
        metrics: { geocodeCacheHits: 0, geocodeCacheMisses: 0 },
        websocket: { totalWsConnections: 0 },
        watchdog: { sweepsRun: 0 }
      };
    }

    if (cleanPath === '/api/owner/devices/demo' && method === 'POST') {
      const demo = buildSeedDevice();
      demo.id = `dev_demo_${Date.now().toString(36)}`;
      demo.uid = state.activeUserId || 'static-demo';
      state.devices.push(demo);
      persist();
      return { device: demo };
    }

    if (cleanPath === '/api/owner/devices' && method === 'POST') {
      const dev = {
        id: `dev_${Date.now().toString(36)}`,
        uid: state.activeUserId || 'static-demo',
        name: String(body.name || 'Personal Device').trim(),
        platform: body.platform || 'android',
        retentionMode: body.retentionMode || 'trail_24h',
        status: 'awaiting_consent',
        isDemo: false,
        lostMode: false,
        beaconToken: `etb_${Math.random().toString(36).slice(2, 14)}`,
        finderCode: `find_${Math.random().toString(36).slice(2, 10)}`,
        ownerReturnNote: body.ownerReturnNote || 'If found, please share a safe drop-off pin.',
        alertWebhookUrl: '',
        consent: { accepted: false, acceptedAt: null, revokedAt: null, intervalSeconds: 300 },
        lastLocation: null,
        trail: [],
        geofences: [],
        commands: [],
        anomalies: [],
        finderReports: [],
        emergencyShares: [],
        webhookDeliveries: [],
        intelligence: { filter: null, hotspots: [] },
        recoveryZone: { active: false, reason: 'Awaiting first location fix.' },
        auditLog: []
      };
      appendAudit(dev, 'DEVICE_CREATED', `Registered ${dev.name} in static preview vault.`);
      state.devices.push(dev);
      persist();
      return { device: dev };
    }

    if (cleanPath === '/api/owner/vault/rekey' && method === 'POST') {
      return { rotated: true, reEncryptedRows: state.devices.length };
    }

    if (cleanPath === '/api/owner/backup' && method === 'POST') {
      const payload = JSON.stringify(state);
      return { backup: { sizeBytes: payload.length } };
    }

    if (cleanPath === '/api/geocode/reverse' && method === 'POST') {
      const lat = Number(body.lat);
      const lng = Number(body.lng);
      const customLabel = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : null;
      return { address: makeAddress(lat, lng, customLabel) };
    }

    const devMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)$/);
    if (devMatch) {
      const id = decodeURIComponent(devMatch[1]);
      if (method === 'PATCH') {
        const dev = findDevice(id);
        if (typeof body.ownerReturnNote === 'string') dev.ownerReturnNote = body.ownerReturnNote;
        if (typeof body.retentionMode === 'string') dev.retentionMode = body.retentionMode;
        if (typeof body.alertWebhookUrl === 'string') dev.alertWebhookUrl = body.alertWebhookUrl;
        appendAudit(dev, 'DEVICE_UPDATED', 'Updated device configuration.');
        persist();
        return { device: dev };
      }
      if (method === 'DELETE') {
        state.devices = state.devices.filter((d) => d.id !== id);
        persist();
        return { deleted: true };
      }
    }

    const simMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/simulate$/);
    if (simMatch && method === 'POST') {
      const dev = findDevice(decodeURIComponent(simMatch[1]));
      const action = body.action;
      if (action === 'reset_demo') {
        const fresh = buildSeedDevice();
        fresh.id = dev.id;
        const idx = state.devices.findIndex((d) => d.id === dev.id);
        state.devices[idx] = fresh;
        persist();
        return { device: fresh };
      }
      const prev = dev.lastLocation || {
        lat: 17.4442,
        lng: 78.3769,
        batteryPct: 60,
        headingDeg: 60
      };
      if (action === 'step_move') {
        const bearing = ((prev.headingDeg ?? 55) + 12) % 360;
        const nextPt = destinationPoint(prev.lat, prev.lng, bearing, 185);
        const fix = {
          ...nextPt,
          accuracyMeters: 8,
          batteryPct: Math.max(15, (prev.batteryPct ?? 60) - 3),
          isCharging: false,
          speedMps: 2.2,
          headingDeg: bearing,
          eventType: 'heartbeat',
          source: 'static-sim',
          ts: new Date().toISOString(),
          address: makeAddress(nextPt.lat, nextPt.lng, 'Simulated Movement Ping')
        };
        dev.status = 'online';
        dev.lastLocation = fix;
        dev.trail.push(fix);
        dev.recoveryZone = {
          active: false,
          center: nextPt,
          mobilityMode: 'walking',
          confidence: 'high',
          estimatedSpeedKmh: 7.9,
          bearingDeg: bearing,
          compassDirection: 'ENE',
          searchRadiusMeters: 160,
          horizonMinutes: 5,
          summary: 'Live simulated telemetry active.'
        };
        updateGeofencesState(dev);
        appendAudit(dev, 'SIM_MOVE', 'Simulated movement ping.');
      } else if (action === 'last_gasp_sos') {
        const nextPt = destinationPoint(prev.lat, prev.lng, prev.headingDeg ?? 65, 95);
        const fix = {
          ...nextPt,
          accuracyMeters: 6,
          batteryPct: 4,
          isCharging: false,
          speedMps: 1.1,
          headingDeg: prev.headingDeg ?? 65,
          eventType: 'last_gasp_sos',
          source: 'static-sim',
          ts: new Date().toISOString(),
          address: makeAddress(nextPt.lat, nextPt.lng, 'Last-Gasp 4% SOS Anchor')
        };
        dev.status = 'low_battery_sos';
        dev.lastLocation = fix;
        dev.trail.push(fix);
        dev.anomalies.unshift({
          id: `anm_${Date.now()}`,
          kind: 'low_battery_sos',
          severity: 'critical',
          ts: new Date().toISOString(),
          summary: 'Critical 4% battery SOS fix captured before shutdown.'
        });
        updateGeofencesState(dev);
        appendAudit(dev, 'SIM_SOS', 'Triggered simulated 4% Last-Gasp Battery SOS.');
      } else if (action === 'go_offline') {
        const anchor = dev.lastLocation || { lat: 17.4442, lng: 78.3769, headingDeg: 60 };
        const bearing = anchor.headingDeg ?? 60;
        dev.status = 'offline';
        dev.recoveryZone = {
          active: true,
          center: { lat: anchor.lat, lng: anchor.lng },
          mobilityMode: 'walking',
          confidence: 'medium',
          estimatedSpeedKmh: 5.4,
          bearingDeg: bearing,
          compassDirection: 'NE',
          searchRadiusMeters: 450,
          horizonMinutes: 10,
          conePolygon: makeConePolygon(anchor.lat, anchor.lng, bearing, 450),
          summary: 'Device offline — 10-minute dead-reckoning search cone projected from last velocity vector.'
        };
        appendAudit(dev, 'SIM_OFFLINE', 'Simulated offline dead-reckoning search zone.');
      } else if (action === 'finder_dropoff') {
        const anchor = dev.lastLocation || { lat: 17.4442, lng: 78.3769 };
        const pin = destinationPoint(anchor.lat, anchor.lng, 120, 85);
        dev.finderReports.unshift({
          id: `rep_${Date.now().toString(36)}`,
          ts: new Date().toISOString(),
          finderNote: 'Left safely at the Main Reception Security Desk.',
          contactHint: 'Reception Ext 101',
          lat: pin.lat,
          lng: pin.lng,
          address: makeAddress(pin.lat, pin.lng, 'Main Reception Desk')
        });
        appendAudit(dev, 'SIM_FINDER', 'Simulated Good Samaritan QR drop-off pin.');
      }
      persist();
      return { device: dev };
    }

    const cmdMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/commands$/);
    if (cmdMatch && method === 'POST') {
      const dev = findDevice(decodeURIComponent(cmdMatch[1]));
      dev.commands.unshift({
        id: `cmd_${Date.now().toString(36)}`,
        commandType: body.commandType || 'request_checkin',
        status: 'queued_static_preview',
        payload: body.message ? { message: body.message } : {},
        createdAt: new Date().toISOString()
      });
      appendAudit(dev, 'COMMAND_QUEUED', `Queued ${body.commandType} in preview.`);
      persist();
      return { device: dev };
    }

    const gfCreateMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/geofences$/);
    if (gfCreateMatch && method === 'POST') {
      const dev = findDevice(decodeURIComponent(gfCreateMatch[1]));
      dev.geofences.push({
        id: `gf_${Date.now().toString(36)}`,
        name: body.name || 'Safe Zone',
        centerLat: Number(body.centerLat),
        centerLng: Number(body.centerLng),
        radiusMeters: Number(body.radiusMeters || 300),
        mode: body.mode || 'safe_zone',
        active: true,
        lastState: 'inside'
      });
      updateGeofencesState(dev);
      persist();
      return { device: dev };
    }

    const gfDeleteMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/geofences\/([^/]+)$/);
    if (gfDeleteMatch && method === 'DELETE') {
      const dev = findDevice(decodeURIComponent(gfDeleteMatch[1]));
      const gfId = decodeURIComponent(gfDeleteMatch[2]);
      dev.geofences = dev.geofences.filter((g) => g.id !== gfId);
      persist();
      return { device: dev };
    }

    const consentMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/consent$/);
    if (consentMatch && method === 'POST') {
      const dev = findDevice(decodeURIComponent(consentMatch[1]));
      const accepted = Boolean(body.accepted);
      dev.consent.accepted = accepted;
      if (accepted) {
        dev.consent.acceptedAt = new Date().toISOString();
        dev.status = dev.lastLocation ? 'online' : 'awaiting_consent';
      } else {
        dev.consent.revokedAt = new Date().toISOString();
        dev.status = 'awaiting_consent';
      }
      persist();
      return { device: dev };
    }

    const shareCreateMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/shares$/);
    if (shareCreateMatch && method === 'POST') {
      const dev = findDevice(decodeURIComponent(shareCreateMatch[1]));
      const ttlHours = Math.max(1, Number(body.ttlHours || 24));
      dev.emergencyShares.unshift({
        token: `shr_${Math.random().toString(36).slice(2, 12)}`,
        label: body.label || 'Trusted Contact',
        pinProtected: Boolean(body.pin),
        pin: body.pin ? String(body.pin) : null,
        viewCount: 0,
        expiresAt: new Date(Date.now() + ttlHours * 3_600_000).toISOString()
      });
      persist();
      return { device: dev };
    }

    const shareDeleteMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/shares\/([^/]+)$/);
    if (shareDeleteMatch && method === 'DELETE') {
      const dev = findDevice(decodeURIComponent(shareDeleteMatch[1]));
      const tok = decodeURIComponent(shareDeleteMatch[2]);
      dev.emergencyShares = dev.emergencyShares.filter((s) => s.token !== tok);
      persist();
      return { device: dev };
    }

    const rotTokMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/rotate-token$/);
    if (rotTokMatch && method === 'POST') {
      const dev = findDevice(decodeURIComponent(rotTokMatch[1]));
      dev.beaconToken = `etb_${Math.random().toString(36).slice(2, 14)}`;
      persist();
      return { device: dev };
    }

    const rotFinderMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/rotate-finder-code$/);
    if (rotFinderMatch && method === 'POST') {
      const dev = findDevice(decodeURIComponent(rotFinderMatch[1]));
      dev.finderCode = `find_${Math.random().toString(36).slice(2, 10)}`;
      persist();
      return { device: dev };
    }

    const auditMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/audit\/verify$/);
    if (auditMatch && method === 'GET') {
      const dev = findDevice(decodeURIComponent(auditMatch[1]));
      return {
        valid: true,
        totalEntries: dev.auditLog.length,
        headHash: dev.auditLog[0]?.entryHash || '000000000000'
      };
    }

    const trailMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/trail$/);
    if (trailMatch && method === 'DELETE') {
      const dev = findDevice(decodeURIComponent(trailMatch[1]));
      dev.lastLocation = null;
      dev.trail = [];
      dev.anomalies = [];
      dev.finderReports = [];
      persist();
      return { device: dev };
    }

    /* ---------- Beacon Endpoints (Static Preview) ---------- */
    const beaconInfoMatch = cleanPath.match(/^\/api\/beacon\/([^/]+)\/info$/);
    if (beaconInfoMatch && method === 'GET') {
      const dev = verifyBeacon(decodeURIComponent(beaconInfoMatch[1]), headers);
      return {
        id: dev.id,
        name: dev.name,
        platform: dev.platform,
        retentionMode: dev.retentionMode,
        status: dev.status,
        consent: dev.consent
      };
    }

    const beaconConsentMatch = cleanPath.match(/^\/api\/beacon\/([^/]+)\/consent$/);
    if (beaconConsentMatch && method === 'POST') {
      const dev = verifyBeacon(decodeURIComponent(beaconConsentMatch[1]), headers);
      const accepted = Boolean(body.accepted);
      dev.consent.accepted = accepted;
      if (accepted) {
        dev.consent.acceptedAt = new Date().toISOString();
        dev.status = dev.lastLocation ? 'online' : 'awaiting_consent';
      } else {
        dev.consent.revokedAt = new Date().toISOString();
        dev.status = 'awaiting_consent';
      }
      appendAudit(dev, accepted ? 'BEACON_CONSENT_ACCEPTED' : 'BEACON_CONSENT_REVOKED', 'Updated via Web Beacon.');
      persist();
      return { consent: dev.consent, status: dev.status };
    }

    const beaconPingMatch = cleanPath.match(/^\/api\/beacon\/([^/]+)\/ping$/);
    if (beaconPingMatch && method === 'POST') {
      const dev = verifyBeacon(decodeURIComponent(beaconPingMatch[1]), headers);
      if (!dev.consent?.accepted) {
        throw new Error('Explicit consent required before sending location pings.');
      }
      const lat = Number(body.lat);
      const lng = Number(body.lng);
      const ts = new Date().toISOString();
      const eventType = body.eventType || 'heartbeat';
      const accuracyMeters = Number.isFinite(Number(body.accuracyMeters)) ? Number(body.accuracyMeters) : 15;
      const customLabel = typeof body.addressLabel === 'string' && body.addressLabel.trim()
        ? body.addressLabel.trim()
        : null;
      const fixLabel = customLabel || (
        eventType === 'last_gasp_sos'
          ? `Web Beacon SOS (±${Math.round(accuracyMeters)}m)`
          : accuracyMeters <= 25
            ? `Exact GPS Pin (±${Math.round(accuracyMeters)}m)`
            : accuracyMeters <= 100
              ? `Assisted GPS Fix (±${Math.round(accuracyMeters)}m)`
              : `Coarse Network Fix (±${Math.round(accuracyMeters)}m)`
      );
      const fix = {
        lat,
        lng,
        accuracyMeters,
        batteryPct: body.batteryPct ?? null,
        isCharging: body.isCharging ?? null,
        speedMps: body.speedMps ?? null,
        headingDeg: body.headingDeg ?? null,
        eventType,
        source: body.source || 'web-beacon',
        ts,
        address: makeAddress(lat, lng, fixLabel)
      };
      const hadOnlySimTrail = (dev.trail || []).every((p) => p.source === 'static-sim');
      dev.lastLocation = fix;
      dev.trail = dev.retentionMode === 'current_only' || hadOnlySimTrail ? [fix] : [...(dev.trail || []), fix];
      if (hadOnlySimTrail) {
        dev.intelligence = { filter: null, hotspots: [] };
      }
      dev.status = eventType === 'last_gasp_sos' ? 'low_battery_sos' : 'online';
      dev.recoveryZone = {
        active: false,
        center: { lat, lng },
        mobilityMode: 'stationary',
        confidence: accuracyMeters <= 25 ? 'high' : 'medium',
        estimatedSpeedKmh: fix.speedMps ? Number((fix.speedMps * 3.6).toFixed(1)) : 0,
        bearingDeg: fix.headingDeg ?? null,
        compassDirection: 'Current Fix',
        searchRadiusMeters: Math.max(35, Math.round(accuracyMeters)),
        horizonMinutes: 5,
        summary: 'Live Web Beacon fix active in Static Preview (browser-local vault).'
      };
      updateGeofencesState(dev);

      const pendingCommands = (dev.commands || []).filter((c) => c.status === 'queued' || c.status === 'queued_static_preview');
      for (const cmd of pendingCommands) cmd.status = 'delivered';

      appendAudit(dev, 'BEACON_PING', `Received ${eventType} fix from web beacon.`);
      persist();
      return { ts, status: dev.status, address: fix.address, pendingCommands };
    }

    const beaconCommandsMatch = cleanPath.match(/^\/api\/beacon\/([^/]+)\/commands$/);
    if (beaconCommandsMatch && method === 'GET') {
      const dev = verifyBeacon(decodeURIComponent(beaconCommandsMatch[1]), headers);
      const pendingCommands = (dev.commands || []).filter((c) => c.status === 'queued' || c.status === 'queued_static_preview');
      for (const cmd of pendingCommands) cmd.status = 'delivered';
      if (pendingCommands.length) persist();
      return { pendingCommands };
    }

    const beaconAckMatch = cleanPath.match(/^\/api\/beacon\/([^/]+)\/commands\/([^/]+)\/ack$/);
    if (beaconAckMatch && method === 'POST') {
      const dev = verifyBeacon(decodeURIComponent(beaconAckMatch[1]), headers);
      const commandId = decodeURIComponent(beaconAckMatch[2]);
      const cmd = (dev.commands || []).find((c) => c.id === commandId);
      const ackedAt = new Date().toISOString();
      if (cmd) {
        cmd.status = 'acked';
        cmd.ackedAt = ackedAt;
        cmd.ackNote = body.note || 'ACKed in static preview';
        persist();
      }
      return { acked: true, commandId, ackedAt };
    }

    /* ---------- Good Samaritan Finder Endpoints (Static Preview) ---------- */
    const finderInfoMatch = cleanPath.match(/^\/api\/finder\/([^/]+)$/);
    if (finderInfoMatch && method === 'GET') {
      const code = decodeURIComponent(finderInfoMatch[1]);
      const dev = state.devices.find((d) => d.finderCode === code);
      if (!dev) throw new Error('Invalid or expired recovery card.');
      return {
        deviceLabel: dev.name,
        platform: dev.platform,
        ownerReturnNote: dev.ownerReturnNote
      };
    }

    const finderReportMatch = cleanPath.match(/^\/api\/finder\/([^/]+)\/report$/);
    if (finderReportMatch && method === 'POST') {
      const code = decodeURIComponent(finderReportMatch[1]);
      const dev = state.devices.find((d) => d.finderCode === code);
      if (!dev) throw new Error('Invalid or expired recovery card.');
      const reportId = `rep_${Date.now().toString(36)}`;
      const hasCoords =
        body.lat !== undefined &&
        body.lat !== null &&
        body.lat !== '' &&
        body.lng !== undefined &&
        body.lng !== null &&
        body.lng !== '';
      const lat = hasCoords && Number.isFinite(Number(body.lat)) ? Number(body.lat) : null;
      const lng = hasCoords && Number.isFinite(Number(body.lng)) ? Number(body.lng) : null;
      dev.finderReports.unshift({
        id: reportId,
        ts: new Date().toISOString(),
        finderNote: String(body.finderNote || '').trim(),
        contactHint: String(body.contactHint || '').trim() || null,
        lat,
        lng,
        address: lat !== null && lng !== null ? makeAddress(lat, lng, 'Good Samaritan Drop-Off Pin') : null
      });
      appendAudit(dev, 'FINDER_REPORT', 'Received Good Samaritan drop-off report.');
      persist();
      return { reportId, deviceLabel: dev.name };
    }

    /* ---------- Emergency Responder Watch Endpoints (Static Preview) ---------- */
    const watchInfoMatch = cleanPath.match(/^\/api\/watch\/([^/]+)$/);
    if (watchInfoMatch && method === 'GET') {
      const token = decodeURIComponent(watchInfoMatch[1]);
      const { dev, share } = findShare(token);
      const unlockHeader = headers['x-watch-unlock'] || headers['X-Watch-Unlock'] || '';
      const unlocked = !share.pin || unlockHeader === `static_unlock_${share.token}`;
      share.viewCount = (share.viewCount || 0) + 1;
      persist();
      if (!unlocked) {
        return {
          locked: true,
          shareLabel: share.label,
          deviceLabel: dev.name,
          platform: dev.platform,
          expiresAt: share.expiresAt
        };
      }
      return {
        locked: false,
        shareLabel: share.label,
        expiresAt: share.expiresAt,
        device: dev
      };
    }

    const watchUnlockMatch = cleanPath.match(/^\/api\/watch\/([^/]+)\/unlock$/);
    if (watchUnlockMatch && method === 'POST') {
      const token = decodeURIComponent(watchUnlockMatch[1]);
      const { dev, share } = findShare(token);
      if (share.pin && String(body.pin || '') !== String(share.pin)) {
        throw new Error('Incorrect Emergency Responder PIN.');
      }
      return {
        locked: false,
        shareLabel: share.label,
        expiresAt: share.expiresAt,
        unlockToken: `static_unlock_${share.token}`,
        device: dev
      };
    }

    const publicAlertMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/public-alert$/);
    if (publicAlertMatch && method === 'POST') {
      const dev = findDevice(decodeURIComponent(publicAlertMatch[1]));
      dev.publicAlert = {
        enabled: Boolean(body.enabled),
        alertId: dev.publicAlert?.alertId || `pal_${dev.id}`,
        coarseArea: String(body.coarseArea || '').trim() || dev.publicAlert?.coarseArea || null,
        category: body.category || dev.publicAlert?.category || 'phone',
        rewardHint: String(body.rewardHint || '').trim() || null,
        publishedAt: body.enabled ? new Date().toISOString() : null
      };
      if (body.enabled) dev.lostMode = true;
      persist();
      return { device: dev };
    }

    const recoveryTagsMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/recovery-tags$/);
    if (recoveryTagsMatch && method === 'POST') {
      const dev = findDevice(decodeURIComponent(recoveryTagsMatch[1]));
      dev.recoveryTags = dev.recoveryTags || [];
      dev.recoveryTags.unshift({
        id: `tag_${Date.now().toString(36)}`,
        tagType: body.tagType || 'custom_tag',
        hint: String(body.hint || '').trim() || '***demo',
        createdAt: new Date().toISOString()
      });
      persist();
      return { device: dev };
    }

    const recoveryTagDelMatch = cleanPath.match(/^\/api\/owner\/devices\/([^/]+)\/recovery-tags\/([^/]+)$/);
    if (recoveryTagDelMatch && method === 'DELETE') {
      const dev = findDevice(decodeURIComponent(recoveryTagDelMatch[1]));
      const tagId = decodeURIComponent(recoveryTagDelMatch[2]);
      dev.recoveryTags = (dev.recoveryTags || []).filter((t) => t.id !== tagId);
      persist();
      return { device: dev };
    }

    /* ---------- Zero-PII Public Reporting Endpoints (Static Preview) ---------- */
    if (cleanPath === '/api/public/alerts' && method === 'GET') {
      const alerts = state.devices
        .filter((d) => d.publicAlert?.enabled && d.lostMode)
        .map((d) => ({
          alertId: d.publicAlert.alertId || `pal_${d.id}`,
          deviceLabel: d.name,
          platform: d.platform,
          category: d.publicAlert.category || 'phone',
          coarseArea: d.publicAlert.coarseArea || 'Demo Campus Area',
          safeReturnNote: d.ownerReturnNote,
          rewardHint: d.publicAlert.rewardHint || null,
          finderCode: d.finderCode,
          publishedAt: d.publicAlert.publishedAt || new Date().toISOString()
        }));
      return { alerts };
    }

    if (cleanPath === '/api/public/reports' && method === 'POST') {
      state.publicReports = state.publicReports || [];
      const trackingCode = `trk_${Math.random().toString(36).slice(2, 10)}`;
      const claimSecret = `clm_${Math.random().toString(36).slice(2, 14)}`;
      const reportId = `pub_${Date.now().toString(36)}`;
      const ident = String(body.identifierCode || '').trim();
      const matched = ident ? state.devices.find((d) => d.finderCode === ident) : null;
      const nowIso = new Date().toISOString();
      if (matched && body.reportType !== 'lost_device') {
        matched.finderReports = matched.finderReports || [];
        matched.finderReports.unshift({
          id: reportId,
          trackingCode,
          source: 'public_portal',
          ts: nowIso,
          finderNote: String(body.finderNote || '').trim(),
          contactHint: String(body.contactHint || '').trim() || null,
          lat: body.lat ?? null,
          lng: body.lng ?? null
        });
      }
      state.publicReports.push({
        reportId,
        trackingCode,
        claimSecret,
        reportType: body.reportType || 'found_device',
        status: matched ? 'sealed_for_owner' : 'received',
        coarseArea: body.coarseArea || null,
        deviceCategory: body.category || 'phone',
        receivedAt: nowIso,
        updatedAt: nowIso
      });
      persist();
      return {
        reportId,
        trackingCode,
        claimSecret,
        reportType: body.reportType || 'found_device',
        status: 'accepted',
        receivedAt: nowIso,
        privacyNotice: 'Static preview report recorded locally.'
      };
    }

    const pubStatusMatch = cleanPath.match(/^\/api\/public\/reports\/([^/]+)$/);
    if (pubStatusMatch && method === 'GET') {
      const code = decodeURIComponent(pubStatusMatch[1]);
      const secret = headers['x-report-claim-secret'] || headers['X-Report-Claim-Secret'] || '';
      const found = (state.publicReports || []).find((r) => r.trackingCode === code);
      if (!found || found.claimSecret !== secret) {
        throw new Error('Public report not found or invalid claim secret.');
      }
      return found;
    }

    throw new Error('Action requires a live EchoTrace server backend.');
  }

  function downloadExport(device, format) {
    const { mime, filename, body } = buildExportPayload(device, format);
    const blob = new Blob([body], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return { request, downloadExport };
}
