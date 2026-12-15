import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAssertion, checkRegistration } from '../lib/webauthn.mjs';
import { softPhone } from './helpers.mjs';

const origin = 'https://pc.example.ts.net:8445'; const rpId = 'pc.example.ts.net';
const challenge = Buffer.from('a-one-time-challenge-of-32-bytes!').toString('base64url');
const salt = Buffer.alloc(32, 7).toString('base64url');

function setup(opts) {
  const phone = softPhone(opts);
  const reg = checkRegistration(phone.create({ challenge, rpId, origin }), { challenge, rpId, origin });
  return { phone, expect: { credentialId: phone.credentialId, publicKeySpki: reg.publicKeySpki, challenge, origin, rpId } };
}

test('a real answer passes', () => {
  const { phone, expect } = setup();
  assert.equal(checkAssertion(phone.get({ challenge, rpId, origin, salt }).assertion, expect).userVerified, true);
});

test('wrong challenge, origin, site, key, or a changed signature are all refused', () => {
  const { phone, expect } = setup();
  const good = phone.get({ challenge, rpId, origin, salt }).assertion;
  const other = Buffer.from('another-challenge-of-32-bytes!!!!').toString('base64url');
  assert.throws(() => checkAssertion(good, { ...expect, challenge: other }), /challenge/);
  assert.throws(() => checkAssertion(phone.get({ challenge, rpId, origin: 'https://pc.example.ts.net:8444', salt }).assertion, expect), /origin/);
  assert.throws(() => checkAssertion(phone.get({ challenge, rpId: 'evil.example', origin, salt }).assertion, expect), /relying party/);
  assert.throws(() => checkAssertion(softPhone().get({ challenge, rpId, origin, salt }).assertion, expect), /unknown passkey/);
  const stranger = softPhone().get({ challenge, rpId, origin, salt }).assertion;
  assert.throws(() => checkAssertion({ ...stranger, credentialId: phone.credentialId }, expect), /bad signature/);
  const sig = Buffer.from(good.signature, 'base64url'); sig[sig.length - 1] ^= 1;
  assert.throws(() => checkAssertion({ ...good, signature: sig.toString('base64url') }, expect));
});

test('an answer without the Face ID / passcode check is refused', () => {
  const { phone, expect } = setup();
  const weak = softPhone({ userVerified: false });
  assert.throws(() => checkRegistration(weak.create({ challenge, rpId, origin }), { challenge, rpId, origin }), /check missing/);
  const reg = checkRegistration(phone.create({ challenge, rpId, origin }), { challenge, rpId, origin });
  assert.ok(reg.publicKeySpki);
});

test('a registration answer cannot be used as an approval', () => {
  const { phone, expect } = setup();
  const reg = phone.create({ challenge, rpId, origin });
  assert.throws(() => checkAssertion({ credentialId: phone.credentialId, clientDataJSON: reg.clientDataJSON, authenticatorData: reg.authenticatorData, signature: 'AAAA' }, expect), /ceremony/);
});
