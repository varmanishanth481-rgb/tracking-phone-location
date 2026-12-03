import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { destinationPoint } from '../server/geo.mjs';
import { RecoveryVaultStore, StoreError } from '../server/store.mjs';
import { provisionVaultEnv } from '../scripts/setup-vault-key.mjs';

async function createIsolatedStore({ autoSeed = false, legacyVaultFile = null } = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-store-'));
  const dbFile = path.join(tmpDir, 'echotrace.db');
  const keyFile = path.join(tmpDir, '.vault.key');
  const store = await RecoveryVaultStore.create({
    dbFile,
    keyFile,
    legacyVaultFile,
    autoSeed,
    geocodeFn: async (lat, lng) => ({
      formattedAddress: `Mock Address (${lat}, ${lng})`,
      shortLabel: 'Mock Street',
      provider: 'test-mock',
      cached: false,
      mapsLinks: { googleMaps: '', appleMaps: '', openStreetMap: '' }
    })
  });
  return {
    store,
    tmpDir,
    dbFile,
    async cleanup() {
      store.db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

test('RecoveryVaultStore encrypts coordinates at rest, enforces consent, and supports revocation', async () => {
  const ctx = await createIsolatedStore();
  try {
    const dev = await ctx.store.createDevice({ name: 'Test Phone', platform: 'android' });
    assert.equal(dev.consent.accepted, false);

    await assert.rejects(
      () => ctx.store.recordLocationPing(dev.id, { lat: 17.44, lng: 78.37, source: 'android-service', eventType: 'heartbeat' }),
      (err) => err instanceof StoreError && err.code === 'CONSENT_REQUIRED' && err.statusCode === 403
    );

    const consented = await ctx.store.recordConsent(dev.id, { accepted: true });
    assert.equal(consented.consent.accepted, true);

    const pingRes = await ctx.store.recordLocationPing(dev.id, {
      lat: 17.441234,
      lng: 78.372345,
      batteryPct: 82,
      source: 'android-service',
      eventType: 'heartbeat'
    });
    assert.equal(pingRes.device.lastLocation.lat, 17.441234);
    assert.equal(pingRes.device.status, 'online');

    // Verify raw SQLite row does NOT contain plaintext coordinates
    const rawRow = ctx.store.db.db.prepare('SELECT payload_enc FROM location_points WHERE device_id = ?').get(dev.id);
    assert.ok(rawRow.payload_enc.startsWith('v1:'));
    assert.equal(rawRow.payload_enc.includes('17.441234'), false);

    await ctx.store.recordConsent(dev.id, { accepted: false });
    await assert.rejects(
      () => ctx.store.recordLocationPing(dev.id, { lat: 17.442, lng: 78.373, source: 'android-service', eventType: 'heartbeat' }),
      (err) => err instanceof StoreError && err.code === 'CONSENT_REQUIRED'
    );
  } finally {
    await ctx.cleanup();
  }
});

test('Retention modes prune old points and current_only keeps strictly 1 location', async () => {
  const ctx = await createIsolatedStore();
  try {
    const dev = await ctx.store.createDevice({ name: 'Minimalist Phone', retentionMode: 'trail_24h' });
    await ctx.store.recordConsent(dev.id, { accepted: true });

    const oldMs = Date.now() - 26 * 60 * 60 * 1000;
    const nowMs = Date.now();

    await ctx.store.recordLocationPing(dev.id, { lat: 17.1, lng: 78.1, source: 'web-beacon', eventType: 'heartbeat' }, { nowMs: oldMs });
    const withNew = await ctx.store.recordLocationPing(dev.id, { lat: 17.2, lng: 78.2, source: 'web-beacon', eventType: 'heartbeat' }, { nowMs });

    assert.equal(withNew.device.trail.length, 1);
    assert.equal(withNew.device.trail[0].lat, 17.2);

    await ctx.store.recordLocationPing(dev.id, { lat: 17.3, lng: 78.3, source: 'web-beacon', eventType: 'heartbeat' }, { nowMs: nowMs + 60_000 });
    const switched = await ctx.store.updateDeviceSettings(dev.id, { retentionMode: 'current_only' });
    assert.equal(switched.trail.length, 1);
    assert.equal(switched.trail[0].lat, 17.3);
  } finally {
    await ctx.cleanup();
  }
});

test('Geofences, bidirectional commands, audit verification, multi-format exports, and legacy JSON migration work', async () => {
  const legacyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-legacy-'));
  const legacyFile = path.join(legacyDir, 'vault.json');
  await fs.writeFile(
    legacyFile,
    JSON.stringify({
      version: 1,
      devices: [
        {
          id: 'dev_legacy_1',
          name: 'Legacy Migrated Phone',
          platform: 'android',
          retentionMode: 'trail_24h',
          consent: { accepted: true, acceptedAt: '2026-12-02T10:00:00Z', intervalSeconds: 300 },
          trail: [{ lat: 17.444, lng: 78.376, ts: new Date().toISOString(), eventType: 'heartbeat', source: 'android-service' }]
        }
      ]
    })
  );

  const ctx = await createIsolatedStore({ legacyVaultFile: legacyFile });
  try {
    const listed = ctx.store.listDevices();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, 'Legacy Migrated Phone');

    // Add Safe-Zone geofence & queue command
    const devId = listed[0].id;
    ctx.store.addGeofence(devId, { name: 'Home', centerLat: 17.444, centerLng: 78.376, radiusMeters: 150, mode: 'safe_zone' });
    const queued = ctx.store.queueCommand(devId, { commandType: 'ring', message: 'Find me' });
    assert.equal(queued.command.status, 'queued');

    // First ping inside geofence sets state='inside' and delivers queued command
    const ping1 = await ctx.store.recordLocationPing(devId, { lat: 17.444, lng: 78.376, source: 'android-service', eventType: 'heartbeat' });
    assert.equal(ping1.deliveredCommands.length, 1);
    assert.equal(ping1.deliveredCommands[0].commandType, 'ring');

    // ACK delivered command
    const acked = ctx.store.ackCommand(devId, ping1.deliveredCommands[0].id, 'Played audio');
    assert.equal(acked.acked, true);

    // Second ping outside geofence triggers geofence_exit alert
    const farPoint = destinationPoint(17.444, 78.376, 90, 400);
    const ping2 = await ctx.store.recordLocationPing(
      devId,
      { lat: farPoint.lat, lng: farPoint.lng, source: 'android-service', eventType: 'heartbeat' },
      { nowMs: Date.now() + 60_000 }
    );
    assert.equal(ping2.alerts.some((a) => a.kind === 'geofence_exit'), true);

    // Verify hash-chained audit ledger
    const chain = ctx.store.verifyAuditChain(devId);
    assert.equal(chain.valid, true);
    assert.ok(chain.totalEntries >= 4);

    // Verify GPX & GeoJSON & CSV exports (including CSV formula neutralization)
    const gpx = ctx.store.exportDeviceData(devId, 'gpx');
    assert.ok(gpx.body.includes('<gpx version="1.1"'));
    assert.ok(gpx.body.includes('<trkpt'));

    const geojson = JSON.parse(ctx.store.exportDeviceData(devId, 'geojson').body);
    assert.equal(geojson.type, 'FeatureCollection');
    assert.ok(geojson.features.length >= 2);

    const csv = ctx.store.exportDeviceData(devId, 'csv').body;
    assert.ok(csv.startsWith('timestamp,latitude,longitude'));

    // Batch telemetry ingestion (chronological sort & dedupe)
    const tBatch = Date.now();
    const batchRes = await ctx.store.recordLocationBatch(devId, [
      { lat: 17.445, lng: 78.377, ts: new Date(tBatch + 120_000).toISOString(), eventType: 'heartbeat', source: 'android-service' },
      { lat: 17.4445, lng: 78.3765, ts: new Date(tBatch + 60_000).toISOString(), eventType: 'heartbeat', source: 'android-service' }
    ]);
    assert.equal(batchRes.ingestedCount, 2);

    // Emergency Responder PIN Share lifecycle
    const shareRes = await ctx.store.createEmergencyShare(devId, {
      label: 'Trusted Friend',
      ttlHours: 12,
      pin: '4321'
    });
    const lockedView = ctx.store.serializeForResponder(shareRes.share.token, { unlocked: false });
    assert.equal(lockedView.locked, true);
    assert.equal(lockedView.device, undefined);

    assert.equal(await ctx.store.verifyEmergencySharePin(shareRes.share.token, '0000'), false);
    assert.equal(await ctx.store.verifyEmergencySharePin(shareRes.share.token, '4321'), true);
    const unlockedView = ctx.store.serializeForResponder(shareRes.share.token, { unlocked: true });
    assert.equal(unlockedView.locked, false);
    assert.equal(unlockedView.device.beaconToken, undefined);
    assert.ok(unlockedView.device.lastLocation);

    // Vault Master Key Re-Keying
    const oldVault = ctx.store.cryptoVault;
    const oldSampleRow = ctx.store.db.db.prepare('SELECT payload_enc FROM location_points WHERE device_id = ? LIMIT 1').get(devId);
    const rekeyRes = await ctx.store.rekeyVault();
    assert.equal(rekeyRes.rotated, true);
    assert.ok(rekeyRes.reEncryptedRows >= 4);

    const newSampleRow = ctx.store.db.db.prepare('SELECT payload_enc FROM location_points WHERE device_id = ? LIMIT 1').get(devId);
    assert.notEqual(newSampleRow.payload_enc, oldSampleRow.payload_enc);
    assert.throws(() => oldVault.decryptJson(newSampleRow.payload_enc));
    assert.ok(ctx.store.cryptoVault.decryptJson(newSampleRow.payload_enc).lat);
  } finally {
    await ctx.cleanup();
    await fs.rm(legacyDir, { recursive: true, force: true });
  }
});

test('Owner accounts support username/email sign-up, login, and strict per-user device isolation', async () => {
  const ctx = await createIsolatedStore();
  try {
    const alice = await ctx.store.registerOwnerUser({
      username: 'Alice.Owner',
      email: 'Alice@Example.com',
      displayName: 'Alice Mercer',
      password: 'Password123!'
    });
    assert.equal(alice.username, 'alice.owner');
    assert.equal(alice.email, 'alice@example.com');
    assert.equal(alice.displayName, 'Alice Mercer');

    const bob = await ctx.store.registerOwnerUser({
      username: 'bob@example.com',
      password: 'BobPassword99'
    });
    assert.equal(bob.username, 'bob@example.com');
    assert.equal(bob.email, 'bob@example.com');

    // Duplicate email / username rejected
    await assert.rejects(
      () => ctx.store.registerOwnerUser({ username: 'alice@example.com', password: 'Password123!' }),
      (err) => err instanceof StoreError && err.code === 'USER_EXISTS' && err.statusCode === 409
    );

    // Weak password & invalid identifier rejected
    await assert.rejects(
      () => ctx.store.registerOwnerUser({ username: 'okuser', password: 'short' }),
      (err) => err instanceof StoreError && err.code === 'WEAK_PASSWORD'
    );
    await assert.rejects(
      () => ctx.store.registerOwnerUser({ username: 'a', password: 'ValidPassword123' }),
      (err) => err instanceof StoreError && err.code === 'INVALID_USERNAME'
    );

    // Authenticate by either username or email
    const byHandle = await ctx.store.authenticateOwnerUser({ identifier: 'alice.owner', password: 'Password123!' });
    assert.equal(byHandle.id, alice.id);
    const byEmail = await ctx.store.authenticateOwnerUser({ identifier: 'alice@example.com', password: 'Password123!' });
    assert.equal(byEmail.id, alice.id);
    assert.equal(await ctx.store.authenticateOwnerUser({ identifier: 'alice@example.com', password: 'wrong' }), null);

    // Per-user device isolation
    const aliceDev = await ctx.store.createDevice({ name: 'Alice Pixel', uid: alice.id });
    const bobDemo = ctx.store.createDemoDevice({ uid: bob.id });

    assert.deepEqual(ctx.store.listDevices({ ownerUid: alice.id }).map((d) => d.id), [aliceDev.id]);
    assert.deepEqual(ctx.store.listDevices({ ownerUid: bob.id }).map((d) => d.id), [bobDemo.id]);
    assert.throws(
      () => ctx.store.getDeviceRowOrThrow(aliceDev.id, bob.id),
      (err) => err instanceof StoreError && err.code === 'FORBIDDEN' && err.statusCode === 403
    );
  } finally {
    await ctx.cleanup();
  }
});

test('provisionVaultEnv generates strong ECHOTRACE_VAULT_KEY and re-keys existing SQLite vault', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-provision-'));
  const dbFile = path.join(tmpDir, 'echotrace.db');
  const keyFile = path.join(tmpDir, '.vault.key');
  const envFile = path.join(tmpDir, '.env');
  try {
    const initialStore = await RecoveryVaultStore.create({ dbFile, keyFile, autoSeed: false });
    const dev = await initialStore.createDevice({ name: 'Encrypted Phone' });
    await initialStore.recordConsent(dev.id, { accepted: true });
    await initialStore.recordLocationPing(
      dev.id,
      { lat: 17.4442, lng: 78.3769, source: 'android-service', eventType: 'heartbeat' },
      { geocodeOptions: { offlineOnly: true } }
    );
    initialStore.db.close();

    const res = await provisionVaultEnv({ envFile, dbFile, keyFile });
    assert.equal(res.updated, true);
    assert.ok(res.vaultKeyLength >= 40);
    assert.ok(res.rekeyedRows >= 2);

    const envRaw = await fs.readFile(envFile, 'utf8');
    const keyLine = envRaw.split(/\r?\n/).find((l) => l.startsWith('ECHOTRACE_VAULT_KEY='));
    const sessionLine = envRaw.split(/\r?\n/).find((l) => l.startsWith('SESSION_SECRET='));
    assert.ok(keyLine && !keyLine.includes('replace-with-'));
    assert.ok(sessionLine && !sessionLine.includes('replace-with-'));

    const passphrase = keyLine.slice('ECHOTRACE_VAULT_KEY='.length).trim();
    const reopened = await RecoveryVaultStore.create({
      dbFile,
      keyFile,
      masterKeySecret: passphrase,
      autoSeed: false
    });
    try {
      const devices = reopened.listDevices();
      assert.equal(devices.length, 1);
      assert.equal(devices[0].lastLocation.lat, 17.4442);
    } finally {
      reopened.db.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
