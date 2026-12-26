// One approved login, in a small process of its own. JavaScript cannot wipe a string from memory,
// but it can end a process: when the approval ends this one is killed, and every copy goes with it.
// The holder itself only ever passes sealed messages in and out and never sees the login.
//
// It is started by lib/holder.mjs, one per site. It listens to its parent only (no port), writes
// nothing, and ends by itself when the holder does.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeFillerKeyPair, exportPub, openSealed, sealForFiller } from './envelope.mjs';

const SELF = fileURLToPath(import.meta.url);
export const NO_DEBUG = '--disable-sigusr1';   // see holder.mjs

export async function openVault(siteId) {
  const { NODE_OPTIONS, ...env } = process.env;     // no debugger by way of the environment
  const child = fork(SELF, [], { execArgv: [NO_DEBUG], env: { ...env, SIGNIN_VAULT: siteId }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  const waiting = new Map(); let n = 0; let dead = false;
  const end = () => { dead = true; for (const w of waiting.values()) w.reject(new Error('the vault is closed')); waiting.clear(); };
  child.once('exit', end); child.once('error', end);
  child.on('message', ({ n: id, ok, value }) => {
    const w = waiting.get(id); waiting.delete(id);
    if (w) { if (ok) w.resolve(value); else w.reject(new Error('the vault refused')); }
  });
  const ask = (does, ...args) => new Promise((resolve, reject) => {
    if (dead) return reject(new Error('the vault is closed'));
    waiting.set(++n, { resolve, reject });
    child.send({ n, does, args }, (err) => { if (err) end(); });
  });
  const vault = {
    pid: child.pid,
    get closed() { return dead; },
    keep: (startId, sealed) => ask('keep', startId, sealed),
    seal: (fillerPub, requestId) => ask('seal', fillerPub, requestId),
    close: () => { end(); child.kill(); },
  };
  try { vault.pub = await ask('pub'); } catch (err) { vault.close(); throw err; }
  child.unref(); child.channel?.unref();       // never the reason the holder keeps running
  return vault;
}

if (process.env.SIGNIN_VAULT && process.send && process.argv[1] === SELF) {
  const siteId = process.env.SIGNIN_VAULT;
  const pair = await makeFillerKeyPair();
  let kept = null;
  const can = {
    pub: () => exportPub(pair.publicKey),
    keep: async (startId, sealed) => { await openSealed(pair.privateKey, startId, siteId, sealed); kept = { startId, sealed }; return true; },
    seal: async (fillerPub, requestId) => sealForFiller(fillerPub, requestId, siteId, await openSealed(pair.privateKey, kept.startId, siteId, kept.sealed)),
  };
  process.on('disconnect', () => process.exit(0));
  process.on('message', async ({ n, does, args }) => {
    let answer;
    try { answer = { n, ok: true, value: await can[does](...args) }; } catch { answer = { n, ok: false }; }
    process.send(answer);
  });
}
