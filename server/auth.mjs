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

export { SESSION_COOKIE_NAME };
