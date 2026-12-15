import test from 'node:test';
import assert from 'node:assert/strict';
import * as env from '../lib/envelope.mjs';

const prf = () => env.randomBytes(32);
const login = { username: 'someone@example.test', password: 'pw-for-tests-only' };

test('a blob opens only with the key that locked it, and only for its site', async () => {
  const key = prf();
  const blob = await env.lockBlob(key, 'apple', login);
  assert.deepEqual(await env.openBlob(key, 'apple', blob), { site: 'apple', ...login });
  await assert.rejects(env.openBlob(prf(), 'apple', blob));
  await assert.rejects(env.openBlob(key, 'other', blob));
  assert.ok(!JSON.stringify(blob).includes(login.password));
});

test('a changed blob does not open', async () => {
  const key = prf();
  const blob = await env.lockBlob(key, 'apple', login);
  const bytes = env.unb64(blob.ct); bytes[3] ^= 1;
  await assert.rejects(env.openBlob(key, 'apple', { ...blob, ct: env.b64(bytes) }));
});

test('a sealed fill opens only with the one-time key it was made for, for that request and site', async () => {
  const filler = await env.makeFillerKeyPair();
  const other = await env.makeFillerKeyPair();
  const sealed = await env.sealForFiller(await env.exportPub(filler.publicKey), 'req-1', 'apple', login);
  assert.deepEqual(await env.openSealed(filler.privateKey, 'req-1', 'apple', sealed), login);
  await assert.rejects(env.openSealed(other.privateKey, 'req-1', 'apple', sealed));
  await assert.rejects(env.openSealed(filler.privateKey, 'req-2', 'apple', sealed));   // replay under another request
  await assert.rejects(env.openSealed(filler.privateKey, 'req-1', 'other', sealed));
  assert.ok(!JSON.stringify(sealed).includes(login.password));
});

test('the filler private key cannot be exported', async () => {
  const filler = await env.makeFillerKeyPair();
  await assert.rejects(globalThis.crypto.subtle.exportKey('pkcs8', filler.privateKey));
});
