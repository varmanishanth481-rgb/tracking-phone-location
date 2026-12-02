import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../server/app.mjs';
import { destinationPoint } from '../server/geo.mjs';
import { RecoveryVaultStore } from '../server/store.mjs';

async function startTestServer() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-api-'));
  const store = await RecoveryVaultStore.create({
    dbFile: path.join(tmpDir, 'echotrace.db'),
    keyFile: path.join(tmpDir, '.vault.key'),
    autoSeed: false,
    allowLocalWebhooks: true
  });

  const { server, ownerKey, watchdog } = createAppServer({
    store,
    webDir: path.resolve(process.cwd(), 'web'),
    dataDir: tmpDir,
    geocodeOptions: { offlineOnly: true },
    enableWatchdog: false
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    ownerKey,
    store,
    watchdog,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      store.db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

test('End-to-end API flow: SQLite vault, token rotation, geofence breach, commands, SSE, backup, and exports', async () => {
  const ctx = await startTestServer();
  try {
    // 1. Health check reports SQLite WAL + encryption
    const healthRes = await fetch(`${ctx.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.storageEngine, 'node:sqlite');
    assert.equal(health.encryptedAtRest, true);

    // 2. Register device
    const createRes = await fetch(`${ctx.baseUrl}/api/owner/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-owner-key': ctx.ownerKey },
      body: JSON.stringify({
        name: 'Galaxy S25',
        platform: 'android',
        retentionMode: 'trail_24h',
        ownerReturnNote: 'Return to Lobby Desk'
      })
    });
    assert.equal(createRes.status, 201);
    const { device } = await createRes.json();

    // 3. Wrong beacon token fails with 401
    const badTokRes = await fetch(`${ctx.baseUrl}/api/beacon/${device.id}/ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-beacon-token': 'wrong-token' },
      body: JSON.stringify({ lat: 17.44, lng: 78.37 })
    });
    assert.equal(badTokRes.status, 401);

    // 4. Valid token BEFORE consent fails with 403
    const noConsentRes = await fetch(`${ctx.baseUrl}/api/beacon/${device.id}/ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-beacon-token': device.beaconToken },
      body: JSON.stringify({ lat: 17.44, lng: 78.37 })
    });
    assert.equal(noConsentRes.status, 403);

    // 5. Beacon accepts explicit consent
    const consentRes = await fetch(`${ctx.baseUrl}/api/beacon/${device.id}/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-beacon-token': device.beaconToken },
      body: JSON.stringify({ accepted: true })
    });
    assert.equal(consentRes.status, 200);

    // 6. Add Safe Zone & queue remote command
    const gfRes = await fetch(`${ctx.baseUrl}/api/owner/devices/${device.id}/geofences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-owner-key': ctx.ownerKey },
      body: JSON.stringify({ name: 'HQ', centerLat: 17.4442, centerLng: 78.3769, radiusMeters: 150 })
    });
    assert.equal(gfRes.status, 201);

    const cmdRes = await fetch(`${ctx.baseUrl}/api/owner/devices/${device.id}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-owner-key': ctx.ownerKey },
      body: JSON.stringify({ commandType: 'high_freq_sos', message: 'Stay awake' })
    });
    assert.equal(cmdRes.status, 201);

    // 7. Beacon ping inside Safe Zone receives queued command piggybacked
    const pingRes1 = await fetch(`${ctx.baseUrl}/api/beacon/${device.id}/ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-beacon-token': device.beaconToken },
      body: JSON.stringify({
        lat: 17.4442,
        lng: 78.3769,
        accuracyMeters: 8,
        batteryPct: 45,
        isCharging: false,
        eventType: 'heartbeat',
        source: 'android-service'
      })
    });
    assert.equal(pingRes1.status, 200);
    const pingJson1 = await pingRes1.json();
    assert.equal(pingJson1.pendingCommands.length, 1);
    assert.equal(pingJson1.pendingCommands[0].commandType, 'high_freq_sos');

    // Beacon ACKs command
    const ackRes = await fetch(`${ctx.baseUrl}/api/beacon/${device.id}/commands/${pingJson1.pendingCommands[0].id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-beacon-token': device.beaconToken },
      body: JSON.stringify({ note: 'Switched to 30s cadence' })
    });
    assert.equal(ackRes.status, 200);

    // 8. Second ping outside Safe Zone + 4% SOS triggers geofence_exit & low_battery_sos alerts
    const outsidePt = destinationPoint(17.4442, 78.3769, 45, 500);
    const pingRes2 = await fetch(`${ctx.baseUrl}/api/beacon/${device.id}/ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-beacon-token': device.beaconToken },
      body: JSON.stringify({
        lat: outsidePt.lat,
        lng: outsidePt.lng,
        accuracyMeters: 9,
        batteryPct: 4,
        isCharging: false,
        eventType: 'last_gasp_sos',
        source: 'android-service'
      })
    });
    assert.equal(pingRes2.status, 200);
    const pingJson2 = await pingRes2.json();
    assert.equal(pingJson2.status, 'low_battery_sos');
    assert.ok(pingJson2.alerts.some((a) => a.kind === 'geofence_exit'));

    // 9. Finder portal remains privacy-isolated and records drop-off report
    const finderInfoRes = await fetch(`${ctx.baseUrl}/api/finder/${device.finderCode}`);
    assert.equal(finderInfoRes.status, 200);
    const finderInfo = await finderInfoRes.json();
    assert.equal(finderInfo.lastLocation, undefined);

    const finderSubmitRes = await fetch(`${ctx.baseUrl}/api/finder/${device.finderCode}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ finderNote: 'Found near Gate 3 kiosk', lat: 17.4448, lng: 78.3775 })
    });
    assert.equal(finderSubmitRes.status, 201);

    // 10. Rotate beacon token -> old token rejected, new token accepted
    const rotRes = await fetch(`${ctx.baseUrl}/api/owner/devices/${device.id}/rotate-token`, {
      method: 'POST',
      headers: { 'x-owner-key': ctx.ownerKey }
    });
    assert.equal(rotRes.status, 200);
    const rotJson = await rotRes.json();
    assert.notEqual(rotJson.device.beaconToken, device.beaconToken);

    const oldTokenCheck = await fetch(`${ctx.baseUrl}/api/beacon/${device.id}/info`, {
      headers: { 'x-beacon-token': device.beaconToken }
    });
    assert.equal(oldTokenCheck.status, 401);

    const newTokenCheck = await fetch(`${ctx.baseUrl}/api/beacon/${device.id}/info`, {
      headers: { 'x-beacon-token': rotJson.device.beaconToken }
    });
    assert.equal(newTokenCheck.status, 200);

    // 11. Audit hash chain verification, metrics, backup, and multi-format exports
    const verifyRes = await fetch(`${ctx.baseUrl}/api/owner/devices/${device.id}/audit/verify`, {
      headers: { 'x-owner-key': ctx.ownerKey }
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = await verifyRes.json();
    assert.equal(verifyJson.valid, true);

    const metricsRes = await fetch(`${ctx.baseUrl}/api/owner/metrics`, {
      headers: { 'x-owner-key': ctx.ownerKey }
    });
    assert.equal(metricsRes.status, 200);
    const metricsJson = await metricsRes.json();
    assert.equal(metricsJson.database.counts.devices, 1);

    const backupRes = await fetch(`${ctx.baseUrl}/api/owner/backup`, {
      method: 'POST',
      headers: { 'x-owner-key': ctx.ownerKey }
    });
    assert.equal(backupRes.status, 201);
    const backupJson = await backupRes.json();
    assert.ok(backupJson.backup.sizeBytes > 0);

    const gpxRes = await fetch(`${ctx.baseUrl}/api/owner/devices/${device.id}/export?format=gpx`, {
      headers: { 'x-owner-key': ctx.ownerKey }
    });
    assert.equal(gpxRes.status, 200);
    assert.ok((await gpxRes.text()).includes('<gpx version="1.1"'));

    const csvRes = await fetch(`${ctx.baseUrl}/api/owner/devices/${device.id}/export?format=csv`, {
      headers: { 'x-owner-key': ctx.ownerKey }
    });
    assert.equal(csvRes.status, 200);
    assert.ok((await csvRes.text()).startsWith('timestamp,latitude,longitude'));

    // 11b. Batch offline sync, filtered trail query, Emergency Share PIN flow, Prometheus metrics, Auth & Vault Re-Key
    const batchRes = await fetch(`${ctx.baseUrl}/api/beacon/${device.id}/pings/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-beacon-token': rotJson.device.beaconToken },
      body: JSON.stringify({
        points: [
          { lat: 17.446, lng: 78.378, eventType: 'heartbeat', source: 'android-service', ts: new Date(Date.now() - 180_000).toISOString() },
          { lat: 17.4465, lng: 78.3785, eventType: 'heartbeat', source: 'android-service', ts: new Date(Date.now() - 120_000).toISOString() }
        ]
      })
    });
    assert.equal(batchRes.status, 200);
    assert.equal((await batchRes.json()).ingestedCount, 2);

    const trailRes = await fetch(`${ctx.baseUrl}/api/owner/devices/${device.id}/trail?eventType=last_gasp_sos`, {
      headers: { 'x-owner-key': ctx.ownerKey }
    });
    assert.equal(trailRes.status, 200);
    const trailJson = await trailRes.json();
    assert.equal(trailJson.count, 1);

    const shareCreateRes = await fetch(`${ctx.baseUrl}/api/owner/devices/${device.id}/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-owner-key': ctx.ownerKey },
      body: JSON.stringify({ label: 'Security Team', ttlHours: 4, pin: '9988' })
    });
    assert.equal(shareCreateRes.status, 201);
    const { share } = await shareCreateRes.json();

    const watchLocked = await fetch(`${ctx.baseUrl}/api/watch/${share.token}`);
    assert.equal((await watchLocked.json()).locked, true);

    const watchUnlock = await fetch(`${ctx.baseUrl}/api/watch/${share.token}/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '9988' })
    });
    assert.equal(watchUnlock.status, 200);
    const watchData = await watchUnlock.json();
    assert.equal(watchData.locked, false);
    assert.equal(watchData.device.name, 'Galaxy S25');

    const watchPage = await fetch(`${ctx.baseUrl}/watch/${share.token}`);
    assert.equal(watchPage.status, 200);

    const promRes = await fetch(`${ctx.baseUrl}/api/owner/metrics/prometheus`, {
      headers: { 'x-owner-key': ctx.ownerKey }
    });
    assert.equal(promRes.status, 200);
    assert.ok((await promRes.text()).includes('echotrace_pings_ingested_total'));

    const rekeyRes = await fetch(`${ctx.baseUrl}/api/owner/vault/rekey`, {
      method: 'POST',
      headers: { 'x-owner-key': ctx.ownerKey }
    });
    assert.equal(rekeyRes.status, 200);
    assert.equal((await rekeyRes.json()).rotated, true);

    const regRes = await fetch(`${ctx.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'nishanth', password: 'StrongPassword123' })
    });
    assert.equal(regRes.status, 201);
    const { sessionToken } = await regRes.json();

    const bearerRes = await fetch(`${ctx.baseUrl}/api/owner/devices`, {
      headers: { Authorization: `Bearer ${sessionToken}` }
    });
    assert.equal(bearerRes.status, 200);

    // 12. GDPR wipe & SSE stream
    const eraseRes = await fetch(`${ctx.baseUrl}/api/owner/devices/${device.id}/trail`, {
      method: 'DELETE',
      headers: { 'x-owner-key': ctx.ownerKey }
    });
    assert.equal(eraseRes.status, 200);
    const erasedJson = await eraseRes.json();
    assert.equal(erasedJson.device.lastLocation, null);
    assert.equal(erasedJson.device.finderReports.length, 0);

    const sseAbort = new AbortController();
    const sseRes = await fetch(`${ctx.baseUrl}/api/events`, {
      headers: { 'x-owner-key': ctx.ownerKey },
      signal: sseAbort.signal
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    await fetch(`${ctx.baseUrl}/api/owner/devices/${device.id}/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-owner-key': ctx.ownerKey },
      body: JSON.stringify({ action: 'go_offline' })
    });

    let sseBuffer = '';
    for (let i = 0; i < 6; i += 1) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      if (sseBuffer.includes('event: device_updated')) break;
    }
    assert.ok(sseBuffer.includes('event: connected'));
    assert.ok(sseBuffer.includes('event: device_updated'));
    sseAbort.abort();
  } finally {
    await ctx.close();
  }
});
