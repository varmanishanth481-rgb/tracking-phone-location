import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { SessionSigner } from '../server/auth.mjs';
import { PROJECT_ROOT, isPlaceholderSecret, loadConfig, loadEnvFiles } from '../server/config.mjs';
import { loadOrCreateMasterKey } from '../server/crypto-vault.mjs';

const execFileAsync = promisify(execFile);

test('loadConfig loads secrets from environment variables and rejects placeholders', () => {
  const cfg = loadConfig({
    HOST: '0.0.0.0',
    PORT: '8080',
    ECHOTRACE_VAULT_KEY: 'test-vault-passphrase-with-high-entropy',
    SESSION_SECRET: 'test-session-secret-with-high-entropy',
    OWNER_KEY: 'own_test_static_key_12345',
    CORS_ORIGINS: 'https://example.com, https://app.example.com',
    REQUIRE_AUTH: 'true',
    REQUIRE_MFA: 'true'
  });

  assert.equal(cfg.host, '0.0.0.0');
  assert.equal(cfg.port, 8080);
  assert.equal(cfg.masterKeySecret, 'test-vault-passphrase-with-high-entropy');
  assert.equal(cfg.sessionSecret, 'test-session-secret-with-high-entropy');
  assert.equal(cfg.ownerKey, 'own_test_static_key_12345');
  assert.deepEqual(cfg.corsOrigins, ['https://example.com', 'https://app.example.com']);
  assert.equal(cfg.requireAuth, true);
  assert.equal(cfg.requireMfa, true);

  assert.equal(isPlaceholderSecret('replace-with-strong-random-passphrase'), true);
  assert.equal(isPlaceholderSecret('changeme'), true);
  assert.equal(isPlaceholderSecret('<my-secret>'), true);
  assert.equal(isPlaceholderSecret('real-random-passphrase-9912'), false);

  assert.throws(
    () => loadConfig({ ECHOTRACE_VAULT_KEY: 'replace-with-strong-random-passphrase' }),
    /ECHOTRACE_VAULT_KEY/
  );
  assert.throws(
    () => loadConfig({ SESSION_SECRET: 'replace-with-strong-random-session-secret' }),
    /SESSION_SECRET/
  );
  assert.throws(
    () => loadConfig({ OWNER_KEY: 'replace-with-strong-random-owner-key' }),
    /OWNER_KEY/
  );
});

test('loadOrCreateMasterKey and SessionSigner reject unedited placeholder secrets', async () => {
  await assert.rejects(
    () => loadOrCreateMasterKey({ envSecret: 'replace-with-strong-random-passphrase' }),
    /ECHOTRACE_VAULT_KEY/
  );
  assert.throws(
    () => new SessionSigner('replace-with-strong-random-session-secret'),
    /SESSION_SECRET/
  );
  assert.throws(
    () => new SessionSigner('changeme'),
    /SESSION_SECRET/
  );
});

test('loadEnvFiles loads .env and .env.local while preserving explicit process.env values', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-envload-'));
  const keys = ['ECHOTRACE_TEST_SHELL', 'ECHOTRACE_TEST_LOCAL', 'ECHOTRACE_TEST_BASE'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

  try {
    await fs.writeFile(
      path.join(tmpDir, '.env'),
      'ECHOTRACE_TEST_SHELL=from_env\nECHOTRACE_TEST_LOCAL=from_env\nECHOTRACE_TEST_BASE=from_env\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(tmpDir, '.env.local'),
      'ECHOTRACE_TEST_SHELL=from_local\nECHOTRACE_TEST_LOCAL=from_local\n',
      'utf8'
    );

    process.env.ECHOTRACE_TEST_SHELL = 'from_shell';
    delete process.env.ECHOTRACE_TEST_LOCAL;
    delete process.env.ECHOTRACE_TEST_BASE;

    loadEnvFiles({ rootDir: tmpDir });

    assert.equal(process.env.ECHOTRACE_TEST_SHELL, 'from_shell');
    assert.equal(process.env.ECHOTRACE_TEST_LOCAL, 'from_local');
    assert.equal(process.env.ECHOTRACE_TEST_BASE, 'from_env');
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('.gitignore excludes all sensitive credential files while allowing .env.example', async () => {
  const ignoredPaths = [
    '.env',
    '.env.local',
    '.env.production',
    'prod.env',
    '.envrc',
    'data/.vault.key',
    'data/echotrace.db',
    'data/vault.json',
    '.vault.key',
    'server.key',
    'cert.pem',
    'android/app/google-services.json',
    'android/app/src/release/google-services.json',
    'GoogleService-Info.plist',
    'firebase-adminsdk-prod.json',
    'service-account.json',
    'android/app/release.keystore',
    'android/keystore.properties',
    'android/local.properties',
    'secrets.json',
    'credentials.json',
    'dist/index.html'
  ];

  for (const relPath of ignoredPaths) {
    const res = await execFileAsync('git', ['check-ignore', '-q', relPath], { cwd: PROJECT_ROOT }).catch((err) => err);
    assert.equal(res.code ?? 0, 0, `Expected "${relPath}" to be ignored by .gitignore`);
  }

  // .env.example must remain trackable as a template without real secrets
  const templateCheck = await execFileAsync('git', ['check-ignore', '-q', '.env.example'], {
    cwd: PROJECT_ROOT
  }).catch((err) => err);
  assert.equal(templateCheck.code, 1, 'Expected .env.example NOT to be ignored');

  const exampleRaw = await fs.readFile(path.join(PROJECT_ROOT, '.env.example'), 'utf8');
  assert.ok(exampleRaw.includes('ECHOTRACE_VAULT_KEY=replace-with-'));
  assert.ok(exampleRaw.includes('SESSION_SECRET=replace-with-'));
});
