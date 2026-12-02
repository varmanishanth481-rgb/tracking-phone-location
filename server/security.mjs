import crypto from 'node:crypto';
import net from 'node:net';

/**
 * Generates an opaque, URL-safe token with an identifying prefix.
 */
export function generateToken(prefix = 'tok_') {
  return `${prefix}${crypto.randomBytes(24).toString('base64url')}`;
}

/**
 * Generates a compact random identifier for devices, reports, geofences, or commands.
 */
export function generateId(prefix = 'id_') {
  return `${prefix}${crypto.randomBytes(8).toString('hex')}`;
}

/**
 * Computes a SHA-256 hex digest for storing bearer tokens safely at rest.
 */
export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

/**
 * Constant-time token verification against a stored SHA-256 hex digest.
 */
export function verifyToken(candidate, expectedHash) {
  if (typeof candidate !== 'string' || typeof expectedHash !== 'string') {
    return false;
  }
  const trimmed = candidate.trim();
  if (!trimmed || expectedHash.length !== 64) {
    return false;
  }
  const actualHash = hashToken(trimmed);
  const a = Buffer.from(actualHash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Strips control characters and caps length for safe text storage.
 */
export function sanitizeText(value, maxLen = 280) {
  if (typeof value !== 'string') {
    return '';
  }
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Validates geographic coordinates and optional device telemetry fields.
 */
export function validateTelemetryPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: 'Payload must be a JSON object.' };
  }

  const lat = Number(payload.lat);
  const lng = Number(payload.lng);

  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    return { ok: false, error: 'Latitude must be a finite number between -90 and 90.' };
  }
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
    return { ok: false, error: 'Longitude must be a finite number between -180 and 180.' };
  }

  const normalized = {
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    accuracyMeters: null,
    batteryPct: null,
    isCharging: typeof payload.isCharging === 'boolean' ? payload.isCharging : null,
    speedMps: null,
    headingDeg: null,
    source: sanitizeText(payload.source || 'web-beacon', 40) || 'web-beacon',
    eventType: sanitizeText(payload.eventType || 'heartbeat', 40) || 'heartbeat'
  };

  if (payload.accuracyMeters !== undefined && payload.accuracyMeters !== null && payload.accuracyMeters !== '') {
    const acc = Number(payload.accuracyMeters);
    if (!Number.isFinite(acc) || acc < 0 || acc > 100_000) {
      return { ok: false, error: 'accuracyMeters must be between 0 and 100000.' };
    }
    normalized.accuracyMeters = Math.round(acc * 10) / 10;
  }

  if (payload.batteryPct !== undefined && payload.batteryPct !== null && payload.batteryPct !== '') {
    const batt = Number(payload.batteryPct);
    if (!Number.isFinite(batt) || batt < 0 || batt > 100) {
      return { ok: false, error: 'batteryPct must be between 0 and 100.' };
    }
    normalized.batteryPct = Math.round(batt);
  }

  if (payload.speedMps !== undefined && payload.speedMps !== null && payload.speedMps !== '') {
    const spd = Number(payload.speedMps);
    if (!Number.isFinite(spd) || spd < 0 || spd > 350) {
      return { ok: false, error: 'speedMps must be between 0 and 350.' };
    }
    normalized.speedMps = Math.round(spd * 100) / 100;
  }

  if (payload.headingDeg !== undefined && payload.headingDeg !== null && payload.headingDeg !== '') {
    const hdg = Number(payload.headingDeg);
    if (!Number.isFinite(hdg)) {
      return { ok: false, error: 'headingDeg must be a finite number.' };
    }
    normalized.headingDeg = Math.round((((hdg % 360) + 360) % 360) * 10) / 10;
  }

  const allowedEvents = new Set(['heartbeat', 'last_gasp_sos', 'manual_checkin', 'firestore_sync', 'simulator']);
  if (!allowedEvents.has(normalized.eventType)) {
    normalized.eventType = 'heartbeat';
  }

  return { ok: true, data: normalized };
}

/**
 * Validates geofence creation parameters.
 */
export function validateGeofencePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: 'Geofence payload must be a JSON object.' };
  }
  const name = sanitizeText(payload.name, 60);
  if (!name) {
    return { ok: false, error: 'Geofence name is required.' };
  }
  const lat = Number(payload.centerLat);
  const lng = Number(payload.centerLng);
  const radius = Number(payload.radiusMeters);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    return { ok: false, error: 'centerLat must be between -90 and 90.' };
  }
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
    return { ok: false, error: 'centerLng must be between -180 and 180.' };
  }
  if (!Number.isFinite(radius) || radius < 25 || radius > 50_000) {
    return { ok: false, error: 'radiusMeters must be between 25 and 50000.' };
  }
  const mode = payload.mode === 'safe_zone' || payload.mode === 'alert_exit' ? payload.mode : 'safe_zone';
  return {
    ok: true,
    data: {
      name,
      centerLat: Number(lat.toFixed(6)),
      centerLng: Number(lng.toFixed(6)),
      radiusMeters: Math.round(radius),
      mode
    }
  };
}

/**
 * Validates outbound webhook URLs while blocking SSRF to private/link-local ranges unless explicitly allowed.
 */
export function validateWebhookUrl(rawUrl, { allowLocal = false } = {}) {
  if (rawUrl === null || rawUrl === '') {
    return { ok: true, url: null };
  }
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: 'alertWebhookUrl must be a string.' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'alertWebhookUrl is not a valid URL.' };
  }

  const hostname = parsed.hostname.toLowerCase();
  const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';

  if (parsed.protocol !== 'https:' && !(allowLocal && isLocalHost && parsed.protocol === 'http:')) {
    return { ok: false, error: 'alertWebhookUrl must use HTTPS.' };
  }

  if (!allowLocal && isLocalHost) {
    return { ok: false, error: 'Loopback webhook targets are disabled.' };
  }

  // Block IPv4 private / link-local / cloud metadata addresses unless explicitly permitted local loopback.
  if (net.isIPv4(hostname) && !isLocalHost) {
    const octets = hostname.split('.').map(Number);
    const [a, b] = octets;
    const isBlocked =
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168);
    if (isBlocked) {
      return { ok: false, error: 'Private or link-local IP webhook targets are blocked.' };
    }
  }

  return { ok: true, url: parsed.toString() };
}

/**
 * Checks whether an incoming socket address is local loopback.
 */
export function isLoopbackAddress(remoteAddress) {
  if (!remoteAddress) return false;
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  );
}

/**
 * Simple bounded fixed-window rate limiter to protect public finder/ping endpoints.
 */
export class RateLimiter {
  constructor({ windowMs = 60_000, maxRequests = 30 } = {}) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.buckets = new Map();
    this.rejectedCount = 0;
  }

  check(key, now = Date.now()) {
    const existing = this.buckets.get(key);
    if (!existing || now - existing.windowStart >= this.windowMs) {
      this.buckets.set(key, { windowStart: now, count: 1 });
      this.prune(now);
      return { allowed: true, remaining: this.maxRequests - 1 };
    }

    if (existing.count >= this.maxRequests) {
      this.rejectedCount += 1;
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.ceil((this.windowMs - (now - existing.windowStart)) / 1000)
      };
    }

    existing.count += 1;
    return { allowed: true, remaining: this.maxRequests - existing.count };
  }

  prune(now = Date.now()) {
    if (this.buckets.size < 250) return;
    for (const [k, v] of this.buckets.entries()) {
      if (now - v.windowStart >= this.windowMs) {
        this.buckets.delete(k);
      }
    }
  }
}
