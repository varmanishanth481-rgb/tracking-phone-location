import assert from 'node:assert/strict';
import test from 'node:test';
import { RecoveryVaultStore } from '../server/store.mjs';
import { RecoveryWatchdog } from '../server/watchdog.mjs';

test('RecoveryWatchdog detects missed heartbeats, escalates Tier-2 Lost Mode, and retries outbox webhooks to dead_letter', async () => {
  const store = await RecoveryVaultStore.create({
    dbFile: ':memory:',
    autoSeed: false,
    allowLocalWebhooks: true,
    geocodeFn: async () => ({ formattedAddress: 'Test Street', shortLabel: 'Test Street', provider: 'mock', mapsLinks: {} })
  });

  try {
    const dev = await store.createDevice({
      name: 'Watchdog Test Phone',
      intervalSeconds: 300,
      alertWebhookUrl: 'http://127.0.0.1:9999/webhook',
      alertWebhookSecret: 'super-secret-hmac-key'
    });
    await store.recordConsent(dev.id, { accepted: true });

    const baseNow = Date.now();
    const oldPingMs = baseNow - 25 * 60_000; // > 15m stale threshold -> Tier 1 offline
    await store.recordLocationPing(
      dev.id,
      { lat: 17.444, lng: 78.376, source: 'android-service', eventType: 'heartbeat' },
      { nowMs: oldPingMs }
    );

    let shouldFail = false;
    const webhookCalls = [];
    const watchdog = new RecoveryWatchdog({
      store,
      cryptoVault: store.cryptoVault,
      fetchImpl: async (url, init) => {
        webhookCalls.push({ url, headers: init.headers, body: init.body });
        if (shouldFail) {
          return { ok: false, status: 503 };
        }
        return { ok: true, status: 200 };
      }
    });

    const sweep1 = await watchdog.sweepOnce(baseNow);
    assert.equal(sweep1.newlyOfflineDevices.length, 1);
    assert.equal(webhookCalls.length, 1);
    assert.equal(webhookCalls[0].headers['X-EchoTrace-Event'], 'device.offline_detected');
    assert.ok(webhookCalls[0].headers['X-EchoTrace-Signature'].startsWith('sha256='));

    // Tier-2 escalation after 3x stale window (> 45m silent)
    shouldFail = true;
    const escalatedAtMs = oldPingMs + 50 * 60_000;
    const sweep2 = await watchdog.sweepOnce(escalatedAtMs);
    assert.equal(sweep2.escalatedDevices.length, 1);
    assert.equal(sweep2.escalatedDevices[0].device.lostMode, true);
    assert.equal(sweep2.escalatedDevices[0].device.escalationTier, 1);

    // Exhaust retries across exponential backoff intervals -> dead_letter
    await watchdog.processWebhookOutbox(escalatedAtMs + 6_000);
    await watchdog.processWebhookOutbox(escalatedAtMs + 25_000);
    await watchdog.processWebhookOutbox(escalatedAtMs + 80_000);

    const deliveries = store.listWebhookDeliveries(dev.id);
    const failedOne = deliveries.find((d) => d.eventName === 'device.playbook_escalated');
    assert.equal(failedOne.status, 'dead_letter');
    assert.equal(failedOne.attempts, 4);

    // Manual retry succeeds when target recovers
    shouldFail = false;
    const retryRow = store.retryWebhookDelivery(failedOne.id);
    const retryOutcome = await watchdog.deliverOutboxRow(retryRow);
    assert.equal(retryOutcome.sent, true);
    assert.equal(retryOutcome.status, 'delivered');
  } finally {
    store.db.close();
  }
});
