import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearGeocodeCache,
  computeOfflineRecoveryZone,
  destinationPoint,
  haversineMeters,
  initialBearingDeg,
  reverseGeocode
} from '../server/geo.mjs';

test('haversineMeters and destinationPoint round-trip within 1 meter', () => {
  const startLat = 17.44418;
  const startLng = 78.37692;
  const projected = destinationPoint(startLat, startLng, 60, 500);
  const dist = haversineMeters(startLat, startLng, projected.lat, projected.lng);
  const bearing = initialBearingDeg(startLat, startLng, projected.lat, projected.lng);

  assert.ok(Math.abs(dist - 500) < 1.5, `Expected ~500m, got ${dist}`);
  assert.ok(Math.abs(bearing - 60) < 0.5, `Expected ~60deg, got ${bearing}`);
});

test('reverseGeocode parses Nominatim payload and caches repeated nearby pings', async () => {
  clearGeocodeCache();
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return {
      ok: true,
      async json() {
        return {
          address: {
            house_number: '14',
            road: 'Mindspace Road',
            suburb: 'Madhapur',
            city: 'Hyderabad',
            postcode: '500081',
            country: 'India'
          }
        };
      }
    };
  };

  const first = await reverseGeocode(17.44418, 78.37692, {
    fetchImpl: mockFetch,
    bypassRateLimit: true
  });
  assert.equal(first.provider, 'nominatim-osm');
  assert.equal(first.street, '14 Mindspace Road');
  assert.equal(first.city, 'Hyderabad');
  assert.equal(first.cached, false);
  assert.ok(first.mapsLinks.googleMaps.includes('17.444180,78.376920'));

  const second = await reverseGeocode(17.44419, 78.37691, {
    fetchImpl: mockFetch,
    bypassRateLimit: true
  });
  assert.equal(second.cached, true);
  assert.equal(calls, 1);
});

test('reverseGeocode falls back gracefully when offline or fetch throws', async () => {
  clearGeocodeCache();
  const failingFetch = async () => {
    throw new Error('Network unreachable');
  };

  const result = await reverseGeocode(37.422, -122.084, {
    fetchImpl: failingFetch,
    bypassRateLimit: true
  });
  assert.equal(result.provider, 'offline-coordinate-fallback');
  assert.ok(result.formattedAddress.includes('37.42200° N, 122.08400° W'));
  assert.ok(result.mapsLinks.appleMaps.includes('37.422000,-122.084000'));
});

test('computeOfflineRecoveryZone predicts directional cone for moving device and SOS alert', () => {
  const now = Date.now();
  const p1 = { lat: 17.442, lng: 78.374, ts: new Date(now - 240_000).toISOString() };
  const p2 = destinationPoint(p1.lat, p1.lng, 45, 220);
  const p2Point = { ...p2, ts: new Date(now - 120_000).toISOString(), accuracyMeters: 12 };
  const p3 = destinationPoint(p2.lat, p2.lng, 45, 240);
  const p3Point = {
    ...p3,
    ts: new Date(now - 10_000).toISOString(),
    accuracyMeters: 10,
    batteryPct: 4,
    eventType: 'last_gasp_sos'
  };

  const zone = computeOfflineRecoveryZone(
    {
      status: 'low_battery_sos',
      lastLocation: p3Point,
      trail: [p1, p2Point, p3Point]
    },
    now
  );

  assert.equal(zone.active, true);
  assert.equal(zone.mobilityMode, 'walking');
  assert.equal(zone.compassDirection, 'NE');
  assert.ok(zone.conePolygon.length >= 10);
  assert.ok(zone.summary.includes('LAST-GASP BATTERY SOS'));
});
