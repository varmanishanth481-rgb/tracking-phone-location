import assert from 'node:assert/strict';
import test from 'node:test';
import { detectTelemetryAnomalies, evaluateGeofences } from '../server/analyzer.mjs';
import { destinationPoint } from '../server/geo.mjs';
import { validateWebhookUrl } from '../server/security.mjs';

test('evaluateGeofences detects inside -> outside safe-zone breach', () => {
  const center = { lat: 17.44418, lng: 78.37692 };
  const outside = destinationPoint(center.lat, center.lng, 90, 500);

  const geofences = [
    {
      id: 'gf_1',
      name: 'Office Campus',
      centerLat: center.lat,
      centerLng: center.lng,
      radiusMeters: 250,
      mode: 'safe_zone',
      active: true,
      lastState: 'inside'
    }
  ];

  const evalOut = evaluateGeofences({ geofences, lat: outside.lat, lng: outside.lng });
  assert.equal(evalOut.stateUpdates.length, 1);
  assert.equal(evalOut.stateUpdates[0].nextState, 'outside');
  assert.equal(evalOut.alerts.length, 1);
  assert.equal(evalOut.alerts[0].kind, 'geofence_exit');
});

test('detectTelemetryAnomalies catches impossible teleport jumps and critical battery SOS', () => {
  const t0 = Date.now();
  const prev = { lat: 17.444, lng: 78.376, ts: new Date(t0).toISOString() };
  const nextTeleport = {
    lat: 28.6139, // New Delhi (~1250 km away in 5 seconds!)
    lng: 77.209,
    ts: new Date(t0 + 5_000).toISOString(),
    batteryPct: 4,
    isCharging: false,
    eventType: 'last_gasp_sos'
  };

  const anomalies = detectTelemetryAnomalies({ previousPoint: prev, nextPoint: nextTeleport });
  const kinds = anomalies.map((a) => a.kind);
  assert.ok(kinds.includes('teleport_anomaly'));
  assert.ok(kinds.includes('low_battery_sos'));
});

test('validateWebhookUrl blocks SSRF private/metadata IPs unless local explicitly allowed', () => {
  assert.equal(validateWebhookUrl('https://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(validateWebhookUrl('https://192.168.1.10/hook').ok, false);
  assert.equal(validateWebhookUrl('http://127.0.0.1:9000/hook', { allowLocal: false }).ok, false);
  assert.equal(validateWebhookUrl('http://127.0.0.1:9000/hook', { allowLocal: true }).ok, true);
  assert.equal(validateWebhookUrl('https://hooks.example.com/echotrace').ok, true);
});
