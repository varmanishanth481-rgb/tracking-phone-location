import crypto from 'node:crypto';

import { canListAllTenantDevices } from './rbac.mjs';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 64 * 1024;

export function computeWebSocketAccept(clientKey) {
  return crypto
    .createHash('sha1')
    .update(`${String(clientKey).trim()}${WS_MAGIC_GUID}`, 'utf8')
    .digest('base64');
}

export function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, data]);
}

export function tryDecodeWsFrame(buffer) {
  if (buffer.length < 2) return null;

  const b0 = buffer[0];
  const b1 = buffer[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let payloadLen = b1 & 0x7f;
  let offset = 2;

  if (payloadLen === 126) {
    if (buffer.length < offset + 2) return null;
    payloadLen = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (payloadLen === 127) {
    if (buffer.length < offset + 8) return null;
    const bigLen = buffer.readBigUInt64BE(offset);
    if (bigLen > BigInt(MAX_FRAME_BYTES)) {
      throw new Error('FRAME_TOO_LARGE');
    }
    payloadLen = Number(bigLen);
    offset += 8;
  }

  if (payloadLen > MAX_FRAME_BYTES) {
    throw new Error('FRAME_TOO_LARGE');
  }

  const maskBytes = masked ? 4 : 0;
  if (buffer.length < offset + maskBytes + payloadLen) {
    return null;
  }

  let payload;
  if (masked) {
    const maskKey = buffer.subarray(offset, offset + 4);
    offset += 4;
    const raw = buffer.subarray(offset, offset + payloadLen);
    payload = Buffer.allocUnsafe(payloadLen);
    for (let i = 0; i < payloadLen; i += 1) {
      payload[i] = raw[i] ^ maskKey[i & 3];
    }
  } else {
    payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
  }

  return {
    frame: { fin, opcode, payload },
    bytesConsumed: offset + payloadLen
  };
}

class WsClient {
  constructor(socket, role, meta = {}) {
    this.socket = socket;
    this.role = role; // 'owner' | 'beacon' | 'watch'
    this.meta = meta;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.alive = true;
    this.closed = false;
  }

  sendJson(obj) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeWsFrame(0x01, JSON.stringify(obj)));
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  ping() {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeWsFrame(0x09));
    } catch {
      this.close();
    }
  }

  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    try {
      const buf = Buffer.allocUnsafe(2);
      buf.writeUInt16BE(code, 0);
      this.socket.end(encodeWsFrame(0x08, buf));
    } catch {
      this.socket.destroy();
    }
  }
}

/**
 * Pure-Node RFC-6455 WebSocket Hub providing:
 *  - /ws/owner  : real-time owner telemetry & alert stream
 *  - /ws/beacon : instant bi-directional push channel for remote ring/SOS commands & ping ACKs
 *  - /ws/watch  : scoped live stream for emergency responder share links
 */
export class WebSocketHub {
  constructor({ onBeaconMessage = null, heartbeatMs = 25_000 } = {}) {
    this.ownerClients = new Set();
    this.beaconClients = new Map(); // deviceId -> Set<WsClient>
    this.watchClients = new Map(); // deviceId -> Set<WsClient>
    this.allClients = new Set();
    this.onBeaconMessage = onBeaconMessage;

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.allClients) {
        if (!client.alive) {
          this.removeClient(client);
          client.close(1001);
          continue;
        }
        client.alive = false;
        client.ping();
      }
    }, heartbeatMs);
    this.heartbeatTimer.unref();
  }

  acceptUpgrade(req, socket, head, { role, deviceId = null, ownerUid = null, tenantId = null, tenantRole = 'device_owner' } = {}) {
    const wsKey = req.headers['sec-websocket-key'];
    if (!wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return null;
    }

    const accept = computeWebSocketAccept(wsKey);
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n'
      ].join('\r\n')
    );

    const client = new WsClient(socket, role, { deviceId, ownerUid, tenantId, tenantRole });
    this.allClients.add(client);

    if (role === 'owner') {
      this.ownerClients.add(client);
    } else if (role === 'beacon' && deviceId) {
      if (!this.beaconClients.has(deviceId)) this.beaconClients.set(deviceId, new Set());
      this.beaconClients.get(deviceId).add(client);
    } else if (role === 'watch' && deviceId) {
      if (!this.watchClients.has(deviceId)) this.watchClients.set(deviceId, new Set());
      this.watchClients.get(deviceId).add(client);
    }

    if (head && head.length > 0) {
      this.handleData(client, head);
    }

    socket.on('data', (chunk) => this.handleData(client, chunk));
    socket.on('close', () => this.removeClient(client));
    socket.on('error', () => this.removeClient(client));

    client.sendJson({ type: 'ws_connected', role, deviceId, ts: new Date().toISOString() });
    return client;
  }

  handleData(client, chunk) {
    client.buffer = Buffer.concat([client.buffer, chunk]);
    if (client.buffer.length > MAX_FRAME_BYTES * 2) {
      this.removeClient(client);
      client.close(1009);
      return;
    }

    while (true) {
      let decoded;
      try {
        decoded = tryDecodeWsFrame(client.buffer);
      } catch {
        this.removeClient(client);
        client.close(1009);
        return;
      }

      if (!decoded) break;
      client.buffer = client.buffer.subarray(decoded.bytesConsumed);
      const { fin, opcode, payload } = decoded.frame;

      if (opcode === 0x08) {
        this.removeClient(client);
        client.close(1000);
        return;
      }
      if (opcode === 0x09) {
        client.alive = true;
        try {
          client.socket.write(encodeWsFrame(0x0a, payload));
        } catch {
          this.removeClient(client);
        }
        continue;
      }
      if (opcode === 0x0a) {
        client.alive = true;
        continue;
      }

      if (opcode === 0x01 || opcode === 0x00) {
        client.fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(client.fragments).toString('utf8');
          client.fragments = [];
          this.dispatchTextMessage(client, text);
        }
      }
    }
  }

  dispatchTextMessage(client, text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    if (parsed?.type === 'ping') {
      client.alive = true;
      client.sendJson({ type: 'pong', ts: new Date().toISOString() });
      return;
    }

    if (client.role === 'beacon' && this.onBeaconMessage) {
      Promise.resolve(this.onBeaconMessage(client, parsed)).catch(() => {});
    }
  }

  removeClient(client) {
    this.allClients.delete(client);
    this.ownerClients.delete(client);
    if (client.meta.deviceId) {
      const bSet = this.beaconClients.get(client.meta.deviceId);
      if (bSet) {
        bSet.delete(client);
        if (bSet.size === 0) this.beaconClients.delete(client.meta.deviceId);
      }
      const wSet = this.watchClients.get(client.meta.deviceId);
      if (wSet) {
        wSet.delete(client);
        if (wSet.size === 0) this.watchClients.delete(client.meta.deviceId);
      }
    }
  }

  isBeaconConnected(deviceId) {
    const set = this.beaconClients.get(deviceId);
    return Boolean(set && set.size > 0);
  }

  pushToBeacon(deviceId, eventObj) {
    const set = this.beaconClients.get(deviceId);
    if (!set || set.size === 0) return 0;
    let count = 0;
    for (const client of set) {
      if (client.sendJson(eventObj)) count += 1;
    }
    return count;
  }

  broadcastOwner(eventObj, targetOrOpts = null) {
    const opts = typeof targetOrOpts === 'string' ? { targetUid: targetOrOpts } : (targetOrOpts || {});
    const targetUid = opts.targetUid || null;
    const targetTenantId = opts.targetTenantId || null;
    const transformForClient = typeof opts.transformForClient === 'function' ? opts.transformForClient : null;

    for (const client of this.ownerClients) {
      const clientUid = client.meta?.ownerUid || null;
      const clientTenantId = client.meta?.tenantId || null;
      const clientRole = client.meta?.tenantRole || 'device_owner';

      if (clientTenantId && targetTenantId && clientTenantId !== targetTenantId) {
        continue;
      }
      if (clientUid && targetUid && clientUid !== targetUid) {
        if (!clientTenantId || !targetTenantId || !canListAllTenantDevices(clientRole)) {
          continue;
        }
      }
      client.sendJson(transformForClient ? transformForClient(client) : eventObj);
    }
  }

  broadcastWatch(deviceId, eventObj) {
    const set = this.watchClients.get(deviceId);
    if (!set) return;
    for (const client of set) {
      client.sendJson(eventObj);
    }
  }

  getStats() {
    return {
      totalWsConnections: this.allClients.size,
      ownerWsClients: this.ownerClients.size,
      connectedBeaconDevices: this.beaconClients.size,
      watchClients: Array.from(this.watchClients.values()).reduce((sum, s) => sum + s.size, 0)
    };
  }

  closeAll() {
    clearInterval(this.heartbeatTimer);
    for (const client of Array.from(this.allClients)) {
      this.removeClient(client);
      client.close(1001);
    }
  }
}
