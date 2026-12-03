import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { detectTelemetryAnomalies, evaluateGeofences } from './analyzer.mjs';
import { hashSecret, verifySecret } from './auth.mjs';
import { CryptoVault, GENESIS_HASH, loadOrCreateMasterKey } from './crypto-vault.mjs';
import { VaultDatabase } from './db.mjs';
import {
  buildTrailCsv,
  buildTrailGeoJson,
  buildTrailGpx,
  computeOfflineRecoveryZone,
  destinationPoint,
  reverseGeocode
} from './geo.mjs';
import { buildSpatialIntelligence } from './intelligence.mjs';
import {
  generateId,
  generateToken,
  hashToken,
  sanitizeText,
  validateGeofencePayload,
  validateTelemetryPayload,
  validateWebhookUrl,
  verifyToken
} from './security.mjs';

const RETENTION_24H_MS = 24 * 60 * 60 * 1000;
const MAX_TRAIL_POINTS = 100;
const MAX_AUDIT_RETURNED = 80;
const MAX_FINDER_REPORTS = 25;
const MAX_ANOMALIES = 40;
const MAX_BATCH_POINTS = 50;
const ALLOWED_COMMANDS = new Set(['ring', 'high_freq_sos', 'normal_mode', 'lock_message', 'request_checkin']);

export class StoreError extends Error {
  constructor(message, statusCode = 400, code = 'BAD_REQUEST') {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function buildSeedTrail(nowMs = Date.now()) {
  const basePoints = [
    { offsetMin: -28, lat: 17.44215, lng: 78.37412, speedMps: 1.4, headingDeg: 58, batteryPct: 41, eventType: 'heartbeat', label: 'Hitech City Main Rd, Madhapur, Hyderabad' },
    { offsetMin: -21, lat: 17.44305, lng: 78.37545, speedMps: 1.6, headingDeg: 54, batteryPct: 37, eventType: 'heartbeat', label: 'Cyber Towers Junction, Madhapur, Hyderabad' },
    { offsetMin: -14, lat: 17.44418, lng: 78.37692, speedMps: 1.8, headingDeg: 52, batteryPct: 29, eventType: 'heartbeat', label: 'Mindspace Gate 2, Madhapur, Hyderabad' }
  ];

  return basePoints.map((pt) => {
    const tsMs = nowMs + pt.offsetMin * 60_000;
    const ts = new Date(tsMs).toISOString();
    return {
      lat: pt.lat,
      lng: pt.lng,
      tsMs,
      ts,
      accuracyMeters: 16,
      batteryPct: pt.batteryPct,
      isCharging: false,
      speedMps: pt.speedMps,
      headingDeg: pt.headingDeg,
      source: 'simulator',
      eventType: pt.eventType,
      address: {
        formattedAddress: `${pt.label}, Telangana 500081, India`,
        shortLabel: pt.label,
        street: pt.label.split(',')[0],
        neighborhood: 'Madhapur',
        city: 'Hyderabad',
        state: 'Telangana',
        postcode: '500081',
        country: 'India',
        provider: 'demo-seed',
        cached: false,
        mapsLinks: {
          googleMaps: `https://www.google.com/maps/search/?api=1&query=${pt.lat},${pt.lng}`,
          appleMaps: `https://maps.apple.com/?ll=${pt.lat},${pt.lng}&q=Lost+Device`,
          openStreetMap: `https://www.openstreetmap.org/?mlat=${pt.lat}&mlon=${pt.lng}#map=17/${pt.lat}/${pt.lng}`
        }
      }
    };
  });
}

export class RecoveryVaultStore {
  constructor({
    db,
    cryptoVault,
    keyFilePath = null,
    legacyVaultFile = null,
    autoSeed = true,
    geocodeFn = reverseGeocode,
    allowLocalWebhooks = false,
    metrics = null
  }) {
    if (!db || !cryptoVault) {
      throw new Error('RecoveryVaultStore requires db and cryptoVault instances.');
    }
    this.db = db;
    this.cryptoVault = cryptoVault;
    this.keyFilePath = keyFilePath;
    this.legacyVaultFile = legacyVaultFile;
    this.autoSeed = autoSeed;
    this.geocodeFn = geocodeFn;
    this.allowLocalWebhooks = allowLocalWebhooks;
    this.metrics = metrics;
  }

  static async create({
    dbFile = ':memory:',
    keyFile = null,
    masterKeySecret = '',
    legacyVaultFile = null,
    autoSeed = true,
    geocodeFn = reverseGeocode,
    allowLocalWebhooks = false,
    metrics = null
  } = {}) {
    const cryptoVault = await CryptoVault.init({ keyFilePath: keyFile, envSecret: masterKeySecret });
    const db = new VaultDatabase(dbFile);
    const store = new RecoveryVaultStore({
      db,
      cryptoVault,
      keyFilePath: keyFile,
      legacyVaultFile,
      autoSeed,
      geocodeFn,
      allowLocalWebhooks,
      metrics
    });
    await store.init();
    return store;
  }

  async init() {
    const count = this.db.db.prepare('SELECT COUNT(*) AS c FROM devices').get().c;
    if (count > 0) return;

    if (this.legacyVaultFile) {
      const migrated = await this.tryMigrateLegacyJson(this.legacyVaultFile);
      if (migrated) return;
    }

    if (this.autoSeed) {
      this.seedDemoDevice();
    }
  }

  async tryMigrateLegacyJson(filePath) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.devices) || parsed.devices.length === 0) {
        return false;
      }

      this.db.runInTransaction(() => {
        for (const d of parsed.devices) {
          const token = d.beaconTokenPreview || generateToken('etb_');
          this.db.db
            .prepare(
              `INSERT INTO devices (
                id, name, platform, uid, is_demo, retention_mode, lost_mode, force_offline,
                owner_return_note, beacon_token_hash, beacon_token_enc, finder_code,
                consent_accepted, consent_accepted_at, consent_revoked_at, consent_purpose,
                interval_seconds, alert_webhook_url_enc, alert_webhook_secret_enc,
                offline_notified, escalation_tier, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?)`
            )
            .run(
              d.id,
              d.name || 'Migrated Device',
              d.platform || 'android',
              d.uid || 'owner-local',
              d.isDemo ? 1 : 0,
              d.retentionMode === 'current_only' ? 'current_only' : 'trail_24h',
              d.lostMode ? 1 : 0,
              d.forceOffline ? 1 : 0,
              d.ownerReturnNote || '',
              d.beaconTokenHash || hashToken(token),
              this.cryptoVault.encryptString(token),
              d.finderCode || generateToken('find_').slice(0, 18),
              d.consent?.accepted ? 1 : 0,
              d.consent?.acceptedAt || null,
              d.consent?.revokedAt || null,
              d.consent?.purpose || 'Personal lost-device recovery (explicit foreground consent)',
              d.consent?.intervalSeconds || 300,
              d.createdAt || new Date().toISOString(),
              d.updatedAt || new Date().toISOString()
            );

          for (const pt of d.trail || []) {
            const tsMs = Date.parse(pt.ts) || Date.now();
            this.db.db
              .prepare(
                `INSERT INTO location_points (
                  device_id, ts_ms, ts_iso, event_type, source, battery_pct,
                  is_charging, accuracy_meters, speed_mps, heading_deg, payload_enc
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .run(
                d.id,
                tsMs,
                pt.ts,
                pt.eventType || 'heartbeat',
                pt.source || 'migrated',
                pt.batteryPct ?? null,
                pt.isCharging === null || pt.isCharging === undefined ? null : (pt.isCharging ? 1 : 0),
                pt.accuracyMeters ?? null,
                pt.speedMps ?? null,
                pt.headingDeg ?? null,
                this.cryptoVault.encryptJson({ lat: pt.lat, lng: pt.lng, address: pt.address || null })
              );
          }

          for (const r of (d.finderReports || []).slice().reverse()) {
            this.db.db
              .prepare(
                `INSERT INTO finder_reports (id, device_id, ts_iso, payload_enc, status)
                 VALUES (?, ?, ?, ?, 'new')`
              )
              .run(
                r.id || generateId('fnd_'),
                d.id,
                r.ts || new Date().toISOString(),
                this.cryptoVault.encryptJson({
                  finderNote: r.finderNote,
                  contactHint: r.contactHint || null,
                  lat: r.lat ?? null,
                  lng: r.lng ?? null,
                  address: r.address || null
                })
              );
          }

          this.appendAuditTx(d.id, 'LEGACY_VAULT_MIGRATED', 'Migrated legacy vault.json device into encrypted SQLite WAL vault.');
        }
      });
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT') return false;
      throw err;
    }
  }

  insertDemoDeviceTx({ deviceId, geofenceId, uid = 'owner-local', nowMs = Date.now() }) {
    const beaconToken = generateToken('etb_');
    const finderCode = generateToken('find_').slice(0, 18);
    const createdIso = new Date(nowMs - 40 * 60_000).toISOString();
    const trail = buildSeedTrail(nowMs);
    const last = trail[trail.length - 1];

    this.db.runInTransaction(() => {
      this.db.db
        .prepare(
          `INSERT INTO devices (
            id, name, platform, uid, is_demo, retention_mode, lost_mode, force_offline,
            owner_return_note, beacon_token_hash, beacon_token_enc, finder_code,
            consent_accepted, consent_accepted_at, consent_revoked_at, consent_purpose,
            interval_seconds, escalation_tier, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 1, 'trail_24h', 1, 0, ?, ?, ?, ?, 1, ?, NULL, ?, 300, 0, ?, ?)`
        )
        .run(
          deviceId,
          'Demo Pixel 9 (Simulated)',
          'android',
          uid,
          'Lost personal device. If found, please send a safe drop-off pin here or hand it to building security.',
          hashToken(beaconToken),
          this.cryptoVault.encryptString(beaconToken),
          finderCode,
          createdIso,
          'Personal lost-device recovery (explicit foreground consent)',
          createdIso,
          last.ts
        );

      for (const pt of trail) {
        this.db.db
          .prepare(
            `INSERT INTO location_points (
              device_id, ts_ms, ts_iso, event_type, source, battery_pct,
              is_charging, accuracy_meters, speed_mps, heading_deg, payload_enc
            ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
          )
          .run(
            deviceId,
            pt.tsMs,
            pt.ts,
            pt.eventType,
            pt.source,
            pt.batteryPct,
            pt.accuracyMeters,
            pt.speedMps,
            pt.headingDeg,
            this.cryptoVault.encryptJson({ lat: pt.lat, lng: pt.lng, address: pt.address })
          );
      }

      this.db.db
        .prepare(
          `INSERT INTO geofences (
            id, device_id, name, center_lat, center_lng, radius_meters, mode, active, last_state, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'safe_zone', 1, 'inside', ?)`
        )
        .run(geofenceId, deviceId, 'Mindspace Safe Campus', 17.44418, 78.37692, 350, createdIso);

      this.appendAuditTx(
        deviceId,
        'CONSENT_ACCEPTED',
        'Simulated owner explicitly opted into foreground location recovery (24h short trail).',
        createdIso
      );
    });
  }

  seedDemoDevice(nowMs = Date.now()) {
    this.insertDemoDeviceTx({
      deviceId: 'dev_demo_pixel9',
      geofenceId: 'gf_demo_campus',
      uid: 'owner-local',
      nowMs
    });
  }

  createDemoDevice({ uid = 'owner-local', nowMs = Date.now() } = {}) {
    const deviceId = generateId('dev_');
    const geofenceId = generateId('gf_');
    this.insertDemoDeviceTx({
      deviceId,
      geofenceId,
      uid: sanitizeText(uid, 64) || 'owner-local',
      nowMs
    });
    return this.serializeForOwner(this.getDeviceRowOrThrow(deviceId), nowMs);
  }

  /* ---------- Owner User Accounts ---------- */
  formatUserRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      email: row.email || null,
      displayName: row.display_name || null,
      role: row.role,
      createdAt: row.created_at
    };
  }

  async registerOwnerUser({ username, email, displayName, identifier, password } = {}) {
    const rawPrimary = sanitizeText(username || identifier || email, 120).toLowerCase();
    const rawEmail = sanitizeText(email, 120).toLowerCase();
    const isValidEmail = (val) => /^[^\s@]{1,64}@[^\s@]{1,120}\.[^\s@]{2,}$/.test(val);
    const isValidHandle = (val) => val.length >= 3 && val.length <= 40 && /^[a-z0-9._-]+$/.test(val);

    let cleanUser = rawPrimary;
    let cleanEmail = rawEmail || null;

    if (!cleanUser) {
      throw new StoreError('Username or email is required.', 400, 'INVALID_USERNAME');
    }
    if (cleanUser.includes('@')) {
      if (!isValidEmail(cleanUser)) {
        throw new StoreError('Enter a valid email address or username (3-40 chars: a-z, 0-9, . _ -).', 400, 'INVALID_USERNAME');
      }
      if (!cleanEmail) {
        cleanEmail = cleanUser;
      }
    } else if (!isValidHandle(cleanUser)) {
      throw new StoreError('Username must be 3-40 characters (a-z, 0-9, . _ -) or a valid email.', 400, 'INVALID_USERNAME');
    }

    if (cleanEmail && !isValidEmail(cleanEmail)) {
      throw new StoreError('Enter a valid email address.', 400, 'INVALID_EMAIL');
    }

    if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
      throw new StoreError('Password must be 8-256 characters.', 400, 'WEAK_PASSWORD');
    }

    const cleanDisplayName = sanitizeText(displayName, 60) || null;
    const dupUsername = this.db.db
      .prepare('SELECT id FROM users WHERE username = ? OR email = ?')
      .get(cleanUser, cleanUser);
    const dupEmail = cleanEmail
      ? this.db.db.prepare('SELECT id FROM users WHERE username = ? OR email = ?').get(cleanEmail, cleanEmail)
      : null;

    if (dupUsername || dupEmail) {
      throw new StoreError('An account with that username or email already exists.', 409, 'USER_EXISTS');
    }

    const userId = generateId('usr_');
    const passwordHash = await hashSecret(password);
    const createdAt = new Date().toISOString();

    this.db.db
      .prepare('INSERT INTO users (id, username, email, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(userId, cleanUser, cleanEmail, cleanDisplayName, passwordHash, 'owner', createdAt);

    return {
      id: userId,
      username: cleanUser,
      email: cleanEmail,
      displayName: cleanDisplayName,
      role: 'owner',
      createdAt
    };
  }

  async authenticateOwnerUser({ username, email, identifier, password } = {}) {
    const cleanLogin = sanitizeText(identifier || username || email, 120).toLowerCase();
    if (!cleanLogin || typeof password !== 'string' || password.length === 0 || password.length > 256) {
      return null;
    }
    const row = this.db.db
      .prepare('SELECT * FROM users WHERE username = ? OR email = ? LIMIT 1')
      .get(cleanLogin, cleanLogin);
    if (!row) return null;
    const valid = await verifySecret(password, row.password_hash);
    if (!valid) return null;
    return this.formatUserRow(row);
  }

  getUserById(userId) {
    if (!userId || typeof userId !== 'string') return null;
    const row = this.db.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    return this.formatUserRow(row);
  }

  hasRegisteredUsers() {
    return this.db.db.prepare('SELECT COUNT(*) AS c FROM users').get().c > 0;
  }

  /* ---------- Audit, Anomalies, Retention ---------- */
  appendAuditTx(deviceId, action, detail, tsIso = new Date().toISOString()) {
    const prevRow = this.db.db
      .prepare('SELECT entry_hash FROM audit_logs WHERE device_id = ? ORDER BY seq DESC LIMIT 1')
      .get(deviceId);
    const prevHash = prevRow ? prevRow.entry_hash : GENESIS_HASH;
    const cleanDetail = sanitizeText(detail, 240);
    const entryHash = this.cryptoVault.computeAuditHash({
      prevHash,
      ts: tsIso,
      deviceId,
      action,
      detail: cleanDetail
    });

    this.db.db
      .prepare(
        `INSERT INTO audit_logs (id, device_id, ts, action, detail, prev_hash, entry_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(generateId('aud_'), deviceId, tsIso, action, cleanDetail, prevHash, entryHash);
  }

  appendAnomalyTx(deviceId, { kind, severity, summary, metadata = {} }, tsIso = new Date().toISOString()) {
    this.db.db
      .prepare(
        `INSERT INTO anomaly_events (id, device_id, ts_iso, kind, severity, summary, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        generateId('anm_'),
        deviceId,
        tsIso,
        kind,
        severity,
        sanitizeText(summary, 280),
        JSON.stringify(metadata)
      );
  }

  pruneRetentionTx(deviceId, retentionMode, nowMs = Date.now()) {
    if (retentionMode === 'current_only') {
      this.db.db
        .prepare(
          `DELETE FROM location_points
           WHERE device_id = ?
             AND seq NOT IN (
               SELECT seq FROM location_points WHERE device_id = ? ORDER BY ts_ms DESC, seq DESC LIMIT 1
             )`
        )
        .run(deviceId, deviceId);
      return 0;
    }

    const cutoffMs = nowMs - RETENTION_24H_MS;
    const expired = this.db.db
      .prepare('DELETE FROM location_points WHERE device_id = ? AND ts_ms < ?')
      .run(deviceId, cutoffMs);

    this.db.db
      .prepare(
        `DELETE FROM location_points
         WHERE device_id = ?
           AND seq NOT IN (
             SELECT seq FROM location_points WHERE device_id = ? ORDER BY ts_ms DESC, seq DESC LIMIT ?
           )`
      )
      .run(deviceId, deviceId, MAX_TRAIL_POINTS);

    return Number(expired.changes || 0);
  }

  getDeviceRowOrThrow(deviceId, ownerUid = null) {
    const row = this.db.db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId);
    if (!row) {
      throw new StoreError('Device not found.', 404, 'DEVICE_NOT_FOUND');
    }
    if (ownerUid && row.uid !== ownerUid) {
      throw new StoreError('Access denied: device belongs to another account.', 403, 'FORBIDDEN');
    }
    return row;
  }

  getDeviceRowByFinderCodeOrThrow(finderCode) {
    const row = this.db.db.prepare('SELECT * FROM devices WHERE finder_code = ?').get(finderCode);
    if (!row) {
      throw new StoreError('Recovery card code not found.', 404, 'FINDER_CODE_NOT_FOUND');
    }
    return row;
  }

  verifyBeaconAccess(deviceId, token) {
    const row = this.getDeviceRowOrThrow(deviceId);
    if (!verifyToken(token, row.beacon_token_hash)) {
      throw new StoreError('Invalid or missing beacon authentication token.', 401, 'INVALID_BEACON_TOKEN');
    }
    return row;
  }

  deriveDeviceStatus(row, lastLocation, nowMs = Date.now()) {
    if (!row.consent_accepted) {
      return 'awaiting_consent';
    }
    if (row.force_offline) {
      return 'offline';
    }
    if (!lastLocation) {
      return 'ready';
    }
    if (lastLocation.eventType === 'last_gasp_sos') {
      return 'low_battery_sos';
    }
    const lastMs = Date.parse(lastLocation.ts);
    const staleThresholdMs = Math.max((row.interval_seconds || 300) * 2.5, 900) * 1000;
    if (Number.isFinite(lastMs) && nowMs - lastMs > staleThresholdMs) {
      return 'offline';
    }
    return 'online';
  }

  decodeLocationPoint(ptRow) {
    const secret = this.cryptoVault.decryptJson(ptRow.payload_enc);
    return {
      lat: secret.lat,
      lng: secret.lng,
      ts: ptRow.ts_iso,
      accuracyMeters: ptRow.accuracy_meters,
      batteryPct: ptRow.battery_pct,
      isCharging: ptRow.is_charging === null ? null : Boolean(ptRow.is_charging),
      speedMps: ptRow.speed_mps,
      headingDeg: ptRow.heading_deg,
      source: ptRow.source,
      eventType: ptRow.event_type,
      address: secret.address || null
    };
  }

  getWebhookConfig(row) {
    if (!row.alert_webhook_url_enc) return null;
    return {
      url: this.cryptoVault.decryptString(row.alert_webhook_url_enc),
      secret: row.alert_webhook_secret_enc ? this.cryptoVault.decryptString(row.alert_webhook_secret_enc) : null
    };
  }

  serializeForOwner(row, nowMs = Date.now()) {
    const pointRowsDesc = this.db.db
      .prepare('SELECT * FROM location_points WHERE device_id = ? ORDER BY ts_ms DESC, seq DESC LIMIT ?')
      .all(row.id, MAX_TRAIL_POINTS);

    const trail = pointRowsDesc.reverse().map((r) => this.decodeLocationPoint(r));
    const lastLocation = trail.length > 0 ? trail[trail.length - 1] : null;
    const status = this.deriveDeviceStatus(row, lastLocation, nowMs);

    const finderRows = this.db.db
      .prepare('SELECT * FROM finder_reports WHERE device_id = ? ORDER BY seq DESC LIMIT ?')
      .all(row.id, MAX_FINDER_REPORTS);
    const finderReports = finderRows.map((fr) => {
      const secret = this.cryptoVault.decryptJson(fr.payload_enc);
      return {
        id: fr.id,
        ts: fr.ts_iso,
        status: fr.status,
        finderNote: secret.finderNote,
        contactHint: secret.contactHint || null,
        lat: secret.lat ?? null,
        lng: secret.lng ?? null,
        address: secret.address || null
      };
    });

    const auditLogs = this.db.db
      .prepare('SELECT id, ts, action, detail, prev_hash AS prevHash, entry_hash AS entryHash FROM audit_logs WHERE device_id = ? ORDER BY seq DESC LIMIT ?')
      .all(row.id, MAX_AUDIT_RETURNED)
      .map((a) => ({ ...a }));

    const geofences = this.db.db
      .prepare('SELECT id, name, center_lat AS centerLat, center_lng AS centerLng, radius_meters AS radiusMeters, mode, active, last_state AS lastState, created_at AS createdAt FROM geofences WHERE device_id = ? ORDER BY created_at DESC')
      .all(row.id)
      .map((g) => ({ ...g, active: Boolean(g.active) }));

    const commands = this.db.db
      .prepare('SELECT id, command_type AS commandType, payload_json AS payloadJson, status, created_at AS createdAt, delivered_at AS deliveredAt, acked_at AS ackedAt, expires_at AS expiresAt FROM device_commands WHERE device_id = ? ORDER BY created_at DESC LIMIT 20')
      .all(row.id)
      .map((c) => ({
        id: c.id,
        commandType: c.commandType,
        payload: JSON.parse(c.payloadJson || '{}'),
        status: c.status,
        createdAt: c.createdAt,
        deliveredAt: c.deliveredAt,
        ackedAt: c.ackedAt,
        expiresAt: c.expiresAt
      }));

    const anomalies = this.db.db
      .prepare('SELECT id, ts_iso AS ts, kind, severity, summary, metadata_json AS metadataJson FROM anomaly_events WHERE device_id = ? ORDER BY seq DESC LIMIT ?')
      .all(row.id, MAX_ANOMALIES)
      .map((a) => ({
        id: a.id,
        ts: a.ts,
        kind: a.kind,
        severity: a.severity,
        summary: a.summary,
        metadata: JSON.parse(a.metadataJson || '{}')
      }));

    const emergencyShares = this.db.db
      .prepare('SELECT token, label, pin_hash AS pinHash, expires_at_ms AS expiresAtMs, revoked, view_count AS viewCount, created_at AS createdAt FROM emergency_shares WHERE device_id = ? AND revoked = 0 ORDER BY created_at DESC')
      .all(row.id)
      .filter((s) => s.expiresAtMs > nowMs)
      .map((s) => ({
        token: s.token,
        label: s.label,
        pinProtected: Boolean(s.pinHash),
        expiresAt: new Date(s.expiresAtMs).toISOString(),
        viewCount: s.viewCount,
        createdAt: s.createdAt
      }));

    const webhookDeliveries = this.listWebhookDeliveries(row.id, 15);
    const webhookConfig = this.getWebhookConfig(row);

    const view = {
      id: row.id,
      name: row.name,
      platform: row.platform,
      uid: row.uid,
      isDemo: Boolean(row.is_demo),
      retentionMode: row.retention_mode,
      lostMode: Boolean(row.lost_mode),
      forceOffline: Boolean(row.force_offline),
      escalationTier: row.escalation_tier || 0,
      ownerReturnNote: row.owner_return_note,
      beaconToken: this.cryptoVault.decryptString(row.beacon_token_enc),
      finderCode: row.finder_code,
      alertWebhookUrl: webhookConfig?.url || null,
      hasWebhookSecret: Boolean(webhookConfig?.secret),
      consent: {
        accepted: Boolean(row.consent_accepted),
        acceptedAt: row.consent_accepted_at,
        revokedAt: row.consent_revoked_at,
        purpose: row.consent_purpose,
        intervalSeconds: row.interval_seconds
      },
      status,
      lastLocation,
      trail,
      geofences,
      commands,
      anomalies,
      emergencyShares,
      webhookDeliveries,
      finderReports,
      auditLog: auditLogs,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };

    view.recoveryZone = computeOfflineRecoveryZone(view, nowMs);
    view.intelligence = buildSpatialIntelligence(view, nowMs);
    return view;
  }

  serializeForFinder(row) {
    const count = this.db.db
      .prepare('SELECT COUNT(*) AS c FROM finder_reports WHERE device_id = ?')
      .get(row.id).c;
    return {
      deviceLabel: row.name,
      platform: row.platform,
      lostMode: Boolean(row.lost_mode),
      ownerReturnNote:
        row.owner_return_note ||
        'This device is registered to its owner. Please submit a drop-off location or message below.',
      reportCount: count
    };
  }

  listDevices(optionsOrNowMs = {}) {
    const isNum = typeof optionsOrNowMs === 'number';
    const ownerUid = isNum ? null : (optionsOrNowMs?.ownerUid || null);
    const nowMs = isNum ? optionsOrNowMs : (optionsOrNowMs?.nowMs ?? Date.now());
    const rows = ownerUid
      ? this.db.db.prepare('SELECT * FROM devices WHERE uid = ? ORDER BY created_at ASC').all(ownerUid)
      : this.db.db.prepare('SELECT * FROM devices ORDER BY created_at ASC').all();
    return rows.map((row) => {
      this.db.runInTransaction(() => {
        this.pruneRetentionTx(row.id, row.retention_mode, nowMs);
      });
      return this.serializeForOwner(row, nowMs);
    });
  }

  async createDevice(input = {}) {
    const name = sanitizeText(input.name, 60) || 'My Lost-Phone Guard';
    const allowedPlatforms = new Set(['android', 'ios', 'cross-platform']);
    const platform = allowedPlatforms.has(input.platform) ? input.platform : 'android';
    const retentionMode = input.retentionMode === 'current_only' ? 'current_only' : 'trail_24h';
    const intervalNum = Number(input.intervalSeconds);
    const intervalSeconds =
      Number.isFinite(intervalNum) && intervalNum >= 30 && intervalNum <= 3600
        ? Math.round(intervalNum)
        : 300;
    const ownerReturnNote =
      sanitizeText(input.ownerReturnNote, 240) ||
      'If found, please scan or open this link to share a safe pickup point with the owner.';

    const webhookCheck = validateWebhookUrl(input.alertWebhookUrl || null, {
      allowLocal: this.allowLocalWebhooks
    });
    if (!webhookCheck.ok) {
      throw new StoreError(webhookCheck.error, 400, 'INVALID_WEBHOOK_URL');
    }

    const nowIso = new Date().toISOString();
    const deviceId = generateId('dev_');
    const beaconToken = generateToken('etb_');
    const finderCode = generateToken('find_').slice(0, 18);
    const webhookUrlEnc = webhookCheck.url ? this.cryptoVault.encryptString(webhookCheck.url) : null;
    const webhookSecretEnc = input.alertWebhookSecret
      ? this.cryptoVault.encryptString(sanitizeText(input.alertWebhookSecret, 128))
      : null;

    this.db.runInTransaction(() => {
      this.db.db
        .prepare(
          `INSERT INTO devices (
            id, name, platform, uid, is_demo, retention_mode, lost_mode, force_offline,
            owner_return_note, beacon_token_hash, beacon_token_enc, finder_code,
            consent_accepted, consent_accepted_at, consent_revoked_at, consent_purpose,
            interval_seconds, alert_webhook_url_enc, alert_webhook_secret_enc,
            offline_notified, escalation_tier, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, ?, 0, NULL, NULL, ?, ?, ?, ?, 0, 0, ?, ?)`
        )
        .run(
          deviceId,
          name,
          platform,
          sanitizeText(input.uid, 64) || 'owner-local',
          retentionMode,
          input.lostMode ? 1 : 0,
          ownerReturnNote,
          hashToken(beaconToken),
          this.cryptoVault.encryptString(beaconToken),
          finderCode,
          'Personal lost-device recovery (explicit foreground consent)',
          intervalSeconds,
          webhookUrlEnc,
          webhookSecretEnc,
          nowIso,
          nowIso
        );

      this.appendAuditTx(
        deviceId,
        'DEVICE_REGISTERED',
        `Registered ${name} (${platform}) with AES-256-GCM encrypted SQLite vault.`,
        nowIso
      );
    });

    return this.serializeForOwner(this.getDeviceRowOrThrow(deviceId));
  }

  async updateDeviceSettings(deviceId, updates = {}) {
    const row = this.getDeviceRowOrThrow(deviceId);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    let nextName = row.name;
    let nextLostMode = row.lost_mode;
    let nextReturnNote = row.owner_return_note;
    let nextRetention = row.retention_mode;
    let nextInterval = row.interval_seconds;
    let nextWebhookEnc = row.alert_webhook_url_enc;
    let nextSecretEnc = row.alert_webhook_secret_enc;

    if (typeof updates.name === 'string') {
      const cleaned = sanitizeText(updates.name, 60);
      if (cleaned) nextName = cleaned;
    }
    if (typeof updates.lostMode === 'boolean') {
      nextLostMode = updates.lostMode ? 1 : 0;
    }
    if (typeof updates.ownerReturnNote === 'string') {
      nextReturnNote = sanitizeText(updates.ownerReturnNote, 240);
    }
    if (updates.retentionMode === 'current_only' || updates.retentionMode === 'trail_24h') {
      nextRetention = updates.retentionMode;
    }
    if (updates.intervalSeconds !== undefined) {
      const interval = Number(updates.intervalSeconds);
      if (Number.isFinite(interval) && interval >= 30 && interval <= 3600) {
        nextInterval = Math.round(interval);
      }
    }
    if (updates.alertWebhookUrl !== undefined) {
      const check = validateWebhookUrl(updates.alertWebhookUrl, { allowLocal: this.allowLocalWebhooks });
      if (!check.ok) {
        throw new StoreError(check.error, 400, 'INVALID_WEBHOOK_URL');
      }
      nextWebhookEnc = check.url ? this.cryptoVault.encryptString(check.url) : null;
    }
    if (typeof updates.alertWebhookSecret === 'string') {
      nextSecretEnc = updates.alertWebhookSecret.trim()
        ? this.cryptoVault.encryptString(sanitizeText(updates.alertWebhookSecret, 128))
        : null;
    }

    this.db.runInTransaction(() => {
      this.db.db
        .prepare(
          `UPDATE devices SET
            name = ?, lost_mode = ?, owner_return_note = ?, retention_mode = ?,
            interval_seconds = ?, alert_webhook_url_enc = ?, alert_webhook_secret_enc = ?,
            updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextName,
          nextLostMode,
          nextReturnNote,
          nextRetention,
          nextInterval,
          nextWebhookEnc,
          nextSecretEnc,
          nowIso,
          deviceId
        );

      if (typeof updates.lostMode === 'boolean') {
        this.appendAuditTx(
          deviceId,
          updates.lostMode ? 'LOST_MODE_ENABLED' : 'LOST_MODE_CLEARED',
          `Lost mode set to ${updates.lostMode}.`,
          nowIso
        );
      }
      if (updates.retentionMode && updates.retentionMode !== row.retention_mode) {
        this.pruneRetentionTx(deviceId, nextRetention, nowMs);
        this.appendAuditTx(deviceId, 'RETENTION_UPDATED', `Retention policy switched to ${nextRetention}.`, nowIso);
      }
      if (updates.alertWebhookUrl !== undefined) {
        this.appendAuditTx(
          deviceId,
          'WEBHOOK_CONFIGURED',
          nextWebhookEnc ? 'Outbound alert webhook updated.' : 'Outbound alert webhook cleared.',
          nowIso
        );
      }
    });

    return this.serializeForOwner(this.getDeviceRowOrThrow(deviceId), nowMs);
  }

  async recordConsent(deviceId, { accepted, intervalSeconds, retentionMode } = {}) {
    const row = this.getDeviceRowOrThrow(deviceId);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (typeof accepted !== 'boolean') {
      throw new StoreError('consent.accepted boolean is required.', 400, 'INVALID_CONSENT');
    }

    const nextRetention =
      retentionMode === 'current_only' || retentionMode === 'trail_24h'
        ? retentionMode
        : row.retention_mode;
    const intervalNum = Number(intervalSeconds);
    const nextInterval =
      intervalSeconds !== undefined && Number.isFinite(intervalNum) && intervalNum >= 30 && intervalNum <= 3600
        ? Math.round(intervalNum)
        : row.interval_seconds;

    this.db.runInTransaction(() => {
      if (accepted) {
        this.db.db
          .prepare(
            `UPDATE devices SET
              consent_accepted = 1, consent_accepted_at = ?, consent_revoked_at = NULL,
              retention_mode = ?, interval_seconds = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(nowIso, nextRetention, nextInterval, nowIso, deviceId);
        this.pruneRetentionTx(deviceId, nextRetention, nowMs);
        this.appendAuditTx(
          deviceId,
          'CONSENT_ACCEPTED',
          `User granted explicit foreground tracking consent (retention=${nextRetention}, interval=${nextInterval}s).`,
          nowIso
        );
      } else {
        this.db.db
          .prepare(
            `UPDATE devices SET
              consent_accepted = 0, consent_revoked_at = ?,
              retention_mode = ?, interval_seconds = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(nowIso, nextRetention, nextInterval, nowIso, deviceId);
        this.appendAuditTx(deviceId, 'CONSENT_REVOKED', 'User revoked location sharing consent.', nowIso);
      }
    });

    return this.serializeForOwner(this.getDeviceRowOrThrow(deviceId), nowMs);
  }

  insertTelemetryPointTx(deviceId, row, telemetry, address, tsMs) {
    const tsIso = new Date(tsMs).toISOString();
    const prevRow = this.db.db
      .prepare('SELECT * FROM location_points WHERE device_id = ? ORDER BY ts_ms DESC, seq DESC LIMIT 1')
      .get(deviceId);
    const previousPoint = prevRow ? this.decodeLocationPoint(prevRow) : null;

    const nextPoint = {
      lat: telemetry.lat,
      lng: telemetry.lng,
      ts: tsIso,
      accuracyMeters: telemetry.accuracyMeters ?? null,
      batteryPct: telemetry.batteryPct ?? null,
      isCharging: telemetry.isCharging ?? null,
      speedMps: telemetry.speedMps ?? null,
      headingDeg: telemetry.headingDeg ?? null,
      source: telemetry.source || 'web-beacon',
      eventType: telemetry.eventType || 'heartbeat',
      address
    };

    const detectedAnomalies = detectTelemetryAnomalies({ previousPoint, nextPoint });

    const activeFences = this.db.db
      .prepare('SELECT id, name, center_lat AS centerLat, center_lng AS centerLng, radius_meters AS radiusMeters, mode, active, last_state AS lastState FROM geofences WHERE device_id = ? AND active = 1')
      .all(deviceId);
    const gfEval = evaluateGeofences({
      geofences: activeFences,
      lat: telemetry.lat,
      lng: telemetry.lng
    });

    for (const upd of gfEval.stateUpdates) {
      this.db.db
        .prepare('UPDATE geofences SET last_state = ? WHERE id = ?')
        .run(upd.nextState, upd.id);
    }

    this.db.db
      .prepare(
        `INSERT INTO location_points (
          device_id, ts_ms, ts_iso, event_type, source, battery_pct,
          is_charging, accuracy_meters, speed_mps, heading_deg, payload_enc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        deviceId,
        tsMs,
        tsIso,
        nextPoint.eventType,
        nextPoint.source,
        nextPoint.batteryPct,
        nextPoint.isCharging === null ? null : (nextPoint.isCharging ? 1 : 0),
        nextPoint.accuracyMeters,
        nextPoint.speedMps,
        nextPoint.headingDeg,
        this.cryptoVault.encryptJson({ lat: telemetry.lat, lng: telemetry.lng, address })
      );

    this.db.db
      .prepare('UPDATE devices SET force_offline = 0, offline_notified = 0, escalation_tier = 0, updated_at = ? WHERE id = ?')
      .run(tsIso, deviceId);

    this.pruneRetentionTx(deviceId, row.retention_mode, tsMs);

    for (const anm of detectedAnomalies) {
      this.appendAnomalyTx(deviceId, anm, tsIso);
      if (anm.kind === 'low_battery_sos') {
        this.appendAuditTx(deviceId, 'LAST_GASP_SOS', anm.summary, tsIso);
      } else if (anm.kind === 'teleport_anomaly') {
        this.appendAuditTx(deviceId, 'TELEPORT_ANOMALY', anm.summary, tsIso);
      }
    }

    for (const gfAlert of gfEval.alerts) {
      this.appendAnomalyTx(
        deviceId,
        {
          kind: 'geofence_exit',
          severity: gfAlert.severity,
          summary: gfAlert.summary,
          metadata: {
            geofenceId: gfAlert.geofenceId,
            distanceMeters: gfAlert.distanceMeters,
            radiusMeters: gfAlert.radiusMeters
          }
        },
        tsIso
      );
      this.appendAuditTx(deviceId, 'GEOFENCE_BREACH', gfAlert.summary, tsIso);
    }

    return [...detectedAnomalies, ...gfEval.alerts];
  }

  async recordLocationPing(deviceId, telemetry, { nowMs = Date.now(), geocodeOptions = {} } = {}) {
    const row = this.getDeviceRowOrThrow(deviceId);
    if (!row.consent_accepted) {
      throw new StoreError(
        'Location sharing blocked: explicit owner consent has not been granted for this device.',
        403,
        'CONSENT_REQUIRED'
      );
    }

    const address = await this.geocodeFn(telemetry.lat, telemetry.lng, {
      ...geocodeOptions,
      cacheStore: this.db,
      metrics: this.metrics
    });

    let alerts = [];
    let deliveredCommands = [];

    this.db.runInTransaction(() => {
      alerts = this.insertTelemetryPointTx(deviceId, row, telemetry, address, nowMs);
      deliveredCommands = this.deliverQueuedCommandsTx(deviceId, new Date(nowMs).toISOString());
    });

    const ownerView = this.serializeForOwner(this.getDeviceRowOrThrow(deviceId), nowMs);
    return {
      device: ownerView,
      deliveredCommands,
      alerts,
      webhookConfig: this.getWebhookConfig(row)
    };
  }

  /**
   * Ingests up to 50 buffered offline telemetry points chronologically in a single atomic transaction.
   */
  async recordLocationBatch(deviceId, rawPoints, { geocodeOptions = {} } = {}) {
    const row = this.getDeviceRowOrThrow(deviceId);
    if (!row.consent_accepted) {
      throw new StoreError(
        'Location sharing blocked: explicit owner consent has not been granted for this device.',
        403,
        'CONSENT_REQUIRED'
      );
    }

    if (!Array.isArray(rawPoints) || rawPoints.length === 0) {
      throw new StoreError('points array must contain at least 1 telemetry fix.', 400, 'EMPTY_BATCH');
    }
    if (rawPoints.length > MAX_BATCH_POINTS) {
      throw new StoreError(`Batch size exceeds maximum of ${MAX_BATCH_POINTS} points.`, 400, 'BATCH_TOO_LARGE');
    }

    const validated = [];
    const seenTs = new Set();
    let fallbackNow = Date.now();

    for (const item of rawPoints) {
      const check = validateTelemetryPayload(item);
      if (!check.ok) {
        throw new StoreError(`Batch item invalid: ${check.error}`, 400, 'INVALID_TELEMETRY');
      }
      let tsMs = item.ts ? Date.parse(item.ts) : fallbackNow;
      if (!Number.isFinite(tsMs)) tsMs = fallbackNow;
      fallbackNow = Math.max(fallbackNow + 1, tsMs + 1);
      if (seenTs.has(tsMs)) continue;
      seenTs.add(tsMs);

      const address = await this.geocodeFn(check.data.lat, check.data.lng, {
        ...geocodeOptions,
        cacheStore: this.db,
        metrics: this.metrics
      });
      validated.push({ telemetry: check.data, address, tsMs });
    }

    validated.sort((a, b) => a.tsMs - b.tsMs);

    const allAlerts = [];
    let deliveredCommands = [];

    this.db.runInTransaction(() => {
      for (const entry of validated) {
        const alerts = this.insertTelemetryPointTx(deviceId, row, entry.telemetry, entry.address, entry.tsMs);
        allAlerts.push(...alerts);
      }
      this.appendAuditTx(
        deviceId,
        'OFFLINE_BATCH_SYNCED',
        `Synced ${validated.length} buffered offline telemetry fix(es) atomically.`
      );
      deliveredCommands = this.deliverQueuedCommandsTx(deviceId);
    });

    const latestMs = validated[validated.length - 1]?.tsMs || Date.now();
    return {
      ingestedCount: validated.length,
      device: this.serializeForOwner(this.getDeviceRowOrThrow(deviceId), latestMs),
      deliveredCommands,
      alerts: allAlerts,
      webhookConfig: this.getWebhookConfig(row)
    };
  }

  queryTrail(deviceId, { fromMs = null, toMs = null, eventType = null, limit = 100 } = {}) {
    this.getDeviceRowOrThrow(deviceId);
    const clauses = ['device_id = ?'];
    const params = [deviceId];

    if (Number.isFinite(fromMs)) {
      clauses.push('ts_ms >= ?');
      params.push(fromMs);
    }
    if (Number.isFinite(toMs)) {
      clauses.push('ts_ms <= ?');
      params.push(toMs);
    }
    if (eventType) {
      clauses.push('event_type = ?');
      params.push(sanitizeText(eventType, 40));
    }

    const cappedLimit = Math.min(Math.max(Number(limit) || 50, 1), 250);
    params.push(cappedLimit);

    const rows = this.db.db
      .prepare(`SELECT * FROM location_points WHERE ${clauses.join(' AND ')} ORDER BY ts_ms DESC, seq DESC LIMIT ?`)
      .all(...params);

    return rows.reverse().map((r) => this.decodeLocationPoint(r));
  }

  /* ---------- Bidirectional Device Commands ---------- */
  deliverQueuedCommandsTx(deviceId, nowIso = new Date().toISOString()) {
    this.db.db
      .prepare("UPDATE device_commands SET status = 'expired' WHERE device_id = ? AND status = 'queued' AND expires_at <= ?")
      .run(deviceId, nowIso);

    const queued = this.db.db
      .prepare("SELECT id, command_type AS commandType, payload_json AS payloadJson, created_at AS createdAt FROM device_commands WHERE device_id = ? AND status = 'queued' ORDER BY created_at ASC")
      .all(deviceId);

    if (queued.length === 0) return [];

    const updateStmt = this.db.db.prepare(
      "UPDATE device_commands SET status = 'delivered', delivered_at = ? WHERE id = ?"
    );
    for (const cmd of queued) {
      updateStmt.run(nowIso, cmd.id);
    }

    return queued.map((c) => ({
      id: c.id,
      commandType: c.commandType,
      payload: JSON.parse(c.payloadJson || '{}'),
      createdAt: c.createdAt,
      deliveredAt: nowIso
    }));
  }

  fetchPendingCommands(deviceId) {
    this.getDeviceRowOrThrow(deviceId);
    const nowIso = new Date().toISOString();
    return this.db.runInTransaction(() => this.deliverQueuedCommandsTx(deviceId, nowIso));
  }

  queueCommand(deviceId, { commandType, message = '', ttlSeconds = 86_400 } = {}) {
    this.getDeviceRowOrThrow(deviceId);
    if (!ALLOWED_COMMANDS.has(commandType)) {
      throw new StoreError(`Unsupported commandType: ${commandType}`, 400, 'INVALID_COMMAND');
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const ttlMs = Math.min(Math.max(Number(ttlSeconds) || 86_400, 60), 7 * 86_400) * 1000;
    const expiresIso = new Date(nowMs + ttlMs).toISOString();
    const cmdId = generateId('cmd_');
    const payload = {
      message: sanitizeText(message, 200) || null
    };

    this.db.runInTransaction(() => {
      this.db.db
        .prepare(
          `INSERT INTO device_commands (id, device_id, command_type, payload_json, status, created_at, expires_at)
           VALUES (?, ?, ?, ?, 'queued', ?, ?)`
        )
        .run(cmdId, deviceId, commandType, JSON.stringify(payload), nowIso, expiresIso);

      this.appendAuditTx(deviceId, 'COMMAND_QUEUED', `Queued remote recovery command "${commandType}".`, nowIso);
    });

    return {
      command: {
        id: cmdId,
        commandType,
        payload,
        status: 'queued',
        createdAt: nowIso,
        expiresAt: expiresIso
      },
      device: this.serializeForOwner(this.getDeviceRowOrThrow(deviceId), nowMs)
    };
  }

  markCommandsDelivered(deviceId, commandIds, nowIso = new Date().toISOString()) {
    if (!Array.isArray(commandIds) || commandIds.length === 0) return;
    const stmt = this.db.db.prepare(
      "UPDATE device_commands SET status = 'delivered', delivered_at = ? WHERE id = ? AND device_id = ? AND status = 'queued'"
    );
    for (const id of commandIds) {
      stmt.run(nowIso, id, deviceId);
    }
  }

  ackCommand(deviceId, commandId, note = '') {
    this.getDeviceRowOrThrow(deviceId);
    const cmd = this.db.db
      .prepare('SELECT * FROM device_commands WHERE id = ? AND device_id = ?')
      .get(commandId, deviceId);
    if (!cmd) {
      throw new StoreError('Command not found for device.', 404, 'COMMAND_NOT_FOUND');
    }

    const nowIso = new Date().toISOString();
    this.db.runInTransaction(() => {
      this.db.db
        .prepare("UPDATE device_commands SET status = 'acked', acked_at = ? WHERE id = ?")
        .run(nowIso, commandId);

      this.appendAuditTx(
        deviceId,
        'COMMAND_ACKED',
        `Device acknowledged "${cmd.command_type}"${note ? `: ${sanitizeText(note, 100)}` : '.'}`,
        nowIso
      );
    });

    return {
      acked: true,
      commandId,
      ackedAt: nowIso,
      device: this.serializeForOwner(this.getDeviceRowOrThrow(deviceId))
    };
  }

  /* ---------- Geofences ---------- */
  addGeofence(deviceId, input) {
    this.getDeviceRowOrThrow(deviceId);
    const check = validateGeofencePayload(input);
    if (!check.ok) {
      throw new StoreError(check.error, 400, 'INVALID_GEOFENCE');
    }

    const nowIso = new Date().toISOString();
    const fenceId = generateId('gf_');
    const g = check.data;

    this.db.runInTransaction(() => {
      this.db.db
        .prepare(
          `INSERT INTO geofences (
            id, device_id, name, center_lat, center_lng, radius_meters, mode, active, last_state, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'unknown', ?)`
        )
        .run(fenceId, deviceId, g.name, g.centerLat, g.centerLng, g.radiusMeters, g.mode, nowIso);

      this.appendAuditTx(
        deviceId,
        'GEOFENCE_ADDED',
        `Added safe zone "${g.name}" (${g.radiusMeters}m radius).`,
        nowIso
      );
    });

    return this.serializeForOwner(this.getDeviceRowOrThrow(deviceId));
  }

  deleteGeofence(deviceId, geofenceId) {
    this.getDeviceRowOrThrow(deviceId);
    const existing = this.db.db
      .prepare('SELECT name FROM geofences WHERE id = ? AND device_id = ?')
      .get(geofenceId, deviceId);
    if (!existing) {
      throw new StoreError('Geofence not found.', 404, 'GEOFENCE_NOT_FOUND');
    }

    const nowIso = new Date().toISOString();
    this.db.runInTransaction(() => {
      this.db.db.prepare('DELETE FROM geofences WHERE id = ? AND device_id = ?').run(geofenceId, deviceId);
      this.appendAuditTx(deviceId, 'GEOFENCE_REMOVED', `Removed safe zone "${existing.name}".`, nowIso);
    });

    return this.serializeForOwner(this.getDeviceRowOrThrow(deviceId));
  }

  /* ---------- Emergency Responder Scoped Shares ---------- */
  async createEmergencyShare(deviceId, { label = 'Trusted Contact Share', ttlHours = 24, pin = null } = {}) {
    this.getDeviceRowOrThrow(deviceId);
    const cleanLabel = sanitizeText(label, 60) || 'Trusted Contact Share';
    const clampedHours = Math.min(Math.max(Number(ttlHours) || 24, 1), 168);
    const expiresAtMs = Date.now() + clampedHours * 3600_000;
    const token = generateToken('shr_');
    const pinHash = pin && String(pin).trim() ? await hashSecret(String(pin).trim()) : null;
    const nowIso = new Date().toISOString();

    this.db.runInTransaction(() => {
      this.db.db
        .prepare(
          `INSERT INTO emergency_shares (token, device_id, label, pin_hash, expires_at_ms, revoked, view_count, created_at)
           VALUES (?, ?, ?, ?, ?, 0, 0, ?)`
        )
        .run(token, deviceId, cleanLabel, pinHash, expiresAtMs, nowIso);

      this.appendAuditTx(
        deviceId,
        'EMERGENCY_SHARE_CREATED',
        `Created ${clampedHours}h Emergency Responder link "${cleanLabel}"${pinHash ? ' (PIN protected)' : ''}.`,
        nowIso
      );
    });

    return {
      share: {
        token,
        label: cleanLabel,
        pinProtected: Boolean(pinHash),
        expiresAt: new Date(expiresAtMs).toISOString(),
        createdAt: nowIso
      },
      device: this.serializeForOwner(this.getDeviceRowOrThrow(deviceId))
    };
  }

  revokeEmergencyShare(deviceId, shareToken) {
    this.getDeviceRowOrThrow(deviceId);
    const res = this.db.db
      .prepare('UPDATE emergency_shares SET revoked = 1 WHERE token = ? AND device_id = ?')
      .run(shareToken, deviceId);
    if (!res.changes) {
      throw new StoreError('Emergency share not found.', 404, 'SHARE_NOT_FOUND');
    }
    this.appendAuditTx(deviceId, 'EMERGENCY_SHARE_REVOKED', `Revoked Emergency Responder link (${shareToken.slice(0, 10)}...).`);
    return this.serializeForOwner(this.getDeviceRowOrThrow(deviceId));
  }

  getActiveShareRowOrThrow(shareToken, nowMs = Date.now()) {
    const share = this.db.db.prepare('SELECT * FROM emergency_shares WHERE token = ?').get(shareToken);
    if (!share || share.revoked || share.expires_at_ms <= nowMs) {
      throw new StoreError('Emergency responder share link is invalid, revoked, or expired.', 404, 'SHARE_UNAVAILABLE');
    }
    return share;
  }

  async verifyEmergencySharePin(shareToken, pin) {
    const share = this.getActiveShareRowOrThrow(shareToken);
    if (!share.pin_hash) return true;
    return verifySecret(String(pin || ''), share.pin_hash);
  }

  serializeForResponder(shareToken, { unlocked = false, nowMs = Date.now() } = {}) {
    const share = this.getActiveShareRowOrThrow(shareToken, nowMs);
    const row = this.getDeviceRowOrThrow(share.device_id);

    if (share.pin_hash && !unlocked) {
      return {
        locked: true,
        requiresPin: true,
        shareLabel: share.label,
        deviceLabel: row.name,
        platform: row.platform,
        expiresAt: new Date(share.expires_at_ms).toISOString()
      };
    }

    this.db.db.prepare('UPDATE emergency_shares SET view_count = view_count + 1 WHERE token = ?').run(shareToken);
    const ownerView = this.serializeForOwner(row, nowMs);

    return {
      locked: false,
      requiresPin: Boolean(share.pin_hash),
      shareLabel: share.label,
      expiresAt: new Date(share.expires_at_ms).toISOString(),
      device: {
        id: ownerView.id,
        name: ownerView.name,
        platform: ownerView.platform,
        status: ownerView.status,
        lostMode: ownerView.lostMode,
        lastLocation: ownerView.lastLocation,
        trail: ownerView.trail,
        geofences: ownerView.geofences,
        recoveryZone: ownerView.recoveryZone,
        intelligence: ownerView.intelligence,
        finderReports: ownerView.finderReports,
        updatedAt: ownerView.updatedAt
      }
    };
  }

  /* ---------- Token Rotation & Vault Master Re-Keying ---------- */
  rotateBeaconToken(deviceId) {
    this.getDeviceRowOrThrow(deviceId);
    const newToken = generateToken('etb_');
    const nowIso = new Date().toISOString();

    this.db.runInTransaction(() => {
      this.db.db
        .prepare('UPDATE devices SET beacon_token_hash = ?, beacon_token_enc = ?, updated_at = ? WHERE id = ?')
        .run(hashToken(newToken), this.cryptoVault.encryptString(newToken), nowIso, deviceId);
      this.appendAuditTx(deviceId, 'BEACON_TOKEN_ROTATED', 'Rotated device beacon bearer token.', nowIso);
    });

    return this.serializeForOwner(this.getDeviceRowOrThrow(deviceId));
  }

  rotateFinderCode(deviceId) {
    this.getDeviceRowOrThrow(deviceId);
    const newCode = generateToken('find_').slice(0, 18);
    const nowIso = new Date().toISOString();

    this.db.runInTransaction(() => {
      this.db.db
        .prepare('UPDATE devices SET finder_code = ?, updated_at = ? WHERE id = ?')
        .run(newCode, nowIso, deviceId);
      this.appendAuditTx(deviceId, 'FINDER_CODE_ROTATED', 'Rotated Lock-Screen QR finder drop-off code.', nowIso);
    });

    return this.serializeForOwner(this.getDeviceRowOrThrow(deviceId));
  }

  /**
   * Generates (or derives from `envSecret`) a 256-bit master key and atomically re-encrypts
   * all AES-256-GCM envelopes in SQLite.
   */
  async rekeyVault({ envSecret = '' } = {}) {
    const hasEnvSecret = Boolean(String(envSecret || '').trim());
    const newKey = hasEnvSecret
      ? await loadOrCreateMasterKey({ envSecret })
      : crypto.randomBytes(32);
    const nextVault = new CryptoVault(newKey);
    const nowIso = new Date().toISOString();
    let reEncryptedRows = 0;

    this.db.runInTransaction(() => {
      const devices = this.db.db.prepare('SELECT id, beacon_token_enc, alert_webhook_url_enc, alert_webhook_secret_enc FROM devices').all();
      const updDevice = this.db.db.prepare(
        'UPDATE devices SET beacon_token_enc = ?, alert_webhook_url_enc = ?, alert_webhook_secret_enc = ? WHERE id = ?'
      );
      for (const d of devices) {
        updDevice.run(
          this.cryptoVault.reEncryptEnvelope(d.beacon_token_enc, nextVault),
          this.cryptoVault.reEncryptEnvelope(d.alert_webhook_url_enc, nextVault),
          this.cryptoVault.reEncryptEnvelope(d.alert_webhook_secret_enc, nextVault),
          d.id
        );
        reEncryptedRows += 1;
      }

      const points = this.db.db.prepare('SELECT seq, payload_enc FROM location_points').all();
      const updPt = this.db.db.prepare('UPDATE location_points SET payload_enc = ? WHERE seq = ?');
      for (const pt of points) {
        updPt.run(this.cryptoVault.reEncryptEnvelope(pt.payload_enc, nextVault), pt.seq);
        reEncryptedRows += 1;
      }

      const reports = this.db.db.prepare('SELECT seq, payload_enc FROM finder_reports').all();
      const updRep = this.db.db.prepare('UPDATE finder_reports SET payload_enc = ? WHERE seq = ?');
      for (const r of reports) {
        updRep.run(this.cryptoVault.reEncryptEnvelope(r.payload_enc, nextVault), r.seq);
        reEncryptedRows += 1;
      }

      const webhooks = this.db.db.prepare('SELECT id, url_enc, secret_enc FROM webhook_deliveries').all();
      const updWh = this.db.db.prepare('UPDATE webhook_deliveries SET url_enc = ?, secret_enc = ? WHERE id = ?');
      for (const w of webhooks) {
        updWh.run(
          this.cryptoVault.reEncryptEnvelope(w.url_enc, nextVault),
          this.cryptoVault.reEncryptEnvelope(w.secret_enc, nextVault),
          w.id
        );
        reEncryptedRows += 1;
      }

      this.cryptoVault = nextVault;
      for (const d of devices) {
        this.appendAuditTx(d.id, 'VAULT_MASTER_KEY_ROTATED', `Re-encrypted vault records under new 256-bit key (${reEncryptedRows} rows).`, nowIso);
      }
    });

    if (this.keyFilePath && !hasEnvSecret) {
      await fs.mkdir(path.dirname(this.keyFilePath), { recursive: true });
      const tmpKey = `${this.keyFilePath}.tmp`;
      await fs.writeFile(tmpKey, `${newKey.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmpKey, this.keyFilePath);
    }

    return {
      rotated: true,
      reEncryptedRows,
      rotatedAt: nowIso
    };
  }

  /* ---------- Webhook Outbox ---------- */
  enqueueWebhookDelivery(deviceId, webhookConfig, eventName, data, nowMs = Date.now()) {
    const id = generateId('whd_');
    const nowIso = new Date(nowMs).toISOString();
    const payloadJson = JSON.stringify({
      id,
      event: eventName,
      timestamp: nowIso,
      data
    });
    const urlEnc = this.cryptoVault.encryptString(webhookConfig.url);
    const secretEnc = webhookConfig.secret ? this.cryptoVault.encryptString(webhookConfig.secret) : null;

    this.db.db
      .prepare(
        `INSERT INTO webhook_deliveries (
          id, device_id, event_name, url_enc, secret_enc, payload_json,
          status, attempts, max_attempts, next_retry_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, 4, ?, ?, ?)`
      )
      .run(id, deviceId, eventName, urlEnc, secretEnc, payloadJson, nowMs, nowIso, nowIso);

    return {
      id,
      deviceId,
      eventName,
      url: webhookConfig.url,
      secret: webhookConfig.secret || null,
      payloadJson,
      attempts: 0,
      maxAttempts: 4
    };
  }

  getDueWebhookDeliveries(nowMs = Date.now(), limit = 10) {
    const rows = this.db.db
      .prepare("SELECT * FROM webhook_deliveries WHERE status = 'pending' AND next_retry_ms <= ? ORDER BY next_retry_ms ASC LIMIT ?")
      .all(nowMs, limit);

    return rows.map((r) => ({
      id: r.id,
      deviceId: r.device_id,
      eventName: r.event_name,
      url: this.cryptoVault.decryptString(r.url_enc),
      secret: r.secret_enc ? this.cryptoVault.decryptString(r.secret_enc) : null,
      payloadJson: r.payload_json,
      attempts: r.attempts,
      maxAttempts: r.max_attempts
    }));
  }

  markWebhookDelivered(deliveryId, statusCode, attempts, nowMs = Date.now()) {
    this.db.db
      .prepare(
        "UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, last_status_code = ?, last_error = NULL, updated_at = ? WHERE id = ?"
      )
      .run(attempts, statusCode, new Date(nowMs).toISOString(), deliveryId);
  }

  markWebhookRetryOrDeadLetter(deliveryId, attempts, maxAttempts, statusCode, errorMsg, nowMs = Date.now()) {
    const exhausted = attempts >= maxAttempts;
    const nextStatus = exhausted ? 'dead_letter' : 'pending';
    const backoffMs = 5_000 * Math.pow(3, Math.max(0, attempts - 1));
    this.db.db
      .prepare(
        `UPDATE webhook_deliveries SET
          status = ?, attempts = ?, next_retry_ms = ?, last_status_code = ?, last_error = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextStatus,
        attempts,
        nowMs + backoffMs,
        statusCode ?? null,
        sanitizeText(String(errorMsg || 'Delivery failed'), 200),
        new Date(nowMs).toISOString(),
        deliveryId
      );
    return nextStatus;
  }

  listWebhookDeliveries(deviceId, limit = 20) {
    return this.db.db
      .prepare(
        `SELECT id, event_name AS eventName, status, attempts, max_attempts AS maxAttempts,
                last_status_code AS lastStatusCode, last_error AS lastError, created_at AS createdAt, updated_at AS updatedAt
         FROM webhook_deliveries WHERE device_id = ? ORDER BY created_at DESC LIMIT ?`
      )
      .all(deviceId, limit)
      .map((w) => ({ ...w }));
  }

  retryWebhookDelivery(deliveryId, optionsOrNowMs = {}) {
    const isNum = typeof optionsOrNowMs === 'number';
    const ownerUid = isNum ? null : (optionsOrNowMs?.ownerUid || null);
    const nowMs = isNum ? optionsOrNowMs : (optionsOrNowMs?.nowMs ?? Date.now());
    const row = this.db.db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(deliveryId);
    if (!row) {
      throw new StoreError('Webhook delivery record not found.', 404, 'DELIVERY_NOT_FOUND');
    }
    if (ownerUid) {
      this.getDeviceRowOrThrow(row.device_id, ownerUid);
    }
    this.db.db
      .prepare("UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_retry_ms = ?, updated_at = ? WHERE id = ?")
      .run(nowMs, new Date(nowMs).toISOString(), deliveryId);
    return {
      id: row.id,
      deviceId: row.device_id,
      eventName: row.event_name,
      url: this.cryptoVault.decryptString(row.url_enc),
      secret: row.secret_enc ? this.cryptoVault.decryptString(row.secret_enc) : null,
      payloadJson: row.payload_json,
      attempts: 0,
      maxAttempts: row.max_attempts
    };
  }

  /* ---------- Finder Reports & Scenarios ---------- */
  async recordFinderReport(finderCode, { finderNote, contactHint, lat, lng, geocodeOptions = {} } = {}) {
    const row = this.getDeviceRowByFinderCodeOrThrow(finderCode);
    const nowIso = new Date().toISOString();

    const cleanNote = sanitizeText(finderNote, 280);
    const cleanContact = sanitizeText(contactHint, 120);
    const hasCoords = lat !== undefined && lat !== null && lng !== undefined && lng !== null && lat !== '' && lng !== '';

    let coords = null;
    let address = null;

    if (hasCoords) {
      const nLat = Number(lat);
      const nLng = Number(lng);
      if (!Number.isFinite(nLat) || nLat < -90 || nLat > 90 || !Number.isFinite(nLng) || nLng < -180 || nLng > 180) {
        throw new StoreError('Finder coordinates are out of valid WGS84 bounds.', 400, 'INVALID_COORDS');
      }
      coords = { lat: Number(nLat.toFixed(6)), lng: Number(nLng.toFixed(6)) };
      address = await this.geocodeFn(coords.lat, coords.lng, {
        ...geocodeOptions,
        cacheStore: this.db,
        metrics: this.metrics
      });
    }

    if (!cleanNote && !coords) {
      throw new StoreError('Please include either a drop-off location pin or a message for the owner.', 400, 'EMPTY_FINDER_REPORT');
    }

    const reportId = generateId('fnd_');
    const payload = {
      finderNote: cleanNote || 'Good Samaritan shared a pickup GPS pin.',
      contactHint: cleanContact || null,
      lat: coords ? coords.lat : null,
      lng: coords ? coords.lng : null,
      address
    };

    this.db.runInTransaction(() => {
      this.db.db
        .prepare(
          `INSERT INTO finder_reports (id, device_id, ts_iso, payload_enc, status)
           VALUES (?, ?, ?, ?, 'new')`
        )
        .run(reportId, row.id, nowIso, this.cryptoVault.encryptJson(payload));

      this.db.db
        .prepare('UPDATE devices SET lost_mode = 1, updated_at = ? WHERE id = ?')
        .run(nowIso, row.id);

      this.appendAnomalyTx(
        row.id,
        {
          kind: 'finder_handoff',
          severity: 'info',
          summary: `Good Samaritan reported device (${reportId}): ${payload.finderNote}`,
          metadata: { reportId }
        },
        nowIso
      );
      this.appendAuditTx(row.id, 'FINDER_REPORT_RECEIVED', `Good Samaritan submitted a safe drop-off report (${reportId}).`, nowIso);
    });

    return {
      deviceId: row.id,
      ownerView: this.serializeForOwner(this.getDeviceRowOrThrow(row.id)),
      webhookConfig: this.getWebhookConfig(row),
      finderReceipt: {
        reportId,
        receivedAt: nowIso,
        deviceLabel: row.name
      }
    };
  }

  async simulateScenario(deviceId, action, { geocodeOptions = {} } = {}) {
    const row = this.getDeviceRowOrThrow(deviceId);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (action === 'reset_demo') {
      const trail = buildSeedTrail(nowMs);
      this.db.runInTransaction(() => {
        this.db.db.prepare('DELETE FROM location_points WHERE device_id = ?').run(deviceId);
        this.db.db.prepare('DELETE FROM finder_reports WHERE device_id = ?').run(deviceId);
        this.db.db.prepare('DELETE FROM anomaly_events WHERE device_id = ?').run(deviceId);
        for (const pt of trail) {
          this.db.db
            .prepare(
              `INSERT INTO location_points (
                device_id, ts_ms, ts_iso, event_type, source, battery_pct,
                is_charging, accuracy_meters, speed_mps, heading_deg, payload_enc
              ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
            )
            .run(
              deviceId,
              pt.tsMs,
              pt.ts,
              pt.eventType,
              pt.source,
              pt.batteryPct,
              pt.accuracyMeters,
              pt.speedMps,
              pt.headingDeg,
              this.cryptoVault.encryptJson({ lat: pt.lat, lng: pt.lng, address: pt.address })
            );
        }
        this.db.db
          .prepare("UPDATE devices SET force_offline = 0, offline_notified = 0, escalation_tier = 0, consent_accepted = 1, retention_mode = 'trail_24h', updated_at = ? WHERE id = ?")
          .run(nowIso, deviceId);
        this.appendAuditTx(deviceId, 'DEMO_RESET', 'Simulated scenario reset to active movement baseline.', nowIso);
      });
      return this.serializeForOwner(this.getDeviceRowOrThrow(deviceId), nowMs);
    }

    const currentView = this.serializeForOwner(row, nowMs);
    const anchor = currentView.lastLocation || {
      lat: 17.44418,
      lng: 78.37692,
      batteryPct: 35,
      headingDeg: 52,
      speedMps: 1.8
    };

    if (!row.consent_accepted) {
      await this.recordConsent(deviceId, { accepted: true });
    }

    if (action === 'step_move') {
      const heading = Number.isFinite(anchor.headingDeg) ? (anchor.headingDeg + 8) % 360 : 55;
      const next = destinationPoint(anchor.lat, anchor.lng, heading, 165);
      const res = await this.recordLocationPing(
        deviceId,
        {
          lat: next.lat,
          lng: next.lng,
          accuracyMeters: 12,
          batteryPct: Math.max(8, (anchor.batteryPct ?? 40) - 4),
          isCharging: false,
          speedMps: 2.6,
          headingDeg: heading,
          source: 'simulator',
          eventType: 'heartbeat'
        },
        { nowMs, geocodeOptions }
      );
      return res.device;
    }

    if (action === 'last_gasp_sos') {
      const heading = Number.isFinite(anchor.headingDeg) ? anchor.headingDeg : 55;
      const next = destinationPoint(anchor.lat, anchor.lng, heading, 120);
      const res = await this.recordLocationPing(
        deviceId,
        {
          lat: next.lat,
          lng: next.lng,
          accuracyMeters: 9,
          batteryPct: 4,
          isCharging: false,
          speedMps: anchor.speedMps ?? 2.8,
          headingDeg: heading,
          source: 'simulator',
          eventType: 'last_gasp_sos'
        },
        { nowMs, geocodeOptions }
      );
      return res.device;
    }

    if (action === 'go_offline') {
      if (!currentView.lastLocation) {
        await this.simulateScenario(deviceId, 'step_move', { geocodeOptions });
      }
      this.db.runInTransaction(() => {
        this.db.db
          .prepare('UPDATE devices SET force_offline = 1, offline_notified = 1, updated_at = ? WHERE id = ?')
          .run(nowIso, deviceId);
        this.appendAnomalyTx(
          deviceId,
          {
            kind: 'offline_watch_triggered',
            severity: 'medium',
            summary: 'Device went offline. Dead-reckoning recovery search zone computed from last trajectory.'
          },
          nowIso
        );
        this.appendAuditTx(
          deviceId,
          'SIGNAL_LOST_OFFLINE',
          'Device went offline. Dead-reckoning recovery search zone computed from last trajectory.',
          nowIso
        );
      });
      return this.serializeForOwner(this.getDeviceRowOrThrow(deviceId), nowMs);
    }

    if (action === 'finder_dropoff') {
      const heading = Number.isFinite(anchor.headingDeg) ? anchor.headingDeg : 55;
      const pin = destinationPoint(anchor.lat, anchor.lng, heading, 190);
      const result = await this.recordFinderReport(row.finder_code, {
        finderNote: 'Found near café security counter. Safe with front desk manager.',
        contactHint: 'Front Desk Ext 104',
        lat: pin.lat,
        lng: pin.lng,
        geocodeOptions
      });
      return result.ownerView;
    }

    throw new StoreError(`Unknown simulation action: ${action}`, 400, 'UNKNOWN_SIMULATION');
  }

  /* ---------- Maintenance & Escalation Watchdog Sweep ---------- */
  runMaintenanceSweep(nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    let prunedPoints = 0;
    let expiredCommands = 0;
    const newlyOfflineIds = [];
    const escalatedIds = [];

    this.db.runInTransaction(() => {
      const cmdRes = this.db.db
        .prepare("UPDATE device_commands SET status = 'expired' WHERE status = 'queued' AND expires_at <= ?")
        .run(nowIso);
      expiredCommands = Number(cmdRes.changes || 0);

      const rows = this.db.db.prepare('SELECT * FROM devices').all();
      for (const row of rows) {
        prunedPoints += this.pruneRetentionTx(row.id, row.retention_mode, nowMs);

        if (!row.consent_accepted) continue;
        const lastRow = this.db.db
          .prepare('SELECT ts_ms FROM location_points WHERE device_id = ? ORDER BY ts_ms DESC, seq DESC LIMIT 1')
          .get(row.id);
        if (!lastRow) continue;

        const staleMs = Math.max((row.interval_seconds || 300) * 2.5, 900) * 1000;
        const silentMs = nowMs - lastRow.ts_ms;

        if (silentMs > staleMs && !row.offline_notified) {
          this.db.db
            .prepare('UPDATE devices SET offline_notified = 1, updated_at = ? WHERE id = ?')
            .run(nowIso, row.id);
          const summary = `Watchdog detected missed heartbeat (> ${Math.round(staleMs / 60_000)}m silent). Activated dead-reckoning recovery zone.`;
          this.appendAnomalyTx(row.id, { kind: 'offline_watch_triggered', severity: 'medium', summary }, nowIso);
          this.appendAuditTx(row.id, 'WATCHDOG_OFFLINE_DETECTED', summary, nowIso);
          newlyOfflineIds.push(row.id);
        }

        // Tier-2 Dead-Man's Switch Escalation after 3x stale window (> 45m by default)
        if (silentMs > staleMs * 3 && (row.escalation_tier || 0) < 1) {
          this.db.db
            .prepare('UPDATE devices SET escalation_tier = 1, lost_mode = 1, updated_at = ? WHERE id = ?')
            .run(nowIso, row.id);
          const escSummary = `Dead-Man Playbook Escalation (Tier 1): Device silent > ${Math.round((staleMs * 3) / 60_000)}m — Lost Mode auto-activated.`;
          this.appendAnomalyTx(row.id, { kind: 'playbook_escalated', severity: 'critical', summary: escSummary }, nowIso);
          this.appendAuditTx(row.id, 'PLAYBOOK_ESCALATED_LOST_MODE', escSummary, nowIso);
          escalatedIds.push(row.id);
        }
      }
    });

    const newlyOfflineDevices = newlyOfflineIds.map((id) => {
      const row = this.getDeviceRowOrThrow(id);
      return {
        device: this.serializeForOwner(row, nowMs),
        webhookConfig: this.getWebhookConfig(row)
      };
    });

    const escalatedDevices = escalatedIds.map((id) => {
      const row = this.getDeviceRowOrThrow(id);
      return {
        device: this.serializeForOwner(row, nowMs),
        webhookConfig: this.getWebhookConfig(row)
      };
    });

    return {
      prunedPoints,
      expiredCommands,
      newlyOfflineDevices,
      escalatedDevices
    };
  }

  /* ---------- Integrity, Export & GDPR Erasure ---------- */
  verifyAuditChain(deviceId) {
    this.getDeviceRowOrThrow(deviceId);
    const entries = this.db.db
      .prepare('SELECT id, device_id AS deviceId, ts, action, detail, prev_hash AS prevHash, entry_hash AS entryHash FROM audit_logs WHERE device_id = ? ORDER BY seq ASC')
      .all(deviceId)
      .map((e) => ({ ...e }));

    const result = this.cryptoVault.verifyAuditChain(entries);
    return {
      deviceId,
      ...result
    };
  }

  exportDeviceData(deviceId, format = 'json') {
    const row = this.getDeviceRowOrThrow(deviceId);
    const view = this.serializeForOwner(row);

    if (format === 'geojson') {
      return {
        contentType: 'application/geo+json; charset=utf-8',
        filename: `echotrace-${deviceId}-trail.geojson`,
        body: JSON.stringify(buildTrailGeoJson(view), null, 2)
      };
    }

    if (format === 'gpx') {
      return {
        contentType: 'application/gpx+xml; charset=utf-8',
        filename: `echotrace-${deviceId}-trail.gpx`,
        body: buildTrailGpx(view)
      };
    }

    if (format === 'csv') {
      return {
        contentType: 'text/csv; charset=utf-8',
        filename: `echotrace-${deviceId}-trail.csv`,
        body: buildTrailCsv(view)
      };
    }

    const auditVerification = this.verifyAuditChain(deviceId);
    const jsonPayload = {
      exportedAt: new Date().toISOString(),
      privacyNotice: 'GDPR/CCPA portable location export generated by EchoTrace Recovery Vault.',
      auditIntegrity: auditVerification,
      device: {
        id: view.id,
        name: view.name,
        platform: view.platform,
        uid: view.uid,
        retentionMode: view.retentionMode,
        lostMode: view.lostMode,
        createdAt: view.createdAt,
        updatedAt: view.updatedAt
      },
      consentLedger: view.consent,
      lastLocation: view.lastLocation,
      trail: view.trail,
      intelligence: view.intelligence,
      geofences: view.geofences,
      anomalies: view.anomalies,
      finderReports: view.finderReports,
      auditLog: view.auditLog
    };

    return {
      contentType: 'application/json; charset=utf-8',
      filename: `echotrace-${deviceId}-gdpr-export.json`,
      body: JSON.stringify(jsonPayload, null, 2)
    };
  }

  async eraseDeviceLocationData(deviceId) {
    this.getDeviceRowOrThrow(deviceId);
    const nowIso = new Date().toISOString();

    this.db.runInTransaction(() => {
      this.db.db.prepare('DELETE FROM location_points WHERE device_id = ?').run(deviceId);
      this.db.db.prepare('DELETE FROM finder_reports WHERE device_id = ?').run(deviceId);
      this.db.db.prepare('DELETE FROM anomaly_events WHERE device_id = ?').run(deviceId);
      this.db.db.prepare("UPDATE geofences SET last_state = 'unknown' WHERE device_id = ?").run(deviceId);
      this.db.db
        .prepare('UPDATE devices SET force_offline = 0, offline_notified = 0, escalation_tier = 0, updated_at = ? WHERE id = ?')
        .run(nowIso, deviceId);
      this.appendAuditTx(
        deviceId,
        'GDPR_LOCATION_DATA_ERASED',
        'Owner erased all stored coordinates, trail history, anomalies, and finder reports.',
        nowIso
      );
    });

    return this.serializeForOwner(this.getDeviceRowOrThrow(deviceId));
  }

  async deleteDevice(deviceId, ownerUid = null) {
    const row = this.getDeviceRowOrThrow(deviceId, ownerUid);
    this.db.db.prepare('DELETE FROM devices WHERE id = ?').run(deviceId);
    return { deleted: true, deviceId, uid: row.uid };
  }
}
