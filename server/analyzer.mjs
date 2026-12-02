import { haversineMeters } from './geo.mjs';

const IMPOSSIBLE_TRAVEL_SPEED_MPS = 350; // ~1,260 km/h supersonic jump threshold

/**
 * Evaluates all active geofences against a new coordinate and detects entry/exit transitions.
 */
export function evaluateGeofences({ geofences, lat, lng }) {
  const stateUpdates = [];
  const alerts = [];

  for (const fence of geofences) {
    if (!fence.active) continue;
    const distanceMeters = Math.round(haversineMeters(fence.centerLat, fence.centerLng, lat, lng));
    const nextState = distanceMeters <= fence.radiusMeters ? 'inside' : 'outside';

    if (nextState !== fence.lastState) {
      stateUpdates.push({ id: fence.id, nextState, distanceMeters });

      const crossedOut =
        (fence.lastState === 'inside' && nextState === 'outside') ||
        (fence.lastState === 'unknown' && nextState === 'outside' && fence.mode === 'alert_exit');

      if (crossedOut) {
        alerts.push({
          kind: 'geofence_exit',
          severity: 'high',
          geofenceId: fence.id,
          geofenceName: fence.name,
          distanceMeters,
          radiusMeters: fence.radiusMeters,
          summary: `Device exited safe zone "${fence.name}" (${distanceMeters}m from center, limit ${fence.radiusMeters}m).`
        });
      }
    }
  }

  return { stateUpdates, alerts };
}

/**
 * Inspects consecutive fixes for GPS teleportation/spoofing anomalies and critical battery SOS events.
 */
export function detectTelemetryAnomalies({ previousPoint, nextPoint }) {
  const anomalies = [];

  if (previousPoint && nextPoint) {
    const dtSec = (Date.parse(nextPoint.ts) - Date.parse(previousPoint.ts)) / 1000;
    if (Number.isFinite(dtSec) && dtSec >= 1) {
      const distMeters = haversineMeters(
        previousPoint.lat,
        previousPoint.lng,
        nextPoint.lat,
        nextPoint.lng
      );
      const impliedSpeedMps = distMeters / dtSec;
      if (impliedSpeedMps > IMPOSSIBLE_TRAVEL_SPEED_MPS) {
        anomalies.push({
          kind: 'teleport_anomaly',
          severity: 'high',
          summary: `Implausible location jump detected (${Math.round(distMeters / 1000)} km in ${Math.round(dtSec)}s = ${Math.round(impliedSpeedMps * 3.6)} km/h). Possible GPS spoof or stale cell tower cache.`,
          metadata: {
            distanceMeters: Math.round(distMeters),
            dtSeconds: Math.round(dtSec),
            impliedSpeedMps: Math.round(impliedSpeedMps)
          }
        });
      }
    }
  }

  if (
    nextPoint.eventType === 'last_gasp_sos' ||
    (Number.isFinite(nextPoint.batteryPct) && nextPoint.batteryPct <= 10 && nextPoint.isCharging === false)
  ) {
    anomalies.push({
      kind: 'low_battery_sos',
      severity: 'critical',
      summary: `Critical low-battery SOS (${nextPoint.batteryPct ?? '<=10'}%) captured at ${nextPoint.address?.shortLabel || `${nextPoint.lat}, ${nextPoint.lng}`}.`,
      metadata: {
        batteryPct: nextPoint.batteryPct,
        lat: nextPoint.lat,
        lng: nextPoint.lng
      }
    });
  }

  return anomalies;
}
