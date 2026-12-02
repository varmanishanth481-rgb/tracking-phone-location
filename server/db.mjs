import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  uid TEXT NOT NULL,
  is_demo INTEGER NOT NULL DEFAULT 0,
  retention_mode TEXT NOT NULL DEFAULT 'trail_24h',
  lost_mode INTEGER NOT NULL DEFAULT 0,
  force_offline INTEGER NOT NULL DEFAULT 0,
  owner_return_note TEXT NOT NULL,
  beacon_token_hash TEXT NOT NULL,
  beacon_token_enc TEXT NOT NULL,
  finder_code TEXT NOT NULL UNIQUE,
  consent_accepted INTEGER NOT NULL DEFAULT 0,
  consent_accepted_at TEXT,
  consent_revoked_at TEXT,
  consent_purpose TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL DEFAULT 300,
  alert_webhook_url_enc TEXT,
  alert_webhook_secret_enc TEXT,
  offline_notified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS location_points (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ts_ms INTEGER NOT NULL,
  ts_iso TEXT NOT NULL,
  event_type TEXT NOT NULL,
  source TEXT NOT NULL,
  battery_pct INTEGER,
  is_charging INTEGER,
  accuracy_meters REAL,
  speed_mps REAL,
  heading_deg REAL,
  payload_enc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_location_device_ts ON location_points(device_id, ts_ms DESC, seq DESC);

CREATE TABLE IF NOT EXISTS geofences (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  center_lat REAL NOT NULL,
  center_lng REAL NOT NULL,
  radius_meters INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'safe_zone',
  active INTEGER NOT NULL DEFAULT 1,
  last_state TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_geofences_device ON geofences(device_id);

CREATE TABLE IF NOT EXISTS device_commands (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  command_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  acked_at TEXT,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_commands_device_status ON device_commands(device_id, status, created_at);

CREATE TABLE IF NOT EXISTS finder_reports (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ts_iso TEXT NOT NULL,
  payload_enc TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new'
);
CREATE INDEX IF NOT EXISTS idx_finder_device_seq ON finder_reports(device_id, seq DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ts TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_device_seq ON audit_logs(device_id, seq ASC);

CREATE TABLE IF NOT EXISTS anomaly_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ts_iso TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  summary TEXT NOT NULL,
  metadata_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_anomaly_device_seq ON anomaly_events(device_id, seq DESC);

CREATE TABLE IF NOT EXISTS geocode_cache (
  grid_key TEXT PRIMARY KEY,
  address_json TEXT NOT NULL,
  provider TEXT NOT NULL,
  updated_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS emergency_shares (
  token TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  pin_hash TEXT,
  expires_at_ms INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  view_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shares_device ON emergency_shares(device_id);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  event_name TEXT NOT NULL,
  url_enc TEXT NOT NULL,
  secret_enc TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 4,
  next_retry_ms INTEGER NOT NULL,
  last_status_code INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_outbox_pending ON webhook_deliveries(status, next_retry_ms);
`;

export class VaultDatabase {
  constructor(dbFile = ':memory:') {
    this.dbFile = dbFile;
    if (dbFile !== ':memory:') {
      fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    }
    this.db = new DatabaseSync(dbFile);
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (dbFile !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
    }
    this.db.exec(SCHEMA_SQL);
    this.recordMigration(1);
    this.applyMigrationV2();
    this.applyMigrationV3();
    this.closed = false;
  }

  applyMigrationV2() {
    const cols = this.db.prepare('PRAGMA table_info(devices)').all();
    const hasEscalation = cols.some((c) => c.name === 'escalation_tier');
    if (!hasEscalation) {
      this.db.exec('ALTER TABLE devices ADD COLUMN escalation_tier INTEGER NOT NULL DEFAULT 0;');
    }
    this.recordMigration(2);
  }

  applyMigrationV3() {
    const userCols = this.db.prepare('PRAGMA table_info(users)').all();
    if (!userCols.some((c) => c.name === 'email')) {
      this.db.exec('ALTER TABLE users ADD COLUMN email TEXT;');
    }
    if (!userCols.some((c) => c.name === 'display_name')) {
      this.db.exec('ALTER TABLE users ADD COLUMN display_name TEXT;');
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique ON users(email) WHERE email IS NOT NULL;');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_devices_uid ON devices(uid, created_at);');
    this.recordMigration(3);
  }

  recordMigration(version) {
    const existing = this.db
      .prepare('SELECT version FROM schema_migrations WHERE version = ?')
      .get(version);
    if (!existing) {
      this.db
        .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(version, new Date().toISOString());
    }
  }

  runInTransaction(fn) {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback errors if connection already rolled back.
      }
      throw err;
    }
  }

  getGeocodeCache(gridKey, maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
    const row = this.db
      .prepare('SELECT address_json, updated_ms FROM geocode_cache WHERE grid_key = ?')
      .get(gridKey);
    if (!row) return null;
    if (Date.now() - row.updated_ms > maxAgeMs) {
      this.db.prepare('DELETE FROM geocode_cache WHERE grid_key = ?').run(gridKey);
      return null;
    }
    try {
      return JSON.parse(row.address_json);
    } catch {
      return null;
    }
  }

  setGeocodeCache(gridKey, addressObj) {
    this.db
      .prepare(
        `INSERT INTO geocode_cache (grid_key, address_json, provider, updated_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(grid_key) DO UPDATE SET
           address_json = excluded.address_json,
           provider = excluded.provider,
           updated_ms = excluded.updated_ms`
      )
      .run(gridKey, JSON.stringify(addressObj), addressObj.provider || 'unknown', Date.now());
  }

  async backupTo(destPath) {
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    await backup(this.db, destPath);
    const stat = await fsp.stat(destPath);
    return { path: destPath, sizeBytes: stat.size };
  }

  getStats({ ownerUid = null } = {}) {
    const countScoped = (table, extraWhere = '') => {
      if (!ownerUid) {
        return this.db.prepare(`SELECT COUNT(*) AS c FROM ${table} t ${extraWhere}`).get().c;
      }
      const whereClause = extraWhere ? `${extraWhere} AND d.uid = ?` : 'WHERE d.uid = ?';
      return this.db
        .prepare(`SELECT COUNT(*) AS c FROM ${table} t JOIN devices d ON d.id = t.device_id ${whereClause}`)
        .get(ownerUid).c;
    };

    const counts = {
      devices: ownerUid
        ? this.db.prepare('SELECT COUNT(*) AS c FROM devices WHERE uid = ?').get(ownerUid).c
        : this.db.prepare('SELECT COUNT(*) AS c FROM devices').get().c,
      locationPoints: countScoped('location_points'),
      geofences: countScoped('geofences'),
      pendingCommands: countScoped('device_commands', "WHERE t.status = 'queued'"),
      finderReports: countScoped('finder_reports'),
      auditLogs: countScoped('audit_logs'),
      anomalies: countScoped('anomaly_events'),
      geocodeCacheEntries: this.db.prepare('SELECT COUNT(*) AS c FROM geocode_cache').get().c,
      emergencyShares: countScoped('emergency_shares', 'WHERE t.revoked = 0'),
      webhookOutboxPending: countScoped('webhook_deliveries', "WHERE t.status = 'pending'"),
      webhookDeadLetters: countScoped('webhook_deliveries', "WHERE t.status = 'dead_letter'"),
      users: ownerUid ? 1 : this.db.prepare('SELECT COUNT(*) AS c FROM users').get().c
    };

    let dbSizeBytes = 0;
    if (this.dbFile !== ':memory:') {
      try {
        dbSizeBytes = fs.statSync(this.dbFile).size;
      } catch {
        dbSizeBytes = 0;
      }
    }

    return {
      engine: 'node:sqlite',
      journalMode: this.db.prepare('PRAGMA journal_mode').get().journal_mode,
      dbSizeBytes,
      counts
    };
  }

  close() {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
