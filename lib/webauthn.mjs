// Checks a passkey answer (WebAuthn) on the PC side. Node only, no dependencies.
// The holder uses this to know a real Face ID check happened on the enrolled iPhone for
// exactly this request. It proves approval; it does not give the holder any key.

import { createHash, createPublicKey, verify, timingSafeEqual } from 'node:crypto';

const sha256 = (buf) => createHash('sha256').update(buf).digest();

export function b64uToBuf(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('bad base64url');
  return Buffer.from(text, 'base64url');
}

function parseClientData(clientDataJSON, expect) {
  let data;
  try { data = JSON.parse(clientDataJSON.toString('utf8')); } catch { throw new Error('clientData is not JSON'); }
  if (data.type !== expect.type) throw new Error('wrong ceremony type');
  const got = b64uToBuf(String(data.challenge || 'x'));
  const want = b64uToBuf(expect.challenge);
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new Error('wrong challenge');
  if (data.origin !== expect.origin) throw new Error('wrong origin');
  if (data.crossOrigin === true) throw new Error('cross-origin ceremony refused');
  return data;
}

function parseAuthData(authData, rpId) {
  if (authData.length < 37) throw new Error('authenticator data too short');
  const rpIdHash = authData.subarray(0, 32);
  if (!timingSafeEqual(rpIdHash, sha256(Buffer.from(rpId, 'utf8')))) throw new Error('wrong relying party');
  const flags = authData[32];
  const signCount = authData.readUInt32BE(33);
  return { userPresent: !!(flags & 0x01), userVerified: !!(flags & 0x04), signCount };
}

// Registration: we keep the public key the browser hands us (SPKI DER). No attestation: the
// trust comes from the owner doing this in person, once, with the enrol window open on the PC.
export function checkRegistration({ clientDataJSON, authenticatorData, publicKeySpki }, expect) {
  const cdj = b64uToBuf(clientDataJSON);
  parseClientData(cdj, { type: 'webauthn.create', challenge: expect.challenge, origin: expect.origin });
  const flags = parseAuthData(b64uToBuf(authenticatorData), expect.rpId);
  if (!flags.userPresent || !flags.userVerified) throw new Error('Face ID / passcode check missing');
  const spki = b64uToBuf(publicKeySpki);
  const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('only P-256 passkeys are accepted');
  }
  return { publicKeySpki: spki.toString('base64url') };
}

// Assertion: a signature over (authenticatorData || SHA-256(clientDataJSON)).
export function checkAssertion({ credentialId, clientDataJSON, authenticatorData, signature }, expect) {
  if (credentialId !== expect.credentialId) throw new Error('unknown passkey');
  const cdj = b64uToBuf(clientDataJSON);
  const authData = b64uToBuf(authenticatorData);
  parseClientData(cdj, { type: 'webauthn.get', challenge: expect.challenge, origin: expect.origin });
  const flags = parseAuthData(authData, expect.rpId);
  if (!flags.userPresent) throw new Error('no user presence');
  if (!flags.userVerified) throw new Error('Face ID / passcode check missing');
  const key = createPublicKey({ key: b64uToBuf(expect.publicKeySpki), format: 'der', type: 'spki' });
  const signed = Buffer.concat([authData, sha256(cdj)]);
  const ok = verify('sha256', signed, key, b64uToBuf(signature));
  if (!ok) throw new Error('bad signature');
  return flags;
}
