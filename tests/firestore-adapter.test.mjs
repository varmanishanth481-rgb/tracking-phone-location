import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFirestoreDocumentUrl, parseFirestoreLocationDocument } from '../web/js/firestore-adapter.js';

test('buildFirestoreDocumentUrl encodes project, uid, and optional API key', () => {
  const url = buildFirestoreDocumentUrl({
    projectId: 'my-demo-proj',
    uid: 'user 123',
    apiKey: 'AIzaTestKey'
  });
  assert.equal(
    url,
    'https://firestore.googleapis.com/v1/projects/my-demo-proj/databases/(default)/documents/users/user%20123/last_location/current?key=AIzaTestKey'
  );
});

test('parseFirestoreLocationDocument extracts numeric coordinates, battery, and address', () => {
  const parsed = parseFirestoreLocationDocument({
    updateTime: '2026-12-02T12:00:00Z',
    fields: {
      lat: { doubleValue: 17.4442 },
      lng: { doubleValue: 78.3769 },
      accuracyMeters: { doubleValue: 11.5 },
      batteryPct: { integerValue: '19' },
      isCharging: { booleanValue: false },
      eventType: { stringValue: 'heartbeat' },
      address: { stringValue: 'Mindspace Rd, Hyderabad' },
      ts: { timestampValue: '2026-12-02T11:59:58Z' }
    }
  });

  assert.equal(parsed.lat, 17.4442);
  assert.equal(parsed.lng, 78.3769);
  assert.equal(parsed.batteryPct, 19);
  assert.equal(parsed.isCharging, false);
  assert.equal(parsed.addressLabel, 'Mindspace Rd, Hyderabad');
  assert.equal(parsed.source, 'firestore-sync');
});
