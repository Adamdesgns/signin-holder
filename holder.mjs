#!/usr/bin/env node
// Starts the holder: node holder.mjs [--dev] [--first-key]
// --first-key: allow the ONE first passkey to be made (the owner runs this, once). It shows a
// 6-digit code on this screen that the phone must type. Without it, a holder with no key yet
// refuses to open a save window, so no program can slip its own key in.
// Real mode reads state/config.local.json (not in git): { "publicOrigin": "https://<pc>.<tailnet>.ts.net:8445",
// "push": { "topic": "<ntfy topic>" } }. Dev mode needs nothing and never pushes to a phone.
import { randomInt } from 'node:crypto';
import { connect } from 'node:net';
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Holder } from './lib/holder.mjs';
import { localDoor, phoneDoor } from './lib/server.mjs';
import { dpapi, plainWrap } from './lib/dpapi.mjs';
import { makePush } from './lib/push.mjs';
import { peerProcess, isRealEdge } from './lib/peer.mjs';
import { PORTS, EXTENSION_ORIGIN } from './lib/ports.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const dev = process.argv.includes('--dev');
const ports = dev ? PORTS.dev : PORTS.real;
const stateDir = join(ROOT, 'state', dev ? 'dev' : 'real');
mkdirSync(stateDir, { recursive: true });

let config = { publicOrigin: `http://localhost:${ports.phone}`, push: { topic: null } };
if (!dev) {
  const p = join(ROOT, 'state', 'config.local.json');
  if (!existsSync(p)) { console.error('Not set up: state/config.local.json is missing (copy config.example.json; see README.md).'); process.exit(2); }
  config = { ...config, ...JSON.parse(readFileSync(p, 'utf8')) };
}
const lock = join(stateDir, 'holder.lock');
if (existsSync(lock)) {
  const pid = Number(readFileSync(lock, 'utf8'));
  let alive = false; try { process.kill(pid, 0); alive = true; } catch {}
  // After a crash or a restart of the PC the old number can belong to some other program, so a
  // live pid only counts if the holder's own door answers too. Otherwise the lock is stale.
  const answers = alive && await new Promise((resolve) => {
    const s = connect(ports.local, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.setTimeout(1500, () => { s.destroy(); resolve(false); });
  });
  if (answers) { console.error('A holder is already running (pid ' + pid + ').'); process.exit(3); }
}
writeFileSync(lock, String(process.pid));
const unlock = () => { try { unlinkSync(lock); } catch {} };
process.on('exit', unlock);
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

const firstKeyCode = dev ? '000000' : process.argv.includes('--first-key') ? String(randomInt(0, 1_000_000)).padStart(6, '0') : null;
const holder = new Holder({
  stateDir, publicOrigin: config.publicOrigin, rpId: new URL(config.publicOrigin).hostname,
  wrap: dev ? plainWrap : dpapi,
  firstKeyCode,
  push: makePush({ topic: dev ? null : config.push?.topic || null, outbox: dev ? join(stateDir, 'pushes.jsonl') : null }),
});
setInterval(() => holder.tick(), 5000).unref();
// Dev mode holds only made-up logins, and scripts/dev-seed.mjs plays the Edge filler from Node, so
// there the "is it the real Edge" check is switched off. Real mode always checks.
const door = dev
  ? { peerProcess: async (...a) => ({ ...(await peerProcess(...a) || { pid: 0 }), image: 'msedge.exe' }), isEdge: async () => true }
  : { peerProcess, isEdge: async (peer) => isRealEdge(peer) };
localDoor({ holder, port: ports.local, extensionOrigin: EXTENSION_ORIGIN, ...door }).listen(ports.local, '127.0.0.1');
phoneDoor({ holder, port: ports.phone, publicOrigin: config.publicOrigin }).listen(ports.phone, '127.0.0.1');
holder.log('holder.started', { dev, pid: process.pid });
console.log(`Sign-in holder ${dev ? '(dev) ' : ''}running. Local door 127.0.0.1:${ports.local}, phone door 127.0.0.1:${ports.phone} -> ${config.publicOrigin}`);
if (firstKeyCode && !dev) {
  if (holder.owner()) console.log('A key already exists, so --first-key does nothing.');
  else console.log(`\nFirst key: when your phone asks for the code, type  ${firstKeyCode}\n(Shown only here. Five wrong tries and it closes; start again to get a new one.)\n`);
}
