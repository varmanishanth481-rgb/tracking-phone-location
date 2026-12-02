import crypto from 'node:crypto';

/**
 * Background Watchdog running periodic sweeps for:
 *  1) Offline heartbeat expiration + Tier-2 Lost-Mode Escalation
 *  2) Retention TTL pruning (24h window) & command queue expiration
 *  3) Durable Outbox webhook delivery with exponential backoff retries & dead-lettering
 */
export class RecoveryWatchdog {
  constructor({
    store,
    cryptoVault,
    intervalMs = 30_000,
    fetchImpl = globalThis.fetch,
    onOfflineAlert = null,
    onEscalationAlert = null,
    metrics = null
  }) {
    this.store = store;
    this.cryptoVault = cryptoVault;
    this.intervalMs = intervalMs;
    this.fetchImpl = fetchImpl;
    this.onOfflineAlert = onOfflineAlert;
    this.onEscalationAlert = onEscalationAlert;
    this.metrics = metrics;
    this.timer = null;
    this.sweepsRun = 0;
    this.webhookSuccessCount = 0;
    this.webhookFailureCount = 0;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.sweepOnce().catch(() => {
        // Watchdog sweeps must never crash the main server loop.
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async sweepOnce(nowMs = Date.now()) {
    this.sweepsRun += 1;
    const result = this.store.runMaintenanceSweep(nowMs);

    for (const evt of result.newlyOfflineDevices) {
      if (this.onOfflineAlert) {
        this.onOfflineAlert(evt);
      }
      if (evt.webhookConfig?.url) {
        this.store.enqueueWebhookDelivery(
          evt.device.id,
          evt.webhookConfig,
          'device.offline_detected',
          {
            deviceId: evt.device.id,
            deviceName: evt.device.name,
            status: evt.device.status,
            lastLocation: evt.device.lastLocation,
            recoveryZone: evt.device.recoveryZone
          },
          nowMs
        );
      }
    }

    for (const esc of result.escalatedDevices) {
      if (this.onEscalationAlert) {
        this.onEscalationAlert(esc);
      }
      if (esc.webhookConfig?.url) {
        this.store.enqueueWebhookDelivery(
          esc.device.id,
          esc.webhookConfig,
          'device.playbook_escalated',
          {
            deviceId: esc.device.id,
            deviceName: esc.device.name,
            lostMode: true,
            escalationTier: esc.device.escalationTier,
            recoveryZone: esc.device.recoveryZone
          },
          nowMs
        );
      }
    }

    const outboxStats = await this.processWebhookOutbox(nowMs);
    return { ...result, outboxStats };
  }

  async enqueueAndDeliver(deviceId, webhookConfig, eventName, data) {
    if (!webhookConfig?.url) return { queued: false };
    const delivery = this.store.enqueueWebhookDelivery(deviceId, webhookConfig, eventName, data);
    const attempt = await this.deliverOutboxRow(delivery);
    return { queued: true, deliveryId: delivery.id, ...attempt };
  }

  async processWebhookOutbox(nowMs = Date.now()) {
    const dueRows = this.store.getDueWebhookDeliveries(nowMs, 10);
    let delivered = 0;
    let retried = 0;
    let deadLettered = 0;

    for (const row of dueRows) {
      const outcome = await this.deliverOutboxRow(row, nowMs);
      if (outcome.sent) delivered += 1;
      else if (outcome.status === 'dead_letter') deadLettered += 1;
      else retried += 1;
    }

    return { processed: dueRows.length, delivered, retried, deadLettered };
  }

  async deliverOutboxRow(row, nowMs = Date.now()) {
    if (!row?.url || typeof this.fetchImpl !== 'function') {
      return { sent: false, status: 'pending', reason: 'No webhook URL or fetch runtime' };
    }

    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'EchoTrace-Watchdog/3.0',
      'X-EchoTrace-Event': row.eventName,
      'X-EchoTrace-Delivery': row.id
    };

    const vault = this.store.cryptoVault || this.cryptoVault;
    if (row.secret && vault) {
      headers['X-EchoTrace-Signature'] = vault.signWebhookPayload(row.secret, row.payloadJson);
    }

    const attempts = row.attempts + 1;
    try {
      const response = await this.fetchImpl(row.url, {
        method: 'POST',
        headers,
        body: row.payloadJson,
        signal: AbortSignal.timeout(3000)
      });

      if (response.ok) {
        this.webhookSuccessCount += 1;
        this.store.markWebhookDelivered(row.id, response.status, attempts, nowMs);
        return { sent: true, status: 'delivered', statusCode: response.status, deliveryId: row.id };
      }

      this.webhookFailureCount += 1;
      const nextStatus = this.store.markWebhookRetryOrDeadLetter(
        row.id,
        attempts,
        row.maxAttempts,
        response.status,
        `HTTP ${response.status}`,
        nowMs
      );
      return { sent: false, status: nextStatus, statusCode: response.status, deliveryId: row.id };
    } catch (err) {
      this.webhookFailureCount += 1;
      const nextStatus = this.store.markWebhookRetryOrDeadLetter(
        row.id,
        attempts,
        row.maxAttempts,
        null,
        err.message,
        nowMs
      );
      return { sent: false, status: nextStatus, error: err.message, deliveryId: row.id };
    }
  }

  async dispatchWebhook(webhookConfig, eventName, data) {
    if (!webhookConfig?.url || typeof this.fetchImpl !== 'function') {
      return { sent: false, reason: 'No webhook URL configured' };
    }
    const deliveryId = crypto.randomUUID();
    const payload = JSON.stringify({
      id: deliveryId,
      event: eventName,
      timestamp: new Date().toISOString(),
      data
    });

    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'EchoTrace-Watchdog/3.0',
      'X-EchoTrace-Event': eventName,
      'X-EchoTrace-Delivery': deliveryId
    };

    const vault = this.store.cryptoVault || this.cryptoVault;
    if (webhookConfig.secret && vault) {
      headers['X-EchoTrace-Signature'] = vault.signWebhookPayload(webhookConfig.secret, payload);
    }

    try {
      const response = await this.fetchImpl(webhookConfig.url, {
        method: 'POST',
        headers,
        body: payload,
        signal: AbortSignal.timeout(3000)
      });
      if (response.ok) {
        this.webhookSuccessCount += 1;
        return { sent: true, statusCode: response.status, deliveryId };
      }
      this.webhookFailureCount += 1;
      return { sent: false, statusCode: response.status, deliveryId };
    } catch (err) {
      this.webhookFailureCount += 1;
      return { sent: false, error: err.message, deliveryId };
    }
  }

  getStats() {
    return {
      sweepsRun: this.sweepsRun,
      webhookSuccessCount: this.webhookSuccessCount,
      webhookFailureCount: this.webhookFailureCount
    };
  }
}
