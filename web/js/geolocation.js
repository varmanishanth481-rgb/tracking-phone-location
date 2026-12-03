export const HIGH_ACCURACY_GEO_OPTIONS = Object.freeze({
  enableHighAccuracy: true,
  timeout: 20_000,
  maximumAge: 0
});

export const STANDARD_ACCURACY_MAX_AGE_MS = 30_000;

export function buildGeolocationOptions({
  highAccuracy = true,
  timeoutMs = HIGH_ACCURACY_GEO_OPTIONS.timeout,
  maximumAgeMs
} = {}) {
  const useHighAccuracy = Boolean(highAccuracy);
  const defaultMaxAge = useHighAccuracy ? HIGH_ACCURACY_GEO_OPTIONS.maximumAge : STANDARD_ACCURACY_MAX_AGE_MS;
  const resolvedMaxAge = Number.isFinite(Number(maximumAgeMs))
    ? Math.max(0, Number(maximumAgeMs))
    : defaultMaxAge;
  const resolvedTimeout = Number.isFinite(Number(timeoutMs))
    ? Math.max(1000, Number(timeoutMs))
    : HIGH_ACCURACY_GEO_OPTIONS.timeout;

  return {
    enableHighAccuracy: useHighAccuracy,
    timeout: resolvedTimeout,
    maximumAge: resolvedMaxAge
  };
}

export const GEO_ERROR_CODES = Object.freeze({
  PERMISSION_DENIED: 1,
  POSITION_UNAVAILABLE: 2,
  TIMEOUT: 3
});

export function isGeolocationSupported(navigatorObj = typeof navigator !== 'undefined' ? navigator : undefined) {
  return Boolean(
    navigatorObj &&
      navigatorObj.geolocation &&
      typeof navigatorObj.geolocation.getCurrentPosition === 'function' &&
      typeof navigatorObj.geolocation.watchPosition === 'function'
  );
}

export function isSecureGeolocationContext(windowObj = typeof window !== 'undefined' ? window : undefined) {
  if (!windowObj) return true;
  if (typeof windowObj.isSecureContext === 'boolean') {
    return windowObj.isSecureContext;
  }
  const proto = windowObj.location?.protocol;
  const host = String(windowObj.location?.hostname || '').toLowerCase();
  if (proto === 'https:') return true;
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

export async function queryGeolocationPermission(
  navigatorObj = typeof navigator !== 'undefined' ? navigator : undefined
) {
  try {
    if (!navigatorObj?.permissions || typeof navigatorObj.permissions.query !== 'function') {
      return { state: 'unknown', permissionStatus: null };
    }
    const status = await navigatorObj.permissions.query({ name: 'geolocation' });
    const state = status?.state;
    if (state === 'granted' || state === 'denied' || state === 'prompt') {
      return { state, permissionStatus: status };
    }
    return { state: 'unknown', permissionStatus: status || null };
  } catch {
    return { state: 'unknown', permissionStatus: null };
  }
}

export function classifyGeolocationError(geoErr, { isSecureContext = true, highAccuracy = true } = {}) {
  const code = Number(geoErr?.code);
  const rawMessage = String(geoErr?.message || '').trim();

  if (!isSecureContext) {
    return {
      code: GEO_ERROR_CODES.PERMISSION_DENIED,
      kind: 'insecure_context',
      denied: true,
      retryable: false,
      title: 'HTTPS Required for Location Access',
      message:
        'Browser geolocation requires HTTPS (or localhost). Open this page over HTTPS to share GPS coordinates.'
    };
  }

  if (code === GEO_ERROR_CODES.PERMISSION_DENIED) {
    return {
      code: GEO_ERROR_CODES.PERMISSION_DENIED,
      kind: 'permission_denied',
      denied: true,
      retryable: true,
      title: 'Location Permission Denied',
      message:
        'Location access was denied. Allow Location permission for this site in your browser settings, then retry.'
    };
  }

  if (code === GEO_ERROR_CODES.POSITION_UNAVAILABLE) {
    return {
      code: GEO_ERROR_CODES.POSITION_UNAVAILABLE,
      kind: 'position_unavailable',
      denied: false,
      retryable: true,
      title: 'GPS Signal Unavailable',
      message: `Location signal unavailable${rawMessage ? ` (${rawMessage})` : ''}. Ensure device GPS / Location Services are turned on.`
    };
  }

  if (code === GEO_ERROR_CODES.TIMEOUT) {
    return {
      code: GEO_ERROR_CODES.TIMEOUT,
      kind: 'timeout',
      denied: false,
      retryable: true,
      title: highAccuracy ? 'High-Accuracy GPS Timed Out' : 'Location Request Timed Out',
      message: highAccuracy
        ? 'Timed out waiting for a high-accuracy GPS lock. Move near a window or outdoors, or turn off High-Accuracy Location in Settings.'
        : 'Timed out waiting for a location fix. Check device Location Services and try again.'
    };
  }

  return {
    code: Number.isFinite(code) ? code : 0,
    kind: 'unknown',
    denied: false,
    retryable: true,
    title: 'Location Error',
    message: rawMessage || 'Unable to acquire device location.'
  };
}

export function extractValidCoordinates(pos) {
  const coords = pos?.coords;
  const lat = Number(coords?.latitude);
  const lng = Number(coords?.longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    return null;
  }
  const accuracyMeters = Number.isFinite(Number(coords?.accuracy)) && Number(coords.accuracy) >= 0
    ? Number(coords.accuracy)
    : null;
  const speedMps = Number.isFinite(Number(coords?.speed)) && Number(coords.speed) >= 0
    ? Number(coords.speed)
    : null;
  const headingDeg = Number.isFinite(Number(coords?.heading)) && Number(coords.heading) >= 0
    ? Number(coords.heading)
    : null;

  return {
    lat,
    lng,
    accuracyMeters,
    speedMps,
    headingDeg
  };
}

export function haversineDistanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6_371_000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function classifyLocationPrecision(accuracyMeters) {
  if (!Number.isFinite(accuracyMeters) || accuracyMeters < 0) {
    return {
      tier: 'unknown',
      isCoarse: false,
      label: 'Accuracy Unreported',
      hint: 'Browser did not report an accuracy radius for this fix.'
    };
  }
  if (accuracyMeters <= 25) {
    return {
      tier: 'exact',
      isCoarse: false,
      label: 'Exact GPS Lock',
      hint: `High-precision fix (±${Math.round(accuracyMeters)}m).`
    };
  }
  if (accuracyMeters <= 100) {
    return {
      tier: 'moderate',
      isCoarse: false,
      label: 'Assisted / Wi-Fi Fix',
      hint: `Moderate accuracy (±${Math.round(accuracyMeters)}m). Move outdoors for tighter GPS lock.`
    };
  }
  return {
    tier: 'coarse',
    isCoarse: true,
    label: 'Generic Network / IP Estimate',
    hint: `Coarse location (±${Math.round(accuracyMeters)}m) — likely OS Wi-Fi/IP fallback instead of satellite GPS. Test on a phone with Precise Location ON.`
  };
}

export function shouldAcceptFixUpdate({
  lastSentAtMs = 0,
  lastAccuracyMeters = null,
  nextAccuracyMeters = null,
  lastLat = null,
  lastLng = null,
  nextLat = null,
  nextLng = null,
  nowMs = Date.now(),
  minIntervalMs = 300_000,
  minRefinementIntervalMs = 2_000,
  minMoveMeters = 25,
  minMovementIntervalMs = 10_000
} = {}) {
  if (!lastSentAtMs || nowMs - lastSentAtMs >= minIntervalMs) {
    return true;
  }
  if (nowMs - lastSentAtMs < minRefinementIntervalMs) {
    return false;
  }
  if (lastAccuracyMeters === null && Number.isFinite(nextAccuracyMeters) && nextAccuracyMeters <= 50) {
    return true;
  }
  if (
    Number.isFinite(lastAccuracyMeters) &&
    Number.isFinite(nextAccuracyMeters) &&
    lastAccuracyMeters > 25 &&
    nextAccuracyMeters <= lastAccuracyMeters * 0.5
  ) {
    return true;
  }
  if (
    nowMs - lastSentAtMs >= minMovementIntervalMs &&
    Number.isFinite(lastLat) &&
    Number.isFinite(lastLng) &&
    Number.isFinite(nextLat) &&
    Number.isFinite(nextLng)
  ) {
    const movedMeters = haversineDistanceMeters(lastLat, lastLng, nextLat, nextLng);
    const moveThreshold = Math.max(
      minMoveMeters,
      (Number.isFinite(nextAccuracyMeters) ? nextAccuracyMeters : 0) * 1.2
    );
    if (movedMeters >= moveThreshold) {
      return true;
    }
  }
  return false;
}

export async function requestHighAccuracyPosition({
  navigatorObj = typeof navigator !== 'undefined' ? navigator : undefined,
  windowObj = typeof window !== 'undefined' ? window : undefined,
  enableHighAccuracy = true,
  timeoutMs = HIGH_ACCURACY_GEO_OPTIONS.timeout,
  maximumAgeMs
} = {}) {
  const geoOptions = buildGeolocationOptions({
    highAccuracy: enableHighAccuracy,
    timeoutMs,
    maximumAgeMs
  });
  const secure = isSecureGeolocationContext(windowObj);
  if (!secure) {
    return {
      ok: false,
      error: classifyGeolocationError({ code: GEO_ERROR_CODES.PERMISSION_DENIED }, { isSecureContext: false, highAccuracy: geoOptions.enableHighAccuracy }),
      permissionStatus: null
    };
  }

  if (!isGeolocationSupported(navigatorObj)) {
    return {
      ok: false,
      error: {
        code: 0,
        kind: 'unsupported',
        denied: false,
        retryable: false,
        title: 'Geolocation Unsupported',
        message: 'Geolocation API is not available in this browser.'
      },
      permissionStatus: null
    };
  }

  const { state, permissionStatus } = await queryGeolocationPermission(navigatorObj);
  if (state === 'denied') {
    return {
      ok: false,
      error: classifyGeolocationError({ code: GEO_ERROR_CODES.PERMISSION_DENIED }, { isSecureContext: true, highAccuracy: geoOptions.enableHighAccuracy }),
      permissionStatus
    };
  }

  return new Promise((resolve) => {
    try {
      navigatorObj.geolocation.getCurrentPosition(
        (pos) => {
          const coords = extractValidCoordinates(pos);
          if (!coords) {
            resolve({
              ok: false,
              error: {
                code: 0,
                kind: 'invalid_coordinates',
                denied: false,
                retryable: true,
                title: 'Invalid GPS Coordinates',
                message: 'Browser returned out-of-range or empty GPS coordinates.'
              },
              permissionStatus
            });
            return;
          }
          resolve({ ok: true, position: pos, coords, permissionStatus });
        },
        (geoErr) => {
          resolve({
            ok: false,
            error: classifyGeolocationError(geoErr, { isSecureContext: true, highAccuracy: geoOptions.enableHighAccuracy }),
            permissionStatus
          });
        },
        geoOptions
      );
    } catch (err) {
      resolve({
        ok: false,
        error: classifyGeolocationError(err, { isSecureContext: true, highAccuracy: geoOptions.enableHighAccuracy }),
        permissionStatus
      });
    }
  });
}

export async function observeGeolocationPermissionChange(
  onPermissionChange,
  navigatorObj = typeof navigator !== 'undefined' ? navigator : undefined
) {
  const { state, permissionStatus } = await queryGeolocationPermission(navigatorObj);
  if (!permissionStatus || typeof permissionStatus.addEventListener !== 'function') {
    return { state, stop: () => {} };
  }
  const listener = () => {
    onPermissionChange?.(permissionStatus.state);
  };
  permissionStatus.addEventListener('change', listener);
  return {
    state,
    stop: () => {
      permissionStatus.removeEventListener?.('change', listener);
    }
  };
}

export async function startHighAccuracyWatch({
  navigatorObj = typeof navigator !== 'undefined' ? navigator : undefined,
  windowObj = typeof window !== 'undefined' ? window : undefined,
  onPosition,
  onError,
  onPermissionChange,
  enableHighAccuracy = true,
  timeoutMs = HIGH_ACCURACY_GEO_OPTIONS.timeout,
  maximumAgeMs
} = {}) {
  const geoOptions = buildGeolocationOptions({
    highAccuracy: enableHighAccuracy,
    timeoutMs,
    maximumAgeMs
  });
  let watchId = null;
  let stopped = false;
  let permissionStatus = null;
  let permissionListener = null;

  const stop = () => {
    stopped = true;
    if (watchId !== null && navigatorObj?.geolocation && typeof navigatorObj.geolocation.clearWatch === 'function') {
      navigatorObj.geolocation.clearWatch(watchId);
      watchId = null;
    }
    if (permissionStatus && permissionListener && typeof permissionStatus.removeEventListener === 'function') {
      permissionStatus.removeEventListener('change', permissionListener);
      permissionListener = null;
    }
  };

  const secure = isSecureGeolocationContext(windowObj);
  if (!secure) {
    onError?.(classifyGeolocationError({ code: GEO_ERROR_CODES.PERMISSION_DENIED }, { isSecureContext: false, highAccuracy: geoOptions.enableHighAccuracy }));
    return { active: false, permissionStatus: null, stop };
  }

  if (!isGeolocationSupported(navigatorObj)) {
    onError?.({
      code: 0,
      kind: 'unsupported',
      denied: false,
      retryable: false,
      title: 'Geolocation Unsupported',
      message: 'Geolocation is unsupported in this browser.'
    });
    return { active: false, permissionStatus: null, stop };
  }

  const permResult = await queryGeolocationPermission(navigatorObj);
  permissionStatus = permResult.permissionStatus;

  if (permissionStatus && typeof permissionStatus.addEventListener === 'function') {
    permissionListener = () => {
      if (stopped) return;
      const nextState = permissionStatus.state;
      if (nextState === 'denied' && watchId !== null) {
        navigatorObj.geolocation.clearWatch?.(watchId);
        watchId = null;
      }
      onPermissionChange?.(nextState);
    };
    permissionStatus.addEventListener('change', permissionListener);
  }

  if (stopped) {
    stop();
    return { active: false, permissionStatus, stop };
  }

  if (permResult.state === 'denied') {
    onError?.(classifyGeolocationError({ code: GEO_ERROR_CODES.PERMISSION_DENIED }, { isSecureContext: true, highAccuracy: geoOptions.enableHighAccuracy }));
    return { active: false, permissionStatus, stop };
  }

  let failedWithDenial = false;
  try {
    const rawId = navigatorObj.geolocation.watchPosition(
      (pos) => {
        if (stopped || failedWithDenial) return;
        const coords = extractValidCoordinates(pos);
        if (!coords) return;
        onPosition?.(pos, coords);
      },
      (geoErr) => {
        if (stopped) return;
        const classified = classifyGeolocationError(geoErr, { isSecureContext: true, highAccuracy: geoOptions.enableHighAccuracy });
        if (classified.denied) {
          failedWithDenial = true;
          if (watchId !== null) {
            navigatorObj.geolocation.clearWatch?.(watchId);
            watchId = null;
          }
        }
        onError?.(classified);
      },
      geoOptions
    );
    if (failedWithDenial || stopped) {
      if (rawId !== undefined && rawId !== null) {
        navigatorObj.geolocation.clearWatch?.(rawId);
      }
      watchId = null;
    } else {
      watchId = rawId ?? null;
    }
  } catch (err) {
    onError?.(classifyGeolocationError(err, { isSecureContext: true, highAccuracy: geoOptions.enableHighAccuracy }));
    return { active: false, permissionStatus, stop };
  }

  return {
    get active() {
      return !stopped && watchId !== null;
    },
    permissionStatus,
    stop
  };
}
