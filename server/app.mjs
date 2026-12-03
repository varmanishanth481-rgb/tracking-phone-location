import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  GoogleTokenError,
  SESSION_COOKIE_NAME,
  SessionSigner,
  clearSessionCookie,
  createGoogleTokenVerifier,
  formatSessionCookie,
  parseCookies
} from './auth.mjs';
import { reverseGeocode } from './geo.mjs';
import { canListAllTenantDevices, hasPermission } from './rbac.mjs';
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
  "script-src 'self' https://unpkg.com https://accounts.google.com https://apis.google.com https://www.gstatic.com",
  "style-src 'self' 'unsafe-inline' https://unpkg.com https://accounts.google.com",
  "img-src 'self' data: https://tile.openstreetmap.org https://*.tile.openstreetmap.org https://*.basemaps.cartocdn.com https://server.arcgisonline.com https://unpkg.com https://lh3.googleusercontent.com",
  "connect-src 'self' ws: wss: https://firestore.googleapis.com https://accounts.google.com https://oauth2.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com https://apis.google.com",
  "frame-src 'self' https://accounts.google.com https://*.firebaseapp.com https://*.web.app",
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
  if (err instanceof StoreError || err instanceof GoogleTokenError) {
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

function resolveDeviceAction(method, pathname) {
  if (method === 'DELETE' && (/^\/api\/owner\/devices\/[^/]+$/.test(pathname) || /\/trail$/.test(pathname))) {
    return 'erase';
  }
  if (/\/commands$/.test(pathname)) return 'command';
  if (/\/shares(?:\/[^/]+)?$/.test(pathname)) return 'shares';
  if (/\/audit\/verify$/.test(pathname)) return 'audit';
  if (method === 'GET') return 'read';
  return 'write';
}

function isUserMfaBypassed(user) {
  return Boolean(user?.mfaOptedOut && !user?.mfaEnabled);
}

function buildOwnerSessionClaims(user, { mfaVerified = false } = {}) {
  return {
    kind: 'owner_session',
    mfaVerified: Boolean(mfaVerified),
    tenantId: user.tenantId || null,
    role: user.role || 'device_owner',
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      tenantId: user.tenantId || null
    }
  };
}

function resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, requireMfa = true, store }) {
  const suppliedKey = req.headers['x-owner-key'];
  if (typeof suppliedKey === 'string' && ownerKey) {
    const a = Buffer.from(suppliedKey, 'utf8');
    const b = Buffer.from(ownerKey, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return {
        authorized: true,
        isUserAccount: false,
        mfaVerified: false,
        mfaRequired: false,
        mode: 'owner-key',
        ownerUid: null,
        tenantId: 'tenant-local',
        role: 'tenant_admin',
        user: {
          id: 'owner-key',
          username: 'owner',
          displayName: 'Master Owner Key',
          role: 'tenant_admin',
          tenantId: 'tenant-local'
        }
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

  let sawPreMfaToken = false;
  for (const candidate of candidateTokens) {
    const claims = sessionSigner.verify(candidate.token);
    if (claims?.kind === 'mfa_challenge') {
      sawPreMfaToken = true;
      continue;
    }
    if (claims?.kind === 'owner_session' && claims?.user?.id) {
      const requestedTenantId = claims.tenantId || claims.user.tenantId || null;
      const user = store ? store.getUserById(claims.user.id, requestedTenantId) : claims.user;
      if (user) {
        if (store && requestedTenantId && user.tenantId !== requestedTenantId) {
          return {
            authorized: false,
            isUserAccount: false,
            mfaVerified: false,
            mfaRequired: false,
            mode: null,
            ownerUid: null,
            tenantId: null,
            role: null,
            user: null
          };
        }
        const userOptedOut = isUserMfaBypassed(user);
        if (requireMfa && claims.mfaVerified !== true && !userOptedOut) {
          sawPreMfaToken = true;
          continue;
        }
        return {
          authorized: true,
          isUserAccount: true,
          mfaVerified: Boolean(claims.mfaVerified),
          mfaRequired: false,
          mode: candidate.mode,
          ownerUid: user.id,
          tenantId: user.tenantId || null,
          role: user.role || 'device_owner',
          user
        };
      }
    }
  }

  if (sawPreMfaToken) {
    return {
      authorized: false,
      isUserAccount: false,
      mfaVerified: false,
      mfaRequired: true,
      mode: null,
      ownerUid: null,
      tenantId: null,
      role: null,
      user: null
    };
  }

  if (!requireAuth && isSameOriginOrDirect(req) && isLoopbackAddress(req.socket?.remoteAddress)) {
    return {
      authorized: true,
      isUserAccount: false,
      mfaVerified: false,
      mfaRequired: false,
      mode: 'loopback',
      ownerUid: null,
      tenantId: 'tenant-local',
      role: 'tenant_admin',
      user: {
        id: 'owner-local',
        username: 'local-owner',
        displayName: 'Local Owner',
        role: 'tenant_admin',
        tenantId: 'tenant-local'
      }
    };
  }

  return {
    authorized: false,
    isUserAccount: false,
    mfaVerified: false,
    mfaRequired: false,
    mode: null,
    ownerUid: null,
    tenantId: null,
    role: null,
    user: null
  };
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
        const user = opts.store ? opts.store.getUserById(claims.ownerUid, claims.tenantId || null) : claims.user;
        if (!user || (claims.tenantId && user.tenantId !== claims.tenantId)) {
          return { authorized: false, mode: null, ownerUid: null, tenantId: null, role: null, user: null };
        }
        if (opts.requireMfa && claims.mfaVerified !== true && !isUserMfaBypassed(user)) {
          return { authorized: false, mfaRequired: true, mode: null, ownerUid: null, tenantId: null, role: null, user: null };
        }
        return {
          authorized: true,
          isUserAccount: true,
          mfaVerified: Boolean(claims.mfaVerified),
          mode: 'stream-token',
          ownerUid: user.id,
          tenantId: user.tenantId,
          role: user.role,
          user
        };
      }
      return {
        authorized: true,
        isUserAccount: false,
        mfaVerified: false,
        mode: 'stream-token',
        ownerUid: null,
        tenantId: claims.tenantId || 'tenant-local',
        role: 'tenant_admin',
        user: claims.user || null
      };
    }
  }
  return { authorized: false, mode: null, ownerUid: null, tenantId: null, role: null, user: null };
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
  requireMfa = true,
  googleClientIds = [],
  firebaseProjectId = '',
  firebaseConfig = null,
  googleTrustsMfa = false,
  googleTokenVerifier = null,
  geocodeOptions = {},
  watchdogIntervalMs = 30_000,
  enableWatchdog = true,
  webhookFetchImpl = globalThis.fetch,
  corsOrigins = [],
  metrics = new ServerMetrics()
} = {}) {
  const cleanGoogleClientIds = Array.isArray(googleClientIds)
    ? googleClientIds.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  const cleanFirebaseProjectId = String(firebaseProjectId || firebaseConfig?.projectId || '').trim();
  const verifyGoogleToken =
    googleTokenVerifier ||
    createGoogleTokenVerifier({
      googleClientIds: cleanGoogleClientIds,
      firebaseProjectId: cleanFirebaseProjectId
    });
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

  function redactPayloadForTenantPeer(payload, clientUid) {
    if (!payload?.device || !clientUid || payload.device.uid === clientUid || !payload.device.vaultId) {
      return payload;
    }
    return {
      ...payload,
      device: {
        ...payload.device,
        finderReports: (payload.device.finderReports || []).map((r) => ({
          id: r.id,
          ts: r.ts,
          status: r.status,
          source: r.source,
          sealedForOwner: true,
          finderNote: '[Sealed to device owner individual vault]',
          contactHint: null,
          lat: null,
          lng: null,
          address: null
        })),
        recoveryTags: (payload.device.recoveryTags || []).map((t) => ({
          ...t,
          hint: '[Encrypted for device owner vault]'
        }))
      }
    };
  }

  function broadcastAll(eventName, payload) {
    const targetUid = payload?.device?.uid || payload?.uid || payload?.ownerUid || null;
    const targetTenantId = payload?.device?.tenantId || payload?.tenantId || null;
    for (const client of sseClients) {
      if (client.tenantId && targetTenantId && client.tenantId !== targetTenantId) {
        continue;
      }
      if (client.ownerUid && targetUid && client.ownerUid !== targetUid) {
        if (!client.tenantId || !targetTenantId || !canListAllTenantDevices(client.role)) {
          continue;
        }
      }
      const scopedPayload = redactPayloadForTenantPeer(payload, client.ownerUid);
      const frame = `event: ${eventName}\ndata: ${JSON.stringify(scopedPayload)}\n\n`;
      try {
        client.res.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
    wsHub.broadcastOwner(
      { type: eventName, ...payload },
      { targetUid, targetTenantId, transformForClient: (c) => ({ type: eventName, ...redactPayloadForTenantPeer(payload, c.meta?.ownerUid) }) }
    );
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
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-owner-key, x-beacon-token, x-watch-unlock, x-report-claim-secret');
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

      /* ---------- Multi-User Auth & MFA Endpoints ---------- */
      const respondAuthOutcome = (
        user,
        { statusCode = 200, isNewUser = false, mfaSetup = null, mfaSatisfiedByProvider = false, provider = 'local' } = {}
      ) => {
        const userOptedOut = isUserMfaBypassed(user);
        if (!requireMfa || mfaSatisfiedByProvider || userOptedOut) {
          const mfaVerifiedClaim = Boolean(mfaSatisfiedByProvider);
          const sessionToken = sessionSigner.sign(buildOwnerSessionClaims(user, { mfaVerified: mfaVerifiedClaim }));
          return sendJson(
            req,
            res,
            statusCode,
            {
              authenticated: true,
              mfaRequired: false,
              mfaVerified: mfaVerifiedClaim,
              mfaSkipped: userOptedOut && !mfaSatisfiedByProvider,
              isNewUser,
              provider,
              user,
              tenants: store.listUserTenants(user.id),
              ...(mfaSetup ? { mfaSetup } : {}),
              sessionToken
            },
            {
              'Set-Cookie': formatSessionCookie(sessionToken, 12 * 3600, isSecureRequest(req), {
                crossSite: isCrossOriginRequest(req)
              })
            }
          );
        }

        const enrollRequired = isNewUser || !user.mfaEnabled;
        const mfaToken = sessionSigner.sign(
          {
            kind: 'mfa_challenge',
            purpose: enrollRequired ? 'enroll' : 'login',
            userId: user.id,
            tenantId: user.tenantId
          },
          enrollRequired ? 600 : 300
        );
        return sendJson(req, res, statusCode, {
          mfaRequired: true,
          mfaEnrollmentRequired: enrollRequired,
          isNewUser,
          provider,
          mfaToken,
          user: {
            id: user.id,
            username: user.username,
            email: user.email || null,
            displayName: user.displayName,
            tenantId: user.tenantId,
            tenantName: user.tenantName,
            role: user.role,
            authProvider: user.authProvider || 'local',
            avatarUrl: user.avatarUrl || null,
            mfaEnabled: user.mfaEnabled,
            mfaOptedOut: Boolean(user.mfaOptedOut)
          },
          ...(mfaSetup ? { mfaSetup } : {})
        });
      };

      if (method === 'POST' && pathname === '/api/auth/register') {
        const limit = authLimiter.check(`reg:${clientIp}`);
        if (!limit.allowed) {
          return sendJson(req, res, 429, { error: 'Too many registration attempts.', code: 'RATE_LIMITED' });
        }
        const body = await readJsonBody(req);
        const registered = await store.registerOwnerUser(body);
        const { mfaSetup, ...user } = registered;
        return respondAuthOutcome(user, { statusCode: 201, isNewUser: true, mfaSetup, provider: 'local' });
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
        return respondAuthOutcome(user, { statusCode: 200, isNewUser: false, provider: user.authProvider || 'local' });
      }

      if (method === 'POST' && pathname === '/api/auth/google') {
        const limit = authLimiter.check(`google:${clientIp}`);
        if (!limit.allowed) {
          return sendJson(req, res, 429, { error: 'Too many Google sign-in attempts.', code: 'RATE_LIMITED' });
        }
        const body = await readJsonBody(req);
        const rawToken = body?.idToken || body?.credential || '';
        const identity = await verifyGoogleToken(rawToken);
        const { user, isNewUser, mfaSetup } = await store.authenticateGoogleUser({
          sub: identity.sub,
          email: identity.email,
          emailVerified: identity.emailVerified,
          displayName: identity.displayName,
          avatarUrl: identity.avatarUrl,
          tenantName: body?.tenantName,
          skipMfa: body?.skipMfa,
          enableMfa: body?.enableMfa
        });
        return respondAuthOutcome(user, {
          statusCode: isNewUser ? 201 : 200,
          isNewUser,
          mfaSetup,
          mfaSatisfiedByProvider: Boolean(googleTrustsMfa || identity.providerMfaVerified),
          provider: identity.provider
        });
      }

      if (method === 'POST' && pathname === '/api/auth/mfa/verify') {
        const limit = authLimiter.check(`mfa:${clientIp}`);
        if (!limit.allowed) {
          return sendJson(req, res, 429, { error: 'Too many MFA verification attempts.', code: 'RATE_LIMITED' });
        }
        const body = await readJsonBody(req);
        const claims = sessionSigner.verify(body?.mfaToken);
        if (!claims || claims.kind !== 'mfa_challenge' || !claims.userId) {
          return sendJson(req, res, 401, { error: 'Invalid or expired MFA challenge token.', code: 'INVALID_MFA_CHALLENGE' });
        }

        const verification = await store.verifyUserMfa(claims.userId, body?.code);
        if (!verification.valid) {
          const message =
            verification.reason === 'MFA_CODE_REPLAYED'
              ? 'This TOTP code was already used. Wait for the next 30-second code or use a backup recovery code.'
              : 'Invalid TOTP authenticator code or backup recovery code.';
          return sendJson(req, res, 401, { error: message, code: verification.reason || 'INVALID_MFA_CODE' });
        }

        const user = store.getUserById(claims.userId, claims.tenantId || null);
        if (!user) {
          return sendJson(req, res, 401, { error: 'Account no longer exists.', code: 'USER_NOT_FOUND' });
        }
        const sessionToken = sessionSigner.sign(buildOwnerSessionClaims(user, { mfaVerified: true }));
        return sendJson(
          req,
          res,
          200,
          {
            authenticated: true,
            mfaRequired: false,
            mfaVerified: true,
            method: verification.method,
            remainingBackupCodes: verification.remainingBackupCodes ?? null,
            user,
            tenants: store.listUserTenants(user.id),
            sessionToken
          },
          {
            'Set-Cookie': formatSessionCookie(sessionToken, 12 * 3600, isSecureRequest(req), {
              crossSite: isCrossOriginRequest(req)
            })
          }
        );
      }

      if (method === 'POST' && pathname === '/api/auth/mfa/skip') {
        const limit = authLimiter.check(`mfa-skip:${clientIp}`);
        if (!limit.allowed) {
          return sendJson(req, res, 429, { error: 'Too many MFA skip attempts.', code: 'RATE_LIMITED' });
        }
        const body = await readJsonBody(req);
        const claims = sessionSigner.verify(body?.mfaToken);
        if (!claims || claims.kind !== 'mfa_challenge' || claims.purpose !== 'enroll' || !claims.userId) {
          return sendJson(req, res, 403, {
            error: 'MFA setup can only be skipped during initial sign-up enrollment.',
            code: 'INVALID_MFA_SKIP_TOKEN'
          });
        }

        const updatedUser = store.skipUserMfaEnrollment(claims.userId);
        const user = store.getUserById(updatedUser.id, claims.tenantId || null);
        const sessionToken = sessionSigner.sign(buildOwnerSessionClaims(user, { mfaVerified: false }));
        return sendJson(
          req,
          res,
          200,
          {
            authenticated: true,
            mfaRequired: false,
            mfaVerified: false,
            mfaSkipped: true,
            user,
            tenants: store.listUserTenants(user.id),
            sessionToken
          },
          {
            'Set-Cookie': formatSessionCookie(sessionToken, 12 * 3600, isSecureRequest(req), {
              crossSite: isCrossOriginRequest(req)
            })
          }
        );
      }

      if (method === 'POST' && pathname === '/api/auth/mfa/enroll') {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, requireMfa, store });
        if (!auth.authorized || !auth.isUserAccount) {
          return sendJson(req, res, 403, {
            error: 'Authenticated user session required to enroll TOTP MFA.',
            code: auth.mfaRequired ? 'MFA_REQUIRED' : 'OWNER_AUTH_REQUIRED'
          });
        }
        const mfaSetup = await store.prepareUserMfaEnrollment(auth.ownerUid);
        const mfaToken = sessionSigner.sign(
          {
            kind: 'mfa_challenge',
            purpose: 'opt_in',
            userId: auth.ownerUid,
            tenantId: auth.tenantId
          },
          600
        );
        return sendJson(req, res, 200, {
          mfaRequired: true,
          mfaEnrollmentRequired: true,
          mfaToken,
          mfaSetup
        });
      }

      if (method === 'POST' && pathname === '/api/auth/switch-tenant') {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, requireMfa, store });
        if (!auth.authorized || !auth.isUserAccount || (requireMfa && !auth.mfaVerified && !isUserMfaBypassed(auth.user))) {
          return sendJson(req, res, 403, {
            error: auth.mfaRequired ? 'MFA verification required.' : 'Authenticated user account required.',
            code: auth.mfaRequired ? 'MFA_REQUIRED' : 'OWNER_AUTH_REQUIRED'
          });
        }
        const body = await readJsonBody(req);
        const targetTenantId = sanitizeText(body?.tenantId, 64);
        const membership = store.getUserTenantMembership(auth.ownerUid, targetTenantId);
        if (!membership) {
          return sendJson(req, res, 403, {
            error: 'Access denied: you are not a member of that workspace.',
            code: 'CROSS_TENANT_FORBIDDEN'
          });
        }
        const user = store.getUserById(auth.ownerUid, targetTenantId);
        const sessionToken = sessionSigner.sign(buildOwnerSessionClaims(user, { mfaVerified: auth.mfaVerified }));
        return sendJson(
          req,
          res,
          200,
          { user, tenants: store.listUserTenants(user.id), sessionToken },
          {
            'Set-Cookie': formatSessionCookie(sessionToken, 12 * 3600, isSecureRequest(req), {
              crossSite: isCrossOriginRequest(req)
            })
          }
        );
      }

      if (method === 'GET' && pathname === '/api/auth/mfa/status') {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, requireMfa, store });
        if (!auth.authorized || !auth.isUserAccount || (requireMfa && !auth.mfaVerified && !isUserMfaBypassed(auth.user))) {
          return sendJson(req, res, 403, {
            error: 'Authenticated user session required.',
            code: auth.mfaRequired ? 'MFA_REQUIRED' : 'OWNER_AUTH_REQUIRED'
          });
        }
        return sendJson(req, res, 200, {
          ...store.getMfaStatus(auth.ownerUid),
          requireMfa
        });
      }

      if (method === 'POST' && pathname === '/api/auth/mfa/rotate') {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, requireMfa, store });
        if (!auth.authorized || !auth.isUserAccount || !auth.mfaVerified) {
          return sendJson(req, res, 403, {
            error: 'Verified MFA session required to rotate authenticator credentials.',
            code: 'MFA_REQUIRED'
          });
        }
        const rotated = await store.rotateUserMfa(auth.ownerUid);
        return sendJson(req, res, 200, { mfaSetup: rotated });
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        return sendJson(req, res, 200, { loggedOut: true }, { 'Set-Cookie': clearSessionCookie() });
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, requireMfa, store });
        return sendJson(req, res, 200, {
          authenticated: auth.authorized,
          mode: auth.mode,
          requireAuth,
          requireMfa,
          mfaVerified: auth.mfaVerified,
          mfaOptedOut: isUserMfaBypassed(auth.user),
          mfaRequired: Boolean(auth.mfaRequired),
          hasRegisteredUsers: store.hasRegisteredUsers(),
          authProviders: {
            local: true,
            googleEnabled: cleanGoogleClientIds.length > 0 || Boolean(cleanFirebaseProjectId) || Boolean(googleTokenVerifier),
            googleClientId: cleanGoogleClientIds[0] || null,
            firebaseProjectId: cleanFirebaseProjectId || null,
            firebaseApiKey: firebaseConfig?.apiKey || null,
            firebaseAuthDomain: firebaseConfig?.authDomain || null
          },
          user: auth.user,
          tenants: auth.authorized && auth.ownerUid ? store.listUserTenants(auth.ownerUid) : []
        });
      }

      if (method === 'POST' && pathname === '/api/auth/stream-token') {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, requireMfa, store });
        if (!auth.authorized) {
          return sendJson(req, res, 403, {
            error: auth.mfaRequired ? 'MFA verification required.' : 'Owner authorization required.',
            code: auth.mfaRequired ? 'MFA_REQUIRED' : 'OWNER_AUTH_REQUIRED'
          });
        }
        const streamToken = sessionSigner.sign(
          {
            kind: 'owner_stream',
            mode: auth.mode,
            ownerUid: auth.ownerUid,
            tenantId: auth.tenantId,
            role: auth.role,
            mfaVerified: auth.mfaVerified,
            user: auth.user
          },
          120
        );
        return sendJson(req, res, 200, { streamToken, expiresInSeconds: 120 });
      }

      if (method === 'GET' && pathname === '/api/events') {
        const auth = resolveStreamSession(req, url, { ownerKey, sessionSigner, requireAuth, requireMfa, store });
        if (!auth.authorized) {
          return sendJson(req, res, 403, {
            error: auth.mfaRequired ? 'MFA verification required for live stream.' : 'Owner authorization required for live stream.',
            code: auth.mfaRequired ? 'MFA_REQUIRED' : 'FORBIDDEN'
          });
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff'
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ts: new Date().toISOString(), requestId, tenantId: auth.tenantId })}\n\n`);
        const sseClient = { res, ownerUid: auth.ownerUid, tenantId: auth.tenantId, role: auth.role };
        sseClients.add(sseClient);
        req.on('close', () => {
          sseClients.delete(sseClient);
        });
        return;
      }

      /* ---------- Individual Personal Data Vault API (Owner + Verified MFA or Explicit Opt-Out) ---------- */
      if (pathname === '/api/vault' || pathname.startsWith('/api/vault/')) {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, requireMfa, store });
        if (!auth.authorized || !auth.isUserAccount || (!auth.mfaVerified && !isUserMfaBypassed(auth.user))) {
          return sendJson(req, res, 403, {
            error: 'Individual personal vault access requires standard user sign-up and verified multi-factor authentication.',
            code: 'MFA_REQUIRED'
          });
        }

        if (method === 'GET' && pathname === '/api/vault') {
          return sendJson(req, res, 200, { vault: store.getPersonalVault(auth.ownerUid) });
        }
        if (method === 'PUT' && pathname === '/api/vault/profile') {
          const body = await readJsonBody(req);
          return sendJson(req, res, 200, { vault: store.updatePersonalVaultProfile(auth.ownerUid, body) });
        }
        if (method === 'POST' && pathname === '/api/vault/entries') {
          const body = await readJsonBody(req);
          return sendJson(req, res, 201, { vault: store.addPersonalVaultEntry(auth.ownerUid, body) });
        }
        const vaultEntryDelMatch = pathname.match(/^\/api\/vault\/entries\/([^/]+)$/);
        if (vaultEntryDelMatch && method === 'DELETE') {
          return sendJson(req, res, 200, { vault: store.deletePersonalVaultEntry(auth.ownerUid, vaultEntryDelMatch[1]) });
        }
        if (method === 'POST' && pathname === '/api/vault/rotate') {
          const rotated = store.rotatePersonalUserVault(auth.ownerUid);
          return sendJson(req, res, 200, rotated);
        }
        return sendJson(req, res, 404, { error: 'Vault route not found.', code: 'NOT_FOUND' });
      }

      /* ---------- Multi-Tenant & RBAC Workspace API ---------- */
      if (pathname === '/api/tenants' || pathname.startsWith('/api/tenants/')) {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, requireMfa, store });
        if (!auth.authorized || !auth.isUserAccount || (requireMfa && !auth.mfaVerified && !isUserMfaBypassed(auth.user))) {
          return sendJson(req, res, 403, {
            error: 'Verified user session required for tenant management.',
            code: 'MFA_REQUIRED'
          });
        }

        if (method === 'GET' && pathname === '/api/tenants') {
          return sendJson(req, res, 200, {
            activeTenantId: auth.tenantId,
            tenants: store.listUserTenants(auth.ownerUid)
          });
        }
        if (method === 'POST' && pathname === '/api/tenants') {
          const body = await readJsonBody(req);
          const created = store.createTenant(auth.ownerUid, body);
          return sendJson(req, res, 201, { tenant: created });
        }
        const membersMatch = pathname.match(/^\/api\/tenants\/([^/]+)\/members$/);
        if (membersMatch) {
          if (method === 'GET') {
            return sendJson(req, res, 200, {
              tenantId: membersMatch[1],
              members: store.listTenantMembers(membersMatch[1], auth.ownerUid)
            });
          }
          if (method === 'POST') {
            const body = await readJsonBody(req);
            const member = store.addOrUpdateTenantMember(membersMatch[1], auth.ownerUid, body);
            return sendJson(req, res, 201, { member });
          }
        }
        const memberDelMatch = pathname.match(/^\/api\/tenants\/([^/]+)\/members\/([^/]+)$/);
        if (memberDelMatch && method === 'DELETE') {
          const removed = store.removeTenantMember(memberDelMatch[1], auth.ownerUid, memberDelMatch[2]);
          return sendJson(req, res, 200, removed);
        }
        return sendJson(req, res, 404, { error: 'Tenant route not found.', code: 'NOT_FOUND' });
      }

      /* ---------- Owner & Tenant-Scoped Device API Endpoints ---------- */
      if (pathname.startsWith('/api/owner/')) {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, requireMfa, store });
        if (!auth.authorized) {
          return sendJson(req, res, 403, {
            error: auth.mfaRequired
              ? 'Multi-factor authentication (TOTP or backup recovery code) is required.'
              : 'Owner authorization required (sign in or provide x-owner-key).',
            code: auth.mfaRequired ? 'MFA_REQUIRED' : 'OWNER_AUTH_REQUIRED'
          });
        }

        const ownerDeviceIdMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)(?:\/|$)/);
        if (ownerDeviceIdMatch && !(method === 'POST' && pathname === '/api/owner/devices/demo')) {
          store.getDeviceRowOrThrow(ownerDeviceIdMatch[1], {
            userId: auth.ownerUid,
            tenantId: auth.tenantId,
            role: auth.role,
            action: resolveDeviceAction(method, pathname)
          });
        }

        if (method === 'GET' && pathname === '/api/owner/metrics') {
          if (!hasPermission(auth.role, 'metrics:read')) {
            return sendJson(req, res, 403, { error: 'Insufficient RBAC permissions for metrics.', code: 'RBAC_FORBIDDEN' });
          }
          return sendJson(req, res, 200, {
            metrics: {
              ...metrics,
              uptimeSec: Math.floor((Date.now() - metrics.startedMs) / 1000),
              sseClients: sseClients.size,
              responseTimeMs: Date.now() - reqStartMs
            },
            websocket: wsHub.getStats(),
            database: store.db.getStats({
              ownerUid: canListAllTenantDevices(auth.role) ? null : auth.ownerUid,
              tenantId: auth.tenantId
            }),
            watchdog: watchdog.getStats(),
            rateLimits: {
              finderRejected: finderLimiter.rejectedCount,
              pingRejected: pingLimiter.rejectedCount
            }
          });
        }

        if (method === 'GET' && pathname === '/api/owner/metrics/prometheus') {
          if (!hasPermission(auth.role, 'metrics:read')) {
            return sendJson(req, res, 403, { error: 'Insufficient RBAC permissions for metrics.', code: 'RBAC_FORBIDDEN' });
          }
          const dbStats = store.db.getStats({
            ownerUid: canListAllTenantDevices(auth.role) ? null : auth.ownerUid,
            tenantId: auth.tenantId
          });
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
          if (!hasPermission(auth.role, 'vault:rekey')) {
            return sendJson(req, res, 403, { error: 'tenant_admin role required for master key re-keying.', code: 'RBAC_FORBIDDEN' });
          }
          const result = await store.rekeyVault();
          return sendJson(req, res, 200, result);
        }

        if (method === 'POST' && pathname === '/api/owner/backup') {
          if (!hasPermission(auth.role, 'vault:rekey') && !hasPermission(auth.role, 'tenant:manage')) {
            return sendJson(req, res, 403, { error: 'tenant_admin role required for database backup.', code: 'RBAC_FORBIDDEN' });
          }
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
          const list = store.listDevices({
            ownerUid: auth.ownerUid,
            tenantId: auth.tenantId,
            role: auth.role
          }).map((d) => ({
            ...d,
            wsConnected: wsHub.isBeaconConnected(d.id)
          }));
          return sendJson(req, res, 200, { devices: list });
        }

        if (method === 'POST' && pathname === '/api/owner/devices') {
          if (!hasPermission(auth.role, 'devices:write') && !hasPermission(auth.role, 'devices:write_own')) {
            return sendJson(req, res, 403, { error: 'Insufficient RBAC permissions to register devices.', code: 'RBAC_FORBIDDEN' });
          }
          const body = await readJsonBody(req);
          const ownerUid = auth.ownerUid || body?.uid || 'owner-local';
          const created = await store.createDevice({
            ...body,
            uid: ownerUid,
            tenantId: auth.tenantId
          });
          broadcastAll('device_created', { device: created });
          return sendJson(req, res, 201, { device: created });
        }

        if (method === 'POST' && pathname === '/api/owner/devices/demo') {
          if (!hasPermission(auth.role, 'devices:write') && !hasPermission(auth.role, 'devices:write_own')) {
            return sendJson(req, res, 403, { error: 'Insufficient RBAC permissions to create demo devices.', code: 'RBAC_FORBIDDEN' });
          }
          const ownerUid = auth.ownerUid || 'owner-local';
          const created = store.createDemoDevice({ uid: ownerUid, tenantId: auth.tenantId });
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
            const result = await store.deleteDevice(deviceId, {
              userId: auth.ownerUid,
              tenantId: auth.tenantId,
              role: auth.role,
              action: 'erase'
            });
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
            resCmd.device = store.serializeForOwner(store.getDeviceRowOrThrow(deviceId), Date.now(), { actorUserId: auth.ownerUid });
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
          const outboxRow = store.retryWebhookDelivery(webhookRetryMatch[1], {
            ownerUid: { userId: auth.ownerUid, tenantId: auth.tenantId, role: auth.role, action: 'write' }
          });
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

        const recoveryTagsMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/recovery-tags$/);
        if (recoveryTagsMatch && method === 'POST') {
          const body = await readJsonBody(req);
          const updated = store.addDeviceRecoveryTag(recoveryTagsMatch[1], body);
          broadcastAll('device_updated', { device: updated });
          return sendJson(req, res, 201, { device: updated });
        }

        const recoveryTagDelMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/recovery-tags\/([^/]+)$/);
        if (recoveryTagDelMatch && method === 'DELETE') {
          const updated = store.deleteDeviceRecoveryTag(recoveryTagDelMatch[1], recoveryTagDelMatch[2]);
          broadcastAll('device_updated', { device: updated });
          return sendJson(req, res, 200, { device: updated });
        }

        const publicAlertMatch = pathname.match(/^\/api\/owner\/devices\/([^/]+)\/public-alert$/);
        if (publicAlertMatch && method === 'POST') {
          const body = await readJsonBody(req);
          const updated = store.setPublicLostAlert(publicAlertMatch[1], body);
          broadcastAll('device_updated', { device: updated });
          return sendJson(req, res, 200, { device: updated });
        }

        if (trailQueryMatch && method === 'DELETE') {
          const updated = await store.eraseDeviceLocationData(trailQueryMatch[1]);
          broadcastAll('device_updated', { device: updated });
          return sendJson(req, res, 200, { device: updated });
        }
      }

      if (method === 'POST' && pathname === '/api/geocode/reverse') {
        const auth = resolveOwnerSession(req, { ownerKey, sessionSigner, requireAuth, requireMfa, store });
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

      /* ---------- Zero-PII Public Lost Device Reporting API ---------- */
      if (method === 'GET' && pathname === '/api/public/alerts') {
        const limit = finderLimiter.check(`pub_alerts:${clientIp}`);
        if (!limit.allowed) {
          return sendJson(req, res, 429, { error: 'Rate limit exceeded.', code: 'RATE_LIMITED' });
        }
        const area = url.searchParams.get('area') || '';
        const category = url.searchParams.get('category') || '';
        const alerts = store.listPublicLostAlerts({ area, category, limit: 30 });
        return sendJson(req, res, 200, { alerts });
      }

      if (method === 'POST' && pathname === '/api/public/reports') {
        const limit = finderLimiter.check(`pub_rep:${clientIp}`);
        if (!limit.allowed) {
          return sendJson(req, res, 429, {
            error: 'Too many public reports. Please wait a moment.',
            code: 'RATE_LIMITED',
            retryAfterSec: limit.retryAfterSec
          });
        }
        const body = await readJsonBody(req);
        const result = await store.submitPublicLostOrFoundReport({
          ...body,
          geocodeOptions
        });
        metrics.finderReportsReceived += 1;
        if (result.internalMatch) {
          broadcastAll('finder_report', { device: result.internalMatch.ownerView });
          if (result.internalMatch.webhookConfig?.url) {
            watchdog
              .enqueueAndDeliver(result.internalMatch.deviceId, result.internalMatch.webhookConfig, 'device.public_report', {
                deviceId: result.internalMatch.deviceId,
                deviceName: result.internalMatch.ownerView.name,
                trackingCode: result.publicReceipt.trackingCode
              })
              .catch(() => {});
          }
        }
        return sendJson(req, res, 201, result.publicReceipt);
      }

      const pubStatusMatch = pathname.match(/^\/api\/public\/reports\/([^/]+)$/);
      if (pubStatusMatch && method === 'GET') {
        const claimSecret = req.headers['x-report-claim-secret'] || url.searchParams.get('claimSecret') || '';
        const status = store.getPublicReportStatus(pubStatusMatch[1], claimSecret);
        return sendJson(req, res, 200, status);
      }

      /* ---------- Static UI Pages ---------- */
      if (method === 'GET' && pathname === '/') {
        return await serveStaticFile(req, res, webDir, 'index.html');
      }
      if (method === 'GET' && (pathname === '/beacon' || pathname === '/beacon/')) {
        return await serveStaticFile(req, res, webDir, 'beacon.html');
      }
      if (method === 'GET' && (pathname === '/report' || pathname === '/report/')) {
        return await serveStaticFile(req, res, webDir, 'report.html');
      }
      if (method === 'GET' && /^\/found\/[^/]+$/.test(pathname)) {
        return await serveStaticFile(req, res, webDir, 'found.html');
      }
      if (method === 'GET' && /^\/watch\/[^/]+$/.test(pathname)) {
        return await serveStaticFile(req, res, webDir, 'watch.html');
      }
      const staticAssetMatch = pathname.match(/^(?:\/(?:beacon|found|watch|report))?\/((?:css|js)\/.+)$/);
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
        const auth = resolveStreamSession(req, url, { ownerKey, sessionSigner, requireAuth, requireMfa, store });
        if (!auth.authorized) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        wsHub.acceptUpgrade(req, socket, head, {
          role: 'owner',
          ownerUid: auth.ownerUid,
          tenantId: auth.tenantId,
          tenantRole: auth.role
        });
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
