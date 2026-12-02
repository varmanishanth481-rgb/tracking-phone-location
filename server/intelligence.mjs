import {
  compassLabel,
  destinationPoint,
  haversineMeters,
  initialBearingDeg
} from './geo.mjs';

const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * 2D Alpha-Beta (Kalman-lite) position & velocity filter operating in a local ENU tangent plane.
 * Filters GPS jitter while rejecting extreme teleport glitches (> 120 m/s).
 */
export function smoothTrailAlphaBeta(trail) {
  if (!Array.isArray(trail) || trail.length === 0) {
    return null;
  }

  const origin = trail[0];
  const cosLat0 = Math.cos(origin.lat * DEG_TO_RAD);

  const toLocalXY = (lat, lng) => ({
    x: (lng - origin.lng) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat0,
    y: (lat - origin.lat) * DEG_TO_RAD * EARTH_RADIUS_M
  });

  const toLatLng = (x, y) => ({
    lat: Number((origin.lat + (y / EARTH_RADIUS_M) * RAD_TO_DEG).toFixed(6)),
    lng: Number((origin.lng + (x / (EARTH_RADIUS_M * cosLat0)) * RAD_TO_DEG).toFixed(6))
  });

  const alpha = 0.65;
  const beta = 0.25;

  let pos = toLocalXY(origin.lat, origin.lng);
  let vx = 0;
  let vy = 0;
  let prevMs = Date.parse(origin.ts) || 0;
  let acceptedSamples = 1;

  for (let i = 1; i < trail.length; i += 1) {
    const curr = trail[i];
    const currMs = Date.parse(curr.ts) || prevMs;
    const dtSec = (currMs - prevMs) / 1000;
    if (!Number.isFinite(dtSec) || dtSec <= 0.5) continue;

    const measured = toLocalXY(curr.lat, curr.lng);
    const dx = measured.x - pos.x;
    const dy = measured.y - pos.y;
    const stepSpeed = Math.hypot(dx, dy) / dtSec;

    // Skip implausible teleport outliers so velocity state isn't corrupted.
    if (stepSpeed > 120) {
      prevMs = currMs;
      continue;
    }

    const predX = pos.x + vx * dtSec;
    const predY = pos.y + vy * dtSec;
    const rx = measured.x - predX;
    const ry = measured.y - predY;

    pos = {
      x: predX + alpha * rx,
      y: predY + alpha * ry
    };
    vx += (beta * rx) / dtSec;
    vy += (beta * ry) / dtSec;
    prevMs = currMs;
    acceptedSamples += 1;
  }

  const smoothedCoord = toLatLng(pos.x, pos.y);
  const smoothedSpeedMps = Number(Math.hypot(vx, vy).toFixed(2));
  let smoothedHeadingDeg = null;
  if (smoothedSpeedMps >= 0.35) {
    const bearingRad = Math.atan2(vx, vy); // North=0, East=90
    smoothedHeadingDeg = Math.round((((bearingRad * RAD_TO_DEG) % 360) + 360) % 360 * 10) / 10;
  } else if (trail.length >= 2) {
    const pPrev = trail[trail.length - 2];
    const pLast = trail[trail.length - 1];
    if (haversineMeters(pPrev.lat, pPrev.lng, pLast.lat, pLast.lng) >= 3) {
      smoothedHeadingDeg = Math.round(initialBearingDeg(pPrev.lat, pPrev.lng, pLast.lat, pLast.lng) * 10) / 10;
    }
  }

  return {
    smoothedPoint: smoothedCoord,
    smoothedSpeedMps,
    smoothedSpeedKmh: Number((smoothedSpeedMps * 3.6).toFixed(1)),
    smoothedHeadingDeg,
    compassDirection: smoothedHeadingDeg !== null ? compassLabel(smoothedHeadingDeg) : 'Stationary',
    sampleCount: acceptedSamples
  };
}

/**
 * Clusters consecutive trail fixes within `radiusMeters` to identify stop anchors / dwell hotspots
 * (e.g., dropped phone at a transit stop, café, or building entrance).
 */
export function detectDwellHotspots(
  trail,
  { radiusMeters = 80, minDwellMinutes = 4, minPoints = 2 } = {}
) {
  if (!Array.isArray(trail) || trail.length < minPoints) {
    return [];
  }

  const clusters = [];
  let current = null;

  for (const pt of trail) {
    const tsMs = Date.parse(pt.ts);
    if (!Number.isFinite(tsMs)) continue;

    if (!current) {
      current = {
        sumLat: pt.lat,
        sumLng: pt.lng,
        count: 1,
        firstMs: tsMs,
        lastMs: tsMs,
        label: pt.address?.shortLabel || null
      };
      continue;
    }

    const cLat = current.sumLat / current.count;
    const cLng = current.sumLng / current.count;
    const dist = haversineMeters(cLat, cLng, pt.lat, pt.lng);

    if (dist <= radiusMeters) {
      current.sumLat += pt.lat;
      current.sumLng += pt.lng;
      current.count += 1;
      current.lastMs = Math.max(current.lastMs, tsMs);
      if (!current.label && pt.address?.shortLabel) {
        current.label = pt.address.shortLabel;
      }
    } else {
      clusters.push(current);
      current = {
        sumLat: pt.lat,
        sumLng: pt.lng,
        count: 1,
        firstMs: tsMs,
        lastMs: tsMs,
        label: pt.address?.shortLabel || null
      };
    }
  }

  if (current) clusters.push(current);

  const hotspots = [];
  for (let i = 0; i < clusters.length; i += 1) {
    const c = clusters[i];
    const dwellMinutes = (c.lastMs - c.firstMs) / 60_000;
    if (c.count >= minPoints && dwellMinutes >= minDwellMinutes) {
      hotspots.push({
        id: `dwl_${i + 1}`,
        centerLat: Number((c.sumLat / c.count).toFixed(6)),
        centerLng: Number((c.sumLng / c.count).toFixed(6)),
        pointCount: c.count,
        dwellMinutes: Math.round(dwellMinutes * 10) / 10,
        firstSeen: new Date(c.firstMs).toISOString(),
        lastSeen: new Date(c.lastMs).toISOString(),
        label: c.label || `${(c.sumLat / c.count).toFixed(4)}, ${(c.sumLng / c.count).toFixed(4)}`
      });
    }
  }

  return hotspots.reverse();
}

/**
 * Generates multi-tier probability cones (5m / 10m / 15m horizons) from the Kalman-smoothed
 * trajectory vector so search responders can prioritize inner high-confidence zones first.
 */
export function buildSpatialIntelligence(device, nowMs = Date.now()) {
  const trail = device?.trail || [];
  const last = device?.lastLocation;
  const hotspots = detectDwellHotspots(trail);

  if (!last) {
    return {
      filter: null,
      hotspots,
      probabilityTiers: []
    };
  }

  const filter = smoothTrailAlphaBeta(trail.slice(-8));
  const speed = Math.max(filter?.smoothedSpeedMps ?? 0, Number(last.speedMps) || 0);
  const bearing = filter?.smoothedHeadingDeg ?? (Number.isFinite(last.headingDeg) ? last.headingDeg : null);
  const accuracy = Number.isFinite(last.accuracyMeters) ? last.accuracyMeters : 25;

  const tiers = [
    { tier: '50%', horizonMin: 5, halfAngleDeg: 28 },
    { tier: '80%', horizonMin: 10, halfAngleDeg: 38 },
    { tier: '95%', horizonMin: 15, halfAngleDeg: 48 }
  ].map((t) => {
    const radiusMeters = Math.round(
      Math.min(Math.max(accuracy + speed * t.horizonMin * 60, 40), 4500)
    );
    const polygon = [];
    if (bearing !== null && speed >= 0.8) {
      const steps = 8;
      const startAngle = bearing - t.halfAngleDeg;
      const endAngle = bearing + t.halfAngleDeg;
      polygon.push([last.lat, last.lng]);
      for (let s = 0; s <= steps; s += 1) {
        const ang = startAngle + ((endAngle - startAngle) * s) / steps;
        const pt = destinationPoint(last.lat, last.lng, ang, radiusMeters);
        polygon.push([pt.lat, pt.lng]);
      }
      polygon.push([last.lat, last.lng]);
    }
    return {
      confidenceTier: t.tier,
      horizonMinutes: t.horizonMin,
      radiusMeters,
      polygon
    };
  });

  return {
    generatedAt: new Date(nowMs).toISOString(),
    filter,
    hotspots,
    probabilityTiers: tiers
  };
}
