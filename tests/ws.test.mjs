import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../server/app.mjs';
import { generateTotpCode } from '../server/mfa.mjs';
import { RecoveryVaultStore } from '../server/store.mjs';
import { tryDecodeWsFrame } from '../server/ws.mjs';

function encodeMaskedClientTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const maskKey = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ maskKey[i & 3];
  }

  let header;
  if (payload.length < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x81;
    header[1] = 0x80 | payload.length;
  } else {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  }
  return Buffer.concat([header, maskKey, masked]);
}

function connectRawWebSocket({ port, pathWithQuery, headers = {} }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      const key = crypto.randomBytes(16).toString('base64');
      const extraHeaders = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
      socket.write(
        [
          `GET ${pathWithQuery} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          ...extraHeaders,
          '\r\n'
        ].join('\r\n')
      );
    });

    let buffer = Buffer.alloc(0);
    let upgraded = false;
    const messages = [];

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const idx = buffer.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buffer.subarray(0, idx).toString('utf8');
        buffer = buffer.subarray(idx + 4);
        if (!head.includes('101 Switching Protocols')) {
          reject(new Error(`Handshake failed: ${head.split('\r\n')[0]}`));
          socket.destroy();
          return;
        }
        upgraded = true;
        resolve({ socket, messages, sendText: (t) => socket.write(encodeMaskedClientTextFrame(t)) });
      }

      while (buffer.length > 0) {
        const decoded = tryDecodeWsFrame(buffer);
        if (!decoded) break;
        buffer = buffer.subarray(decoded.bytesConsumed);
        if (decoded.frame.opcode === 0x01) {
          messages.push(JSON.parse(decoded.frame.payload.toString('utf8')));
        }
      }
    });

    socket.on('error', reject);
  });
}

test('RFC-6455 WebSocket Hub delivers commands immediately and processes beacon ACKs', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-ws-'));
  const store = await RecoveryVaultStore.create({
    dbFile: path.join(tmpDir, 'echotrace.db'),
    autoSeed: false
  });
  const { server, ownerKey, closeAll } = createAppServer({
    store,
    webDir: path.resolve(process.cwd(), 'web'),
    dataDir: tmpDir,
    enableWatchdog: false,
    geocodeOptions: { offlineOnly: true }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  let wsClient = null;
  try {
    const dev = await store.createDevice({ name: 'WS Phone' });
    await store.recordConsent(dev.id, { accepted: true });

    // Reject bad beacon token on upgrade
    await assert.rejects(() =>
      connectRawWebSocket({ port, pathWithQuery: `/ws/beacon?id=${dev.id}&token=wrong` })
    );

    wsClient = await connectRawWebSocket({
      port,
      pathWithQuery: `/ws/beacon?id=${dev.id}&token=${encodeURIComponent(dev.beaconToken)}`
    });

    // Queue command via HTTP -> instantaneously pushed over WebSocket
    const cmdRes = await fetch(`http://127.0.0.1:${port}/api/owner/devices/${dev.id}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-owner-key': ownerKey },
      body: JSON.stringify({ commandType: 'ring', message: 'Chime now' })
    });
    assert.equal(cmdRes.status, 201);
    const cmdJson = await cmdRes.json();
    assert.equal(cmdJson.pushedViaWebSocket, true);
    assert.equal(cmdJson.command.status, 'delivered');

    // Wait briefly for frame arrival
    await new Promise((r) => setTimeout(r, 80));
    const cmdMsg = wsClient.messages.find((m) => m.type === 'command');
    assert.ok(cmdMsg);
    assert.equal(cmdMsg.command.commandType, 'ring');

    // Beacon ACKs command right back over WebSocket
    wsClient.sendText(JSON.stringify({ type: 'command_ack', commandId: cmdMsg.command.id, note: 'Rang speaker' }));
    await new Promise((r) => setTimeout(r, 80));

    const updated = store.serializeForOwner(store.getDeviceRowOrThrow(dev.id));
    assert.equal(updated.commands[0].status, 'acked');
  } finally {
    wsClient?.socket.destroy();
    await closeAll();
    store.db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Owner WebSocket streams are isolated per authenticated user account', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-ws-auth-'));
  const store = await RecoveryVaultStore.create({
    dbFile: path.join(tmpDir, 'echotrace.db'),
    autoSeed: false
  });
  const { server, closeAll } = createAppServer({
    store,
    webDir: path.resolve(process.cwd(), 'web'),
    dataDir: tmpDir,
    enableWatchdog: false,
    geocodeOptions: { offlineOnly: true }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  let wsA = null;
  let wsB = null;
  try {
    // Unauthenticated /ws/owner rejected
    await assert.rejects(() => connectRawWebSocket({ port, pathWithQuery: '/ws/owner' }));

    const regA = await (await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ws_alice', password: 'AlicePassword123' })
    })).json();
    const mfaA = await (await fetch(`http://127.0.0.1:${port}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: regA.mfaToken, code: generateTotpCode(regA.mfaSetup.secretBase32) })
    })).json();
    const regB = await (await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ws_bob', password: 'BobPassword123' })
    })).json();
    const mfaB = await (await fetch(`http://127.0.0.1:${port}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: regB.mfaToken, code: generateTotpCode(regB.mfaSetup.secretBase32) })
    })).json();

    wsA = await connectRawWebSocket({
      port,
      pathWithQuery: '/ws/owner',
      headers: { Authorization: `Bearer ${mfaA.sessionToken}` }
    });
    wsB = await connectRawWebSocket({
      port,
      pathWithQuery: '/ws/owner',
      headers: { Authorization: `Bearer ${mfaB.sessionToken}` }
    });

    const createA = await fetch(`http://127.0.0.1:${port}/api/owner/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mfaA.sessionToken}` },
      body: JSON.stringify({ name: 'Alice WS Phone', platform: 'android' })
    });
    assert.equal(createA.status, 201);

    await new Promise((r) => setTimeout(r, 80));
    assert.ok(wsA.messages.some((m) => m.type === 'device_created' && m.device?.name === 'Alice WS Phone'));
    assert.equal(wsB.messages.some((m) => m.type === 'device_created'), false);

    // Owner WS also connects cleanly using a short-lived streamToken (cross-origin SSE/WS fallback)
    const stRes = await fetch(`http://127.0.0.1:${port}/api/auth/stream-token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${mfaA.sessionToken}` }
    });
    assert.equal(stRes.status, 200);
    const { streamToken } = await stRes.json();
    const wsStreamTok = await connectRawWebSocket({
      port,
      pathWithQuery: `/ws/owner?streamToken=${encodeURIComponent(streamToken)}`
    });
    assert.ok(wsStreamTok);
    wsStreamTok.socket.destroy();
  } finally {
    wsA?.socket.destroy();
    wsB?.socket.destroy();
    await closeAll();
    store.db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
