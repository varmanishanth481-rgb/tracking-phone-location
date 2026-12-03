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
    this.applyMigrationV4();
    this.applyMigrationV5();
    this.applyMigrationV6();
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

  applyMigrationV4() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tenants (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        tier TEXT NOT NULL DEFAULT 'personal',
        isolation_mode TEXT NOT NULL DEFAULT 'strict',
        owner_user_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tenant_memberships (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'device_owner',
        status TEXT NOT NULL DEFAULT 'active',
        invited_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(tenant_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_memberships_user ON tenant_memberships(user_id, tenant_id);

      CREATE TABLE IF NOT EXISTS user_mfa (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        totp_secret_enc TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        verified_at TEXT,
        last_used_step INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mfa_backup_codes (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mfa_backup_user ON mfa_backup_codes(user_id, used_at);

      CREATE TABLE IF NOT EXISTS user_vaults (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL,
        key_version INTEGER NOT NULL DEFAULT 1,
        dek_wrapped TEXT NOT NULL,
        x25519_public_key TEXT NOT NULL,
        x25519_private_key_wrapped TEXT NOT NULL,
        profile_enc TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_user_vaults_tenant ON user_vaults(tenant_id, user_id);

      CREATE TABLE IF NOT EXISTS personal_vault_entries (
        id TEXT PRIMARY KEY,
        vault_id TEXT NOT NULL REFERENCES user_vaults(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'note',
        payload_enc TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pve_vault ON personal_vault_entries(vault_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS device_recovery_tags (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL,
        owner_uid TEXT NOT NULL,
        tag_type TEXT NOT NULL DEFAULT 'custom_tag',
        tag_hash TEXT NOT NULL UNIQUE,
        hint_enc TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_recovery_tags_device ON device_recovery_tags(device_id);
      CREATE INDEX IF NOT EXISTS idx_recovery_tags_hash ON device_recovery_tags(tag_hash);

      CREATE TABLE IF NOT EXISTS public_lost_reports (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        tracking_code TEXT NOT NULL UNIQUE,
        claim_secret_hash TEXT NOT NULL,
        report_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'received',
        matched_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
        matched_tenant_id TEXT,
        matched_vault_id TEXT,
        identifier_hash TEXT,
        coarse_area TEXT,
        device_category TEXT NOT NULL DEFAULT 'phone',
        payload_enc TEXT NOT NULL,
        ts_iso TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_public_reports_tracking ON public_lost_reports(tracking_code);
      CREATE INDEX IF NOT EXISTS idx_public_reports_identifier ON public_lost_reports(identifier_hash);
      CREATE INDEX IF NOT EXISTS idx_public_reports_device ON public_lost_reports(matched_device_id, seq DESC);
    `);

    const devCols = this.db.prepare('PRAGMA table_info(devices)').all();
    const ensureDevCol = (name, sqlType) => {
      if (!devCols.some((c) => c.name === name)) {
        this.db.exec(`ALTER TABLE devices ADD COLUMN ${name} ${sqlType};`);
      }
    };
    ensureDevCol('tenant_id', "TEXT NOT NULL DEFAULT 'tenant-local'");
    ensureDevCol('vault_id', 'TEXT');
    ensureDevCol('public_alert_enabled', 'INTEGER NOT NULL DEFAULT 0');
    ensureDevCol('public_alert_id', 'TEXT');
    ensureDevCol('public_coarse_area', 'TEXT');
    ensureDevCol('public_category', "TEXT NOT NULL DEFAULT 'phone'");
    ensureDevCol('public_reward_hint', 'TEXT');
    ensureDevCol('public_alert_published_at', 'TEXT');

    this.db.exec('CREATE INDEX IF NOT EXISTS idx_devices_tenant_uid ON devices(tenant_id, uid, created_at);');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_public_alert ON devices(public_alert_id) WHERE public_alert_id IS NOT NULL;');

    const nowIso = new Date().toISOString();
    const localTenant = this.db.prepare('SELECT id FROM tenants WHERE id = ?').get('tenant-local');
    if (!localTenant) {
      this.db
        .prepare(
          `INSERT INTO tenants (id, slug, name, tier, isolation_mode, owner_user_id, created_at, updated_at)
           VALUES ('tenant-local', 'local-default', 'System Local Workspace', 'personal', 'strict', NULL, ?, ?)`
        )
        .run(nowIso, nowIso);
    }

    this.recordMigration(4);
  }

  applyMigrationV5() {
    const userCols = this.db.prepare('PRAGMA table_info(users)').all();
    if (!userCols.some((c) => c.name === 'auth_provider')) {
      this.db.exec("ALTER TABLE users ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'local';");
    }
    if (!userCols.some((c) => c.name === 'google_sub')) {
      this.db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT;');
    }
    if (!userCols.some((c) => c.name === 'avatar_url')) {
      this.db.exec('ALTER TABLE users ADD COLUMN avatar_url TEXT;');
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub_unique ON users(google_sub) WHERE google_sub IS NOT NULL;');
    this.recordMigration(5);
  }

  applyMigrationV6() {
    const userCols = this.db.prepare('PRAGMA table_info(users)').all();
    if (!userCols.some((c) => c.name === 'mfa_opted_out')) {
      this.db.exec('ALTER TABLE users ADD COLUMN mfa_opted_out INTEGER NOT NULL DEFAULT 0;');
    }
    this.recordMigration(6);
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

  getStats({ ownerUid = null, tenantId = null } = {}) {
    const devClauses = [];
    const devParams = [];
    if (tenantId) {
      devClauses.push('tenant_id = ?');
      devParams.push(tenantId);
    }
    if (ownerUid) {
      devClauses.push('uid = ?');
      devParams.push(ownerUid);
    }
    const devWhere = devClauses.length ? `WHERE ${devClauses.join(' AND ')}` : '';

    const countScoped = (table, extraWhere = '') => {
      if (devClauses.length === 0) {
        return this.db.prepare(`SELECT COUNT(*) AS c FROM ${table} t ${extraWhere}`).get().c;
      }
      const joinedClauses = [];
      if (extraWhere) {
        joinedClauses.push(extraWhere.replace(/^WHERE\s+/i, ''));
      }
      if (tenantId) joinedClauses.push('d.tenant_id = ?');
      if (ownerUid) joinedClauses.push('d.uid = ?');
      return this.db
        .prepare(`SELECT COUNT(*) AS c FROM ${table} t JOIN devices d ON d.id = t.device_id WHERE ${joinedClauses.join(' AND ')}`)
        .get(...devParams).c;
    };

    const counts = {
      devices: this.db.prepare(`SELECT COUNT(*) AS c FROM devices ${devWhere}`).get(...devParams).c,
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
      users: tenantId
        ? this.db.prepare('SELECT COUNT(*) AS c FROM tenant_memberships WHERE tenant_id = ?').get(tenantId).c
        : (ownerUid ? 1 : this.db.prepare('SELECT COUNT(*) AS c FROM users').get().c),
      tenants: ownerUid
        ? this.db.prepare('SELECT COUNT(*) AS c FROM tenant_memberships WHERE user_id = ?').get(ownerUid).c
        : this.db.prepare('SELECT COUNT(*) AS c FROM tenants').get().c,
      publicReports: tenantId
        ? this.db.prepare('SELECT COUNT(*) AS c FROM public_lost_reports WHERE matched_tenant_id = ?').get(tenantId).c
        : this.db.prepare('SELECT COUNT(*) AS c FROM public_lost_reports').get().c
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
