// Stand-ins for the two things a test cannot have: an iPhone with a passkey, and Edge.
import { createHash, createHmac, generateKeyPairSync, sign, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { Holder } from '../lib/holder.mjs';
import { localDoor, phoneDoor } from '../lib/server.mjs';
import { plainWrap } from '../lib/dpapi.mjs';
import { EXTENSION_ORIGIN } from '../lib/ports.mjs';
import * as env from '../lib/envelope.mjs';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const TEST_USER = 'tester-apple-id@example.test';
export const TEST_PASSWORD = 'Zq7-TEST-PASSWORD-never-real-91x';
const sha256 = (b) => createHash('sha256').update(b).digest();
const u = (b) => Buffer.from(b).toString('base64url');

export function softPhone({ userVerified = true } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const prfSecret = randomBytes(32);
  const credentialId = u(randomBytes(16));
  const authData = (rpId) => Buffer.concat([sha256(Buffer.from(rpId)), Buffer.from([userVerified ? 0x05 : 0x01]), Buffer.from([0, 0, 0, 0])]);
  const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    credentialId,
    create({ challenge, rpId, origin }) {
      return {
        credentialId, clientDataJSON: u(clientData('webauthn.create', challenge, origin)),
        authenticatorData: u(authData(rpId)), publicKeySpki: u(publicKey.export({ type: 'spki', format: 'der' })),
      };
    },
    get({ challenge, rpId, origin, salt }) {
      const ad = authData(rpId); const cdj = clientData('webauthn.get', challenge, origin);
      return {
        prf: new Uint8Array(createHmac('sha256', prfSecret).update(Buffer.from(salt, 'base64url')).digest()),
        assertion: { credentialId, clientDataJSON: u(cdj), authenticatorData: u(ad), signature: u(sign('sha256', Buffer.concat([ad, sha256(cdj)]), privateKey)) },
      };
    },
  };
}

function freePort() {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}

// A whole holder on real sockets, with every HTTP reply body recorded for the secrecy scan.
export async function rig(opts = {}) {
  mkdirSync(join(ROOT, 'state'), { recursive: true });   // a fresh clone has no state/ folder
  const stateDir = mkdtempSync(join(ROOT, 'state', 'test-'));
  const lp = await freePort(); const pp = await freePort();
  const publicOrigin = `http://localhost:${pp}`;
  let clock = Date.now();
  const pushes = [];
  const holder = new Holder({
    stateDir, publicOrigin, rpId: 'localhost', wrap: opts.wrap || plainWrap, now: () => clock,
    push: async (p) => { pushes.push(p); }, limits: opts.limits, firstKeyCode: opts.firstKeyCode === undefined ? '000000' : opts.firstKeyCode,
  });
  // Who the local door believes is calling. Tests set it; r.ext() plays the real Edge.
  const EDGE = { pid: 7001, image: 'msedge.exe' };
  let peer = { pid: 4242, image: 'test.exe' };
  const local = localDoor({
    holder, port: lp, extensionOrigin: EXTENSION_ORIGIN,
    peerProcess: async () => peer, isEdge: async (p) => p.pid === EDGE.pid,
  });
  const phone = phoneDoor({ holder, port: pp, publicOrigin });
  await new Promise((r) => local.listen(lp, '127.0.0.1', r));
  await new Promise((r) => phone.listen(pp, '127.0.0.1', r));
  const seen = [];
  const http = async (base, path, { body, headers = {}, method } = {}) => {
    const res = await fetch(base + path, {
      method: method || (body !== undefined ? 'POST' : 'GET'),
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text(); seen.push(text);
    let data = null; try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  const L = `http://127.0.0.1:${lp}`; const P = `http://127.0.0.1:${pp}`;
  const api = {
    holder, stateDir, pushes, seen, publicOrigin, ports: { lp, pp },
    advance: (ms) => { clock += ms; },
    session: (path, body) => { peer = { pid: 4242, image: 'test.exe' }; return http(L, path, { body, headers: { 'x-signin-holder': '1' } }); },
    ext: (path, body) => { peer = EDGE; return http(L, path, { body, headers: { 'x-signin-holder': '1', origin: EXTENSION_ORIGIN } }); },
    // Any other program sending exactly what the extension sends (headers and all).
    extAs: (who, path, body) => { peer = who; return http(L, path, { body, headers: { 'x-signin-holder': '1', origin: EXTENSION_ORIGIN } }); },
    phoneGet: (path) => http(P, path),
    phonePost: (path, body) => http(P, path, { body, headers: { origin: publicOrigin } }),
    raw: http, L, P,
    close: () => { local.close(); phone.close(); local.closeAllConnections?.(); phone.closeAllConnections?.(); },
  };
  return api;
}

// The owner's part, played by the soft phone: make the key, lock the login, send the locked copy.
export async function enrol(r, phone, { site = 'apple', username = TEST_USER, password = TEST_PASSWORD } = {}) {
  const opened = await r.session('/enroll', { site });
  const token = opened.data.url.split('/e/')[1];
  const info = (await r.phoneGet('/api/e/' + token)).data;
  if (!info.credentialId) {
    const made = await r.phonePost('/api/e/' + token + '/passkey', { code: '000000', ...phone.create({ challenge: info.challengeCreate, rpId: info.rpId, origin: r.publicOrigin }) });
    if (made.status !== 200) throw new Error('passkey step: ' + made.text);
  }
  const check = phone.get({ challenge: info.challengeSave, rpId: info.rpId, origin: r.publicOrigin, salt: info.salt });
  const blob = await env.lockBlob(check.prf, site, { username, password });
  return r.phonePost('/api/e/' + token + '/save', { assertion: check.assertion, blob });
}

// The Edge filler, played in Node with the same envelope code the extension runs.
export async function fillerOffer(r, site = 'apple') {
  const pending = (await r.ext('/ext/pending', { site })).data.request;
  const keyPair = await env.makeFillerKeyPair();
  const offer = await r.ext('/ext/offer', { id: pending.id, pub: await env.exportPub(keyPair.publicKey) });
  return { id: pending.id, keyPair, offer };
}

// The owner approving on the phone.
export async function approve(r, phone, id) {
  const view = (await r.phoneGet('/api/r/' + id)).data;
  const check = phone.get({ challenge: view.challenge, rpId: view.rpId, origin: r.publicOrigin, salt: view.salt });
  const proved = await r.phonePost('/api/r/' + id + '/assert', { assertion: check.assertion });
  if (proved.status !== 200) return proved;
  const login = await env.openBlob(check.prf, view.site.id, proved.data.blob);
  const sealed = await env.sealForFiller(proved.data.fillerPub, id, view.site.id, login);
  return r.phonePost('/api/r/' + id + '/sealed', { token: proved.data.token, sealed });
}

export function allFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...allFiles(p)); else out.push(p);
  }
  return out;
}
export const fileText = (p) => readFileSync(p, 'latin1');
