import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  SESSION_COOKIE_NAME,
  SessionSigner,
  clearSessionCookie,
  formatSessionCookie,
  parseCookies
} from './auth.mjs';
import { reverseGeocode } from './geo.mjs';
import {
  RateLimiter,
  generateToken,
  isLoopbackAddress,
  sanitizeText,
  validateTelemetryPayload
} from './security.mjs';
import { StoreError } from './store.mjs';
import { RecoveryWatchdog } from './watchdog.mjs';
import { WebSocketHub } from './ws.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const MAX_BODY_BYTES = 256 * 1024; // Accommodates up to 50-point batch telemetry syncs cleanly

const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://unpkg.com",
  "style-src 'self' 'unsafe-inline' https://unpkg.com",
  "img-src 'self' data: https://tile.openstreetmap.org https://*.tile.openstreetmap.org https://*.basemaps.cartocdn.com https://server.arcgisonline.com https://unpkg.com",
  "connect-src 'self' ws: wss: https://firestore.googleapis.com",
  "frame-ancestors 'self'",
  "base-uri 'self'"
].join('; ');

export class ServerMetrics {
  constructor() {
    this.startedAt = new Date().toISOString();
    this.startedMs = Date.now();
    this.totalRequests = 0;
    this.geocodeCacheHits = 0;
    this.geocodeCacheMisses = 0;
    this.pingsIngested = 0;
    this.batchPointsIngested = 0;
    this.commandsDelivered = 0;
    this.finderReportsReceived = 0;
  }

  recordCacheHit() {
    this.geocodeCacheHits += 1;
  }

  recordCacheMiss() {
    this.geocodeCacheMisses += 1;
  }
}

function sendCompressed(req, res, statusCode, bodyBuffer, headers) {
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  const canGzip = acceptEnc.includes('gzip') && bodyBuffer.length >= 1024;
  if (canGzip) {
    zlib.gzip(bodyBuffer, (err, gz) => {
      if (err) {
        res.writeHead(statusCode, headers);
        res.end(bodyBuffer);
        return;
      }
      res.writeHead(statusCode, {
        ...headers,
        'Content-Encoding': 'gzip',
        Vary: 'Accept-Encoding'
      });
      res.end(gz);
    });
    return;
  }
  res.writeHead(statusCode, headers);
  res.end(bodyBuffer);
}

function sendJson(req, res, statusCode, data, extraHeaders = {}) {
  const buf = Buffer.from(JSON.stringify(data), 'utf8');
  sendCompressed(req, res, statusCode, buf, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
}

function sendError(req, res, err) {
  if (err instanceof StoreError) {
    return sendJson(req, res, err.statusCode, { error: err.message, code: err.code });
  }
  return sendJson(req, res, 500, { error: 'Internal server error.', code: 'INTERNAL_ERROR' });
}

async function readJsonBody(req) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new StoreError('Request payload exceeds 256 KB limit.', 413, 'PAYLOAD_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new StoreError('Invalid JSON request body.', 400, 'INVALID_JSON');
  }
}

function getLanAddresses() {
  const ifaces = os.networkInterfaces();
  const addresses = [];
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        addresses.push(entry.address);
      }
    }
  }
  return addresses;
}

function isSameOriginOrDirect(req) {
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite && fetchSite === 'cross-site') {
    return false;
  }
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    try {
      const parsed = new URL(origin);
      if (parsed.host !== host) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function isSecureRequest(req) {
  return Boolean(req.socket?.encrypted || req.headers['x-forwarded-proto'] === 'https');
}

function isCrossOriginRequest(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) return false;
  try {
    return new URL(origin).host !== host;
  } catch {
    return false;
  }
}

function resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, store }) {
  const suppliedKey = req.headers['x-owner-key'];
  if (typeof suppliedKey === 'string' && ownerKey) {
    const a = Buffer.from(suppliedKey, 'utf8');
    const b = Buffer.from(ownerKey, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return {
        authorized: true,
        mode: 'owner-key',
        ownerUid: null,
        user: { id: 'owner-key', username: 'owner', displayName: 'Master Owner Key', role: 'owner' }
      };
    }
  }

  const cookies = parseCookies(req.headers.cookie);
  const authHeader = req.headers.authorization;
  const candidateTokens = [];
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    candidateTokens.push({ mode: 'bearer-session', token: authHeader.slice(7).trim() });
  }
  if (cookies[SESSION_COOKIE_NAME]) {
    candidateTokens.push({ mode: 'cookie-session', token: cookies[SESSION_COOKIE_NAME] });
  }

  for (const candidate of candidateTokens) {
    const claims = sessionSigner.verify(candidate.token);
    if (claims?.kind === 'owner_session' && claims?.user?.id) {
      const user = store ? store.getUserById(claims.user.id) : claims.user;
      if (user) {
        return { authorized: true, mode: candidate.mode, ownerUid: user.id, user };
      }
    }
  }

  if (!requireAuth && isSameOriginOrDirect(req) && isLoopbackAddress(req.socket?.remoteAddress)) {
    return {
      authorized: true,
      mode: 'loopback',
      ownerUid: null,
      user: { id: 'owner-local', username: 'local-owner', displayName: 'Local Owner', role: 'owner' }
    };
  }

  return { authorized: false, mode: null, ownerUid: null, user: null };
}

function resolveStreamSession(req, url, opts) {
  const direct = resolveOwnerSession(req, opts);
  if (direct.authorized) {
    return direct;
  }
  const streamToken = url?.searchParams?.get('streamToken');
  if (typeof streamToken === 'string' && streamToken) {
    const claims = opts.sessionSigner.verify(streamToken);
    if (claims?.kind === 'owner_stream') {
      if (claims.ownerUid) {
        const user = opts.store ? opts.store.getUserById(claims.ownerUid) : claims.user;
        if (!user) {
          return { authorized: false, mode: null, ownerUid: null, user: null };
        }
        return { authorized: true, mode: 'stream-token', ownerUid: user.id, user };
      }
      return {
        authorized: true,
        mode: 'stream-token',
        ownerUid: null,
        user: claims.user || null
      };
    }
  }
  return { authorized: false, mode: null, ownerUid: null, user: null };
}

function isWatchUnlocked(req, shareToken, sessionSigner, url = null) {
  const unlockCandidates = [
    req.headers['x-watch-unlock'],
    url?.searchParams?.get('unlock')
  ];
  for (const unlockToken of unlockCandidates) {
    if (typeof unlockToken === 'string' && unlockToken) {
      const claims = sessionSigner.verify(unlockToken);
      if (claims?.kind === 'watch_unlock' && claims.shareToken === shareToken) {
        return true;
      }
    }
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieKey = `echotrace_watch_${shareToken.slice(0, 14)}`;
  if (cookies[cookieKey]) {
    const claims = sessionSigner.verify(cookies[cookieKey]);
    if (claims?.kind === 'watch_unlock' && claims.shareToken === shareToken) {
      return true;
    }
  }
  return false;
}

async function serveStaticFile(req, res, webDir, relativePath) {
  const resolvedRoot = path.resolve(webDir);
  const resolvedTarget = path.resolve(resolvedRoot, relativePath);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    return sendJson(req, res, 403, { error: 'Forbidden path.', code: 'FORBIDDEN' });
  }

  try {
    const content = await fs.readFile(resolvedTarget);
    const ext = path.extname(resolvedTarget).toLowerCase();
    // OSM tile servers reject requests without a Referer header; keep no-referrer on token-bearing pages.
    const referrerPolicy = ext === '.html' && relativePath !== 'index.html'
      ? 'no-referrer'
      : 'strict-origin-when-cross-origin';
    const extraSecurity = ext === '.html'
      ? {
          'Content-Security-Policy': CSP_POLICY,
          'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()'
        }
      : {};
    return sendCompressed(req, res, 200, content, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': referrerPolicy,
      ...extraSecurity
    });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return sendJson(req, res, 404, { error: 'Not found.', code: 'NOT_FOUND' });
    }
    throw err;
  }
}

export function createAppServer({
  store,
  webDir = path.resolve(process.cwd(), 'web'),
  dataDir = path.resolve(process.cwd(), 'data'),
  ownerKey = generateToken('own_'),
  sessionSecret = '',
  requireAuth = true,
  geocodeOptions = {},
  watchdogIntervalMs = 30_000,
  enableWatchdog = true,
  webhookFetchImpl = globalThis.fetch,
  corsOrigins = [],
  metrics = new ServerMetrics()
} = {}) {
  const sseClients = new Set();
  const finderLimiter = new RateLimiter({ windowMs: 60_000, maxRequests: 20 });
  const pingLimiter = new RateLimiter({ windowMs: 60_000, maxRequests: 120 });
  const authLimiter = new RateLimiter({ windowMs: 60_000, maxRequests: 25 });
  const fallbackSigningKey = crypto
    .createHmac('sha256', store.cryptoVault.key)
    .update('echotrace-session-signer-v1', 'utf8')
    .digest();
  const sessionSigner = new SessionSigner(sessionSecret || fallbackSigningKey);

  if (!store.metrics) {
    store.metrics = metrics;
  }

  function broadcastAll(eventName, payload) {
    const targetUid = payload?.device?.uid || payload?.uid || payload?.ownerUid || null;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      if (client.ownerUid && targetUid && client.ownerUid !== targetUid) {
        continue;
      }
      try {
        client.res.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
    wsHub.broadcastOwner({ type: eventName, ...payload }, targetUid);
    if (payload?.device?.id) {
      wsHub.broadcastWatch(payload.device.id, {
        type: eventName,
        device: {
          id: payload.device.id,
          name: payload.device.name,
          platform: payload.device.platform,
          status: payload.device.status,
          lostMode: payload.device.lostMode,
          lastLocation: payload.device.lastLocation,
          trail: payload.device.trail,
          geofences: payload.device.geofences,
          recoveryZone: payload.device.recoveryZone,
          intelligence: payload.device.intelligence,
          finderReports: payload.device.finderReports,
          updatedAt: payload.device.updatedAt
        }
      });
    }
  }

  const wsHub = new WebSocketHub({
    onBeaconMessage: async (client, msg) => {
      const deviceId = client.meta.deviceId;
      if (!deviceId) return;

      if (msg.type === 'ping') {
        const check = validateTelemetryPayload(msg.payload || msg);
        if (!check.ok) {
          client.sendJson({ type: 'error', error: check.error });
          return;
        }
        try {
          const result = await store.recordLocationPing(deviceId, check.data, { geocodeOptions });
          metrics.pingsIngested += 1;
          metrics.commandsDelivered += result.deliveredCommands.length;
          broadcastAll('device_updated', { device: result.device });
          client.sendJson({
            type: 'ping_ack',
            ts: result.device.lastLocation?.ts,
            status: result.device.status,
            pendingCommands: result.deliveredCommands
          });
        } catch (err) {
          client.sendJson({ type: 'error', error: err.message });
        }
        return;
      }

      if (msg.type === 'command_ack' && msg.commandId) {
        try {
          const ackRes = store.ackCommand(deviceId, msg.commandId, msg.note || 'ACK via WebSocket');
          broadcastAll('device_updated', { device: ackRes.device });
        } catch (err) {
          client.sendJson({ type: 'error', error: err.message });
        }
      }
    }
  });

  const watchdog = new RecoveryWatchdog({
    store,
    cryptoVault: store.cryptoVault,
    intervalMs: watchdogIntervalMs,
    fetchImpl: webhookFetchImpl,
    metrics,
    onOfflineAlert: (evt) => {
      broadcastAll('offline_alert', { device: evt.device });
      broadcastAll('device_updated', { device: evt.device });
    },
    onEscalationAlert: (esc) => {
      broadcastAll('escalation_alert', { device: esc.device });
      broadcastAll('device_updated', { device: esc.device });
    }
  });

  if (enableWatchdog) {
    watchdog.start();
  }

  const keepaliveTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 20_000);
  keepaliveTimer.unref();

  const server = http.createServer(async (req, res) => {
    const requestId = generateToken('req_').slice(0, 16);
    const reqStartMs = Date.now();
    metrics.totalRequests += 1;
    res.setHeader('X-Request-Id', requestId);

    const origin = req.headers.origin;
    if (origin && Array.isArray(corsOrigins) && corsOrigins.length > 0) {
      const allowAll = corsOrigins.includes('*');
      if (allowAll || corsOrigins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-owner-key, x-beacon-token, x-watch-unlock');
        res.setHeader('Vary', 'Origin');
      }
    }

    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = decodeURIComponent(url.pathname);
      const method = (req.method || 'GET').toUpperCase();
      const clientIp = req.socket?.remoteAddress || 'unknown';

      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'GET' && pathname === '/api/health') {
        const dbStats = store.db.getStats();
        return sendJson(req, res, 200, {
          status: 'ok',
          service: 'EchoTrace Recovery Vault',
          storageEngine: dbStats.engine,
          journalMode: dbStats.journalMode,
          encryptedAtRest: true,
          websocketEnabled: true,
          wsStats: wsHub.getStats(),
          uptimeSec: Math.floor((Date.now() - metrics.startedMs) / 1000),
          timestamp: new Date().toISOString()
        });
      }

      /* ---------- Multi-User Auth Endpoints ---------- */
      if (method === 'POST' && pathname === '/api/auth/register') {
        const limit = authLimiter.check(`reg:${clientIp}`);
        if (!limit.allowed) {
          return sendJson(req, res, 429, { error: 'Too many registration attempts.', code: 'RATE_LIMITED' });
        }
        const body = await readJsonBody(req);
        const user = await store.registerOwnerUser(body);
        const token = sessionSigner.sign({ kind: 'owner_session', user: { id: user.id, username: user.username, role: user.role } });
        return sendJson(
          req,
          res,
          201,
          { user, sessionToken: token },
          { 'Set-Cookie': formatSessionCookie(token, 12 * 3600, isSecureRequest(req), { crossSite: isCrossOriginRequest(req) }) }
        );
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const limit = authLimiter.check(`login:${clientIp}`);
        if (!limit.allowed) {
          return sendJson(req, res, 429, { error: 'Too many login attempts.', code: 'RATE_LIMITED' });
        }
        const body = await readJsonBody(req);
        const user = await store.authenticateOwnerUser(body);
        if (!user) {
          return sendJson(req, res, 401, { error: 'Invalid username/email or password.', code: 'INVALID_CREDENTIALS' });
        }
        const token = sessionSigner.sign({ kind: 'owner_session', user: { id: user.id, username: user.username, role: user.role } });
        return sendJson(
          req,
          res,
          200,
          { user, sessionToken: token },
          { 'Set-Cookie': formatSessionCookie(token, 12 * 3600, isSecureRequest(req), { crossSite: isCrossOriginRequest(req) }) }
        );
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        return sendJson(req, res, 200, { loggedOut: true }, { 'Set-Cookie': clearSessionCookie() });
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, store });
        return sendJson(req, res, 200, {
          authenticated: auth.authorized,
          mode: auth.mode,
          requireAuth,
          hasRegisteredUsers: store.hasRegisteredUsers(),
          user: auth.user
        });
      }

      if (method === 'POST' && pathname === '/api/auth/stream-token') {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, store });
        if (!auth.authorized) {
          return sendJson(req, res, 403, { error: 'Owner authorization required.', code: 'OWNER_AUTH_REQUIRED' });
        }
        const streamToken = sessionSigner.sign(
          {
            kind: 'owner_stream',
            mode: auth.mode,
            ownerUid: auth.ownerUid,
            user: auth.user
          },
          120
        );
        return sendJson(req, res, 200, { streamToken, expiresInSeconds: 120 });
      }

      if (method === 'GET' && pathname === '/api/events') {
        const auth = resolveStreamSession(req, url, { ownerKey, sessionSigner, requireAuth, store });
        if (!auth.authorized) {
          return sendJson(req, res, 403, { error: 'Owner authorization required for live stream.', code: 'FORBIDDEN' });
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff'
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ts: new Date().toISOString(), requestId })}\n\n`);
        const sseClient = { res, ownerUid: auth.ownerUid };
        sseClients.add(sseClient);
        req.on('close', () => {
          sseClients.delete(sseClient);
        });
        return;
      }

      /* ---------- Owner API Endpoints ---------- */
      if (pathname.startsWith('/api/owner/')) {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, store });
        if (!auth.authorized) {
          return sendJson(req, res, 403, {
            error: 'Owner authorization required (sign in or provide x-owner-key).',
            code: 'OWNER_AUTH_REQUIRED'
          });
        }

        const ownerDeviceIdMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)(?:\/|$)/);
        if (ownerDeviceIdMatch && !(method === 'POST' && pathname === '/api/owner/devices/demo')) {
          store.getDeviceRowOrThrow(ownerDeviceIdMatch[1], auth.ownerUid);
        }

        if (method === 'GET' && pathname === '/api/owner/metrics') {
          return sendJson(req, res, 200, {
            metrics: {
              ...metrics,
              uptimeSec: Math.floor((Date.now() - metrics.startedMs) / 1000),
              sseClients: sseClients.size,
              responseTimeMs: Date.now() - reqStartMs
            },
            websocket: wsHub.getStats(),
            database: store.db.getStats({ ownerUid: auth.ownerUid }),
            watchdog: watchdog.getStats(),
            rateLimits: {
              finderRejected: finderLimiter.rejectedCount,
              pingRejected: pingLimiter.rejectedCount
            }
          });
        }

        if (method === 'GET' && pathname === '/api/owner/metrics/prometheus') {
          const dbStats = store.db.getStats();
          const wsStats = wsHub.getStats();
          const wdStats = watchdog.getStats();
          const lines = [
            '# HELP echotrace_requests_total Total HTTP requests handled',
            '# TYPE echotrace_requests_total counter',
            `echotrace_requests_total ${metrics.totalRequests}`,
            '# HELP echotrace_pings_ingested_total Total location fixes ingested',
            '# TYPE echotrace_pings_ingested_total counter',
            `echotrace_pings_ingested_total ${metrics.pingsIngested}`,
            '# HELP echotrace_batch_points_ingested_total Total offline batch points synced',
            '# TYPE echotrace_batch_points_ingested_total counter',
            `echotrace_batch_points_ingested_total ${metrics.batchPointsIngested}`,
            '# HELP echotrace_ws_connections_active Active WebSocket connections',
            '# TYPE echotrace_ws_connections_active gauge',
            `echotrace_ws_connections_active ${wsStats.totalWsConnections}`,
            '# HELP echotrace_sqlite_size_bytes SQLite database file size in bytes',
            '# TYPE echotrace_sqlite_size_bytes gauge',
            `echotrace_sqlite_size_bytes ${dbStats.dbSizeBytes}`,
            '# HELP echotrace_devices_total Total protected devices',
            '# TYPE echotrace_devices_total gauge',
            `echotrace_devices_total ${dbStats.counts.devices}`,
            '# HELP echotrace_webhook_deliveries_success_total Successful outbound webhooks',
            '# TYPE echotrace_webhook_deliveries_success_total counter',
            `echotrace_webhook_deliveries_success_total ${wdStats.webhookSuccessCount}`
          ].join('\n') + '\n';
          res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
          res.end(lines);
          return;
        }

        if (method === 'POST' && pathname === '/api/owner/vault/rekey') {
          const result = await store.rekeyVault();
          return sendJson(req, res, 200, result);
        }

        if (method === 'POST' && pathname === '/api/owner/backup') {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const destPath = path.join(dataDir, 'backups', `echotrace-${stamp}.db`);
          const result = await store.db.backupTo(destPath);
          return sendJson(req, res, 201, { backup: result });
        }

        if (method === 'GET' && pathname === '/api/owner/network-info') {
          const port = server.address()?.port || 4173;
          return sendJson(req, res, 200, {
            port,
            lanAddresses: getLanAddresses(),
            localOrigin: `http://${req.headers.host || `127.0.0.1:${port}`}`
          });
        }

        if (method === 'GET' && pathname === '/api/owner/devices') {
          const list = store.listDevices({ ownerUid: auth.ownerUid }).map((d) => ({
            ...d,
            wsConnected: wsHub.isBeaconConnected(d.id)
          }));
          return sendJson(req, res, 200, { devices: list });
        }

        if (method === 'POST' && pathname === '/api/owner/devices') {
          const body = await readJsonBody(req);
          const ownerUid = auth.ownerUid || body?.uid || 'owner-local';
          const created = await store.createDevice({ ...body, uid: ownerUid });
          broadcastAll('device_created', { device: created });
          return sendJson(req, res, 201, { device: created });
        }

        if (method === 'POST' && pathname === '/api/owner/devices/demo') {
          const ownerUid = auth.ownerUid || 'owner-local';
          const created = store.createDemoDevice({ uid: ownerUid });
          broadcastAll('device_created', { device: created });
          return sendJson(req, res, 201, { device: created });
        }

        const deviceMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)$/);
        if (deviceMatch) {
          const deviceId = deviceMatch[1];
          if (method === 'PATCH') {
            const body = await readJsonBody(req);
            const updated = await store.updateDeviceSettings(deviceId, body);
            broadcastAll('device_updated', { device: updated });
            return sendJson(req, res, 200, { device: updated });
          }
          if (method === 'DELETE') {
            const result = await store.deleteDevice(deviceId, auth.ownerUid);
            broadcastAll('device_deleted', result);
            return sendJson(req, res, 200, result);
          }
        }

        const trailQueryMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/trail$/);
        if (trailQueryMatch && method === 'GET') {
          const fromParam = url.searchParams.get('from');
          const toParam = url.searchParams.get('to');
          const fromMs = fromParam ? Date.parse(fromParam) : null;
          const toMs = toParam ? Date.parse(toParam) : null;
          const eventType = url.searchParams.get('eventType') || null;
          const limit = url.searchParams.get('limit') || 100;
          const points = store.queryTrail(trailQueryMatch[1], {
            fromMs: Number.isFinite(fromMs) ? fromMs : null,
            toMs: Number.isFinite(toMs) ? toMs : null,
            eventType,
            limit
          });
          return sendJson(req, res, 200, { deviceId: trailQueryMatch[1], count: points.length, points });
        }

        const consentOwnerMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/consent$/);
        if (consentOwnerMatch && method === 'POST') {
          const body = await readJsonBody(req);
          const updated = await store.recordConsent(consentOwnerMatch[1], body);
          broadcastAll('device_updated', { device: updated });
          return sendJson(req, res, 200, { device: updated });
        }

        const auditVerifyMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/audit\/verify$/);
        if (auditVerifyMatch && method === 'GET') {
          const verification = store.verifyAuditChain(auditVerifyMatch[1]);
          return sendJson(req, res, 200, verification);
        }

        const geofencesMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/geofences$/);
        if (geofencesMatch && method === 'POST') {
          const body = await readJsonBody(req);
          const updated = store.addGeofence(geofencesMatch[1], body);
          broadcastAll('device_updated', { device: updated });
          return sendJson(req, res, 201, { device: updated });
        }

        const geofenceDeleteMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/geofences\/([^/]+)$/);
        if (geofenceDeleteMatch && method === 'DELETE') {
          const updated = store.deleteGeofence(geofenceDeleteMatch[1], geofenceDeleteMatch[2]);
          broadcastAll('device_updated', { device: updated });
          return sendJson(req, res, 200, { device: updated });
        }

        const sharesMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/shares$/);
        if (sharesMatch && method === 'POST') {
          const body = await readJsonBody(req);
          const resShare = await store.createEmergencyShare(sharesMatch[1], body);
          broadcastAll('device_updated', { device: resShare.device });
          return sendJson(req, res, 201, resShare);
        }

        const shareDeleteMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/shares\/([^/]+)$/);
        if (shareDeleteMatch && method === 'DELETE') {
          const updated = store.revokeEmergencyShare(shareDeleteMatch[1], shareDeleteMatch[2]);
          broadcastAll('device_updated', { device: updated });
          return sendJson(req, res, 200, { device: updated });
        }

        const commandsOwnerMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/commands$/);
        if (commandsOwnerMatch && method === 'POST') {
          const deviceId = commandsOwnerMatch[1];
          const body = await readJsonBody(req);
          const resCmd = store.queueCommand(deviceId, body);
          // Push instantaneously over live WebSocket if beacon is connected!
          const pushedCount = wsHub.pushToBeacon(deviceId, {
            type: 'command',
            command: resCmd.command
          });
          if (pushedCount > 0) {
            store.markCommandsDelivered(deviceId, [resCmd.command.id]);
            resCmd.command.status = 'delivered';
            resCmd.pushedViaWebSocket = true;
            resCmd.device = store.serializeForOwner(store.getDeviceRowOrThrow(deviceId));
          }
          broadcastAll('device_updated', { device: resCmd.device });
          return sendJson(req, res, 201, resCmd);
        }

        const rotateTokenMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/rotate-token$/);
        if (rotateTokenMatch && method === 'POST') {
          const updated = store.rotateBeaconToken(rotateTokenMatch[1]);
          broadcastAll('device_updated', { device: updated });
          return sendJson(req, res, 200, { device: updated });
        }

        const rotateFinderMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/rotate-finder-code$/);
        if (rotateFinderMatch && method === 'POST') {
          const updated = store.rotateFinderCode(rotateFinderMatch[1]);
          broadcastAll('device_updated', { device: updated });
          return sendJson(req, res, 200, { device: updated });
        }

        const webhookDeliveriesMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/webhooks\/deliveries$/);
        if (webhookDeliveriesMatch && method === 'GET') {
          store.getDeviceRowOrThrow(webhookDeliveriesMatch[1]);
          return sendJson(req, res, 200, {
            deliveries: store.listWebhookDeliveries(webhookDeliveriesMatch[1], 30)
          });
        }

        const webhookRetryMatch = pathname.match(/^\/api\/owner\/webhooks\/([^/]+)\/retry$/);
        if (webhookRetryMatch && method === 'POST') {
          const outboxRow = store.retryWebhookDelivery(webhookRetryMatch[1], { ownerUid: auth.ownerUid });
          const outcome = await watchdog.deliverOutboxRow(outboxRow);
          return sendJson(req, res, outcome.sent ? 200 : 502, outcome);
        }

        const webhookTestMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/webhook\/test$/);
        if (webhookTestMatch && method === 'POST') {
          const row = store.getDeviceRowOrThrow(webhookTestMatch[1]);
          const webhookConfig = store.getWebhookConfig(row);
          if (!webhookConfig?.url) {
            throw new StoreError('No alertWebhookUrl configured on this device.', 400, 'NO_WEBHOOK');
          }
          const delivery = await watchdog.enqueueAndDeliver(row.id, webhookConfig, 'device.webhook_test', {
            deviceId: row.id,
            deviceName: row.name,
            message: 'Test alert from EchoTrace Recovery Watchdog Outbox'
          });
          return sendJson(req, res, delivery.sent ? 200 : 502, delivery);
        }

        const simMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/simulate$/);
        if (simMatch && method === 'POST') {
          const body = await readJsonBody(req);
          const updated = await store.simulateScenario(simMatch[1], sanitizeText(body.action, 40), {
            geocodeOptions
          });
          broadcastAll('device_updated', { device: updated });
          return sendJson(req, res, 200, { device: updated });
        }

        const exportMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/export$/);
        if (exportMatch && method === 'GET') {
          const format = url.searchParams.get('format') || 'json';
          const exported = store.exportDeviceData(exportMatch[1], format);
          return sendCompressed(req, res, 200, Buffer.from(exported.body, 'utf8'), {
            'Content-Type': exported.contentType,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': `attachment; filename="${exported.filename}"`
          });
        }

        if (trailQueryMatch && method === 'DELETE') {
          const updated = await store.eraseDeviceLocationData(trailQueryMatch[1]);
          broadcastAll('device_updated', { device: updated });
          return sendJson(req, res, 200, { device: updated });
        }
      }

      if (method === 'POST' && pathname === '/api/geocode/reverse') {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, store });
        if (!auth.authorized) {
          return sendJson(req, res, 403, { error: 'Owner authorization required.', code: 'FORBIDDEN' });
        }
        const body = await readJsonBody(req);
        const lat = Number(body.lat);
        const lng = Number(body.lng);
        if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
          return sendJson(req, res, 400, { error: 'Valid lat and lng are required.', code: 'INVALID_COORDS' });
        }
        const address = await reverseGeocode(lat, lng, {
          ...geocodeOptions,
          cacheStore: store.db,
          metrics
        });
        return sendJson(req, res, 200, { address });
      }

      /* ---------- Device Beacon API ---------- */
      const beaconInfoMatch = pathname.match(/^\/api\/beacon\/([^/]+)\/info$/);
      if (beaconInfoMatch && method === 'GET') {
        const token = req.headers['x-beacon-token'] || url.searchParams.get('token');
        const row = store.verifyBeaconAccess(beaconInfoMatch[1], token);
        const view = store.serializeForOwner(row);
        return sendJson(req, res, 200, {
          deviceId: view.id,
          name: view.name,
          platform: view.platform,
          retentionMode: view.retentionMode,
          consent: view.consent,
          status: view.status
        });
      }

      const beaconConsentMatch = pathname.match(/^\/api\/beacon\/([^/]+)\/consent$/);
      if (beaconConsentMatch && method === 'POST') {
        const token = req.headers['x-beacon-token'];
        store.verifyBeaconAccess(beaconConsentMatch[1], token);
        const body = await readJsonBody(req);
        const updated = await store.recordConsent(beaconConsentMatch[1], body);
        broadcastAll('device_updated', { device: updated });
        return sendJson(req, res, 200, {
          deviceId: updated.id,
          consent: updated.consent,
          retentionMode: updated.retentionMode,
          status: updated.status
        });
      }

      const beaconPingMatch = pathname.match(/^\/api\/beacon\/([^/]+)\/ping$/);
      if (beaconPingMatch && method === 'POST') {
        const limit = pingLimiter.check(`${clientIp}:${beaconPingMatch[1]}`);
        if (!limit.allowed) {
          return sendJson(req, res, 429, {
            error: 'Rate limit exceeded for beacon pings.',
            code: 'RATE_LIMITED',
            retryAfterSec: limit.retryAfterSec
          });
        }
        const token = req.headers['x-beacon-token'];
        store.verifyBeaconAccess(beaconPingMatch[1], token);
        const body = await readJsonBody(req);
        const check = validateTelemetryPayload(body);
        if (!check.ok) {
          return sendJson(req, res, 400, { error: check.error, code: 'INVALID_TELEMETRY' });
        }
        const result = await store.recordLocationPing(beaconPingMatch[1], check.data, {
          geocodeOptions
        });
        metrics.pingsIngested += 1;
        metrics.commandsDelivered += result.deliveredCommands.length;

        broadcastAll('device_updated', { device: result.device });
        if (result.alerts.length > 0) {
          broadcastAll('anomaly_alert', { deviceId: result.device.id, uid: result.device.uid, alerts: result.alerts });
          if (result.webhookConfig?.url) {
            watchdog
              .enqueueAndDeliver(result.device.id, result.webhookConfig, 'device.alert', {
                deviceId: result.device.id,
                deviceName: result.device.name,
                alerts: result.alerts,
                lastLocation: result.device.lastLocation
              })
              .catch(() => {});
          }
        }

        return sendJson(req, res, 200, {
          recorded: true,
          ts: result.device.lastLocation?.ts,
          address: result.device.lastLocation?.address,
          status: result.device.status,
          alerts: result.alerts,
          pendingCommands: result.deliveredCommands
        });
      }

      const beaconBatchMatch = pathname.match(/^\/api\/beacon\/([^/]+)\/pings\/batch$/);
      if (beaconBatchMatch && method === 'POST') {
        const limit = pingLimiter.check(`batch:${clientIp}:${beaconBatchMatch[1]}`);
        if (!limit.allowed) {
          return sendJson(req, res, 429, { error: 'Batch rate limit exceeded.', code: 'RATE_LIMITED' });
        }
        const token = req.headers['x-beacon-token'];
        store.verifyBeaconAccess(beaconBatchMatch[1], token);
        const body = await readJsonBody(req);
        const result = await store.recordLocationBatch(beaconBatchMatch[1], body.points, { geocodeOptions });
        metrics.pingsIngested += result.ingestedCount;
        metrics.batchPointsIngested += result.ingestedCount;
        metrics.commandsDelivered += result.deliveredCommands.length;

        broadcastAll('device_updated', { device: result.device });
        if (result.alerts.length > 0) {
          broadcastAll('anomaly_alert', { deviceId: result.device.id, uid: result.device.uid, alerts: result.alerts });
        }

        return sendJson(req, res, 200, {
          ingestedCount: result.ingestedCount,
          status: result.device.status,
          alerts: result.alerts,
          pendingCommands: result.deliveredCommands
        });
      }

      const beaconCommandsMatch = pathname.match(/^\/api\/beacon\/([^/]+)\/commands$/);
      if (beaconCommandsMatch && method === 'GET') {
        const token = req.headers['x-beacon-token'] || url.searchParams.get('token');
        store.verifyBeaconAccess(beaconCommandsMatch[1], token);
        const delivered = store.fetchPendingCommands(beaconCommandsMatch[1]);
        metrics.commandsDelivered += delivered.length;
        return sendJson(req, res, 200, { pendingCommands: delivered });
      }

      const beaconCommandAckMatch = pathname.match(/^\/api\/beacon\/([^/]+)\/commands\/([^/]+)\/ack$/);
      if (beaconCommandAckMatch && method === 'POST') {
        const token = req.headers['x-beacon-token'];
        store.verifyBeaconAccess(beaconCommandAckMatch[1], token);
        const body = await readJsonBody(req);
        const ackRes = store.ackCommand(beaconCommandAckMatch[1], beaconCommandAckMatch[2], body.note || '');
        broadcastAll('device_updated', { device: ackRes.device });
        return sendJson(req, res, 200, { acked: true, commandId: ackRes.commandId, ackedAt: ackRes.ackedAt });
      }

      /* ---------- Emergency Responder Watch API ---------- */
      const watchInfoMatch = pathname.match(/^\/api\/watch\/([^/]+)$/);
      if (watchInfoMatch && method === 'GET') {
        const unlocked = isWatchUnlocked(req, watchInfoMatch[1], sessionSigner);
        const payload = store.serializeForResponder(watchInfoMatch[1], { unlocked });
        return sendJson(req, res, 200, payload);
      }

      const watchUnlockMatch = pathname.match(/^\/api\/watch\/([^/]+)\/unlock$/);
      if (watchUnlockMatch && method === 'POST') {
        const limit = authLimiter.check(`watch:${clientIp}:${watchUnlockMatch[1]}`);
        if (!limit.allowed) {
          return sendJson(req, res, 429, { error: 'Too many PIN attempts.', code: 'RATE_LIMITED' });
        }
        const body = await readJsonBody(req);
        const ok = await store.verifyEmergencySharePin(watchUnlockMatch[1], body.pin);
        if (!ok) {
          return sendJson(req, res, 401, { error: 'Incorrect Emergency Responder PIN.', code: 'INVALID_PIN' });
        }
        const unlockToken = sessionSigner.sign({ kind: 'watch_unlock', shareToken: watchUnlockMatch[1] }, 6 * 3600);
        const cookieKey = `echotrace_watch_${watchUnlockMatch[1].slice(0, 14)}`;
        const payload = store.serializeForResponder(watchUnlockMatch[1], { unlocked: true });
        return sendJson(
          req,
          res,
          200,
          { ...payload, unlockToken },
          { 'Set-Cookie': `${cookieKey}=${encodeURIComponent(unlockToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=21600` }
        );
      }

      /* ---------- Good Samaritan Finder Drop-Off API ---------- */
      const finderMatch = pathname.match(/^\/api\/finder\/([^/]+)$/);
      if (finderMatch && method === 'GET') {
        const row = store.getDeviceRowByFinderCodeOrThrow(finderMatch[1]);
        return sendJson(req, res, 200, store.serializeForFinder(row));
      }

      const finderReportMatch = pathname.match(/^\/api\/finder\/([^/]+)\/report$/);
      if (finderReportMatch && method === 'POST') {
        const limit = finderLimiter.check(`${clientIp}:${finderReportMatch[1]}`);
        if (!limit.allowed) {
          return sendJson(req, res, 429, {
            error: 'Too many finder submissions. Please wait a moment.',
            code: 'RATE_LIMITED',
            retryAfterSec: limit.retryAfterSec
          });
        }
        const body = await readJsonBody(req);
        const result = await store.recordFinderReport(finderReportMatch[1], {
          finderNote: body.finderNote,
          contactHint: body.contactHint,
          lat: body.lat,
          lng: body.lng,
          geocodeOptions
        });
        metrics.finderReportsReceived += 1;
        broadcastAll('finder_report', { device: result.ownerView });
        if (result.webhookConfig?.url) {
          watchdog
            .enqueueAndDeliver(result.deviceId, result.webhookConfig, 'device.finder_report', {
              deviceId: result.deviceId,
              deviceName: result.ownerView.name,
              report: result.finderReceipt
            })
            .catch(() => {});
        }
        return sendJson(req, res, 201, result.finderReceipt);
      }

      /* ---------- Static UI Pages ---------- */
      if (method === 'GET' && pathname === '/') {
        return await serveStaticFile(req, res, webDir, 'index.html');
      }
      if (method === 'GET' && (pathname === '/beacon' || pathname === '/beacon/')) {
        return await serveStaticFile(req, res, webDir, 'beacon.html');
      }
      if (method === 'GET' && /^\/found\/[^/]+$/.test(pathname)) {
        return await serveStaticFile(req, res, webDir, 'found.html');
      }
      if (method === 'GET' && /^\/watch\/[^/]+$/.test(pathname)) {
        return await serveStaticFile(req, res, webDir, 'watch.html');
      }
      const staticAssetMatch = pathname.match(/^(?:\/(?:beacon|found|watch))?\/((?:css|js)\/.+)$/);
      if (method === 'GET' && staticAssetMatch) {
        return await serveStaticFile(req, res, webDir, staticAssetMatch[1]);
      }

      return sendJson(req, res, 404, { error: 'Route not found.', code: 'NOT_FOUND' });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  /* ---------- RFC-6455 WebSocket Upgrade Handler ---------- */
  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = decodeURIComponent(url.pathname);

      if (pathname === '/ws/owner') {
        const auth = resolveStreamSession(req, url, { ownerKey, sessionSigner, requireAuth, store });
        if (!auth.authorized) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        wsHub.acceptUpgrade(req, socket, head, { role: 'owner', ownerUid: auth.ownerUid });
        return;
      }

      if (pathname === '/ws/beacon') {
        const deviceId = url.searchParams.get('id') || '';
        const token = url.searchParams.get('token') || req.headers['x-beacon-token'] || '';
        try {
          store.verifyBeaconAccess(deviceId, token);
        } catch {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wsHub.acceptUpgrade(req, socket, head, { role: 'beacon', deviceId });
        return;
      }

      if (pathname === '/ws/watch') {
        const shareToken = url.searchParams.get('token') || '';
        try {
          const share = store.getActiveShareRowOrThrow(shareToken);
          const unlocked = isWatchUnlocked(req, shareToken, sessionSigner, url);
          if (share.pin_hash && !unlocked) {
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
          }
          wsHub.acceptUpgrade(req, socket, head, { role: 'watch', deviceId: share.device_id });
          return;
        } catch {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    } catch {
      socket.destroy();
    }
  });

  async function closeAll() {
    watchdog.stop();
    wsHub.closeAll();
    clearInterval(keepaliveTimer);
    for (const client of sseClients) {
      try {
        client.res.end();
      } catch {
        // Ignore already-closed connections.
      }
    }
    sseClients.clear();
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
  }

  server.on('close', () => {
    watchdog.stop();
    wsHub.closeAll();
    clearInterval(keepaliveTimer);
    for (const client of sseClients) {
      try {
        client.res.end();
      } catch {
        // Ignore already-closed connections.
      }
    }
    sseClients.clear();
  });

  return { server, ownerKey, watchdog, metrics, wsHub, sessionSigner, closeAll };
}
