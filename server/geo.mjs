const EARTH_RADIUS_METERS = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

const memoryGeocodeCache = new Map();
const MAX_CACHE_ENTRIES = 500;
let lastNominatimCallMs = 0;

/**
 * Computes great-circle distance in meters between two WGS84 coordinates.
 */
export function haversineMeters(lat1, lng1, lat2, lng2) {
  const phi1 = lat1 * DEG_TO_RAD;
  const phi2 = lat2 * DEG_TO_RAD;
  const dPhi = (lat2 - lat1) * DEG_TO_RAD;
  const dLambda = (lng2 - lng1) * DEG_TO_RAD;

  const a =
    Math.sin(dPhi / 2) ** 2 +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

/**
 * Computes initial forward azimuth in degrees [0, 360) from point 1 to point 2.
 */
export function initialBearingDeg(lat1, lng1, lat2, lng2) {
  const phi1 = lat1 * DEG_TO_RAD;
  const phi2 = lat2 * DEG_TO_RAD;
  const dLambda = (lng2 - lng1) * DEG_TO_RAD;

  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);

  const theta = Math.atan2(y, x) * RAD_TO_DEG;
  return ((theta % 360) + 360) % 360;
}

/**
 * Projects a coordinate forward by bearingDeg and distanceMeters.
 */
export function destinationPoint(lat, lng, bearingDeg, distanceMeters) {
  const delta = distanceMeters / EARTH_RADIUS_METERS;
  const theta = bearingDeg * DEG_TO_RAD;
  const phi1 = lat * DEG_TO_RAD;
  const lambda1 = lng * DEG_TO_RAD;

  const sinPhi2 =
    Math.sin(phi1) * Math.cos(delta) +
    Math.cos(phi1) * Math.sin(delta) * Math.cos(theta);
  const phi2 = Math.asin(Math.max(-1, Math.min(1, sinPhi2)));

  const y = Math.sin(theta) * Math.sin(delta) * Math.cos(phi1);
  const x = Math.cos(delta) - Math.sin(phi1) * Math.sin(phi2);
  const lambda2 = lambda1 + Math.atan2(y, x);

  const normLng = ((((lambda2 * RAD_TO_DEG) + 540) % 360) - 180);
  return {
    lat: Number((phi2 * RAD_TO_DEG).toFixed(6)),
    lng: Number(normLng.toFixed(6))
  };
}

/**
 * Converts a bearing in degrees to an 8-point compass direction.
 */
export function compassLabel(bearingDeg) {
  if (!Number.isFinite(bearingDeg)) return 'Unknown';
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const idx = Math.round((((bearingDeg % 360) + 360) % 360) / 45) % 8;
  return dirs[idx];
}

/**
 * Formats decimal coordinates into human-readable hemisphere notation.
 */
export function formatHemisphereCoords(lat, lng) {
  const latDir = lat >= 0 ? 'N' : 'S';
  const lngDir = lng >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(5)}° ${latDir}, ${Math.abs(lng).toFixed(5)}° ${lngDir}`;
}

/**
 * Generates direct external map navigation URLs for recovery responders.
 */
export function buildMapLinks(lat, lng) {
  const latStr = Number(lat).toFixed(6);
  const lngStr = Number(lng).toFixed(6);
  return {
    googleMaps: `https://www.google.com/maps/search/?api=1&query=${latStr},${lngStr}`,
    appleMaps: `https://maps.apple.com/?ll=${latStr},${lngStr}&q=Lost+Device`,
    openStreetMap: `https://www.openstreetmap.org/?mlat=${latStr}&mlon=${lngStr}#map=17/${latStr}/${lngStr}`
  };
}

function setMemoryCacheEntry(key, value) {
  if (memoryGeocodeCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = memoryGeocodeCache.keys().next().value;
    memoryGeocodeCache.delete(oldestKey);
  }
  memoryGeocodeCache.set(key, value);
}

function buildFallbackAddress(lat, lng, reason = 'Offline coordinate fallback') {
  const coordsText = formatHemisphereCoords(lat, lng);
  return {
    formattedAddress: `Near ${coordsText} (${reason})`,
    shortLabel: coordsText,
    street: null,
    neighborhood: null,
    city: null,
    state: null,
    postcode: null,
    country: null,
    provider: 'offline-coordinate-fallback',
    cached: false,
    mapsLinks: buildMapLinks(lat, lng)
  };
}

function parseNominatimPayload(data, lat, lng) {
  const addr = data?.address || {};
  const streetParts = [addr.house_number, addr.road || addr.pedestrian || addr.footway].filter(Boolean);
  const street = streetParts.length ? streetParts.join(' ') : addr.amenity || addr.building || null;
  const neighborhood = addr.suburb || addr.neighbourhood || addr.quarter || addr.residential || null;
  const city = addr.city || addr.town || addr.village || addr.county || null;
  const state = addr.state || null;
  const postcode = addr.postcode || null;
  const country = addr.country || null;

  const compactParts = [street, neighborhood, city, postcode, country].filter(Boolean);
  const formattedAddress =
    compactParts.length > 0
      ? compactParts.join(', ')
      : (data?.display_name || formatHemisphereCoords(lat, lng));
  const shortLabel =
    [street, neighborhood || city].filter(Boolean).join(', ') ||
    data?.name ||
    formatHemisphereCoords(lat, lng);

  return {
    formattedAddress,
    shortLabel,
    street,
    neighborhood,
    city,
    state,
    postcode,
    country,
    provider: 'nominatim-osm',
    cached: false,
    mapsLinks: buildMapLinks(lat, lng)
  };
}

/**
 * Clears the internal L1 reverse-geocode cache (useful in automated tests).
 */
export function clearGeocodeCache() {
  memoryGeocodeCache.clear();
  lastNominatimCallMs = 0;
}

/**
 * Reverse-geocodes WGS84 coordinates into a structured readable street address.
 * Uses L1 in-memory cache + optional L2 SQLite persistent cache + OpenStreetMap Nominatim
 * with graceful offline coordinate fallback.
 */
export async function reverseGeocode(lat, lng, options = {}) {
  const numLat = Number(lat);
  const numLng = Number(lng);
  if (!Number.isFinite(numLat) || !Number.isFinite(numLng)) {
    throw new Error('Invalid coordinates for reverse geocoding.');
  }

  const cacheKey = `${numLat.toFixed(4)},${numLng.toFixed(4)}`;
  if (!options.skipCache) {
    if (memoryGeocodeCache.has(cacheKey)) {
      options.metrics?.recordCacheHit?.();
      return {
        ...memoryGeocodeCache.get(cacheKey),
        cached: true,
        mapsLinks: buildMapLinks(numLat, numLng)
      };
    }

    const dbCached = options.cacheStore?.getGeocodeCache?.(cacheKey);
    if (dbCached) {
      setMemoryCacheEntry(cacheKey, dbCached);
      options.metrics?.recordCacheHit?.();
      return {
        ...dbCached,
        cached: true,
        mapsLinks: buildMapLinks(numLat, numLng)
      };
    }
  }

  options.metrics?.recordCacheMiss?.();

  if (options.offlineOnly) {
    return buildFallbackAddress(numLat, numLng, 'Offline reverse-geocode mode');
  }

  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return buildFallbackAddress(numLat, numLng, 'No HTTP fetch runtime');
  }

  // Respect Nominatim's 1 request/sec policy for automated requests.
  const now = Date.now();
  if (!options.bypassRateLimit && now - lastNominatimCallMs < 1050) {
    return buildFallbackAddress(numLat, numLng, 'Rate-limit protected fallback');
  }
  lastNominatimCallMs = now;

  try {
    const url = new URL('https://nominatim.openstreetmap.org/reverse');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('lat', String(numLat));
    url.searchParams.set('lon', String(numLng));
    url.searchParams.set('zoom', '18');
    url.searchParams.set('addressdetails', '1');

    const response = await fetchFn(url.toString(), {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'EchoTrace-Recovery-Vault/2.0 (personal-device-recovery)'
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? 2500)
    });

    if (!response.ok) {
      return buildFallbackAddress(numLat, numLng, `Lookup HTTP ${response.status}`);
    }

    const payload = await response.json();
    if (payload?.error) {
      return buildFallbackAddress(numLat, numLng, payload.error);
    }

    const parsed = parseNominatimPayload(payload, numLat, numLng);
    setMemoryCacheEntry(cacheKey, parsed);
    options.cacheStore?.setGeocodeCache?.(cacheKey, parsed);
    return parsed;
  } catch {
    return buildFallbackAddress(numLat, numLng, 'Live street lookup unreachable');
  }
}

/**
 * Estimates recent speed and bearing from trail points and latest telemetry.
 */
function inferMotionVector(trail, lastLocation) {
  let estimatedSpeedMps = Number.isFinite(lastLocation.speedMps) ? lastLocation.speedMps : null;
  let bearingDeg = Number.isFinite(lastLocation.headingDeg) ? lastLocation.headingDeg : null;

  if (Array.isArray(trail) && trail.length >= 2) {
    const recent = trail.slice(-5);
    let weightedSpeedSum = 0;
    let totalWeight = 0;
    let latestSegmentBearing = null;

    for (let i = 1; i < recent.length; i += 1) {
      const prev = recent[i - 1];
      const curr = recent[i];
      const dtSec = (Date.parse(curr.ts) - Date.parse(prev.ts)) / 1000;
      if (!Number.isFinite(dtSec) || dtSec <= 0.5) continue;

      const distM = haversineMeters(prev.lat, prev.lng, curr.lat, curr.lng);
      const segSpeed = distM / dtSec;
      // Ignore implausible GPS teleport spikes (> 80 m/s) when estimating surface travel.
      if (segSpeed > 80) continue;

      const weight = i;
      weightedSpeedSum += segSpeed * weight;
      totalWeight += weight;
      if (distM >= 5) {
        latestSegmentBearing = initialBearingDeg(prev.lat, prev.lng, curr.lat, curr.lng);
      }
    }

    if (totalWeight > 0 && estimatedSpeedMps === null) {
      estimatedSpeedMps = weightedSpeedSum / totalWeight;
    }
    if (bearingDeg === null && latestSegmentBearing !== null) {
      bearingDeg = latestSegmentBearing;
    }
  }

  return {
    speedMps: Number((estimatedSpeedMps ?? 0).toFixed(2)),
    bearingDeg: bearingDeg !== null ? Math.round(bearingDeg * 10) / 10 : null
  };
}

/**
 * Generates a probabilistic dead-reckoning recovery search zone when a phone loses signal
 * or emits a low-battery last-gasp SOS before shutting down.
 */
export function computeOfflineRecoveryZone(device, nowMs = Date.now()) {
  const last = device?.lastLocation;
  if (!last) {
    return {
      active: false,
      reason: 'No location beacon has been recorded yet.'
    };
  }

  const lastMs = Date.parse(last.ts);
  const elapsedMin = Number.isFinite(lastMs) ? Math.max(0, (nowMs - lastMs) / 60_000) : 0;
  const accuracy = Number.isFinite(last.accuracyMeters) ? last.accuracyMeters : 25;
  const { speedMps, bearingDeg } = inferMotionVector(device.trail || [], last);

  const effectiveHorizonMin = Math.min(Math.max(elapsedMin, 2), 15);
  const isOffline =
    device.status === 'offline' ||
    device.status === 'low_battery_sos' ||
    last.eventType === 'last_gasp_sos' ||
    elapsedMin >= 15;

  let mobilityMode = 'stationary';
  let halfAngleDeg = 180;
  let confidence = 'high';
  let advisory = 'Device appeared stationary at last check-in. Search immediate premises within the accuracy ring.';

  if (speedMps >= 18) {
    mobilityMode = 'vehicle';
    halfAngleDeg = 30;
    confidence = 'advisory';
    advisory = `Moving fast (${(speedMps * 3.6).toFixed(0)} km/h ${compassLabel(bearingDeg)}) before signal loss. Check transit corridors, toll plazas, or highway exits along this bearing.`;
  } else if (speedMps >= 2.4) {
    mobilityMode = 'transit';
    halfAngleDeg = 35;
    confidence = 'medium';
    advisory = `Moving at ${(speedMps * 3.6).toFixed(1)} km/h toward ${compassLabel(bearingDeg)} (bus/bike/urban transit). Inspect the next 2–4 stops along this route.`;
  } else if (speedMps >= 0.8) {
    mobilityMode = 'walking';
    halfAngleDeg = 45;
    confidence = 'medium';
    advisory = `Walking pace (${speedMps.toFixed(1)} m/s) heading ${compassLabel(bearingDeg)}. Search footpaths, benches, and cafés inside the projected sector.`;
  }

  const baseDriftMeters = mobilityMode === 'stationary'
    ? Math.max(accuracy, 35) + Math.min(elapsedMin * 4, 90)
    : Math.max(accuracy, 45) + speedMps * effectiveHorizonMin * 60;

  const searchRadiusMeters = Math.round(Math.min(Math.max(baseDriftMeters, 35), 4500));

  const conePolygon = [];
  if (bearingDeg !== null && mobilityMode !== 'stationary') {
    const startAngle = bearingDeg - halfAngleDeg;
    const endAngle = bearingDeg + halfAngleDeg;
    const steps = 10;
    conePolygon.push([last.lat, last.lng]);
    for (let s = 0; s <= steps; s += 1) {
      const angle = startAngle + ((endAngle - startAngle) * s) / steps;
      const pt = destinationPoint(last.lat, last.lng, angle, searchRadiusMeters);
      conePolygon.push([pt.lat, pt.lng]);
    }
    conePolygon.push([last.lat, last.lng]);
  }

  if (last.eventType === 'last_gasp_sos' || (Number.isFinite(last.batteryPct) && last.batteryPct <= 10)) {
    advisory = `LAST-GASP BATTERY SOS (${last.batteryPct ?? 'low'}%): ${advisory}`;
  }

  return {
    active: isOffline,
    confidence,
    mobilityMode,
    estimatedSpeedMps: speedMps,
    estimatedSpeedKmh: Number((speedMps * 3.6).toFixed(1)),
    bearingDeg,
    compassDirection: bearingDeg !== null ? compassLabel(bearingDeg) : 'Stationary',
    elapsedMinutes: Math.round(elapsedMin * 10) / 10,
    horizonMinutes: Math.round(effectiveHorizonMin * 10) / 10,
    center: { lat: last.lat, lng: last.lng },
    searchRadiusMeters,
    conePolygon,
    summary: advisory
  };
}

function escapeXml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * Converts a device's location trail and recovery zone into a standard GeoJSON FeatureCollection.
 */
export function buildTrailGeoJson(device) {
  const features = [];
  const trail = device.trail || [];

  if (trail.length >= 2) {
    features.push({
      type: 'Feature',
      properties: {
        kind: 'movement_trail',
        deviceId: device.id,
        deviceName: device.name,
        pointCount: trail.length
      },
      geometry: {
        type: 'LineString',
        coordinates: trail.map((p) => [p.lng, p.lat])
      }
    });
  }

  for (const pt of trail) {
    features.push({
      type: 'Feature',
      properties: {
        kind: 'location_fix',
        ts: pt.ts,
        batteryPct: pt.batteryPct,
        eventType: pt.eventType,
        accuracyMeters: pt.accuracyMeters,
        address: pt.address?.formattedAddress || null
      },
      geometry: {
        type: 'Point',
        coordinates: [pt.lng, pt.lat]
      }
    });
  }

  if (device.recoveryZone?.active && device.recoveryZone.conePolygon?.length >= 3) {
    features.push({
      type: 'Feature',
      properties: {
        kind: 'dead_reckoning_recovery_zone',
        mobilityMode: device.recoveryZone.mobilityMode,
        searchRadiusMeters: device.recoveryZone.searchRadiusMeters,
        summary: device.recoveryZone.summary
      },
      geometry: {
        type: 'Polygon',
        coordinates: [device.recoveryZone.conePolygon.map(([lat, lng]) => [lng, lat])]
      }
    });
  }

  for (const r of device.finderReports || []) {
    if (Number.isFinite(r.lat) && Number.isFinite(r.lng)) {
      features.push({
        type: 'Feature',
        properties: {
          kind: 'finder_dropoff_pin',
          ts: r.ts,
          finderNote: r.finderNote
        },
        geometry: {
          type: 'Point',
          coordinates: [r.lng, r.lat]
        }
      });
    }
  }

  return {
    type: 'FeatureCollection',
    features
  };
}

/**
 * Converts a device's location trail into a standard GPX 1.1 XML route document.
 */
export function buildTrailGpx(device) {
  const trail = device.trail || [];
  const trackPoints = trail
    .map((pt) => {
      const desc = escapeXml(`${pt.eventType}${pt.batteryPct !== null ? ` (${pt.batteryPct}%)` : ''} - ${pt.address?.shortLabel || ''}`);
      return `      <trkpt lat="${pt.lat}" lon="${pt.lng}"><time>${escapeXml(pt.ts)}</time><desc>${desc}</desc></trkpt>`;
    })
    .join('\n');

  const finderWaypoints = (device.finderReports || [])
    .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lng))
    .map(
      (r) =>
        `  <wpt lat="${r.lat}" lon="${r.lng}"><time>${escapeXml(r.ts)}</time><name>Finder Drop-Off</name><desc>${escapeXml(r.finderNote)}</desc></wpt>`
    )
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="EchoTrace Recovery Vault" xmlns="http://www.topografix.com/GPX/1/1">',
    `  <metadata><name>${escapeXml(device.name)} Recovery Trail</name><time>${escapeXml(new Date().toISOString())}</time></metadata>`,
    finderWaypoints,
    '  <trk>',
    `    <name>${escapeXml(device.name)}</name>`,
    '    <trkseg>',
    trackPoints,
    '    </trkseg>',
    '  </trk>',
    '</gpx>'
  ]
    .filter(Boolean)
    .join('\n');
}

function escapeCsvCell(value) {
  const str = value === null || value === undefined ? '' : String(value);
  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR)
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Exports trail coordinates and reverse-geocoded addresses as RFC-4180 CSV.
 */
export function buildTrailCsv(device) {
  const header = [
    'timestamp',
    'latitude',
    'longitude',
    'accuracy_m',
    'battery_pct',
    'is_charging',
    'speed_mps',
    'heading_deg',
    'event_type',
    'source',
    'address'
  ].join(',');

  const rows = (device.trail || []).map((pt) =>
    [
      pt.ts,
      pt.lat,
      pt.lng,
      pt.accuracyMeters ?? '',
      pt.batteryPct ?? '',
      pt.isCharging ?? '',
      pt.speedMps ?? '',
      pt.headingDeg ?? '',
      pt.eventType,
      pt.source,
      pt.address?.formattedAddress || ''
    ]
      .map(escapeCsvCell)
      .join(',')
  );

  return [header, ...rows].join('\n');
}
