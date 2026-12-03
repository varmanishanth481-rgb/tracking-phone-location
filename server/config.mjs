import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

/**
 * Resolves runtime server configuration from environment variables and defaults.
 */
export function loadConfig(env = process.env) {
  const dataDir = env.DATA_DIR
    ? path.resolve(env.DATA_DIR)
    : path.join(PROJECT_ROOT, 'data');

  return {
    port: Number(env.PORT || 4173),
    host: env.HOST || '127.0.0.1',
    dataDir,
    dbFile: env.DB_FILE || path.join(dataDir, 'echotrace.db'),
    legacyVaultFile: env.VAULT_FILE || path.join(dataDir, 'vault.json'),
    keyFile: env.KEY_FILE || path.join(dataDir, '.vault.key'),
    masterKeySecret: env.ECHOTRACE_VAULT_KEY || '',
    ownerKey: env.OWNER_KEY || '',
    webDir: env.WEB_DIR ? path.resolve(env.WEB_DIR) : path.join(PROJECT_ROOT, 'web'),
    watchdogIntervalMs: Math.max(5_000, Number(env.WATCHDOG_INTERVAL_MS || 30_000)),
    allowLocalWebhooks: env.ALLOW_LOCAL_WEBHOOKS === 'true',
    offlineOnlyGeocode: env.OFFLINE_GEOCODE === 'true',
    requireAuth: env.REQUIRE_AUTH !== 'false',
    sessionSecret: env.SESSION_SECRET || '',
    corsOrigins: String(env.CORS_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  };
}
