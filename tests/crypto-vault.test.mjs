import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CryptoVault, GENESIS_HASH, loadOrCreateMasterKey } from '../server/crypto-vault.mjs';

test('CryptoVault encrypts/decrypts JSON payloads and detects ciphertext tampering', () => {
  const vault = new CryptoVault(crypto.randomBytes(32));
  const payload = { lat: 17.4442, lng: 78.3769, note: 'Lobby security desk' };
  const envelope = vault.encryptJson(payload);

  assert.ok(envelope.startsWith('v1:'));
  assert.deepEqual(vault.decryptJson(envelope), payload);

  const corrupted = envelope.slice(0, -2) + (envelope.endsWith('AA') ? 'BB' : 'AA');
  assert.throws(() => vault.decryptJson(corrupted));
});

test('loadOrCreateMasterKey persists and reloads identical 256-bit key across restarts', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-key-'));
  const keyFile = path.join(tmpDir, '.vault.key');
  try {
    const k1 = await loadOrCreateMasterKey({ keyFilePath: keyFile });
    const k2 = await loadOrCreateMasterKey({ keyFilePath: keyFile });
    assert.equal(k1.length, 32);
    assert.equal(Buffer.compare(k1, k2), 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('CryptoVault SHA-256 audit hash chain verifies valid logs and flags tampered records', () => {
  const vault = new CryptoVault(crypto.randomBytes(32));
  const entries = [];
  let prevHash = GENESIS_HASH;

  const events = [
    { id: 'a1', ts: '2026-12-02T10:00:00Z', deviceId: 'd1', action: 'REGISTERED', detail: 'Init' },
    { id: 'a2', ts: '2026-12-02T10:05:00Z', deviceId: 'd1', action: 'CONSENT_ACCEPTED', detail: 'Opted in' },
    { id: 'a3', ts: '2026-12-02T10:10:00Z', deviceId: 'd1', action: 'LAST_GASP_SOS', detail: '4% battery' }
  ];

  for (const evt of events) {
    const entryHash = vault.computeAuditHash({ prevHash, ...evt });
    entries.push({ ...evt, prevHash, entryHash });
    prevHash = entryHash;
  }

  const validRes = vault.verifyAuditChain(entries);
  assert.equal(validRes.valid, true);
  assert.equal(validRes.totalEntries, 3);

  const tampered = entries.map((e, i) => (i === 1 ? { ...e, detail: 'Modified silently' } : e));
  const tamperedRes = vault.verifyAuditChain(tampered);
  assert.equal(tamperedRes.valid, false);
  assert.equal(tamperedRes.brokenIndex, 1);
  assert.equal(tamperedRes.brokenEntryId, 'a2');
});
