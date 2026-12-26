// Shared locking code. Runs unchanged in three places: the phone page (Safari), the Edge
// filler (extension service worker) and Node (tests). Uses only WebCrypto.
//
// Two envelopes:
//   blob   = the saved login, locked with a key only the phone can make (passkey PRF + Face ID).
//   sealed = a login locked to one receiver's own key and tied to one id and site. Used twice: from
//            the phone to the vault process that keeps it for the day, and from that vault to the
//            one-time key the Edge filler made for one request.
//
// The holder itself never opens either envelope. While an approval is on, its vault process
// (lib/vault.mjs) opens the sealed one.

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

export const VERSION = 1;

export function b64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('bad base64url');
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function randomBytes(n) {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

async function hkdfAesKey(secretBytes, info) {
  const base = await subtle.importKey('raw', secretBytes, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('signin-holder v1'), info: enc.encode(info) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

// ---- blob: the saved login, locked by the phone ----------------------------------------

// prfOutput: the 32 secret bytes the passkey gives after Face ID.
export async function lockBlob(prfOutput, siteId, login) {
  if (!login || typeof login.username !== 'string' || typeof login.password !== 'string') {
    throw new Error('login needs username and password');
  }
  const key = await hkdfAesKey(prfOutput, 'blob:' + siteId);
  const iv = randomBytes(12);
  const plain = enc.encode(JSON.stringify({
    site: siteId, username: login.username, password: login.password,
  }));
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode('signin-holder|blob|' + siteId) }, key, plain);
  return { v: VERSION, iv: b64(iv), ct: b64(ct) };
}

export async function openBlob(prfOutput, siteId, blob) {
  if (!blob || blob.v !== VERSION) throw new Error('unknown blob version');
  const key = await hkdfAesKey(prfOutput, 'blob:' + siteId);
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(blob.iv), additionalData: enc.encode('signin-holder|blob|' + siteId) },
    key, unb64(blob.ct));
  const login = JSON.parse(dec.decode(plain));
  if (login.site !== siteId) throw new Error('blob is for another site');
  return login;
}

// ---- filler key: made fresh for ONE request, in the sign-in frame's memory, never stored ---

export async function makeFillerKeyPair() {
  // extractable:false makes the PRIVATE key non-exportable; the public key stays exportable.
  return subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

export async function exportPub(publicKey) {
  return b64(await subtle.exportKey('raw', publicKey));
}

async function importPub(pubText) {
  const raw = unb64(pubText);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('bad public key');
  return subtle.importKey('raw', raw, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

// ---- sealed: one fill, phone -> filler ---------------------------------------------------

function sealAad(requestId, siteId) {
  return enc.encode('signin-holder|fill|' + requestId + '|' + siteId);
}

async function sealKey(privateKey, publicKey, requestId) {
  const bits = await subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
  return hkdfAesKey(bits, 'fill:' + requestId);
}

export async function sealForFiller(fillerPubText, requestId, siteId, login) {
  const fillerPub = await importPub(fillerPubText);
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const key = await sealKey(eph.privateKey, fillerPub, requestId);
  const iv = randomBytes(12);
  const plain = enc.encode(JSON.stringify({
    request: requestId, site: siteId, username: login.username, password: login.password,
  }));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: sealAad(requestId, siteId) }, key, plain);
  return { v: VERSION, eph: await exportPub(eph.publicKey), iv: b64(iv), ct: b64(ct) };
}

export async function openSealed(fillerPrivateKey, requestId, siteId, sealed) {
  if (!sealed || sealed.v !== VERSION) throw new Error('unknown sealed version');
  const eph = await importPub(sealed.eph);
  const key = await sealKey(fillerPrivateKey, eph, requestId);
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(sealed.iv), additionalData: sealAad(requestId, siteId) }, key, unb64(sealed.ct));
  const fill = JSON.parse(dec.decode(plain));
  if (fill.request !== requestId || fill.site !== siteId) throw new Error('sealed message is for another request');
  return { username: fill.username, password: fill.password };
}
