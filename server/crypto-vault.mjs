import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertNonPlaceholderSecret } from './config.mjs';

const ENVELOPE_PREFIX = 'v1:';
const GENESIS_HASH = '0'.repeat(64);

/**
 * Loads an existing 256-bit master key from env/disk or provisions a fresh one.
 */
export async function loadOrCreateMasterKey({ keyFilePath, envSecret = '' } = {}) {
  const trimmed = assertNonPlaceholderSecret('ECHOTRACE_VAULT_KEY', envSecret);
  if (trimmed) {
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      return Buffer.from(trimmed, 'hex');
    }
    return crypto.scryptSync(trimmed, 'echotrace-master-salt-v1', 32);
  }

  if (keyFilePath) {
    try {
      const hex = (await fs.readFile(keyFilePath, 'utf8')).trim();
      if (/^[0-9a-fA-F]{64}$/.test(hex)) {
        return Buffer.from(hex, 'hex');
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    const generated = crypto.randomBytes(32);
    await fs.mkdir(path.dirname(keyFilePath), { recursive: true });
    await fs.writeFile(keyFilePath, `${generated.toString('hex')}\n`, {
      encoding: 'utf8',
      mode: 0o600
    });
    return generated;
  }

  return crypto.randomBytes(32);
}

/**
 * Provides AES-256-GCM authenticated encryption-at-rest for sensitive coordinates,
 * bearer previews, and finder notes, plus tamper-evident SHA-256 audit hash chaining.
 */
export class CryptoVault {
  constructor(masterKeyBuffer) {
    if (!Buffer.isBuffer(masterKeyBuffer) || masterKeyBuffer.length !== 32) {
      throw new Error('CryptoVault requires a 32-byte (256-bit) master key.');
    }
    this.key = masterKeyBuffer;
  }

  static async init(options = {}) {
    const key = await loadOrCreateMasterKey(options);
    return new CryptoVault(key);
  }

  encryptString(plaintext) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENVELOPE_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
  }

  decryptString(envelope) {
    if (typeof envelope !== 'string' || !envelope.startsWith(ENVELOPE_PREFIX)) {
      throw new Error('Invalid encrypted envelope format.');
    }
    const parts = envelope.slice(ENVELOPE_PREFIX.length).split(':');
    if (parts.length !== 3) {
      throw new Error('Malformed encrypted envelope.');
    }
    const [ivB64, tagB64, cipherB64] = parts;
    const iv = Buffer.from(ivB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    const ciphertext = Buffer.from(cipherB64, 'base64url');

    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }

  encryptJson(value) {
    return this.encryptString(JSON.stringify(value));
  }

  decryptJson(envelope) {
    return JSON.parse(this.decryptString(envelope));
  }

  reEncryptEnvelope(envelope, nextVault) {
    if (!envelope) return null;
    return nextVault.encryptString(this.decryptString(envelope));
  }

  computeAuditHash({ prevHash = GENESIS_HASH, ts, deviceId, action, detail }) {
    const canonical = `${prevHash}|${ts}|${deviceId}|${action}|${detail}`;
    return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  }

  /**
   * Verifies an ordered list of audit entries (oldest first) for chain continuity & integrity.
   */
  verifyAuditChain(entriesOldestFirst) {
    let expectedPrev = GENESIS_HASH;
    for (let i = 0; i < entriesOldestFirst.length; i += 1) {
      const entry = entriesOldestFirst[i];
      if (entry.prevHash !== expectedPrev) {
        return {
          valid: false,
          totalEntries: entriesOldestFirst.length,
          brokenIndex: i,
          brokenEntryId: entry.id,
          reason: 'prevHash mismatch'
        };
      }
      const recomputed = this.computeAuditHash({
        prevHash: entry.prevHash,
        ts: entry.ts,
        deviceId: entry.deviceId,
        action: entry.action,
        detail: entry.detail
      });
      if (recomputed !== entry.entryHash) {
        return {
          valid: false,
          totalEntries: entriesOldestFirst.length,
          brokenIndex: i,
          brokenEntryId: entry.id,
          reason: 'entryHash mismatch (tampered content)'
        };
      }
      expectedPrev = entry.entryHash;
    }
    return {
      valid: true,
      totalEntries: entriesOldestFirst.length,
      headHash: expectedPrev
    };
  }

  signWebhookPayload(secret, bodyString) {
    const hmac = crypto.createHmac('sha256', String(secret)).update(bodyString, 'utf8').digest('hex');
    return `sha256=${hmac}`;
  }
}

export { GENESIS_HASH };
