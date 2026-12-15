#!/usr/bin/env node
// The one thing a session may do: ask. It gets back a word and a reason, never a secret.
//   node cli.mjs request apple --session "what I am doing"     exit 0 done, 3 no answer, 4 denied, 5 failed, 6 holder not running
//   node cli.mjs sites | status <id> | log [n] | enroll <site>   (enroll only opens the window; the owner saves the login on their phone)
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORTS } from './lib/ports.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const dev = args.includes('--dev');
const rest = args.filter((a) => a !== '--dev');
const port = (dev ? PORTS.dev : PORTS.real).local;
const flag = (name, fallback) => { const i = rest.indexOf('--' + name); return i >= 0 ? rest[i + 1] : fallback; };

async function call(path, body) {
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-signin-holder': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch { console.log('holder not running'); process.exit(6); }
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EXIT = { done: 0, expired: 3, refused: 4, failed: 5 };

const cmd = rest[0];
if (cmd === 'request' && rest[1]) {
  const made = await call('/request', { site: rest[1], session: flag('session', ''), pid: process.ppid });
  if (!made.ok) { console.log('failed: ' + (made.data.error || made.status)); process.exit(5); }
  const id = made.data.id;
  console.log('asked (' + id + '). Waiting for Edge, then for the owner on the phone.');
  let last = '';
  for (;;) {
    await sleep(2000);
    const s = await call('/request/' + id);
    if (!s.ok) { console.log('failed: lost the request'); process.exit(5); }
    if (s.data.status !== last) { last = s.data.status; if (!s.data.final) console.log('  ' + last); }
    if (s.data.final) { console.log(s.data.status + (s.data.reason ? ': ' + s.data.reason : '')); process.exit(EXIT[s.data.status] ?? 5); }
  }
} else if (cmd === 'status' && rest[1]) {
  const s = await call('/request/' + rest[1]);
  console.log(s.ok ? s.data.status + (s.data.reason ? ': ' + s.data.reason : '') : 'unknown request');
} else if (cmd === 'sites') {
  const s = await call('/sites');
  for (const site of s.data.sites || []) console.log(`${site.id}\t${site.name}\t${site.enrolled ? (site.locked ? 'stopped (needs saving again)' : 'ready') : 'no login saved'}`);
} else if (cmd === 'enroll' && rest[1]) {
  const s = await call('/enroll', { site: rest[1] });
  console.log(s.ok ? `Open on the iPhone within ${s.data.minutes} minutes:\n${s.data.url}` : 'failed: ' + (s.data.error || s.status));
  if (!s.ok) process.exitCode = 5;
} else if (cmd === 'log') {
  const p = join(ROOT, 'state', dev ? 'dev' : 'real', 'log.jsonl');
  const lines = existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n') : [];
  console.log(lines.slice(-Number(rest[1] || 20)).join('\n'));
} else {
  console.log('usage: node cli.mjs [--dev] request <site> --session "<what for>" | status <id> | sites | enroll <site> | log [n]');
  process.exit(2);
}
