import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../server/app.mjs';
import { generateTotpCode } from '../server/mfa.mjs';
import { RecoveryVaultStore } from '../server/store.mjs';

async function startMultiTenantTestServer() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-mt-'));
  const store = await RecoveryVaultStore.create({
    dbFile: path.join(tmpDir, 'echotrace.db'),
    keyFile: path.join(tmpDir, '.vault.key'),
    autoSeed: false,
    geocodeFn: async (lat, lng) => ({
      formattedAddress: `Mock Plaza (${lat}, ${lng})`,
      shortLabel: 'Mock Plaza',
      provider: 'test-mock',
      cached: false,
      mapsLinks: { googleMaps: '', appleMaps: '', openStreetMap: '' }
    })
  });

  const { server, ownerKey, closeAll } = createAppServer({
    store,
    webDir: path.resolve(process.cwd(), 'web'),
    dataDir: tmpDir,
    enableWatchdog: false,
    requireAuth: true,
    requireMfa: true,
    geocodeOptions: { offlineOnly: true }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function registerAndVerifyMfa(username, password, { displayName, tenantName } = {}) {
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, displayName, tenantName })
    });
    assert.equal(regRes.status, 201);
    const regJson = await regRes.json();
    assert.equal(regJson.mfaRequired, true);
    assert.ok(regJson.mfaToken);
    assert.ok(regJson.mfaSetup?.secretBase32);
    assert.equal(regJson.mfaSetup?.backupCodes?.length, 8);

    const code = generateTotpCode(regJson.mfaSetup.secretBase32);
    const verRes = await fetch(`${baseUrl}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: regJson.mfaToken, code })
    });
    assert.equal(verRes.status, 200);
    const verJson = await verRes.json();
    return {
      user: verJson.user,
      token: verJson.sessionToken,
      mfaToken: regJson.mfaToken,
      secretBase32: regJson.mfaSetup.secretBase32,
      backupCodes: regJson.mfaSetup.backupCodes
    };
  }

  return {
    baseUrl,
    ownerKey,
    store,
    registerAndVerifyMfa,
    async close() {
      await closeAll();
      store.db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

test('Mandatory MFA enforcement, anti-replay, backup codes, and individual encrypted personal vaults', async () => {
  const ctx = await startMultiTenantTestServer();
  try {
    // 1. Register Alice (receives MFA challenge; pre-MFA token is denied everywhere)
    const regAlice = await (await fetch(`${ctx.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice.vault', displayName: 'Alice Mercer', password: 'StrongPassword123!' })
    })).json();
    assert.equal(regAlice.mfaRequired, true);

    for (const ep of ['/api/vault', '/api/tenants', '/api/owner/devices']) {
      const blocked = await fetch(`${ctx.baseUrl}${ep}`, {
        headers: { Authorization: `Bearer ${regAlice.mfaToken}` }
      });
      assert.equal(blocked.status, 403);
      assert.equal((await blocked.json()).code, 'MFA_REQUIRED');
    }

    // Even x-owner-key (non-MFA headless operator) cannot access /api/vault
    const keyVaultBlocked = await fetch(`${ctx.baseUrl}/api/vault`, {
      headers: { 'x-owner-key': ctx.ownerKey }
    });
    assert.equal(keyVaultBlocked.status, 403);
    assert.equal((await keyVaultBlocked.json()).code, 'MFA_REQUIRED');

    // 2. Complete TOTP enrollment & verify anti-replay blocks reusing exact same TOTP step
    const totpCode = generateTotpCode(regAlice.mfaSetup.secretBase32);
    const ver1 = await fetch(`${ctx.baseUrl}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: regAlice.mfaToken, code: totpCode })
    });
    assert.equal(ver1.status, 200);
    const { sessionToken: aliceToken, user: alice } = await ver1.json();

    // Login again and try to replay the same TOTP code -> rejected with MFA_CODE_REPLAYED
    const loginRes = await (await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'alice.vault', password: 'StrongPassword123!' })
    })).json();
    assert.equal(loginRes.mfaRequired, true);

    const replayTry = await fetch(`${ctx.baseUrl}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: loginRes.mfaToken, code: totpCode })
    });
    assert.equal(replayTry.status, 401);
    assert.equal((await replayTry.json()).code, 'MFA_CODE_REPLAYED');

    // Use backup recovery code once -> succeeds, second attempt fails
    const backupOk = await fetch(`${ctx.baseUrl}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: loginRes.mfaToken, code: regAlice.mfaSetup.backupCodes[0] })
    });
    assert.equal(backupOk.status, 200);
    assert.equal((await backupOk.json()).remainingBackupCodes, 7);

    const backupReuse = await fetch(`${ctx.baseUrl}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: loginRes.mfaToken, code: regAlice.mfaSetup.backupCodes[0] })
    });
    assert.equal(backupReuse.status, 401);

    // 3. Populate Alice's individual encrypted personal vault & verify zero plaintext PII in SQLite
    const profRes = await fetch(`${ctx.baseUrl}/api/vault/profile`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        fullName: 'Alice Helena Mercer',
        recoveryPhone: '+1-555-0192',
        emergencyContactName: 'Clara Mercer',
        medicalSafetyNote: 'EpiPen inside backpack'
      })
    });
    assert.equal(profRes.status, 200);

    const entryRes = await fetch(`${ctx.baseUrl}/api/vault/entries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        category: 'device_proof',
        title: 'Pixel 9 Invoice',
        secretValue: 'IMEI-359988112233445'
      })
    });
    assert.equal(entryRes.status, 201);
    const { vault: aliceVault } = await entryRes.json();
    assert.equal(aliceVault.profile.fullName, 'Alice Helena Mercer');
    assert.equal(aliceVault.entries.length, 1);
    assert.equal(aliceVault.entries[0].secretValue, 'IMEI-359988112233445');

    // Verify raw SQLite rows store only uv1: ciphertexts and no plaintext PII
    const rawVaultRow = ctx.store.db.db.prepare('SELECT profile_enc FROM user_vaults WHERE user_id = ?').get(alice.id);
    assert.ok(rawVaultRow.profile_enc.startsWith('uv1:'));
    assert.equal(rawVaultRow.profile_enc.includes('Alice Helena'), false);

    const rawEntryRow = ctx.store.db.db.prepare('SELECT payload_enc FROM personal_vault_entries WHERE user_id = ?').get(alice.id);
    assert.ok(rawEntryRow.payload_enc.startsWith('uv1:'));
    assert.equal(rawEntryRow.payload_enc.includes('359988112233445'), false);

    // 4. Alice registers device -> telemetry encrypted with Alice's individual DEK (uv1:)
    const devRes = await fetch(`${ctx.baseUrl}/api/owner/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ name: 'Alice Pixel 9', platform: 'android' })
    });
    const { device: aliceDev } = await devRes.json();
    await fetch(`${ctx.baseUrl}/api/beacon/${aliceDev.id}/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-beacon-token': aliceDev.beaconToken },
      body: JSON.stringify({ accepted: true })
    });
    await fetch(`${ctx.baseUrl}/api/beacon/${aliceDev.id}/ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-beacon-token': aliceDev.beaconToken },
      body: JSON.stringify({ lat: 17.4442, lng: 78.3769, batteryPct: 80 })
    });
    const rawLoc = ctx.store.db.db.prepare('SELECT payload_enc FROM location_points WHERE device_id = ?').get(aliceDev.id);
    assert.ok(rawLoc.payload_enc.startsWith('uv1:'));

    // Rotate Alice's individual vault DEK & X25519 keys -> incremented keyVersion and still readable
    const rotVaultRes = await fetch(`${ctx.baseUrl}/api/vault/rotate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(rotVaultRes.status, 200);
    const rotVaultJson = await rotVaultRes.json();
    assert.equal(rotVaultJson.keyVersion, 2);
    assert.ok(rotVaultJson.reEncryptedItems >= 3);

    const afterRot = await (await fetch(`${ctx.baseUrl}/api/vault`, {
      headers: { Authorization: `Bearer ${aliceToken}` }
    })).json();
    assert.equal(afterRot.vault.profile.fullName, 'Alice Helena Mercer');
    assert.equal(afterRot.vault.entries[0].secretValue, 'IMEI-359988112233445');
  } finally {
    await ctx.close();
  }
});

test('Multi-tenant workspace isolation, RBAC role matrix, and privacy-preserving public lost device reporting', async () => {
  const ctx = await startMultiTenantTestServer();
  try {
    const admin = await ctx.registerAndVerifyMfa('org.admin', 'AdminPass123!', {
      displayName: 'Org Admin',
      tenantName: 'Personal Admin'
    });
    const operator = await ctx.registerAndVerifyMfa('org.operator', 'OperatorPass123!');
    const memberOwner = await ctx.registerAndVerifyMfa('org.member', 'MemberPass123!');
    const viewer = await ctx.registerAndVerifyMfa('org.viewer', 'ViewerPass123!');
    const auditor = await ctx.registerAndVerifyMfa('org.auditor', 'AuditorPass123!');
    const outsider = await ctx.registerAndVerifyMfa('outsider.user', 'OutsiderPass123!');

    // Store private PII in memberOwner's personal vault
    await fetch(`${ctx.baseUrl}/api/vault/profile`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberOwner.token}` },
      body: JSON.stringify({ fullName: 'Secret Member PII', recoveryPhone: '+1-555-9999' })
    });

    // 1. Admin creates an organization workspace and assigns RBAC roles
    const createTenantRes = await fetch(`${ctx.baseUrl}/api/tenants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ name: 'Acme Security Ops', tier: 'organization' })
    });
    assert.equal(createTenantRes.status, 201);
    const { tenant: orgTenant } = await createTenantRes.json();

    const assignRole = async (identifier, role) => {
      const r = await fetch(`${ctx.baseUrl}/api/tenants/${orgTenant.tenantId}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
        body: JSON.stringify({ identifier, role })
      });
      assert.equal(r.status, 201);
    };
    await assignRole('org.operator', 'recovery_operator');
    await assignRole('org.member', 'device_owner');
    await assignRole('org.viewer', 'viewer');
    await assignRole('org.auditor', 'auditor');

    // Non-admin cannot invite or escalate roles
    const switchOp = await (await fetch(`${ctx.baseUrl}/api/auth/switch-tenant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${operator.token}` },
      body: JSON.stringify({ tenantId: orgTenant.tenantId })
    })).json();
    const opTokenOrg = switchOp.sessionToken;

    const escalateDenied = await fetch(`${ctx.baseUrl}/api/tenants/${orgTenant.tenantId}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opTokenOrg}` },
      body: JSON.stringify({ identifier: 'org.operator', role: 'tenant_admin' })
    });
    assert.equal(escalateDenied.status, 403);
    assert.equal((await escalateDenied.json()).code, 'RBAC_FORBIDDEN');

    // Switch all org users into orgTenant
    const switchToOrg = async (tok) => {
      const res = await fetch(`${ctx.baseUrl}/api/auth/switch-tenant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ tenantId: orgTenant.tenantId })
      });
      assert.equal(res.status, 200);
      return (await res.json()).sessionToken;
    };
    const adminOrgTok = await switchToOrg(admin.token);
    const memberOrgTok = await switchToOrg(memberOwner.token);
    const viewerOrgTok = await switchToOrg(viewer.token);
    const auditorOrgTok = await switchToOrg(auditor.token);

    // Outsider cannot switch into orgTenant
    const outsiderSwitch = await fetch(`${ctx.baseUrl}/api/auth/switch-tenant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${outsider.token}` },
      body: JSON.stringify({ tenantId: orgTenant.tenantId })
    });
    assert.equal(outsiderSwitch.status, 403);
    assert.equal((await outsiderSwitch.json()).code, 'CROSS_TENANT_FORBIDDEN');

    // 2. memberOwner registers a device in orgTenant, and admin registers another
    const memberDev = (await (await fetch(`${ctx.baseUrl}/api/owner/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberOrgTok}` },
      body: JSON.stringify({ name: 'Member Laptop', platform: 'cross-platform' })
    })).json()).device;

    const adminDev = (await (await fetch(`${ctx.baseUrl}/api/owner/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminOrgTok}` },
      body: JSON.stringify({ name: 'Admin Phone', platform: 'android' })
    })).json()).device;

    // RBAC checks:
    // - device_owner sees ONLY their own device, blocked from adminDev
    const memberList = await (await fetch(`${ctx.baseUrl}/api/owner/devices`, {
      headers: { Authorization: `Bearer ${memberOrgTok}` }
    })).json();
    assert.deepEqual(memberList.devices.map((d) => d.id), [memberDev.id]);

    const memberTouchAdmin = await fetch(`${ctx.baseUrl}/api/owner/devices/${adminDev.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberOrgTok}` },
      body: JSON.stringify({ name: 'Pwned' })
    });
    assert.equal(memberTouchAdmin.status, 403);
    assert.equal((await memberTouchAdmin.json()).code, 'RBAC_FORBIDDEN');

    // - viewer can list devices, CANNOT create devices, command, or verify audit
    const viewerList = await (await fetch(`${ctx.baseUrl}/api/owner/devices`, {
      headers: { Authorization: `Bearer ${viewerOrgTok}` }
    })).json();
    assert.equal(viewerList.devices.length, 2);

    const viewerCmdDenied = await fetch(`${ctx.baseUrl}/api/owner/devices/${memberDev.id}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerOrgTok}` },
      body: JSON.stringify({ commandType: 'ring' })
    });
    assert.equal(viewerCmdDenied.status, 403);

    const viewerAuditDenied = await fetch(`${ctx.baseUrl}/api/owner/devices/${memberDev.id}/audit/verify`, {
      headers: { Authorization: `Bearer ${viewerOrgTok}` }
    });
    assert.equal(viewerAuditDenied.status, 403);

    // - auditor CAN verify audit, CANNOT send command
    const auditorAuditOk = await fetch(`${ctx.baseUrl}/api/owner/devices/${memberDev.id}/audit/verify`, {
      headers: { Authorization: `Bearer ${auditorOrgTok}` }
    });
    assert.equal(auditorAuditOk.status, 200);
    const auditorCmdDenied = await fetch(`${ctx.baseUrl}/api/owner/devices/${memberDev.id}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auditorOrgTok}` },
      body: JSON.stringify({ commandType: 'ring' })
    });
    assert.equal(auditorCmdDenied.status, 403);

    // - recovery_operator CAN send command, CANNOT erase/delete device
    const opCmdOk = await fetch(`${ctx.baseUrl}/api/owner/devices/${memberDev.id}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opTokenOrg}` },
      body: JSON.stringify({ commandType: 'ring', message: 'Check desk' })
    });
    assert.equal(opCmdOk.status, 201);

    const opDeleteDenied = await fetch(`${ctx.baseUrl}/api/owner/devices/${memberDev.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${opTokenOrg}` }
    });
    assert.equal(opDeleteDenied.status, 403);

    // - CRITICAL: Even tenant_admin reading /api/vault gets ONLY admin's own vault, NEVER memberOwner's PII!
    const adminVault = await (await fetch(`${ctx.baseUrl}/api/vault`, {
      headers: { Authorization: `Bearer ${adminOrgTok}` }
    })).json();
    assert.equal(adminVault.vault.userId, admin.user.id);
    assert.notEqual(adminVault.vault.profile.fullName, 'Secret Member PII');

    // 3. Blind Recovery Tags & Zero-PII Public Lost Device Reporting
    const tagRes = await fetch(`${ctx.baseUrl}/api/owner/devices/${memberDev.id}/recovery-tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberOrgTok}` },
      body: JSON.stringify({ tagType: 'serial', tagValue: 'SN-PIXEL-998877', hint: '***8877' })
    });
    assert.equal(tagRes.status, 201);

    // Verify serial is stored ONLY as HMAC blind hash, never plaintext
    const rawTag = ctx.store.db.db.prepare('SELECT tag_hash, hint_enc FROM device_recovery_tags WHERE device_id = ?').get(memberDev.id);
    assert.equal(rawTag.tag_hash.includes('PIXEL'), false);
    assert.ok(rawTag.hint_enc.startsWith('uv1:'));

    // Publish Zero-PII Public Lost Alert
    const pubAlertRes = await fetch(`${ctx.baseUrl}/api/owner/devices/${memberDev.id}/public-alert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberOrgTok}` },
      body: JSON.stringify({
        enabled: true,
        coarseArea: 'Madhapur, Hyderabad',
        category: 'laptop',
        rewardHint: 'Coffee reward at security desk'
      })
    });
    assert.equal(pubAlertRes.status, 200);

    const publicBoard = await (await fetch(`${ctx.baseUrl}/api/public/alerts?area=Madhapur`)).json();
    assert.equal(publicBoard.alerts.length, 1);
    const card = publicBoard.alerts[0];
    assert.equal(card.deviceLabel, 'Member Laptop');
    assert.equal(card.coarseArea, 'Madhapur, Hyderabad');
    // Ensure ZERO PII or tenant/user/exact location leaks on public board
    assert.equal(card.uid, undefined);
    assert.equal(card.tenantId, undefined);
    assert.equal(card.beaconToken, undefined);
    assert.equal(card.lastLocation, undefined);

    // 4. Unauthenticated public Good Samaritan submits found report via blind serial tag
    const pubReportMatch = await fetch(`${ctx.baseUrl}/api/public/reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reportType: 'found_device',
        identifierCode: 'sn pixel 998877',
        category: 'laptop',
        coarseArea: 'Mindspace Gate 2',
        finderNote: 'Found laptop bag with reception guard.',
        contactHint: 'Gate 2 Desk',
        lat: 17.4442,
        lng: 78.3769
      })
    });
    assert.equal(pubReportMatch.status, 201);
    const receiptMatch = await pubReportMatch.json();

    // Non-matching bogus serial must return identical zero-oracle public receipt schema
    const pubReportMiss = await fetch(`${ctx.baseUrl}/api/public/reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reportType: 'found_device',
        identifierCode: 'SN-DOES-NOT-EXIST-000',
        finderNote: 'Found unknown phone'
      })
    });
    assert.equal(pubReportMiss.status, 201);
    const receiptMiss = await pubReportMiss.json();
    assert.deepEqual(Object.keys(receiptMatch).sort(), Object.keys(receiptMiss).sort());
    assert.equal(receiptMatch.status, 'accepted');
    assert.equal(receiptMiss.status, 'accepted');

    // Public report row for matched device must be X25519 sealed (sealed:v2:)
    const rawPubRow = ctx.store.db.db.prepare('SELECT payload_enc, status FROM public_lost_reports WHERE id = ?').get(receiptMatch.reportId);
    assert.equal(rawPubRow.status, 'sealed_for_owner');
    assert.ok(rawPubRow.payload_enc.startsWith('sealed:v2:'));
    assert.equal(rawPubRow.payload_enc.includes('reception guard'), false);

    // Reporter can check status using claimSecret; wrong secret rejected
    const badStatus = await fetch(`${ctx.baseUrl}/api/public/reports/${receiptMatch.trackingCode}`, {
      headers: { 'x-report-claim-secret': 'wrong-secret' }
    });
    assert.equal(badStatus.status, 403);
    const okStatus = await (await fetch(`${ctx.baseUrl}/api/public/reports/${receiptMatch.trackingCode}`, {
      headers: { 'x-report-claim-secret': receiptMatch.claimSecret }
    })).json();
    assert.equal(okStatus.status, 'sealed_for_owner');
    assert.equal(okStatus.matched_device_id, undefined);

    // Member owner unseals the report cleanly inside their session; tenant_admin sees it as sealed!
    const memberDevicesAfter = await (await fetch(`${ctx.baseUrl}/api/owner/devices`, {
      headers: { Authorization: `Bearer ${memberOrgTok}` }
    })).json();
    const unsealedReport = memberDevicesAfter.devices[0].finderReports.find((r) => r.source === 'public_portal');
    assert.equal(unsealedReport.finderNote, 'Found laptop bag with reception guard.');
    assert.equal(unsealedReport.sealedForOwner, false);

    const adminDevicesAfter = await (await fetch(`${ctx.baseUrl}/api/owner/devices`, {
      headers: { Authorization: `Bearer ${adminOrgTok}` }
    })).json();
    const adminViewOfMemberDev = adminDevicesAfter.devices.find((d) => d.id === memberDev.id);
    const sealedForAdmin = adminViewOfMemberDev.finderReports.find((r) => r.source === 'public_portal');
    assert.equal(sealedForAdmin.sealedForOwner, true);
    assert.equal(sealedForAdmin.finderNote, '[Sealed to device owner individual vault]');
  } finally {
    await ctx.close();
  }
});

test('Optional MFA sign-up opt-out, enrollment skip, anti-bypass guards, and later TOTP opt-in flow', async () => {
  const ctx = await startMultiTenantTestServer();
  try {
    // 1. Register explicitly opting out of TOTP MFA during sign-up (skipMfa / enableMfa: false)
    const optOutRegRes = await fetch(`${ctx.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'skipper@example.com',
        displayName: 'Skipper User',
        password: 'StrongPassword123!',
        enableMfa: false,
        skipMfa: true
      })
    });
    assert.equal(optOutRegRes.status, 201);
    const optOutReg = await optOutRegRes.json();
    assert.equal(optOutReg.mfaRequired, false);
    assert.equal(optOutReg.mfaSkipped, true);
    assert.equal(optOutReg.mfaVerified, false);
    assert.equal(optOutReg.mfaSetup, undefined);
    assert.equal(optOutReg.user.mfaEnabled, false);
    assert.equal(optOutReg.user.mfaOptedOut, true);
    assert.ok(optOutReg.sessionToken);

    const skipperToken = optOutReg.sessionToken;

    // Immediate access to /api/auth/me, /api/auth/mfa/status, /api/owner/devices, /api/tenants, /api/vault
    const meJson = await (await fetch(`${ctx.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${skipperToken}` }
    })).json();
    assert.equal(meJson.authenticated, true);
    assert.equal(meJson.mfaVerified, false);
    assert.equal(meJson.mfaOptedOut, true);
    assert.equal(meJson.user.mfaOptedOut, true);

    const statusJson = await (await fetch(`${ctx.baseUrl}/api/auth/mfa/status`, {
      headers: { Authorization: `Bearer ${skipperToken}` }
    })).json();
    assert.equal(statusJson.enabled, false);
    assert.equal(statusJson.optedOut, true);
    assert.equal(statusJson.requireMfa, true);

    const devicesRes = await fetch(`${ctx.baseUrl}/api/owner/devices`, {
      headers: { Authorization: `Bearer ${skipperToken}` }
    });
    assert.equal(devicesRes.status, 200);

    const vaultRes = await fetch(`${ctx.baseUrl}/api/vault`, {
      headers: { Authorization: `Bearer ${skipperToken}` }
    });
    assert.equal(vaultRes.status, 200);

    // Password re-login for opted-out user succeeds without TOTP challenge
    const reloginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: 'skipper@example.com',
        password: 'StrongPassword123!'
      })
    });
    assert.equal(reloginRes.status, 200);
    const relogin = await reloginRes.json();
    assert.equal(relogin.mfaRequired, false);
    assert.equal(relogin.mfaSkipped, true);
    assert.ok(relogin.sessionToken);

    // 2. Register without skipMfa -> receives mfaEnrollmentRequired -> skips via POST /api/auth/mfa/skip
    const deferredRegRes = await fetch(`${ctx.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'deferred@example.com',
        password: 'StrongPassword123!'
      })
    });
    assert.equal(deferredRegRes.status, 201);
    const deferredReg = await deferredRegRes.json();
    assert.equal(deferredReg.mfaRequired, true);
    assert.equal(deferredReg.mfaEnrollmentRequired, true);
    assert.ok(deferredReg.mfaToken);

    const skipRes = await fetch(`${ctx.baseUrl}/api/auth/mfa/skip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: deferredReg.mfaToken })
    });
    assert.equal(skipRes.status, 200);
    const skipJson = await skipRes.json();
    assert.equal(skipJson.mfaRequired, false);
    assert.equal(skipJson.mfaSkipped, true);
    assert.equal(skipJson.user.mfaEnabled, false);
    assert.equal(skipJson.user.mfaOptedOut, true);
    assert.ok(skipJson.sessionToken);

    // Reusing the same consumed mfaToken to skip again is rejected
    const replaySkipRes = await fetch(`${ctx.baseUrl}/api/auth/mfa/skip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: deferredReg.mfaToken })
    });
    assert.equal(replaySkipRes.status, 403);

    // 3. Opted-out user can later enroll in TOTP via /api/auth/mfa/enroll + /api/auth/mfa/verify
    const enrollRes = await fetch(`${ctx.baseUrl}/api/auth/mfa/enroll`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${skipJson.sessionToken}` }
    });
    assert.equal(enrollRes.status, 200);
    const enrollJson = await enrollRes.json();
    assert.equal(enrollJson.mfaRequired, true);
    assert.equal(enrollJson.mfaEnrollmentRequired, true);
    assert.ok(enrollJson.mfaToken);
    assert.ok(enrollJson.mfaSetup.secretBase32);

    const totpCode = generateTotpCode(enrollJson.mfaSetup.secretBase32);
    const verifyRes = await fetch(`${ctx.baseUrl}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: enrollJson.mfaToken, code: totpCode })
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = await verifyRes.json();
    assert.equal(verifyJson.mfaRequired, false);
    assert.equal(verifyJson.mfaVerified, true);
    assert.equal(verifyJson.user.mfaEnabled, true);
    assert.equal(verifyJson.user.mfaOptedOut, false);

    // After enabling MFA, login MUST require TOTP and /api/auth/mfa/skip MUST be rejected (403)
    const loginAfterMfaRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: 'deferred@example.com',
        password: 'StrongPassword123!'
      })
    });
    assert.equal(loginAfterMfaRes.status, 200);
    const loginAfterMfa = await loginAfterMfaRes.json();
    assert.equal(loginAfterMfa.mfaRequired, true);
    assert.equal(loginAfterMfa.mfaEnrollmentRequired, false);

    const illegalSkipRes = await fetch(`${ctx.baseUrl}/api/auth/mfa/skip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mfaToken: loginAfterMfa.mfaToken })
    });
    assert.equal(illegalSkipRes.status, 403);
  } finally {
    await ctx.close();
  }
});
