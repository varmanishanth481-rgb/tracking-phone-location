import assert from 'node:assert/strict';
import test from 'node:test';
import { destinationPoint } from '../server/geo.mjs';
import {
  buildSpatialIntelligence,
  detectDwellHotspots,
  smoothTrailAlphaBeta
} from '../server/intelligence.mjs';

test('smoothTrailAlphaBeta estimates walking speed & bearing while ignoring GPS teleport spikes', () => {
  const t0 = Date.now();
  const p0 = { lat: 17.442, lng: 78.374, ts: new Date(t0).toISOString() };
  const p1 = { ...destinationPoint(p0.lat, p0.lng, 90, 150), ts: new Date(t0 + 60_000).toISOString() };
  const outlier = { lat: 40.7128, lng: -74.006, ts: new Date(t0 + 65_000).toISOString() }; // Teleport spike!
  const p2 = { ...destinationPoint(p1.lat, p1.lng, 90, 150), ts: new Date(t0 + 120_000).toISOString() };

  const res = smoothTrailAlphaBeta([p0, p1, outlier, p2]);
  assert.ok(res.smoothedSpeedMps > 0.5 && res.smoothedSpeedMps < 10);
  assert.equal(res.compassDirection, 'E');
  assert.equal(res.sampleCount, 3); // Teleport outlier skipped
});

test('detectDwellHotspots clusters extended stops and ignores brief pass-through points', () => {
  const t0 = Date.now();
  const trail = [
    { lat: 17.442, lng: 78.374, ts: new Date(t0).toISOString(), address: { shortLabel: 'Cafe Corner' } },
    { lat: 17.4421, lng: 78.3741, ts: new Date(t0 + 5 * 60_000).toISOString() },
    { lat: 17.44205, lng: 78.37405, ts: new Date(t0 + 12 * 60_000).toISOString() },
    { lat: 17.448, lng: 78.382, ts: new Date(t0 + 18 * 60_000).toISOString(), address: { shortLabel: 'Metro Exit' } }
  ];

  const hotspots = detectDwellHotspots(trail);
  assert.equal(hotspots.length, 1);
  assert.equal(hotspots[0].pointCount, 3);
  assert.equal(hotspots[0].dwellMinutes, 12);
  assert.equal(hotspots[0].label, 'Cafe Corner');
});

test('buildSpatialIntelligence produces 3 nested probability cones (50%, 80%, 95%)', () => {
  const t0 = Date.now();
  const p0 = { lat: 17.442, lng: 78.374, ts: new Date(t0 - 120_000).toISOString(), accuracyMeters: 12 };
  const p1 = { ...destinationPoint(p0.lat, p0.lng, 45, 220), ts: new Date(t0 - 60_000).toISOString(), accuracyMeters: 12, speedMps: 3.5, headingDeg: 45 };
  const p2 = { ...destinationPoint(p1.lat, p1.lng, 45, 220), ts: new Date(t0).toISOString(), accuracyMeters: 12, speedMps: 3.5, headingDeg: 45 };

  const intel = buildSpatialIntelligence({ lastLocation: p2, trail: [p0, p1, p2] }, t0);
  assert.equal(intel.probabilityTiers.length, 3);
  assert.ok(intel.probabilityTiers[0].radiusMeters < intel.probabilityTiers[1].radiusMeters);
  assert.ok(intel.probabilityTiers[1].radiusMeters < intel.probabilityTiers[2].radiusMeters);
  assert.ok(intel.probabilityTiers[0].polygon.length >= 9);
});
