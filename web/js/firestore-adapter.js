/**
 * Optional Firebase Cloud Firestore REST API adapter.
 * Reads `users/{uid}/last_location/current` written by Android LocationTrackerService.kt
 * without requiring Firebase JS SDK bundling.
 */

function readFirestoreField(field) {
  if (!field || typeof field !== 'object') return null;
  if ('doubleValue' in field) return Number(field.doubleValue);
  if ('integerValue' in field) return Number(field.integerValue);
  if ('stringValue' in field) return String(field.stringValue);
  if ('booleanValue' in field) return Boolean(field.booleanValue);
  if ('timestampValue' in field) return String(field.timestampValue);
  return null;
}

export function buildFirestoreDocumentUrl({ projectId, uid, apiKey = '', collectionPath = 'last_location', docId = 'current' }) {
  const cleanProject = encodeURIComponent(String(projectId || '').trim());
  const cleanUid = encodeURIComponent(String(uid || '').trim());
  const cleanCol = encodeURIComponent(String(collectionPath || 'last_location').trim());
  const cleanDoc = encodeURIComponent(String(docId || 'current').trim());
  const base = `https://firestore.googleapis.com/v1/projects/${cleanProject}/databases/(default)/documents/users/${cleanUid}/${cleanCol}/${cleanDoc}`;
  if (apiKey && String(apiKey).trim()) {
    return `${base}?key=${encodeURIComponent(String(apiKey).trim())}`;
  }
  return base;
}

export function parseFirestoreLocationDocument(docJson) {
  const fields = docJson?.fields || {};
  const lat = readFirestoreField(fields.lat);
  const lng = readFirestoreField(fields.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new Error('Firestore document does not contain valid numeric `lat` and `lng` fields.');
  }

  return {
    lat,
    lng,
    ts: readFirestoreField(fields.ts) || docJson.updateTime || new Date().toISOString(),
    accuracyMeters: readFirestoreField(fields.accuracyMeters),
    batteryPct: readFirestoreField(fields.batteryPct),
    isCharging: readFirestoreField(fields.isCharging),
    speedMps: readFirestoreField(fields.speedMps),
    headingDeg: readFirestoreField(fields.headingDeg),
    eventType: readFirestoreField(fields.eventType) || 'firestore_sync',
    addressLabel: readFirestoreField(fields.address),
    source: 'firestore-sync'
  };
}

export async function fetchLastLocationFromFirestore({ projectId, uid, apiKey = '', idToken = '' }) {
  if (!projectId || !uid) {
    throw new Error('Firebase Project ID and User UID are required.');
  }
  const url = buildFirestoreDocumentUrl({ projectId, uid, apiKey });
  const headers = { Accept: 'application/json' };
  if (idToken && String(idToken).trim()) {
    headers.Authorization = `Bearer ${String(idToken).trim()}`;
  }

  const res = await fetch(url, { headers });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = json?.error?.message || `Firestore REST returned HTTP ${res.status}`;
    throw new Error(message);
  }
  return parseFirestoreLocationDocument(json);
}
