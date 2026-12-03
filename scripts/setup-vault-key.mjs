import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPlaceholderSecret } from '../server/config.mjs';
import { RecoveryVaultStore } from '../server/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

/**
 * Generates a cryptographically random URL-safe passphrase (256 bits of entropy by default).
 */
export function generateStrongPassphrase(byteLength = 32) {
  return crypto.randomBytes(byteLength).toString('base64url');
}

function parseEnvEntries(content) {
  const map = new Map();
  const lines = String(content || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    map.set(key, val);
  }
  return map;
}

function formatEnvFile(entries) {
  const orderedKeys = [
    'HOST',
    'PORT',
    'DATA_DIR',
    'ECHOTRACE_VAULT_KEY',
    'SESSION_SECRET',
    'OWNER_KEY',
    'CORS_ORIGINS',
    'REQUIRE_AUTH'
  ];
  const lines = [
    '# EchoTrace local runtime secrets (gitignored — do not commit)'
  ];
  const seen = new Set();
  for (const k of orderedKeys) {
    if (entries.has(k)) {
      lines.push(`${k}=${entries.get(k)}`);
      seen.add(k);
    }
  }
  for (const [k, v] of entries.entries()) {
    if (!seen.has(k)) {
      lines.push(`${k}=${v}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

async function fileExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Provisions a strong random ECHOTRACE_VAULT_KEY and SESSION_SECRET in `envFile`
 * and atomically re-keys any existing SQLite vault database so encrypted records stay readable.
 */
export async function provisionVaultEnv({
  envFile = path.join(PROJECT_ROOT, '.env'),
  dbFile = path.join(PROJECT_ROOT, 'data', 'echotrace.db'),
  keyFile = path.join(PROJECT_ROOT, 'data', '.vault.key'),
  passphrase = '',
  sessionSecret = '',
  force = false
} = {}) {
  let existingRaw = '';
  if (await fileExists(envFile)) {
    existingRaw = await fs.readFile(envFile, 'utf8');
  }
  const entries = parseEnvEntries(existingRaw);

  const prevVaultKey = entries.get('ECHOTRACE_VAULT_KEY') || '';
  const hasRealPrevKey = Boolean(prevVaultKey && !isPlaceholderSecret(prevVaultKey));
  if (hasRealPrevKey && !force && !passphrase) {
    return {
      updated: false,
      rekeyedRows: 0,
      envFile,
      vaultKeyLength: prevVaultKey.length
    };
  }

  const nextVaultKey = passphrase ? String(passphrase).trim() : generateStrongPassphrase(32);
  if (nextVaultKey.length < 16 || isPlaceholderSecret(nextVaultKey)) {
    throw new Error('ECHOTRACE_VAULT_KEY must be a non-placeholder secret of at least 16 characters.');
  }
  const prevSession = entries.get('SESSION_SECRET') || '';
  const nextSession = sessionSecret
    ? String(sessionSecret).trim()
    : (prevSession && !isPlaceholderSecret(prevSession) ? prevSession : generateStrongPassphrase(32));

  let rekeyedRows = 0;
  if (await fileExists(dbFile)) {
    const store = await RecoveryVaultStore.create({
      dbFile,
      keyFile,
      masterKeySecret: hasRealPrevKey ? prevVaultKey : '',
      autoSeed: false
    });
    try {
      const res = await store.rekeyVault({ envSecret: nextVaultKey });
      rekeyedRows = res.reEncryptedRows;
    } finally {
      store.db.close();
    }

    // Verify reopened vault decrypts cleanly with the new passphrase
    const verifyStore = await RecoveryVaultStore.create({
      dbFile,
      keyFile,
      masterKeySecret: nextVaultKey,
      autoSeed: false
    });
    try {
      verifyStore.listDevices();
    } finally {
      verifyStore.db.close();
    }
  }

  entries.set('ECHOTRACE_VAULT_KEY', nextVaultKey);
  entries.set('SESSION_SECRET', nextSession);
  if (!entries.has('REQUIRE_AUTH')) entries.set('REQUIRE_AUTH', 'true');

  await fs.writeFile(envFile, formatEnvFile(entries), { encoding: 'utf8', mode: 0o600 });

  return {
    updated: true,
    rekeyedRows,
    envFile,
    vaultKeyLength: nextVaultKey.length
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const result = await provisionVaultEnv({ force });
  console.log(
    result.updated
      ? `Configured ECHOTRACE_VAULT_KEY (${result.vaultKeyLength} chars) in ${path.relative(PROJECT_ROOT, result.envFile) || '.env'} (re-encrypted ${result.rekeyedRows} SQLite rows).`
      : `ECHOTRACE_VAULT_KEY is already configured in ${path.relative(PROJECT_ROOT, result.envFile) || '.env'} (pass --force to rotate).`
  );
}
