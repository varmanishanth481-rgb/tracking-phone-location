import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripJsComments } from '../scripts/build.mjs';
import {
  GEO_ERROR_CODES,
  HIGH_ACCURACY_GEO_OPTIONS,
  STANDARD_ACCURACY_MAX_AGE_MS,
  buildGeolocationOptions,
  classifyGeolocationError,
  classifyLocationPrecision,
  extractValidCoordinates,
  requestHighAccuracyPosition,
  shouldAcceptFixUpdate,
  startHighAccuracyWatch
} from '../web/js/geolocation.js';
import { createMemoryStorage } from '../web/js/safe-storage.js';
import { createStaticBackend } from '../web/js/static-preview.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_JS_DIR = path.resolve(__dirname, '..', 'web', 'js');

function makeMockPermissionStatus(initialState = 'prompt') {
  const listeners = new Set();
  return {
    state: initialState,
    addEventListener(type, fn) {
      if (type === 'change') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'change') listeners.delete(fn);
    },
    emit(nextState) {
      this.state = nextState;
      for (const fn of listeners) fn();
    },
    get listenerCount() {
      return listeners.size;
    }
  };
}

test('requestHighAccuracyPosition enforces enableHighAccuracy: true and maximumAge: 0', async () => {
  let capturedOptions = null;
  const mockNavigator = {
    permissions: {
      query: async () => makeMockPermissionStatus('granted')
    },
    geolocation: {
      getCurrentPosition(onSuccess, _onError, options) {
        capturedOptions = options;
        onSuccess({
          coords: {
            latitude: 17.44418,
            longitude: 78.37692,
            accuracy: 6.4,
            speed: 1.2,
            heading: 90
          }
        });
      },
      watchPosition() {
        return 1;
      }
    }
  };

  const res = await requestHighAccuracyPosition({
    navigatorObj: mockNavigator,
    windowObj: { isSecureContext: true }
  });

  assert.equal(res.ok, true);
  assert.deepEqual(capturedOptions, {
    enableHighAccuracy: true,
    timeout: HIGH_ACCURACY_GEO_OPTIONS.timeout,
    maximumAge: 0
  });
  assert.equal(res.coords.lat, 17.44418);
  assert.equal(res.coords.lng, 78.37692);
  assert.equal(res.coords.accuracyMeters, 6.4);
});

test('requestHighAccuracyPosition fails fast without invoking GPS when permission state is denied', async () => {
  let getCurrentCalled = false;
  const mockNavigator = {
    permissions: {
      query: async () => makeMockPermissionStatus('denied')
    },
    geolocation: {
      getCurrentPosition() {
        getCurrentCalled = true;
      },
      watchPosition() {
        return 1;
      }
    }
  };

  const res = await requestHighAccuracyPosition({
    navigatorObj: mockNavigator,
    windowObj: { isSecureContext: true }
  });

  assert.equal(getCurrentCalled, false);
  assert.equal(res.ok, false);
  assert.equal(res.error.denied, true);
  assert.equal(res.error.kind, 'permission_denied');
  assert.equal(res.error.retryable, true);
});

test('requestHighAccuracyPosition classifies PERMISSION_DENIED, TIMEOUT, POSITION_UNAVAILABLE, and insecure context', async () => {
  const insecureRes = await requestHighAccuracyPosition({
    navigatorObj: {
      geolocation: { getCurrentPosition() {}, watchPosition() {} }
    },
    windowObj: { isSecureContext: false }
  });
  assert.equal(insecureRes.ok, false);
  assert.equal(insecureRes.error.kind, 'insecure_context');
  assert.equal(insecureRes.error.denied, true);
  assert.equal(insecureRes.error.retryable, false);

  for (const [code, expectedKind, expectedDenied] of [
    [GEO_ERROR_CODES.PERMISSION_DENIED, 'permission_denied', true],
    [GEO_ERROR_CODES.POSITION_UNAVAILABLE, 'position_unavailable', false],
    [GEO_ERROR_CODES.TIMEOUT, 'timeout', false]
  ]) {
    const res = await requestHighAccuracyPosition({
      navigatorObj: {
        geolocation: {
          getCurrentPosition(_ok, errCb) {
            errCb({ code, message: `Err ${code}` });
          },
          watchPosition() {}
        }
      },
      windowObj: { isSecureContext: true }
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, expectedKind);
    assert.equal(res.error.denied, expectedDenied);
  }
});

test('startHighAccuracyWatch enforces high accuracy, clears watch on PERMISSION_DENIED, and reacts to permission changes', async () => {
  const permStatus = makeMockPermissionStatus('prompt');
  let clearedWatchIds = [];
  let capturedOptions = null;
  let capturedErrCb = null;
  const errors = [];
  const permChanges = [];

  const mockNavigator = {
    permissions: {
      query: async () => permStatus
    },
    geolocation: {
      getCurrentPosition() {},
      watchPosition(_ok, errCb, options) {
        capturedErrCb = errCb;
        capturedOptions = options;
        return 42;
      },
      clearWatch(id) {
        clearedWatchIds.push(id);
      }
    }
  };

  const handle = await startHighAccuracyWatch({
    navigatorObj: mockNavigator,
    windowObj: { isSecureContext: true },
    onError: (err) => errors.push(err),
    onPermissionChange: (next) => permChanges.push(next)
  });

  assert.equal(handle.active, true);
  assert.equal(capturedOptions.enableHighAccuracy, true);
  assert.equal(capturedOptions.maximumAge, 0);

  // Non-fatal timeout keeps watch active
  capturedErrCb({ code: GEO_ERROR_CODES.TIMEOUT, message: 'Timeout' });
  assert.equal(handle.active, true);
  assert.deepEqual(clearedWatchIds, []);
  assert.equal(errors[0].kind, 'timeout');

  // Permission denial immediately clears the watch
  capturedErrCb({ code: GEO_ERROR_CODES.PERMISSION_DENIED, message: 'User denied Geolocation' });
  assert.equal(handle.active, false);
  assert.deepEqual(clearedWatchIds, [42]);
  assert.equal(errors[1].kind, 'permission_denied');

  // Re-granting permission notifies listener, and stop() unregisters it cleanly
  permStatus.emit('granted');
  assert.deepEqual(permChanges, ['granted']);
  handle.stop();
  assert.equal(permStatus.listenerCount, 0);
});

test('startHighAccuracyWatch clears watch even if PERMISSION_DENIED fires synchronously inside watchPosition', async () => {
  const clearedWatchIds = [];
  const errors = [];
  const handle = await startHighAccuracyWatch({
    navigatorObj: {
      geolocation: {
        getCurrentPosition() {},
        watchPosition(_ok, errCb) {
          errCb({ code: GEO_ERROR_CODES.PERMISSION_DENIED, message: 'Blocked' });
          return 99;
        },
        clearWatch(id) {
          clearedWatchIds.push(id);
        }
      }
    },
    windowObj: { isSecureContext: true },
    onError: (err) => errors.push(err)
  });

  assert.equal(handle.active, false);
  assert.deepEqual(clearedWatchIds, [99]);
  assert.equal(errors[0].denied, true);
});

test('shouldAcceptFixUpdate accepts high-accuracy refinements after coarse fixes while throttling normal noise', () => {
  const t0 = 1_700_000_000_000;
  // First fix is always accepted
  assert.equal(shouldAcceptFixUpdate({ lastSentAtMs: 0, nowMs: t0 }), true);

  // Coarse 800m fix followed 5s later by 10m GPS lock -> accepted immediately as refinement
  assert.equal(
    shouldAcceptFixUpdate({
      lastSentAtMs: t0,
      lastAccuracyMeters: 800,
      nextAccuracyMeters: 10,
      nowMs: t0 + 5_000,
      minIntervalMs: 300_000
    }),
    true
  );

  // 12m fix followed 5s later by 9m fix -> throttled until minIntervalMs
  assert.equal(
    shouldAcceptFixUpdate({
      lastSentAtMs: t0,
      lastAccuracyMeters: 12,
      nextAccuracyMeters: 9,
      nowMs: t0 + 5_000,
      minIntervalMs: 300_000
    }),
    false
  );

  // After minIntervalMs elapses -> accepted
  assert.equal(
    shouldAcceptFixUpdate({
      lastSentAtMs: t0,
      lastAccuracyMeters: 12,
      nextAccuracyMeters: 15,
      nowMs: t0 + 300_000,
      minIntervalMs: 300_000
    }),
    true
  );
});

test('extractValidCoordinates rejects NaN or out-of-range WGS84 values', () => {
  assert.equal(extractValidCoordinates({ coords: { latitude: 95, longitude: 10 } }), null);
  assert.equal(extractValidCoordinates({ coords: { latitude: 17.4, longitude: Number.NaN } }), null);
  const valid = extractValidCoordinates({
    coords: { latitude: 17.444, longitude: 78.377, accuracy: 5, speed: -1, heading: Number.NaN }
  });
  assert.deepEqual(valid, {
    lat: 17.444,
    lng: 78.377,
    accuracyMeters: 5,
    speedMps: null,
    headingDeg: null
  });
  assert.equal(classifyGeolocationError({ code: 1 }, { isSecureContext: true }).denied, true);
});

test('web/js/beacon.js and web/js/found.js never disable enableHighAccuracy', async () => {
  for (const file of ['beacon.js', 'found.js', 'geolocation.js']) {
    const raw = await fs.readFile(path.join(WEB_JS_DIR, file), 'utf8');
    const codeOnly = stripJsComments(raw);
    assert.equal(
      /enableHighAccuracy\s*:\s*false/.test(codeOnly),
      false,
      `${file} must never pass enableHighAccuracy: false`
    );
  }
});

test('static-preview finder report keeps lat/lng as null when GPS permission is denied', async () => {
  const backend = createStaticBackend({ storage: createMemoryStorage() });
  const { devices } = await backend.request('/api/owner/devices');
  const dev = devices[0];

  await backend.request(`/api/finder/${dev.finderCode}/report`, {
    method: 'POST',
    body: JSON.stringify({
      finderNote: 'Left at front security desk (GPS denied)',
      contactHint: 'Ext 101',
      lat: null,
      lng: null
    })
  });

  const updatedList = await backend.request('/api/owner/devices');
  const report = updatedList.devices[0].finderReports[0];
  assert.equal(report.lat, null);
  assert.equal(report.lng, null);
  assert.equal(report.address, null);
});

test('requestHighAccuracyPosition and startHighAccuracyWatch honor standard accuracy mode when toggled off', async () => {
  const captured = [];
  const mockNavigator = {
    permissions: {
      query: async () => makeMockPermissionStatus('granted')
    },
    geolocation: {
      getCurrentPosition(onSuccess, _onError, options) {
        captured.push(options);
        onSuccess({ coords: { latitude: 17.44, longitude: 78.37, accuracy: 85 } });
      },
      watchPosition(_onSuccess, _onError, options) {
        captured.push(options);
        return 7;
      },
      clearWatch() {}
    }
  };

  assert.deepEqual(buildGeolocationOptions({ highAccuracy: false }), {
    enableHighAccuracy: false,
    timeout: HIGH_ACCURACY_GEO_OPTIONS.timeout,
    maximumAge: STANDARD_ACCURACY_MAX_AGE_MS
  });

  const posRes = await requestHighAccuracyPosition({
    navigatorObj: mockNavigator,
    windowObj: { isSecureContext: true },
    enableHighAccuracy: false
  });
  assert.equal(posRes.ok, true);
  assert.equal(captured[0].enableHighAccuracy, false);
  assert.equal(captured[0].maximumAge, STANDARD_ACCURACY_MAX_AGE_MS);

  const watchHandle = await startHighAccuracyWatch({
    navigatorObj: mockNavigator,
    windowObj: { isSecureContext: true },
    enableHighAccuracy: false
  });
  assert.equal(watchHandle.active, true);
  assert.equal(captured[1].enableHighAccuracy, false);
  watchHandle.stop();

  const stdTimeout = classifyGeolocationError({ code: GEO_ERROR_CODES.TIMEOUT }, { isSecureContext: true, highAccuracy: false });
  assert.equal(stdTimeout.kind, 'timeout');
  assert.equal(stdTimeout.title, 'Location Request Timed Out');
});

test('shouldAcceptFixUpdate accepts accuracy refinements across 25m-1000m tiers and real movement while classifying precision', () => {
  const t0 = 1_700_000_000_000;

  // 45m Wi-Fi initial fix followed by 8m exact GPS lock -> accepted
  assert.equal(
    shouldAcceptFixUpdate({
      lastSentAtMs: t0,
      lastAccuracyMeters: 45,
      nextAccuracyMeters: 8,
      nowMs: t0 + 3_000,
      minIntervalMs: 300_000
    }),
    true
  );

  // 1200m IP/cell estimate followed by 60m Wi-Fi improvement -> accepted
  assert.equal(
    shouldAcceptFixUpdate({
      lastSentAtMs: t0,
      lastAccuracyMeters: 1200,
      nextAccuracyMeters: 60,
      nowMs: t0 + 3_000,
      minIntervalMs: 300_000
    }),
    true
  );

  // Movement >= 25m after minMovementIntervalMs -> accepted in real time
  assert.equal(
    shouldAcceptFixUpdate({
      lastSentAtMs: t0,
      lastAccuracyMeters: 10,
      nextAccuracyMeters: 10,
      lastLat: 17.444,
      lastLng: 78.376,
      nextLat: 17.4445, // ~55m north
      nextLng: 78.376,
      nowMs: t0 + 12_000,
      minIntervalMs: 300_000
    }),
    true
  );

  // Tiny jitter (~2m) within accuracy radius -> throttled
  assert.equal(
    shouldAcceptFixUpdate({
      lastSentAtMs: t0,
      lastAccuracyMeters: 10,
      nextAccuracyMeters: 10,
      lastLat: 17.444,
      lastLng: 78.376,
      nextLat: 17.44401,
      nextLng: 78.37601,
      nowMs: t0 + 12_000,
      minIntervalMs: 300_000
    }),
    false
  );

  assert.equal(classifyLocationPrecision(8).isCoarse, false);
  assert.equal(classifyLocationPrecision(8).tier, 'exact');
  assert.equal(classifyLocationPrecision(65).tier, 'moderate');
  assert.equal(classifyLocationPrecision(2400).isCoarse, true);
  assert.equal(classifyLocationPrecision(2400).tier, 'coarse');
});

test('static-preview replaces demo seed trail and recoveryZone when real beacon GPS ping arrives', async () => {
  const backend = createStaticBackend({ storage: createMemoryStorage() });
  const { devices } = await backend.request('/api/owner/devices');
  const demo = devices[0];
  assert.ok(demo.intelligence.hotspots.length > 0);

  await backend.request(`/api/beacon/${demo.id}/ping`, {
    method: 'POST',
    headers: { 'x-beacon-token': demo.beaconToken },
    body: JSON.stringify({
      lat: 37.4221,
      lng: -122.0841,
      accuracyMeters: 7,
      source: 'web-beacon'
    })
  });

  const after = (await backend.request('/api/owner/devices')).devices[0];
  assert.equal(after.lastLocation.lat, 37.4221);
  assert.equal(after.trail.length, 1);
  assert.equal(after.intelligence.hotspots.length, 0);
  assert.equal(after.recoveryZone.center.lat, 37.4221);
  assert.ok(after.lastLocation.address.shortLabel.includes('Exact GPS Pin'));

  const rev = await backend.request('/api/geocode/reverse', {
    method: 'POST',
    body: JSON.stringify({ lat: 37.4221, lng: -122.0841, label: 'Amphitheatre Pkwy, Mountain View' })
  });
  assert.equal(rev.address.shortLabel, 'Amphitheatre Pkwy, Mountain View');
});
