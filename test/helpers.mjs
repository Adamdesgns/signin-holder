// Stand-ins for the two things a test cannot have: an iPhone with a passkey, and Edge.
import { createHash, createHmac, generateKeyPairSync, sign, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import nodeHttp from 'node:http';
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

// A listening server that has its port before the door exists. Finding a free port, letting go of it
// and opening it again leaves a gap in which another program can take it.
export async function heldPort() {
  const server = nodeHttp.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { server, port: server.address().port, attach: (door) => server.on('request', door.listeners('request')[0]) };
}

// A whole holder on real sockets, with every HTTP reply body recorded for the secrecy scan.
export async function rig(opts = {}) {
  mkdirSync(join(ROOT, 'state'), { recursive: true });   // a fresh clone has no state/ folder
  const stateDir = mkdtempSync(join(ROOT, 'state', 'test-'));
  const localHeld = await heldPort(); const phoneHeld = await heldPort();
  const lp = localHeld.port; const pp = phoneHeld.port;
  const local = localHeld.server; const phone = phoneHeld.server;
  const publicOrigin = `http://localhost:${pp}`;
  let clock = opts.at || new Date(2026, 11, 28, 9, 0).getTime();   // a Monday, 9 in the morning
  const pushes = [];
  const holder = new Holder({
    stateDir, publicOrigin, rpId: 'localhost', wrap: opts.wrap || plainWrap, now: () => clock, morning: opts.morning ?? null,
    push: async (p) => { if (opts.pushFails) throw new Error('ntfy is down'); pushes.push(p); }, limits: opts.limits, firstKeyCode: opts.firstKeyCode === undefined ? '000000' : opts.firstKeyCode,
  });
  // Who the local door believes is calling. Tests set it; r.ext() plays the real Edge.
  const EDGE = { pid: 7001, image: 'msedge.exe' };
  let peer = { pid: 4242, image: 'test.exe' };
  localHeld.attach(localDoor({
    holder, port: lp, extensionOrigin: EXTENSION_ORIGIN,
    peerProcess: async () => peer, isEdge: async (p) => p.pid === EDGE.pid,
    remember: false,                         // the tests play several programs over one connection
  }));
  phoneHeld.attach(phoneDoor({ holder, port: pp, publicOrigin }));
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
    advance: (ms) => { clock += ms; }, now: () => clock,
    session: (path, body) => { peer = { pid: 4242, image: 'test.exe' }; return http(L, path, { body, headers: { 'x-signin-holder': '1' } }); },
    ext: (path, body) => { peer = EDGE; return http(L, path, { body, headers: { 'x-signin-holder': '1', origin: EXTENSION_ORIGIN } }); },
    // Any other program sending exactly what the extension sends (headers and all).
    extAs: (who, path, body) => { peer = who; return http(L, path, { body, headers: { 'x-signin-holder': '1', origin: EXTENSION_ORIGIN } }); },
    phoneGet: (path) => http(P, path),
    phonePost: (path, body) => http(P, path, { body, headers: { origin: publicOrigin } }),
    raw: http, L, P,
    close: () => { holder.close(); local.close(); phone.close(); local.closeAllConnections?.(); phone.closeAllConnections?.(); },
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
  const offer = await r.ext('/ext/offer', { site, id: pending.id, pub: await env.exportPub(keyPair.publicKey) });
  return { id: pending.id, keyPair, offer };
}

// The owner approving on the phone, for the rest of the day: one Face ID, the sites they picked.
export async function approveDay(r, phone, sites = ['apple'], { beforeSealed = async () => {} } = {}) {
  const q = (await r.phonePost('/api/day/begin', {})).data;
  const salt = (site) => q.sites.find((s) => s.id === site)?.salt || 'AAAA';
  const check = phone.get({ challenge: q.challenge, rpId: q.rpId, origin: r.publicOrigin, salt: salt(sites[0]) });
  const proved = await r.phonePost('/api/day/assert', { id: q.id, assertion: check.assertion, sites });
  if (proved.status !== 200) return proved;
  const sealed = {};
  for (const site of sites) {
    const { prf } = phone.get({ challenge: 'AAAA', rpId: q.rpId, origin: r.publicOrigin, salt: salt(site) });
    sealed[site] = await env.sealForFiller(proved.data.pubs[site], q.id, site, await env.openBlob(prf, site, proved.data.blobs[site]));
  }
  await beforeSealed();
  return r.phonePost('/api/day/sealed', { id: q.id, token: proved.data.token, sealed });
}
// Answering one waiting request: approves its site for the day.
export async function approve(r, phone, id) {
  return approveDay(r, phone, [(await r.phoneGet('/api/r/' + id)).data.site.id]);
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
