import crypto from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BACKUP_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Encodes a Buffer into an unpadded RFC 4648 Base32 string.
 */
export function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f];
  }
  return output;
}

/**
 * Decodes an RFC 4648 Base32 string into a Buffer.
 */
export function base32Decode(str) {
  const clean = String(str || '')
    .toUpperCase()
    .replace(/[\s=-]+/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error('Invalid Base32 TOTP secret.');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/**
 * Generates a fresh 160-bit Base32 TOTP secret.
 */
export function generateTotpSecret(numBytes = 20) {
  return base32Encode(crypto.randomBytes(numBytes));
}

/**
 * Formats an otpauth:// URI compatible with Google Authenticator, Authy, 1Password, etc.
 */
export function buildOtpAuthUri({ secret, accountName, issuer = 'EchoTrace' }) {
  const cleanIssuer = encodeURIComponent(issuer);
  const cleanAccount = encodeURIComponent(String(accountName || 'user'));
  const cleanSecret = encodeURIComponent(String(secret || ''));
  return `otpauth://totp/${cleanIssuer}:${cleanAccount}?secret=${cleanSecret}&issuer=${cleanIssuer}&algorithm=SHA1&digits=6&period=30`;
}

/**
 * Computes an RFC 6238 TOTP code for a given Base32 secret and timestamp.
 */
export function generateTotpCode(
  secretBase32,
  timestampMs = Date.now(),
  { periodSec = 30, digits = 6, stepOffset = 0 } = {}
) {
  const key = base32Decode(secretBase32);
  const step = Math.floor(timestampMs / 1000 / periodSec) + stepOffset;
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.max(0, step)), 0);

  const hmac = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, '0');
}

/**
 * Verifies a 6-digit TOTP code in constant time across a configurable time window,
 * rejecting already-used time steps to prevent replay attacks.
 */
export function verifyTotpCode(
  secretBase32,
  candidateCode,
  { timestampMs = Date.now(), periodSec = 30, digits = 6, windowSteps = 1, lastUsedStep = null } = {}
) {
  const normalized = String(candidateCode || '').replace(/[\s-]+/g, '').trim();
  if (!/^\d{6}$/.test(normalized)) {
    return { valid: false, matchedStep: null, replayed: false };
  }

  const currentStep = Math.floor(timestampMs / 1000 / periodSec);
  const candidateBuf = Buffer.from(normalized, 'utf8');

  for (let offset = -windowSteps; offset <= windowSteps; offset += 1) {
    const step = currentStep + offset;
    if (step < 0) continue;
    const expected = generateTotpCode(secretBase32, timestampMs, { periodSec, digits, stepOffset: offset });
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (candidateBuf.length === expectedBuf.length && crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
      if (lastUsedStep !== null && lastUsedStep !== undefined && step <= lastUsedStep) {
        return { valid: false, matchedStep: step, replayed: true };
      }
      return { valid: true, matchedStep: step, replayed: false };
    }
  }

  return { valid: false, matchedStep: null, replayed: false };
}

/**
 * Generates single-use backup recovery codes formatted as XXXX-XXXX.
 */
export function generateBackupCodes(count = 8) {
  const codes = [];
  for (let i = 0; i < count; i += 1) {
    const bytes = crypto.randomBytes(8);
    let raw = '';
    for (let j = 0; j < 8; j += 1) {
      raw += BACKUP_CHARSET[bytes[j] % BACKUP_CHARSET.length];
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}`);
  }
  return codes;
}

/**
 * Normalizes a backup recovery code for verification.
 */
export function normalizeBackupCode(code) {
  return String(code || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .trim();
}
