import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildFrontend } from '../scripts/build.mjs';
import { createAppServer } from '../server/app.mjs';
import { loadConfig } from '../server/config.mjs';
import { generateTotpCode } from '../server/mfa.mjs';
import { RecoveryVaultStore } from '../server/store.mjs';
import {
  getGoogleClientId,
  getGoogleClientIdOverride,
  setGoogleClientId,
  validateGoogleClientId
} from '../web/js/api-client.js';
import { STORAGE_PREFERENCE_KEYS, resetStoragePreferences } from '../web/js/app-settings.js';
import { createMemoryStorage } from '../web/js/safe-storage.js';
import { createStaticBackend } from '../web/js/static-preview.js';

async function startGoogleAuthTestServer({ requireMfa = true, googleTrustsMfa = false } = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-gauth-'));
  const store = await RecoveryVaultStore.create({
    dbFile: path.join(tmpDir, 'echotrace.db'),
    keyFile: path.join(tmpDir, '.vault.key'),
    autoSeed: false,
    geocodeFn: async (lat, lng) => ({
      formattedAddress: `Test (${lat}, ${lng})`,
      shortLabel: 'Test',
      provider: 'test-mock',
      cached: false,
      mapsLinks: { googleMaps: '', appleMaps: '', openStreetMap: '' }
    })
  });

  const tokenDirectory = new Map([
    [
      'tok_alice_google',
      {
        provider: 'google',
        sub: 'google-sub-alice',
        email: 'alice@gmail.com',
        emailVerified: true,
        displayName: 'Alice Google',
        avatarUrl: 'https://lh3.googleusercontent.com/a/alice',
        providerMfaVerified: false
      }
    ],
    [
      'tok_alice_other_sub',
      {
        provider: 'google',
        sub: 'google-sub-attacker',
        email: 'alice@gmail.com',
        emailVerified: true,
        displayName: 'Wrong Sub',
        avatarUrl: null,
        providerMfaVerified: false
      }
    ],
    [
      'tok_bob_mfa_firebase',
      {
        provider: 'firebase-google',
        sub: 'fb-sub-bob',
        email: 'bob@gmail.com',
        emailVerified: true,
        displayName: 'Bob Firebase',
        avatarUrl: 'https://lh3.googleusercontent.com/a/bob',
        providerMfaVerified: true
      }
    ],
    [
      'tok_carol_google',
      {
        provider: 'google',
        sub: 'google-sub-carol',
        email: 'carol@gmail.com',
        emailVerified: true,
        displayName: 'Carol Google',
        avatarUrl: 'https://lh3.googleusercontent.com/a/carol',
        providerMfaVerified: false
      }
    ]
  ]);

  const { server, closeAll } = createAppServer({
    store,
    webDir: path.resolve(process.cwd(), 'web'),
    dataDir: tmpDir,
    enableWatchdog: false,
    requireAuth: true,
    requireMfa,
    googleClientIds: ['test-web-client.apps.googleusercontent.com'],
    firebaseProjectId: 'echotrace-test',
    googleTrustsMfa,
    googleTokenVerifier: async (rawToken) => {
      const hit = tokenDirectory.get(rawToken);
      if (!hit) {
        const err = new Error('Invalid test Google token.');
        err.statusCode = 401;
        err.code = 'INVALID_GOOGLE_TOKEN';
        throw err;
      }
      return hit;
    },
    geocodeOptions: { offlineOnly: true }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    store,
    async close() {
      await closeAll();
      store.db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

test('Google Login auto-registers user, enforces TOTP MFA when required, links matching email, and prevents sub hijack', async () => {
  const ctx = await startGoogleAuthTestServer({ requireMfa: true, googleTrustsMfa: false });
  try {
    const meBefore = await (await fetch(`${ctx.baseUrl}/api/auth/me`)).json();
    assert.equal(meBefore.authenticated, false);
    assert.equal(meBefore.authProviders.googleEnabled, true);
    assert.equal(meBefore.authProviders.googleClientId, 'test-web-client.apps.googleusercontent.com');
    assert.equal(meBefore.authProviders.firebaseProjectId, 'echotrace-test');

    // First-time Google sign-in provisions account + individual vault + MFA setup
    const gRegRes = await fetch(`${ctx.baseUrl}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'tok_alice_google' })
    });
    assert.equal(gRegRes.status, 201);
    const gReg = await gRegRes.json();
    assert.equal(gReg.isNewUser, true);
    assert.equal(gReg.mfaRequired, true);
    assert.equal(gReg.mfaEnrollmentRequired, true);
    assert.ok(gReg.mfaToken);
    assert.ok(gReg.mfaSetup?.secretBase32);
    assert.equal(gReg.user.authProvider, 'google');
    assert.equal(gReg.user.email, 'alice@gmail.com');

    // Complete MFA enrollment to unlock session + vault
    const mfaRes = await fetch(`${ctx.baseUrl}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mfaToken: gReg.mfaToken,
        code: generateTotpCode(gReg.mfaSetup.secretBase32)
      })
    });
    assert.equal(mfaRes.status, 200);
    const mfaJson = await mfaRes.json();
    assert.equal(mfaJson.authenticated, true);
    assert.equal(mfaJson.user.authProvider, 'google');
    assert.equal(mfaJson.user.avatarUrl, 'https://lh3.googleusercontent.com/a/alice');

    const vaultRes = await fetch(`${ctx.baseUrl}/api/vault`, {
      headers: { Authorization: `Bearer ${mfaJson.sessionToken}` }
    });
    assert.equal(vaultRes.status, 200);

    // Google-created account cannot authenticate via password endpoint
    const badPwLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'alice@gmail.com', password: 'any-password' })
    });
    assert.equal(badPwLogin.status, 401);

    // Different Google sub claiming same email is rejected cleanly
    const hijackAttempt = await fetch(`${ctx.baseUrl}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'tok_alice_other_sub' })
    });
    assert.equal(hijackAttempt.status, 409);

    // Token carrying verified provider second factor satisfies MFA immediately
    const bobRes = await fetch(`${ctx.baseUrl}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'tok_bob_mfa_firebase' })
    });
    assert.equal(bobRes.status, 201);
    const bobJson = await bobRes.json();
    assert.equal(bobJson.mfaRequired, false);
    assert.equal(bobJson.mfaVerified, true);
    assert.ok(bobJson.sessionToken);
    assert.ok(bobRes.headers.get('set-cookie')?.includes('echotrace_session='));

    const bobVault = await fetch(`${ctx.baseUrl}/api/vault`, {
      headers: { Authorization: `Bearer ${bobJson.sessionToken}` }
    });
    assert.equal(bobVault.status, 200);
  } finally {
    await ctx.close();
  }
});

test('Google Login completes immediately without TOTP challenge when GOOGLE_TRUSTS_MFA or REQUIRE_MFA=false', async () => {
  const ctx = await startGoogleAuthTestServer({ requireMfa: true, googleTrustsMfa: true });
  try {
    // Register local password user first, then link Google account with matching verified email
    const localReg = await fetch(`${ctx.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice@gmail.com', password: 'StrongPassword123!' })
    });
    assert.equal(localReg.status, 201);

    const gLinkRes = await fetch(`${ctx.baseUrl}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'tok_alice_google' })
    });
    assert.equal(gLinkRes.status, 200);
    const gLinkJson = await gLinkRes.json();
    assert.equal(gLinkJson.isNewUser, false);
    assert.equal(gLinkJson.mfaRequired, false);
    assert.equal(gLinkJson.mfaVerified, true);
    assert.equal(gLinkJson.user.email, 'alice@gmail.com');
  } finally {
    await ctx.close();
  }
});

test('createStaticBackend supports Sign Up, Sign In, Google Login, Static Demo, and Sign Out cleanly', async () => {
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k)
  };
  try {
    const backend = createStaticBackend();
    const initialMe = await backend.request('/api/auth/me');
    assert.equal(initialMe.authenticated, false);
    assert.equal(initialMe.hasRegisteredUsers, false);

    // Local Sign Up
    const reg = await backend.request('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        username: 'alex@example.com',
        displayName: 'Alex Mercer',
        password: 'StrongPassword123!'
      })
    });
    assert.equal(reg.authenticated, true);
    assert.equal(reg.user.email, 'alex@example.com');

    // Create a personal device isolated to Alex
    await backend.request('/api/owner/devices', {
      method: 'POST',
      body: JSON.stringify({ name: 'Alex Pixel 9', platform: 'android' })
    });
    const alexDevices = await backend.request('/api/owner/devices');
    assert.equal(alexDevices.devices.length, 1);
    assert.equal(alexDevices.devices[0].name, 'Alex Pixel 9');

    // Sign Out -> Sign In with wrong password rejected -> Sign In with valid password succeeds
    await backend.request('/api/auth/logout', { method: 'POST' });
    const afterOut = await backend.request('/api/auth/me');
    assert.equal(afterOut.authenticated, false);
    assert.equal(afterOut.hasRegisteredUsers, true);

    await assert.rejects(
      () =>
        backend.request('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ identifier: 'alex@example.com', password: 'WrongPassword!' })
        }),
      /Invalid/
    );

    const loginOk = await backend.request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'alex@example.com', password: 'StrongPassword123!' })
    });
    assert.equal(loginOk.authenticated, true);
    assert.equal(loginOk.user.email, 'alex@example.com');

    // Google Sign-In with JWT ID token isolates Google user workspace
    const fakeHeader = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const fakePayload = Buffer.from(
      JSON.stringify({
        sub: 'google_999',
        email: 'maya@gmail.com',
        email_verified: true,
        name: 'Maya Lin',
        picture: 'https://lh3.googleusercontent.com/a/maya',
        exp: Math.floor(Date.now() / 1000) + 3600
      })
    ).toString('base64url');
    const gLogin = await backend.request('/api/auth/google', {
      method: 'POST',
      body: JSON.stringify({ idToken: `${fakeHeader}.${fakePayload}.sig` })
    });
    assert.equal(gLogin.authenticated, true);
    assert.equal(gLogin.user.authProvider, 'google');
    assert.equal(gLogin.user.displayName, 'Maya Lin');
    assert.equal((await backend.request('/api/owner/devices')).devices.length, 0);

    // Try Static Demo switches cleanly to demo device
    const demo = await backend.request('/api/auth/demo', { method: 'POST' });
    assert.equal(demo.authenticated, true);
    assert.equal(demo.user, null);
    const demoDevices = await backend.request('/api/owner/devices');
    assert.equal(demoDevices.devices.length, 1);
    assert.equal(demoDevices.devices[0].isDemo, true);
  } finally {
    delete globalThis.localStorage;
  }
});

test('loadConfig and buildFrontend wire Google Client ID and Firebase Web config safely', async () => {
  const cfg = loadConfig({
    GOOGLE_CLIENT_ID: '111.apps.googleusercontent.com, 222.apps.googleusercontent.com',
    FIREBASE_PROJECT_ID: 'echotrace-cloud',
    FIREBASE_API_KEY: 'AIzaDemoKey123',
    GOOGLE_TRUSTS_MFA: 'true'
  });
  assert.deepEqual(cfg.googleClientIds, ['111.apps.googleusercontent.com', '222.apps.googleusercontent.com']);
  assert.equal(cfg.firebaseProjectId, 'echotrace-cloud');
  assert.equal(cfg.firebaseConfig.authDomain, 'echotrace-cloud.firebaseapp.com');
  assert.equal(cfg.googleTrustsMfa, true);

  assert.throws(
    () => loadConfig({ GOOGLE_CLIENT_ID: 'your-google-oauth-client-id.apps.googleusercontent.com' }),
    /GOOGLE_CLIENT_ID/
  );

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-gbuild-'));
  const outDir = path.join(tmpRoot, 'dist');
  try {
    const manifest = await buildFrontend({
      outDir,
      basePath: '/tracking-phone-location',
      googleClientId: '111.apps.googleusercontent.com',
      firebaseConfig: { projectId: 'echotrace-cloud', apiKey: 'AIzaDemoKey123' }
    });
    assert.equal(manifest.googleClientId, '111.apps.googleusercontent.com');
    assert.equal(manifest.firebaseProjectId, 'echotrace-cloud');
    const indexHtml = await fs.readFile(path.join(outDir, 'index.html'), 'utf8');
    assert.ok(indexHtml.includes('name="echotrace-google-client-id" content="111.apps.googleusercontent.com"'));
    assert.ok(indexHtml.includes('name="echotrace-firebase-config"'));
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('Google sign-up supports skipMfa for new users without weakening existing MFA-enabled users', async () => {
  const ctx = await startGoogleAuthTestServer({ requireMfa: true, googleTrustsMfa: false });
  try {
    // 1. Brand new Google user opts out of TOTP during sign-up
    const aliceRes = await fetch(`${ctx.baseUrl}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idToken: 'tok_alice_google',
        enableMfa: false,
        skipMfa: true
      })
    });
    assert.equal(aliceRes.status, 201);
    const aliceJson = await aliceRes.json();
    assert.equal(aliceJson.isNewUser, true);
    assert.equal(aliceJson.mfaRequired, false);
    assert.equal(aliceJson.mfaSkipped, true);
    assert.equal(aliceJson.user.mfaEnabled, false);
    assert.equal(aliceJson.user.mfaOptedOut, true);
    assert.ok(aliceJson.sessionToken);

    const devicesRes = await fetch(`${ctx.baseUrl}/api/owner/devices`, {
      headers: { Authorization: `Bearer ${aliceJson.sessionToken}` }
    });
    assert.equal(devicesRes.status, 200);

    // 2. Returning opted-out Google user logs straight in without MFA prompt
    const aliceReturnRes = await fetch(`${ctx.baseUrl}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'tok_alice_google' })
    });
    assert.equal(aliceReturnRes.status, 200);
    const aliceReturn = await aliceReturnRes.json();
    assert.equal(aliceReturn.mfaRequired, false);
    assert.equal(aliceReturn.mfaSkipped, true);

    // 3. Google user who enables TOTP MFA cannot later bypass it with skipMfa: true or /api/auth/mfa/skip
    const carolRegRes = await fetch(`${ctx.baseUrl}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'tok_carol_google', enableMfa: true })
    });
    assert.equal(carolRegRes.status, 201);
    const carolReg = await carolRegRes.json();
    assert.equal(carolReg.mfaRequired, true);
    assert.ok(carolReg.mfaSetup.secretBase32);

    const carolVerifyRes = await fetch(`${ctx.baseUrl}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mfaToken: carolReg.mfaToken,
        code: generateTotpCode(carolReg.mfaSetup.secretBase32)
      })
    });
    assert.equal(carolVerifyRes.status, 200);

    const carolBypassAttempt = await fetch(`${ctx.baseUrl}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idToken: 'tok_carol_google',
        enableMfa: false,
        skipMfa: true
      })
    });
    assert.equal(carolBypassAttempt.status, 200);
    const carolBypassJson = await carolBypassAttempt.json();
    assert.equal(carolBypassJson.mfaRequired, true);
    assert.ok(carolBypassJson.mfaToken);

    const carolSkipRes = await fetch(`${ctx.baseUrl}/api/auth/mfa/skip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: carolBypassJson.mfaToken })
    });
    assert.equal(carolSkipRes.status, 403);
  } finally {
    await ctx.close();
  }
});

test('Web frontend exposes optional MFA sign-up checkbox and MFA skip action', async () => {
  const html = await fs.readFile(path.resolve(process.cwd(), 'web/index.html'), 'utf8');
  const js = await fs.readFile(path.resolve(process.cwd(), 'web/js/dashboard.js'), 'utf8');
  assert.ok(html.includes('id="authRegEnableMfaCheckbox"'));
  assert.equal(/id="authRegEnableMfaCheckbox"[^>]*\bchecked\b/.test(html), false);
  assert.ok(html.includes('id="authMfaSkipBtn"'));
  assert.ok(html.includes('id="authToggleGoogleSetupBtn"'));
  assert.ok(html.includes('id="authClearGoogleClientBtn"'));
  assert.ok(js.includes('/api/auth/mfa/skip'));
  assert.ok(js.includes('/api/auth/mfa/enroll'));
});

test('Google Client ID validation rejects API keys, secrets, placeholders, and allows recovery from corrupt overrides', async () => {
  assert.deepEqual(validateGoogleClientId(' "111.apps.googleusercontent.com" '), {
    valid: true,
    clientId: '111.apps.googleusercontent.com',
    error: null
  });
  assert.deepEqual(validateGoogleClientId('111.apps.googleusercontent.com, 222.apps.googleusercontent.com'), {
    valid: true,
    clientId: '111.apps.googleusercontent.com',
    error: null
  });

  assert.equal(validateGoogleClientId('AIzaSyExampleKey123').valid, false);
  assert.match(validateGoogleClientId('AIzaSyExampleKey123').error, /API Key/i);
  assert.equal(validateGoogleClientId('GOCSPX-secretValue').valid, false);
  assert.match(validateGoogleClientId('GOCSPX-secretValue').error, /Client Secret/i);
  assert.equal(validateGoogleClientId('123456789-abc.apps.googleusercontent.com').valid, false);
  assert.equal(validateGoogleClientId('your-google-oauth-client-id.apps.googleusercontent.com').valid, false);
  assert.equal(validateGoogleClientId('https://accounts.google.com').valid, false);

  assert.throws(() => loadConfig({ GOOGLE_CLIENT_ID: '123456789-abc.apps.googleusercontent.com' }), /GOOGLE_CLIENT_ID/);
  assert.throws(() => loadConfig({ GOOGLE_CLIENT_ID: 'AIzaSyNotAClientId' }), /GOOGLE_CLIENT_ID/);
  assert.deepEqual(loadConfig({ GOOGLE_CLIENT_ID: '"333.apps.googleusercontent.com"' }).googleClientIds, [
    '333.apps.googleusercontent.com'
  ]);

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-gbuild-invalid-'));
  const outDir = path.join(tmpRoot, 'dist');
  try {
    await assert.rejects(
      () => buildFrontend({ outDir, googleClientId: 'AIzaSyNotAClientId' }),
      /ECHOTRACE_GOOGLE_CLIENT_ID/
    );
    await assert.rejects(
      () => buildFrontend({ outDir, googleClientId: '123456789-abc.apps.googleusercontent.com' }),
      /ECHOTRACE_GOOGLE_CLIENT_ID/
    );
    const manifest = await buildFrontend({
      outDir,
      googleClientId: '"111.apps.googleusercontent.com, 222.apps.googleusercontent.com"'
    });
    assert.equal(manifest.googleClientId, '111.apps.googleusercontent.com');
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }

  const localMem = createMemoryStorage();
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: localMem, configurable: true, writable: true });
  try {
    assert.throws(() => setGoogleClientId('AIzaSyBadValue'), /API Key/i);
    assert.equal(setGoogleClientId(' "444.apps.googleusercontent.com" '), '444.apps.googleusercontent.com');
    assert.equal(getGoogleClientId(), '444.apps.googleusercontent.com');

    localMem.setItem(STORAGE_PREFERENCE_KEYS.googleClientId, 'corrupt-client-id');
    assert.equal(getGoogleClientId(), '');

    localMem.setItem(STORAGE_PREFERENCE_KEYS.googleClientId, '444.apps.googleusercontent.com');
    localMem.setItem(STORAGE_PREFERENCE_KEYS.firebaseAuthConfig, JSON.stringify({ projectId: 'demo' }));
    resetStoragePreferences({ includeVaultData: false, localStorageObj: localMem, sessionStorageObj: createMemoryStorage() });
    assert.equal(localMem.getItem(STORAGE_PREFERENCE_KEYS.googleClientId), null);
    assert.equal(localMem.getItem(STORAGE_PREFERENCE_KEYS.firebaseAuthConfig), null);
  } finally {
    if (prevLocal) Object.defineProperty(globalThis, 'localStorage', prevLocal);
    else delete globalThis.localStorage;
  }
});

test('Google Sign-In override precedence, Firebase redirect fallback, and CSP headers stay intact', async () => {
  const localMem = createMemoryStorage();
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'localStorage', { value: localMem, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', {
    value: {
      querySelector: (selector) =>
        selector === 'meta[name="echotrace-google-client-id"]'
          ? { getAttribute: () => 'build-default.apps.googleusercontent.com' }
          : null
    },
    configurable: true,
    writable: true
  });

  try {
    assert.equal(getGoogleClientIdOverride(), '');
    assert.equal(getGoogleClientId(), 'build-default.apps.googleusercontent.com');

    setGoogleClientId('override-client.apps.googleusercontent.com');
    assert.equal(getGoogleClientIdOverride(), 'override-client.apps.googleusercontent.com');
    assert.equal(getGoogleClientId(), 'override-client.apps.googleusercontent.com');

    setGoogleClientId('');
    assert.equal(getGoogleClientIdOverride(), '');
    assert.equal(getGoogleClientId(), 'build-default.apps.googleusercontent.com');
  } finally {
    if (prevLocal) Object.defineProperty(globalThis, 'localStorage', prevLocal);
    else delete globalThis.localStorage;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  }

  const dashboardJs = await fs.readFile(path.resolve(process.cwd(), 'web/js/dashboard.js'), 'utf8');
  assert.ok(dashboardJs.includes('getGoogleClientIdOverride'));
  assert.ok(dashboardJs.includes('getServerGoogleAuthStatus'));
  assert.ok(dashboardJs.includes('completePendingFirebaseRedirect'));
  assert.ok(dashboardJs.includes('signInWithRedirect'));
  assert.ok(dashboardJs.includes('isNotDisplayed'));

  const ctx = await startGoogleAuthTestServer({ requireMfa: true, googleTrustsMfa: false });
  try {
    const htmlRes = await fetch(`${ctx.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes('https://www.googleapis.com'));
    assert.ok(csp.includes('https://*.web.app'));
  } finally {
    await ctx.close();
  }
});
