import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { SessionSigner, hashSecret, parseCookies, verifySecret } from '../server/auth.mjs';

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
