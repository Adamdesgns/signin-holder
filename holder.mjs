#!/usr/bin/env node
// Starts the holder: node holder.mjs [--dev] [--first-key]
// --first-key: allow the ONE first passkey to be made (the owner runs this, once). It shows a
// 6-digit code on this screen that the phone must type. Without it, a holder with no key yet
// refuses to open a save window, so no program can slip its own key in.
// Real mode reads state/config.local.json (not in git): { "publicOrigin": "https://<pc>.<tailnet>.ts.net:8445",
// "push": { "topic": "<ntfy topic>" }, "morning": "05:30" }. morning = when the phone is asked for the
// day's approval (left out = 05:30, null = never). Dev mode needs nothing and never pushes to a phone.
import { randomInt } from 'node:crypto';
import { spawn } from 'node:child_process';
import inspector from 'node:inspector';
import { connect } from 'node:net';
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Holder, DEFAULT_MORNING } from './lib/holder.mjs';
import { localDoor, phoneDoor } from './lib/server.mjs';
import { dpapi, plainWrap } from './lib/dpapi.mjs';
import { makePush } from './lib/push.mjs';
import { peerProcess, isRealEdge } from './lib/peer.mjs';
import { NO_DEBUG } from './lib/vault.mjs';
import { PORTS, EXTENSION_ORIGIN } from './lib/ports.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
// Any program of the same user can switch on the debugger of a running Node process with one call,
// and a debugger could make the holder hand over a fill. This flag closes that door, and it can
// only be given at the start, so a holder started without it starts itself again with it.
if (!process.execArgv.includes(NO_DEBUG)) {
  const { NODE_OPTIONS, ...env } = process.env;
  const child = spawn(process.execPath, [NO_DEBUG, ...process.argv.slice(1)], { stdio: 'inherit', env });
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
  process.on('exit', () => child.kill());
  process.exit(await new Promise((resolve) => { child.once('exit', (code) => resolve(code ?? 1)); child.once('error', () => resolve(1)); }));
}
if (inspector.url()) { console.error('Not starting with a debugger open.'); process.exit(5); }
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
let holder = null;
const lock = join(stateDir, 'holder.lock');
// The holder's own door is the real "already running" test. The number in the lock file is only
// for the message: after a crash or a restart of the PC it can belong to some other program.
const answers = await new Promise((resolve) => {
  const s = connect(ports.local, '127.0.0.1');
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
  s.setTimeout(1500, () => { s.destroy(); resolve(false); });
});
if (answers) {
  let pid = ''; try { pid = ' (pid ' + Number(readFileSync(lock, 'utf8')) + ')'; } catch {}
  console.error('A holder is already running' + pid + ', or another program is using port ' + ports.local + '.');
  process.exit(3);
}
writeFileSync(lock, String(process.pid));
// Only ever remove our own lock, never one a running holder wrote.
const unlock = () => { try { if (readFileSync(lock, 'utf8') === String(process.pid)) unlinkSync(lock); } catch {} };
process.on('exit', () => { try { holder?.close(); } catch {} unlock(); });
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

const firstKeyCode = dev ? '000000' : process.argv.includes('--first-key') ? String(randomInt(0, 1_000_000)).padStart(6, '0') : null;
holder = new Holder({
  stateDir, publicOrigin: config.publicOrigin, rpId: new URL(config.publicOrigin).hostname,
  wrap: dev ? plainWrap : dpapi,
  firstKeyCode,
  morning: dev ? null : config.morning === undefined ? DEFAULT_MORNING : config.morning,
  push: makePush({ topic: dev ? null : config.push?.topic || null, outbox: dev ? join(stateDir, 'pushes.jsonl') : null }),
});
setInterval(() => holder.tick(), 5000).unref();
// Dev mode holds only made-up logins, and scripts/dev-seed.mjs plays the Edge filler from Node, so
// there the "is it the real Edge" check is switched off. Real mode always checks.
const door = dev
  ? { peerProcess: async (...a) => ({ ...(await peerProcess(...a) || { pid: 0 }), image: 'msedge.exe' }), isEdge: async () => true }
  : { peerProcess, isEdge: async (peer) => isRealEdge(peer) };
// Say "running" only once both doors are really open; a busy port ends the holder with a clear line.
const open = (server, port) => new Promise((resolve) => {
  server.once('error', (e) => { console.error('Cannot open port ' + port + ': ' + e.message); process.exit(4); });
  server.listen(port, '127.0.0.1', resolve);
});
await open(localDoor({ holder, port: ports.local, extensionOrigin: EXTENSION_ORIGIN, ...door }), ports.local);
await open(phoneDoor({ holder, port: ports.phone, publicOrigin: config.publicOrigin }), ports.phone);
holder.log('holder.started', { dev, pid: process.pid });
console.log(`Sign-in holder ${dev ? '(dev) ' : ''}running. Local door 127.0.0.1:${ports.local}, phone door 127.0.0.1:${ports.phone} -> ${config.publicOrigin}`);
if (firstKeyCode && !dev) {
  if (holder.owner()) console.log('A key already exists, so --first-key does nothing.');
  else console.log(`\nFirst key: when your phone asks for the code, type  ${firstKeyCode}\n(Shown only here. Five wrong tries and it closes; start again to get a new one.)\n`);
}
