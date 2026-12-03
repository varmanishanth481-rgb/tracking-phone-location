import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

const PLACEHOLDER_SECRET_PATTERNS = [
  /^replace-with-/i,
  /^your[-_]/i,
  /^changeme$/i,
  /^change[-_]me$/i,
  /^<.+>$/,
  /^123456(?:789)?-abc\.apps\.googleusercontent\.com$/i
];
const GOOGLE_WEB_CLIENT_ID_RX = /^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/;

function stripWrappingQuotes(value) {
  let trimmed = String(value || '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Returns true if a secret value is empty or looks like an unedited template placeholder.
 */
export function isPlaceholderSecret(value) {
  const trimmed = stripWrappingQuotes(value);
  if (!trimmed) return false;
  return PLACEHOLDER_SECRET_PATTERNS.some((rx) => rx.test(trimmed));
}

/**
 * Rejects unedited placeholder secrets so sample template strings cannot be used as keys.
 */
export function assertNonPlaceholderSecret(envName, value) {
  const trimmed = stripWrappingQuotes(value);
  if (trimmed && isPlaceholderSecret(trimmed)) {
    throw new Error(
      `Invalid ${envName}: placeholder value detected. Run "npm run vault:key" or set a strong random secret in your environment.`
    );
  }
  return trimmed;
}

/**
 * Validates each configured Google OAuth 2.0 Web Client ID so malformed values or API keys fail fast.
 */
export function assertValidGoogleClientId(value) {
  const cleaned = assertNonPlaceholderSecret('GOOGLE_CLIENT_ID', value);
  if (!cleaned) return '';
  if (!GOOGLE_WEB_CLIENT_ID_RX.test(cleaned)) {
    throw new Error(
      'Invalid GOOGLE_CLIENT_ID: expected a Google OAuth 2.0 Web Client ID ending in .apps.googleusercontent.com.'
    );
  }
  return cleaned;
}

/**
 * Loads `.env.local` (if present) and `.env` (if present) without overwriting existing process.env variables.
 */
export function loadEnvFiles({ rootDir = PROJECT_ROOT } = {}) {
  if (typeof process.loadEnvFile !== 'function') {
    return [];
  }
  const loaded = [];
  for (const filename of ['.env.local', '.env']) {
    const envPath = path.join(rootDir, filename);
    try {
      process.loadEnvFile(envPath);
      loaded.push(envPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  return loaded;
}

/**
 * Resolves runtime server configuration from environment variables and defaults.
 */
export function loadConfig(env = process.env) {
  const dataDir = env.DATA_DIR
    ? path.resolve(env.DATA_DIR)
    : path.join(PROJECT_ROOT, 'data');

  const masterKeySecret = assertNonPlaceholderSecret('ECHOTRACE_VAULT_KEY', env.ECHOTRACE_VAULT_KEY);
  const ownerKey = assertNonPlaceholderSecret('OWNER_KEY', env.OWNER_KEY);
  const sessionSecret = assertNonPlaceholderSecret('SESSION_SECRET', env.SESSION_SECRET);
  const googleClientIds = String(env.GOOGLE_CLIENT_ID || '')
    .split(',')
    .map((s) => assertValidGoogleClientId(s))
    .filter(Boolean);
  const firebaseProjectId = assertNonPlaceholderSecret('FIREBASE_PROJECT_ID', env.FIREBASE_PROJECT_ID);
  const firebaseApiKey = assertNonPlaceholderSecret('FIREBASE_API_KEY', env.FIREBASE_API_KEY);
  const firebaseAuthDomain = assertNonPlaceholderSecret('FIREBASE_AUTH_DOMAIN', env.FIREBASE_AUTH_DOMAIN);

  return {
    port: Number(env.PORT || 4173),
    host: env.HOST || '127.0.0.1',
    dataDir,
    dbFile: env.DB_FILE || path.join(dataDir, 'echotrace.db'),
    legacyVaultFile: env.VAULT_FILE || path.join(dataDir, 'vault.json'),
    keyFile: env.KEY_FILE || path.join(dataDir, '.vault.key'),
    masterKeySecret,
    ownerKey,
    webDir: env.WEB_DIR ? path.resolve(env.WEB_DIR) : path.join(PROJECT_ROOT, 'web'),
    watchdogIntervalMs: Math.max(5_000, Number(env.WATCHDOG_INTERVAL_MS || 30_000)),
    allowLocalWebhooks: env.ALLOW_LOCAL_WEBHOOKS === 'true',
    offlineOnlyGeocode: env.OFFLINE_GEOCODE === 'true',
    requireAuth: env.REQUIRE_AUTH !== 'false',
    requireMfa: env.REQUIRE_MFA !== 'false',
    googleTrustsMfa: env.GOOGLE_TRUSTS_MFA === 'true',
    googleClientIds,
    firebaseProjectId,
    firebaseConfig: firebaseProjectId
      ? {
          projectId: firebaseProjectId,
          apiKey: firebaseApiKey || null,
          authDomain: firebaseAuthDomain || `${firebaseProjectId}.firebaseapp.com`
        }
      : null,
    sessionSecret,
    corsOrigins: String(env.CORS_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  };
}
