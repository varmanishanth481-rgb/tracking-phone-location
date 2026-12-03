import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertNonPlaceholderSecret } from './config.mjs';

const ENVELOPE_PREFIX = 'v1:';
const USER_VAULT_PREFIX = 'uv1:';
const SEALED_BOX_PREFIX = 'sealed:v2:';
const GENESIS_HASH = '0'.repeat(64);

function encryptAesGcmWithKey(keyBuffer, plaintextBuffer, aadString = '') {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv);
  if (aadString) {
    cipher.setAAD(Buffer.from(aadString, 'utf8'));
  }
  const encrypted = Buffer.concat([cipher.update(plaintextBuffer), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv, tag, encrypted };
}

function decryptAesGcmWithKey(keyBuffer, iv, tag, ciphertext, aadString = '') {
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv);
  if (aadString) {
    decipher.setAAD(Buffer.from(aadString, 'utf8'));
  }
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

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

  /* ---------- Multi-Tenant Individual Vault & Sealed-Box Cryptography ---------- */

  deriveUserVaultKek({ tenantId, userId, keyVersion = 1 }) {
    const salt = Buffer.from(`${tenantId}:${userId}:v${keyVersion}`, 'utf8');
    const info = Buffer.from('echotrace-individual-vault-kek-v2', 'utf8');
    return Buffer.from(crypto.hkdfSync('sha256', this.key, salt, info, 32));
  }

  deriveBlindIndexKey() {
    return Buffer.from(
      crypto.hkdfSync(
        'sha256',
        this.key,
        Buffer.from('echotrace-blind-tag-salt', 'utf8'),
        Buffer.from('echotrace-blind-tag-index-v1', 'utf8'),
        32
      )
    );
  }

  computeBlindTagHash(rawIdentifier) {
    const normalized = String(rawIdentifier || '')
      .trim()
      .toLowerCase()
      .replace(/[\s:-]+/g, '');
    if (!normalized) {
      throw new Error('Recovery identifier cannot be empty.');
    }
    return crypto.createHmac('sha256', this.deriveBlindIndexKey()).update(normalized, 'utf8').digest('hex');
  }

  wrapUserVaultDek({ dek, vaultId, userId, tenantId, keyVersion = 1 }) {
    const kek = this.deriveUserVaultKek({ tenantId, userId, keyVersion });
    const aad = `vault-dek|${vaultId}|${userId}|v${keyVersion}`;
    const { iv, tag, encrypted } = encryptAesGcmWithKey(kek, dek, aad);
    return `${USER_VAULT_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
  }

  unwrapUserVaultDek({ vaultId, userId, tenantId, keyVersion = 1, dekWrapped }) {
    if (typeof dekWrapped !== 'string' || !dekWrapped.startsWith(USER_VAULT_PREFIX)) {
      throw new Error('Invalid wrapped DEK envelope.');
    }
    const parts = dekWrapped.slice(USER_VAULT_PREFIX.length).split(':');
    if (parts.length !== 3) {
      throw new Error('Malformed wrapped DEK envelope.');
    }
    const [ivB64, tagB64, cipherB64] = parts;
    const kek = this.deriveUserVaultKek({ tenantId, userId, keyVersion });
    const aad = `vault-dek|${vaultId}|${userId}|v${keyVersion}`;
    return decryptAesGcmWithKey(
      kek,
      Buffer.from(ivB64, 'base64url'),
      Buffer.from(tagB64, 'base64url'),
      Buffer.from(cipherB64, 'base64url'),
      aad
    );
  }

  provisionIndividualVaultKeys({ vaultId, userId, tenantId, keyVersion = 1 }) {
    const dek = crypto.randomBytes(32);
    const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
    const pubDer = publicKey.export({ type: 'spki', format: 'der' });
    const privDer = privateKey.export({ type: 'pkcs8', format: 'der' });

    const dekWrapped = this.wrapUserVaultDek({ dek, vaultId, userId, tenantId, keyVersion });
    const privAad = `vault-priv|${vaultId}|${userId}|v${keyVersion}`;
    const privEnc = encryptAesGcmWithKey(dek, privDer, privAad);
    const x25519PrivateKeyWrapped = `${USER_VAULT_PREFIX}${privEnc.iv.toString('base64url')}:${privEnc.tag.toString('base64url')}:${privEnc.encrypted.toString('base64url')}`;

    return {
      vaultId,
      keyVersion,
      dek,
      dekWrapped,
      x25519PublicKey: Buffer.from(pubDer).toString('base64url'),
      x25519PrivateKeyWrapped
    };
  }

  encryptForUserVault({ dek, tenantId, userId, vaultId, recordScope = 'vault' }, value) {
    if (!Buffer.isBuffer(dek) || dek.length !== 32) {
      throw new Error('encryptForUserVault requires a 32-byte DEK.');
    }
    const aad = `${tenantId}|${userId}|${vaultId}|${recordScope}`;
    const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
    const { iv, tag, encrypted } = encryptAesGcmWithKey(dek, plaintext, aad);
    return `${USER_VAULT_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
  }

  decryptForUserVault({ dek, tenantId, userId, vaultId, recordScope = 'vault' }, envelope) {
    if (typeof envelope !== 'string' || !envelope.startsWith(USER_VAULT_PREFIX)) {
      throw new Error('Invalid user vault envelope format.');
    }
    const parts = envelope.slice(USER_VAULT_PREFIX.length).split(':');
    if (parts.length !== 3) {
      throw new Error('Malformed user vault envelope.');
    }
    const [ivB64, tagB64, cipherB64] = parts;
    const aad = `${tenantId}|${userId}|${vaultId}|${recordScope}`;
    const plain = decryptAesGcmWithKey(
      dek,
      Buffer.from(ivB64, 'base64url'),
      Buffer.from(tagB64, 'base64url'),
      Buffer.from(cipherB64, 'base64url'),
      aad
    );
    return JSON.parse(plain.toString('utf8'));
  }

  sealForVaultPublicKey({ vaultId, recipientPublicKeyB64, recordScope = 'finder_report' }, value) {
    const recipientPub = crypto.createPublicKey({
      key: Buffer.from(recipientPublicKeyB64, 'base64url'),
      format: 'der',
      type: 'spki'
    });
    const { publicKey: ephPub, privateKey: ephPriv } = crypto.generateKeyPairSync('x25519');
    const sharedSecret = crypto.diffieHellman({ privateKey: ephPriv, publicKey: recipientPub });
    const sealingKey = Buffer.from(
      crypto.hkdfSync(
        'sha256',
        sharedSecret,
        Buffer.from(String(vaultId), 'utf8'),
        Buffer.from(`echotrace-sealed-box-v2|${recordScope}`, 'utf8'),
        32
      )
    );
    const aad = `sealed|${vaultId}|${recordScope}`;
    const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
    const { iv, tag, encrypted } = encryptAesGcmWithKey(sealingKey, plaintext, aad);
    const ephPubDer = Buffer.from(ephPub.export({ type: 'spki', format: 'der' })).toString('base64url');
    return `${SEALED_BOX_PREFIX}${ephPubDer}:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
  }

  unsealForUserVault(
    { dek, tenantId, userId, vaultId, keyVersion = 1, x25519PrivateKeyWrapped, recordScope = 'finder_report' },
    sealedEnvelope
  ) {
    if (typeof sealedEnvelope !== 'string' || !sealedEnvelope.startsWith(SEALED_BOX_PREFIX)) {
      throw new Error('Invalid sealed box envelope format.');
    }
    if (typeof x25519PrivateKeyWrapped !== 'string' || !x25519PrivateKeyWrapped.startsWith(USER_VAULT_PREFIX)) {
      throw new Error('Invalid wrapped X25519 private key.');
    }
    const privParts = x25519PrivateKeyWrapped.slice(USER_VAULT_PREFIX.length).split(':');
    if (privParts.length !== 3) {
      throw new Error('Malformed wrapped X25519 private key.');
    }
    const privAad = `vault-priv|${vaultId}|${userId}|v${keyVersion}`;
    const privDer = decryptAesGcmWithKey(
      dek,
      Buffer.from(privParts[0], 'base64url'),
      Buffer.from(privParts[1], 'base64url'),
      Buffer.from(privParts[2], 'base64url'),
      privAad
    );
    const recipientPriv = crypto.createPrivateKey({ key: privDer, format: 'der', type: 'pkcs8' });

    const boxParts = sealedEnvelope.slice(SEALED_BOX_PREFIX.length).split(':');
    if (boxParts.length !== 4) {
      throw new Error('Malformed sealed box envelope.');
    }
    const [ephPubB64, ivB64, tagB64, cipherB64] = boxParts;
    const ephPub = crypto.createPublicKey({
      key: Buffer.from(ephPubB64, 'base64url'),
      format: 'der',
      type: 'spki'
    });
    const sharedSecret = crypto.diffieHellman({ privateKey: recipientPriv, publicKey: ephPub });
    const sealingKey = Buffer.from(
      crypto.hkdfSync(
        'sha256',
        sharedSecret,
        Buffer.from(String(vaultId), 'utf8'),
        Buffer.from(`echotrace-sealed-box-v2|${recordScope}`, 'utf8'),
        32
      )
    );
    const aad = `sealed|${vaultId}|${recordScope}`;
    const plain = decryptAesGcmWithKey(
      sealingKey,
      Buffer.from(ivB64, 'base64url'),
      Buffer.from(tagB64, 'base64url'),
      Buffer.from(cipherB64, 'base64url'),
      aad
    );
    return JSON.parse(plain.toString('utf8'));
  }
}

export function isUserVaultEnvelope(val) {
  return typeof val === 'string' && val.startsWith(USER_VAULT_PREFIX);
}

export function isSealedBoxEnvelope(val) {
  return typeof val === 'string' && val.startsWith(SEALED_BOX_PREFIX);
}

export { GENESIS_HASH, USER_VAULT_PREFIX, SEALED_BOX_PREFIX };
