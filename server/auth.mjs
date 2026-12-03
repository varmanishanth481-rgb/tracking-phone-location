import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { assertNonPlaceholderSecret } from './config.mjs';

const scryptAsync = promisify(crypto.scrypt);
const SESSION_COOKIE_NAME = 'echotrace_session';

/**
 * Hashes a user password or PIN using scrypt with a 16-byte random salt.
 */
export async function hashSecret(secret) {
  const clean = String(secret || '');
  if (clean.length < 4) {
    throw new Error('Secret must be at least 4 characters.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(clean, salt, 64);
  return `scrypt$${salt}$${Buffer.from(derived).toString('hex')}`;
}

/**
 * Verifies a password or PIN against a stored scrypt hash in constant time.
 */
export async function verifySecret(candidate, storedHash) {
  if (typeof candidate !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, hexDigest] = parts;
  const derived = Buffer.from(await scryptAsync(candidate, salt, 64));
  const expected = Buffer.from(hexDigest, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

/**
 * Signs and verifies stateless HMAC-SHA256 session tokens for Owner Auth & Responder PIN unlocks.
 */
export class SessionSigner {
  constructor(signingKey) {
    if (Buffer.isBuffer(signingKey)) {
      this.key = signingKey;
    } else {
      const cleaned = assertNonPlaceholderSecret('SESSION_SECRET', signingKey);
      const material = cleaned || crypto.randomBytes(32);
      this.key = crypto.createHash('sha256').update(material).digest();
    }
  }

  sign(payload, ttlSeconds = 12 * 3600) {
    const nowSec = Math.floor(Date.now() / 1000);
    const body = {
      ...payload,
      iat: nowSec,
      exp: nowSec + ttlSeconds
    };
    const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', this.key).update(encoded, 'utf8').digest('base64url');
    return `${encoded}.${sig}`;
  }

  verify(token) {
    if (typeof token !== 'string' || !token.includes('.')) {
      return null;
    }
    const [encoded, sig] = token.split('.');
    if (!encoded || !sig) return null;

    const expectedSig = crypto.createHmac('sha256', this.key).update(encoded, 'utf8').digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      const nowSec = Math.floor(Date.now() / 1000);
      if (!parsed.exp || parsed.exp < nowSec) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }
}

export function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

export function formatSessionCookie(token, maxAgeSec = 12 * 3600, secure = false, { crossSite = false } = {}) {
  const useSameSiteNone = Boolean(secure && crossSite);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    useSameSiteNone ? 'SameSite=None' : 'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (secure || useSameSiteNone) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const FIREBASE_CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,120}\.[^\s@]{2,}$/;

export class GoogleTokenError extends Error {
  constructor(message, code = 'INVALID_GOOGLE_TOKEN', statusCode = 401) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

function parseMaxAgeSeconds(cacheControl, fallbackSec = 300) {
  if (typeof cacheControl !== 'string') return fallbackSec;
  const match = cacheControl.match(/max-age=(\d+)/i);
  if (!match) return fallbackSec;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 3600) : fallbackSec;
}

function decodeJwtPart(segment, label) {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    throw new GoogleTokenError(`Malformed Google ID token ${label}.`);
  }
}

function sanitizeAvatarUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 500) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function sanitizeGoogleDisplayName(rawName) {
  if (typeof rawName !== 'string') return null;
  const cleaned = rawName
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return cleaned || null;
}

/**
 * Creates a cached, zero-dependency RS256 verifier for Google OAuth (GIS / Credential Manager)
 * and Firebase Auth ID tokens using Node's native crypto module.
 */
export function createGoogleTokenVerifier({
  googleClientIds = [],
  firebaseProjectId = '',
  fetchImpl = globalThis.fetch
} = {}) {
  const allowedClients = Array.isArray(googleClientIds)
    ? googleClientIds.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  const cleanFirebaseProject = String(firebaseProjectId || '').trim();

  const certCaches = {
    googleJwks: { keysByKid: new Map(), fetchedAtMs: 0, expiresAtMs: 0 },
    firebaseX509: { keysByKid: new Map(), fetchedAtMs: 0, expiresAtMs: 0 }
  };

  async function loadKeyMap(cacheKey, url, extractKeys, forceRefresh = false) {
    const cache = certCaches[cacheKey];
    const nowMs = Date.now();
    if (!forceRefresh && cache.expiresAtMs > nowMs && cache.keysByKid.size > 0) {
      return cache.keysByKid;
    }
    const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) {
      throw new GoogleTokenError('Unable to fetch Google verification certificates.', 'GOOGLE_CERTS_UNAVAILABLE', 503);
    }
    const json = await res.json();
    const keysByKid = extractKeys(json);
    const maxAgeSec = parseMaxAgeSeconds(res.headers?.get?.('cache-control'), 300);
    cache.keysByKid = keysByKid;
    cache.fetchedAtMs = nowMs;
    cache.expiresAtMs = nowMs + maxAgeSec * 1000;
    return keysByKid;
  }

  async function resolvePublicKey(cacheKey, url, extractKeys, kid) {
    let keyMap = await loadKeyMap(cacheKey, url, extractKeys, false);
    if (keyMap.has(kid)) {
      return keyMap.get(kid);
    }
    if (Date.now() - certCaches[cacheKey].fetchedAtMs > 10_000) {
      keyMap = await loadKeyMap(cacheKey, url, extractKeys, true);
      if (keyMap.has(kid)) {
        return keyMap.get(kid);
      }
    }
    throw new GoogleTokenError('Google ID token signing key could not be verified.');
  }

  return async function verifyGoogleIdToken(idToken, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
    if (allowedClients.length === 0 && !cleanFirebaseProject) {
      throw new GoogleTokenError(
        'Google Sign-In is not configured on this server (set GOOGLE_CLIENT_ID or FIREBASE_PROJECT_ID).',
        'GOOGLE_AUTH_NOT_CONFIGURED',
        503
      );
    }
    if (typeof idToken !== 'string') {
      throw new GoogleTokenError('Google ID token is required.');
    }
    const parts = idToken.trim().split('.');
    if (parts.length !== 3 || parts.some((p) => !p)) {
      throw new GoogleTokenError('Malformed Google ID token.');
    }

    const [headerB64, payloadB64, sigB64] = parts;
    const header = decodeJwtPart(headerB64, 'header');
    const payload = decodeJwtPart(payloadB64, 'payload');

    if (header?.alg !== 'RS256' || typeof header?.kid !== 'string' || !header.kid) {
      throw new GoogleTokenError('Unsupported Google ID token signature algorithm.');
    }

    const iss = typeof payload?.iss === 'string' ? payload.iss : '';
    const isGoogleIssuer = iss === 'https://accounts.google.com' || iss === 'accounts.google.com';
    const expectedFirebaseIss = cleanFirebaseProject ? `https://securetoken.google.com/${cleanFirebaseProject}` : '';
    const isFirebaseIssuer = Boolean(cleanFirebaseProject && iss === expectedFirebaseIss);

    if (!isGoogleIssuer && !isFirebaseIssuer) {
      throw new GoogleTokenError('Google ID token issuer is not authorized.');
    }

    const audList = Array.isArray(payload?.aud) ? payload.aud : [payload?.aud];
    if (isGoogleIssuer) {
      if (allowedClients.length === 0) {
        throw new GoogleTokenError(
          'Server is missing GOOGLE_CLIENT_ID for Google OAuth ID token verification.',
          'GOOGLE_AUTH_NOT_CONFIGURED',
          503
        );
      }
      if (!audList.some((aud) => typeof aud === 'string' && allowedClients.includes(aud))) {
        throw new GoogleTokenError('Google ID token audience does not match GOOGLE_CLIENT_ID.');
      }
    } else {
      if (!audList.includes(cleanFirebaseProject)) {
        throw new GoogleTokenError('Firebase ID token audience does not match FIREBASE_PROJECT_ID.');
      }
      if (typeof payload?.auth_time !== 'number' || payload.auth_time > nowSec + 60) {
        throw new GoogleTokenError('Firebase ID token auth_time is invalid.');
      }
      const fbSignInProvider = payload?.firebase?.sign_in_provider;
      const fbGoogleIdentities = payload?.firebase?.identities?.['google.com'];
      if (fbSignInProvider !== 'google.com' && !(Array.isArray(fbGoogleIdentities) && fbGoogleIdentities.length > 0)) {
        throw new GoogleTokenError('Firebase ID token did not authenticate via Google Sign-In.');
      }
    }

    if (typeof payload?.exp !== 'number' || payload.exp <= nowSec - 60) {
      throw new GoogleTokenError('Google ID token has expired.');
    }
    if (typeof payload?.iat !== 'number' || payload.iat > nowSec + 60) {
      throw new GoogleTokenError('Google ID token issued-at timestamp is invalid.');
    }

    const publicKey = isGoogleIssuer
      ? await resolvePublicKey(
          'googleJwks',
          GOOGLE_JWKS_URL,
          (json) => {
            const map = new Map();
            for (const jwk of json?.keys || []) {
              if (jwk?.kid && jwk?.kty === 'RSA') {
                map.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
              }
            }
            return map;
          },
          header.kid
        )
      : await resolvePublicKey(
          'firebaseX509',
          FIREBASE_CERTS_URL,
          (json) => {
            const map = new Map();
            for (const [kid, pem] of Object.entries(json || {})) {
              if (typeof pem === 'string' && pem.includes('BEGIN CERTIFICATE')) {
                map.set(kid, crypto.createPublicKey(pem));
              }
            }
            return map;
          },
          header.kid
        );

    const signatureOk = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
      publicKey,
      Buffer.from(sigB64, 'base64url')
    );
    if (!signatureOk) {
      throw new GoogleTokenError('Google ID token signature verification failed.');
    }

    const sub = typeof payload?.sub === 'string' ? payload.sub.trim() : '';
    const email = typeof payload?.email === 'string' ? payload.email.trim().toLowerCase() : '';
    const emailVerified = payload?.email_verified === true || payload?.email_verified === 'true';

    if (!sub || sub.length > 128) {
      throw new GoogleTokenError('Google ID token missing subject identifier.');
    }
    if (!email || !EMAIL_PATTERN.test(email)) {
      throw new GoogleTokenError('Google account did not provide a valid email address.');
    }
    if (!emailVerified) {
      throw new GoogleTokenError('Google account email must be verified.');
    }

    return {
      provider: isFirebaseIssuer ? 'firebase-google' : 'google',
      sub,
      email,
      emailVerified: true,
      displayName: sanitizeGoogleDisplayName(payload?.name),
      avatarUrl: sanitizeAvatarUrl(payload?.picture),
      providerMfaVerified: Boolean(
        payload?.firebase?.sign_in_second_factor ||
          (Array.isArray(payload?.amr) && payload.amr.some((m) => ['mfa', 'otp', 'hwk', 'swk'].includes(m)))
      )
    };
  };
}

export { SESSION_COOKIE_NAME };
