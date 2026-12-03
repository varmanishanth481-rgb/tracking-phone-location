import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { CryptoVault, isSealedBoxEnvelope, isUserVaultEnvelope } from '../server/crypto-vault.mjs';
import {
  base32Decode,
  base32Encode,
  buildOtpAuthUri,
  generateBackupCodes,
  generateTotpCode,
  generateTotpSecret,
  normalizeBackupCode,
  verifyTotpCode
} from '../server/mfa.mjs';
import { canAccessDevice, canListAllTenantDevices, hasPermission } from '../server/rbac.mjs';

test('TOTP RFC 6238 generation, window verification, and anti-replay protection', () => {
  const secret = generateTotpSecret(20);
  const decoded = base32Decode(secret);
  assert.equal(decoded.length, 20);
  assert.equal(base32Encode(decoded), secret);

  const uri = buildOtpAuthUri({ secret, accountName: 'alice@example.com' });
  assert.ok(uri.startsWith('otpauth://totp/EchoTrace:'));
  assert.ok(uri.includes(`secret=${secret}`));

  const ts = 1_760_000_000_000;
  const code = generateTotpCode(secret, ts);
  assert.match(code, /^\d{6}$/);

  const ok = verifyTotpCode(secret, code, { timestampMs: ts });
  assert.equal(ok.valid, true);
  assert.equal(ok.replayed, false);
  assert.equal(typeof ok.matchedStep, 'number');

  // Replay of same step is blocked
  const replayed = verifyTotpCode(secret, code, { timestampMs: ts, lastUsedStep: ok.matchedStep });
  assert.equal(replayed.valid, false);
  assert.equal(replayed.replayed, true);

  // Adjacent 30s window accepted
  const nextStepOk = verifyTotpCode(secret, generateTotpCode(secret, ts + 30_000), {
    timestampMs: ts,
    lastUsedStep: ok.matchedStep
  });
  assert.equal(nextStepOk.valid, true);

  // Wrong code rejected
  const wrong = verifyTotpCode(secret, '000000', { timestampMs: ts });
  if (code !== '000000') {
    assert.equal(wrong.valid, false);
  }
});

test('Backup recovery codes generate high-entropy formatted codes and normalize cleanly', () => {
  const codes = generateBackupCodes(8);
  assert.equal(codes.length, 8);
  assert.equal(new Set(codes).size, 8);
  for (const c of codes) {
    assert.match(c, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(normalizeBackupCode(c.toLowerCase()), c.replace('-', ''));
  }
});

test('RBAC permission matrix enforces least privilege across tenant roles', () => {
  const devOwnedByAlice = { id: 'd1', uid: 'usr_alice', tenant_id: 'ten_1' };
  const devOwnedByBob = { id: 'd2', uid: 'usr_bob', tenant_id: 'ten_1' };

  assert.equal(hasPermission('tenant_admin', 'members:manage'), true);
  assert.equal(hasPermission('recovery_operator', 'members:manage'), false);
  assert.equal(hasPermission('auditor', 'audit:read'), true);
  assert.equal(hasPermission('auditor', 'devices:command'), false);
  assert.equal(hasPermission('viewer', 'devices:read'), true);
  assert.equal(hasPermission('viewer', 'audit:read'), false);

  assert.equal(canListAllTenantDevices('tenant_admin'), true);
  assert.equal(canListAllTenantDevices('viewer'), true);
  assert.equal(canListAllTenantDevices('device_owner'), false);

  assert.equal(canAccessDevice({ role: 'device_owner', userId: 'usr_alice' }, devOwnedByAlice, 'write'), true);
  assert.equal(canAccessDevice({ role: 'device_owner', userId: 'usr_alice' }, devOwnedByBob, 'read'), false);
  assert.equal(canAccessDevice({ role: 'recovery_operator', userId: 'usr_op' }, devOwnedByAlice, 'command'), true);
  assert.equal(canAccessDevice({ role: 'recovery_operator', userId: 'usr_op' }, devOwnedByAlice, 'erase'), false);
  assert.equal(canAccessDevice({ role: 'tenant_admin', userId: 'usr_admin' }, devOwnedByAlice, 'erase'), true);
});

test('Individual User Vault DEK, AAD cross-user binding, X25519 sealed-box, and blind tag hashing', () => {
  const master = new CryptoVault(crypto.randomBytes(32));
  const vaultA = master.provisionIndividualVaultKeys({ vaultId: 'vlt_a', userId: 'usr_a', tenantId: 'ten_a', keyVersion: 1 });
  const vaultB = master.provisionIndividualVaultKeys({ vaultId: 'vlt_b', userId: 'usr_b', tenantId: 'ten_b', keyVersion: 1 });

  const unwrappedA = master.unwrapUserVaultDek({
    vaultId: 'vlt_a',
    userId: 'usr_a',
    tenantId: 'ten_a',
    keyVersion: 1,
    dekWrapped: vaultA.dekWrapped
  });
  assert.equal(Buffer.compare(unwrappedA, vaultA.dek), 0);

  // Cannot unwrap User A's DEK using User B's HKDF context
  assert.throws(() =>
    master.unwrapUserVaultDek({
      vaultId: 'vlt_a',
      userId: 'usr_b',
      tenantId: 'ten_a',
      keyVersion: 1,
      dekWrapped: vaultA.dekWrapped
    })
  );

  // Encrypt & decrypt personal data with strict AAD
  const env = master.encryptForUserVault(
    { dek: vaultA.dek, tenantId: 'ten_a', userId: 'usr_a', vaultId: 'vlt_a', recordScope: 'profile' },
    { fullName: 'Alice Mercer', phone: '+1-555-0100' }
  );
  assert.equal(isUserVaultEnvelope(env), true);
  assert.equal(env.includes('Alice Mercer'), false);

  const dec = master.decryptForUserVault(
    { dek: vaultA.dek, tenantId: 'ten_a', userId: 'usr_a', vaultId: 'vlt_a', recordScope: 'profile' },
    env
  );
  assert.equal(dec.fullName, 'Alice Mercer');

  // Cross-tenant or wrong-scope AAD tampering fails GCM verification
  assert.throws(() =>
    master.decryptForUserVault(
      { dek: vaultA.dek, tenantId: 'ten_b', userId: 'usr_a', vaultId: 'vlt_a', recordScope: 'profile' },
      env
    )
  );
  assert.throws(() =>
    master.decryptForUserVault(
      { dek: vaultB.dek, tenantId: 'ten_a', userId: 'usr_a', vaultId: 'vlt_a', recordScope: 'profile' },
      env
    )
  );

  // X25519 sealed-box for public finder drop-off: only User A can unseal
  const sealed = master.sealForVaultPublicKey(
    { vaultId: 'vlt_a', recipientPublicKeyB64: vaultA.x25519PublicKey, recordScope: 'public_report' },
    { finderNote: 'Left at Main Reception', lat: 17.444, lng: 78.377 }
  );
  assert.equal(isSealedBoxEnvelope(sealed), true);

  const unsealed = master.unsealForUserVault(
    {
      dek: vaultA.dek,
      tenantId: 'ten_a',
      userId: 'usr_a',
      vaultId: 'vlt_a',
      keyVersion: 1,
      x25519PrivateKeyWrapped: vaultA.x25519PrivateKeyWrapped,
      recordScope: 'public_report'
    },
    sealed
  );
  assert.equal(unsealed.finderNote, 'Left at Main Reception');

  assert.throws(() =>
    master.unsealForUserVault(
      {
        dek: vaultB.dek,
        tenantId: 'ten_b',
        userId: 'usr_b',
        vaultId: 'vlt_b',
        keyVersion: 1,
        x25519PrivateKeyWrapped: vaultB.x25519PrivateKeyWrapped,
        recordScope: 'public_report'
      },
      sealed
    )
  );

  // Blind tag hashing normalizes formatting consistently
  assert.equal(master.computeBlindTagHash('SN-ABC-1234'), master.computeBlindTagHash('sn abc 1234'));
  assert.notEqual(master.computeBlindTagHash('SN-ABC-1234'), master.computeBlindTagHash('SN-XYZ-9999'));
});
