import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  GoogleTokenError,
  SessionSigner,
  createGoogleTokenVerifier,
  hashSecret,
  parseCookies,
  verifySecret
} from '../server/auth.mjs';

test('hashSecret and verifySecret validate scrypt passwords in constant time', async () => {
  const hash = await hashSecret('StrongPass123!');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(await verifySecret('StrongPass123!', hash), true);
  assert.equal(await verifySecret('WrongPass123!', hash), false);
});

test('SessionSigner signs, verifies, and rejects tampered or expired tokens', () => {
  const signer = new SessionSigner(crypto.randomBytes(32));
  const token = signer.sign({ kind: 'owner_session', user: { id: 'u1', username: 'alice' } }, 3600);
  const claims = signer.verify(token);
  assert.equal(claims.user.username, 'alice');

  const tampered = `${token.split('.')[0]}.invalidSig`;
  assert.equal(signer.verify(tampered), null);

  const expired = signer.sign({ kind: 'owner_session' }, -10);
  assert.equal(signer.verify(expired), null);
});

test('parseCookies decodes cookie header values cleanly', () => {
  const cookies = parseCookies('foo=bar; echotrace_session=abc%2E123');
  assert.equal(cookies.foo, 'bar');
  assert.equal(cookies.echotrace_session, 'abc.123');
});

function signRs256Jwt(header, payload, privateKey) {
  const h = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const p = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${h}.${p}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), privateKey).toString('base64url');
  return `${signingInput}.${sig}`;
}

function derLen(len) {
  if (len < 128) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function buildSelfSignedX509Pem(publicKey, privateKey) {
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sha256WithRsaAlgId = Buffer.from('300d06092a864886f70d01010b0500', 'hex');
  const cnAttr = derTag(0x30, Buffer.concat([derTag(0x06, Buffer.from('550403', 'hex')), derTag(0x13, Buffer.from('Test'))]));
  const name = derTag(0x30, derTag(0x31, cnAttr));
  const validity = derTag(
    0x30,
    Buffer.concat([derTag(0x17, Buffer.from('250101000000Z')), derTag(0x17, Buffer.from('350101000000Z'))])
  );
  const tbs = derTag(
    0x30,
    Buffer.concat([
      derTag(0x02, Buffer.from([0x01])),
      sha256WithRsaAlgId,
      name,
      validity,
      name,
      spki
    ])
  );
  const sig = crypto.sign('RSA-SHA256', tbs, privateKey);
  const certDer = derTag(0x30, Buffer.concat([tbs, sha256WithRsaAlgId, derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig]))]));
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`;
}

test('createGoogleTokenVerifier validates RS256 Google OAuth JWKS tokens and rejects tampered/expired/unverified claims', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'gkid-1', use: 'sig', alg: 'RS256' };
  const clientId = '123456789-web.apps.googleusercontent.com';
  const nowSec = Math.floor(Date.now() / 1000);

  const verify = createGoogleTokenVerifier({
    googleClientIds: [clientId],
    fetchImpl: async () => ({
      ok: true,
      headers: new Headers({ 'cache-control': 'public, max-age=600' }),
      json: async () => ({ keys: [jwk] })
    })
  });

  const validJwt = signRs256Jwt(
    { alg: 'RS256', kid: 'gkid-1', typ: 'JWT' },
    {
      iss: 'https://accounts.google.com',
      aud: clientId,
      sub: 'google-sub-001',
      email: 'Alex.Mercer@Gmail.com',
      email_verified: true,
      name: 'Alex Mercer',
      picture: 'https://lh3.googleusercontent.com/a/avatar',
      iat: nowSec - 10,
      exp: nowSec + 3600
    },
    privateKey
  );

  const verified = await verify(validJwt, { nowSec });
  assert.equal(verified.provider, 'google');
  assert.equal(verified.sub, 'google-sub-001');
  assert.equal(verified.email, 'alex.mercer@gmail.com');
  assert.equal(verified.displayName, 'Alex Mercer');
  assert.equal(verified.avatarUrl, 'https://lh3.googleusercontent.com/a/avatar');

  const wrongAud = signRs256Jwt(
    { alg: 'RS256', kid: 'gkid-1' },
    {
      iss: 'https://accounts.google.com',
      aud: 'evil-client.apps.googleusercontent.com',
      sub: 'google-sub-001',
      email: 'alex@gmail.com',
      email_verified: true,
      iat: nowSec - 10,
      exp: nowSec + 3600
    },
    privateKey
  );
  await assert.rejects(() => verify(wrongAud, { nowSec }), /audience/);

  const unverifiedEmail = signRs256Jwt(
    { alg: 'RS256', kid: 'gkid-1' },
    {
      iss: 'https://accounts.google.com',
      aud: clientId,
      sub: 'google-sub-001',
      email: 'alex@gmail.com',
      email_verified: false,
      iat: nowSec - 10,
      exp: nowSec + 3600
    },
    privateKey
  );
  await assert.rejects(() => verify(unverifiedEmail, { nowSec }), /verified/);

  const expired = signRs256Jwt(
    { alg: 'RS256', kid: 'gkid-1' },
    {
      iss: 'https://accounts.google.com',
      aud: clientId,
      sub: 'google-sub-001',
      email: 'alex@gmail.com',
      email_verified: true,
      iat: nowSec - 4000,
      exp: nowSec - 200
    },
    privateKey
  );
  await assert.rejects(() => verify(expired, { nowSec }), /expired/);

  const unconfiguredVerify = createGoogleTokenVerifier({});
  await assert.rejects(() => unconfiguredVerify(validJwt), (err) => err instanceof GoogleTokenError && err.statusCode === 503);
});

test('createGoogleTokenVerifier validates RS256 Firebase Google Sign-In X.509 certificates', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const certPem = buildSelfSignedX509Pem(publicKey, privateKey);
  const projectId = 'echotrace-prod';
  const nowSec = Math.floor(Date.now() / 1000);

  const verify = createGoogleTokenVerifier({
    firebaseProjectId: projectId,
    fetchImpl: async () => ({
      ok: true,
      headers: new Headers({ 'cache-control': 'max-age=300' }),
      json: async () => ({ fbkey1: certPem })
    })
  });

  const fbJwt = signRs256Jwt(
    { alg: 'RS256', kid: 'fbkey1' },
    {
      iss: `https://securetoken.google.com/${projectId}`,
      aud: projectId,
      sub: 'fb-uid-777',
      auth_time: nowSec - 20,
      iat: nowSec - 20,
      exp: nowSec + 3600,
      email: 'sam@gmail.com',
      email_verified: true,
      name: 'Sam Rivera',
      firebase: {
        sign_in_provider: 'google.com',
        sign_in_second_factor: 'totp'
      }
    },
    privateKey
  );

  const verified = await verify(fbJwt, { nowSec });
  assert.equal(verified.provider, 'firebase-google');
  assert.equal(verified.sub, 'fb-uid-777');
  assert.equal(verified.email, 'sam@gmail.com');
  assert.equal(verified.providerMfaVerified, true);

  const fbPasswordOnly = signRs256Jwt(
    { alg: 'RS256', kid: 'fbkey1' },
    {
      iss: `https://securetoken.google.com/${projectId}`,
      aud: projectId,
      sub: 'fb-uid-777',
      auth_time: nowSec - 20,
      iat: nowSec - 20,
      exp: nowSec + 3600,
      email: 'sam@gmail.com',
      email_verified: true,
      firebase: { sign_in_provider: 'password' }
    },
    privateKey
  );
  await assert.rejects(() => verify(fbPasswordOnly, { nowSec }), /Google Sign-In/);
});
