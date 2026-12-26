// The owner's approval for the day: one Face ID in the morning, sign-ins without the phone until
// midnight, and everything that has to end it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, writeFileSync, mkdtempSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import * as env from '../lib/envelope.mjs';
import { Holder } from '../lib/holder.mjs';
import { openVault, NO_DEBUG } from '../lib/vault.mjs';
import { localDoor } from '../lib/server.mjs';
import { plainWrap } from '../lib/dpapi.mjs';
import { rig, softPhone, enrol, fillerOffer, approve, approveDay, heldPort, allFiles, fileText, ROOT, TEST_PASSWORD, TEST_USER } from './helpers.mjs';

const MIN = 60_000; const HOUR = 60 * MIN;
const ZOHO = { site: 'zoho', username: 'me@zoho.example.test', password: 'zoho-only-secret-91' };
async function ready(opts, sites = ['apple', 'zoho']) {
  const r = await rig(opts); const phone = softPhone();
  assert.equal((await enrol(r, phone)).status, 200);
  if (sites.includes('zoho')) assert.equal((await enrol(r, phone, ZOHO)).status, 200);
  await new Promise((x) => setImmediate(x));
  r.pushes.length = 0; r.seen.length = 0;
  return { r, phone, done: () => { r.close(); rmSync(r.stateDir, { recursive: true, force: true }); } };
}
const ask = (r, site = 'apple', session = 's') => r.session('/request', { site, session });
const status = async (r, id) => (await r.session('/request/' + id)).data;
const say = (r, id, result, site = 'apple') => r.ext('/ext/result', { site, id, result });
const day = async (r) => Object.fromEntries((await r.phoneGet('/api/day')).data.sites.map((s) => [s.id, s]));
const logOf = (r) => readFileSync(join(r.stateDir, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
// One whole sign-in with nobody at the phone. Returns what reached the page.
async function signIn(r, site = 'apple', result = 'submitted') {
  const id = (await ask(r, site)).data.id;
  const filler = await fillerOffer(r, site);
  const s = await status(r, id);
  if (s.status !== 'approved') return { id, filler, status: s.status };
  const taken = await r.ext('/ext/take', { site, id });
  const login = await env.openSealed(filler.keyPair.privateKey, id, site, taken.data.sealed);
  await say(r, id, result, site);
  return { id, login, status: 'filled' };
}

test('one Face ID covers both sites: later sign-ins need no phone, and each one leaves a quiet note', async () => {
  const { r, phone, done } = await ready();
  try {
    const ok = await approveDay(r, phone, ['apple', 'zoho']);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.data, { sites: ['apple', 'zoho'], until: new Date(2026, 11, 29).getTime() }, 'until midnight, not 24 hours');
    r.advance(5 * HOUR);
    assert.deepEqual((await signIn(r)).login, { username: TEST_USER, password: TEST_PASSWORD });
    assert.deepEqual((await signIn(r, 'zoho')).login, { username: ZOHO.username, password: ZOHO.password });
    assert.deepEqual(r.pushes.map((p) => [p.title, p.quiet, p.url]), [
      ['Signing in: Apple', true, r.publicOrigin + '/'], ['Signing in: Zoho', true, r.publicOrigin + '/']]);
    const now = await day(r);
    assert.deepEqual([now.apple.on, now.apple.used, now.apple.lastUsed, now.zoho.used], [true, 1, r.now(), 1]);
    // The passwords are in no file, no log line, no push and no reply, in any spelling.
    for (const secret of [TEST_PASSWORD, TEST_USER, ZOHO.password, ZOHO.username]) {
      for (const needle of [secret, ...['base64', 'base64url', 'hex'].map((e) => Buffer.from(secret).toString(e))]) {
        for (const f of allFiles(r.stateDir)) assert.ok(!fileText(f).includes(needle), f);
        for (const body of [...r.seen, JSON.stringify(r.pushes)]) assert.ok(!body.includes(needle));
      }
    }
  } finally { done(); }
});

test('only the picked sites are covered', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple']);
    const z = await signIn(r, 'zoho');
    assert.equal(z.status, 'waiting');
    assert.deepEqual(r.pushes.map((p) => [p.title, p.quiet]), [['Sign-in request: Zoho', undefined]]);
    const now = await day(r);
    assert.deepEqual([now.apple.on, now.zoho.on, now.zoho.waiting], [true, false, true]);
  } finally { done(); }
});

test('no morning approval: the request waits 20 minutes, 90 minutes, then one answer covers the day', async () => {
  const { r, phone, done } = await ready();
  try {
    const id = (await ask(r)).data.id; const filler = await fillerOffer(r);
    r.advance(20 * MIN); assert.equal((await status(r, id)).status, 'waiting');
    r.advance(70 * MIN); assert.equal((await status(r, id)).status, 'waiting');
    assert.equal((await approve(r, phone, id)).status, 200);
    assert.equal((await status(r, id)).status, 'approved');
    const taken = await r.ext('/ext/take', { site: 'apple', id });
    assert.equal((await env.openSealed(filler.keyPair.privateKey, id, 'apple', taken.data.sealed)).password, TEST_PASSWORD);
    await say(r, id, 'submitted');
    r.advance(3 * HOUR);
    assert.equal((await signIn(r)).status, 'filled');
  } finally { done(); }
});

test('the tab fell asleep during the wait: the request says so, and asking again needs no phone', async () => {
  const { r, phone, done } = await ready();
  try {
    const id = (await ask(r)).data.id; await fillerOffer(r);
    r.advance(110 * MIN); await approve(r, phone, id);
    r.advance(3 * MIN);
    const s = await status(r, id);
    assert.equal(s.status, 'failed'); assert.match(s.reason, /closed or asleep\. Open it again and ask again/);
    assert.equal((await signIn(r)).status, 'filled');
  } finally { done(); }
});

test('ten chats at once share one sign-in and all hear the answer', async () => {
  const { r, phone, done } = await ready();
  try {
    const all = await Promise.all(Array.from({ length: 10 }, (_, i) => ask(r, 'apple', 'chat ' + i)));
    assert.equal(new Set(all.map((a) => a.data.id)).size, 1);
    assert.equal(all.filter((a) => a.data.joined).length, 9);
    await fillerOffer(r);
    assert.equal(r.pushes.length, 1, 'one message, not ten');
    assert.equal((await r.phoneGet('/api/r/' + all[0].data.id)).data.others, 9);
    await approve(r, phone, all[0].data.id);
    const late = await ask(r, 'apple', 'chat 11');
    assert.equal(late.data.id, all[0].data.id);
  } finally { done(); }
});

test('it ends at midnight, and a fill nobody picked up ends with it', async () => {
  const { r, phone, done } = await ready({ at: new Date(2026, 11, 28, 23, 58).getTime() });
  try {
    await approveDay(r, phone, ['apple', 'zoho']);
    const id = (await ask(r, 'zoho')).data.id; await fillerOffer(r, 'zoho');
    assert.equal((await status(r, id)).status, 'approved');
    r.advance(2 * MIN);                                              // 00:00 exactly
    assert.equal((await r.ext('/ext/take', { site: 'zoho', id })).status, 409);
    assert.match((await status(r, id)).reason, /midnight/);
    assert.equal((await day(r)).apple.on, false);
    assert.equal(r.holder.today.size, 0, 'the keys are gone, not just refused');
    assert.equal((await signIn(r)).status, 'waiting');
  } finally { done(); }
});

test('Stop works at once, needs no Face ID, and pulls back a fill that is not taken yet', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple', 'zoho']);
    const id = (await ask(r)).data.id; await fillerOffer(r);
    assert.equal((await r.phonePost('/api/day/stop', {})).status, 200);
    assert.equal((await r.ext('/ext/take', { site: 'apple', id })).status, 409);
    assert.match((await status(r, id)).reason, /pressed Stop/);
    assert.equal(r.holder.today.size, 0);
    assert.equal((await signIn(r, 'zoho')).status, 'waiting');
    assert.deepEqual(logOf(r).filter((l) => l.event === 'today.off').map((l) => l.site), ['apple', 'zoho']);
  } finally { done(); }
});

test('Stop pressed between Face ID and the hand-over wins', async () => {
  const { r, phone, done } = await ready();
  try {
    const late = await approveDay(r, phone, ['apple'], { beforeSealed: () => r.phonePost('/api/day/stop', {}) });
    assert.equal(late.status, 404);
    assert.equal((await day(r)).apple.on, false);
  } finally { done(); }
});

test('Stop, a denial or a refusal that lands while the holder is sealing is not overtaken', async () => {
  for (const [name, act] of Object.entries({
    stop: (h) => h.dayStop(),
    deny: (h, id) => h.phoneDeny(id),
    refusal: (h) => h._endToday('apple', 'the site refused the login'),
  })) {
    const { r, phone, done } = await ready();
    try {
      await approveDay(r, phone, ['apple']);
      const id = (await ask(r)).data.id;
      const pair = await env.makeFillerKeyPair(); const pub = await env.exportPub(pair.publicKey);
      const offer = r.holder.extOffer(id, pub, 7001);                // now sealing
      act(r.holder, id);
      await offer;
      const s = await status(r, id);
      assert.equal(s.status, name === 'deny' ? 'refused' : 'waiting', name);
      assert.equal(r.holder.requests.get(id).sealed, null, name);
    } finally { done(); }
  }
});

test('a restarted holder has nothing: the approval was only ever in memory', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple', 'zoho']);
    const again = new Holder({ stateDir: r.stateDir, publicOrigin: r.publicOrigin, rpId: 'localhost', wrap: plainWrap, now: r.now });
    assert.deepEqual(again.dayView().sites.map((s) => s.on), [false, false]);
    for (const f of allFiles(r.stateDir)) assert.ok(!/"eph"/.test(fileText(f)), f);
  } finally { done(); }
});

test('one wrong password ends it: the site is stopped, the other site is not', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple', 'zoho']);
    const first = await signIn(r);
    await say(r, first.id, 'refused');
    assert.equal((await ask(r)).status, 423);
    const now = await day(r);
    assert.deepEqual([now.apple.on, now.apple.locked, now.zoho.on], [false, true, true]);
    assert.equal((await approveDay(r, phone, ['apple'])).status, 409, 'not even with Face ID, until it is saved again');
    assert.equal((await signIn(r, 'zoho')).status, 'filled');
    assert.equal((await enrol(r, phone)).status, 200);
    assert.equal((await day(r)).apple.on, false, 'saving it again is not approving it');
  } finally { done(); }
});

test('a refusal after "done" still ends it', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple']);
    const { id } = await signIn(r); r.advance(2 * MIN);
    assert.equal((await status(r, id)).status, 'done');
    await say(r, id, 'refused');
    assert.deepEqual([(await day(r)).apple.on, (await ask(r)).status], [false, 423]);
  } finally { done(); }
});

test('anything but a clean sign-in hands the next one back to the owner', async () => {
  for (const how of ['unclear', 'needs-check', 'silence']) {
    const { r, phone, done } = await ready();
    try {
      await approveDay(r, phone, ['apple']);
      const id = (await ask(r)).data.id; await fillerOffer(r); await r.ext('/ext/take', { site: 'apple', id });
      if (how === 'silence') r.advance(151_000);
      else { await say(r, id, 'submitted'); await say(r, id, how); }
      assert.equal((await ask(r)).status, 409, how);
      assert.deepEqual([(await day(r)).apple.on, (await day(r)).apple.locked], [false, false], how);
      r.advance(11 * MIN);
      assert.equal((await signIn(r)).status, 'waiting', how);
    } finally { done(); }
  }
});

test('a code prompt keeps the approval but stops the other chats from asking for more codes', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple']);
    const { id } = await signIn(r); await say(r, id, 'needs-code');
    const again = await ask(r);
    assert.equal(again.status, 409); assert.match(again.data.error, /asked for a code .*Only the owner/);
    assert.equal((await day(r)).apple.on, true);
    r.advance(11 * MIN); assert.equal((await ask(r)).status, 201);
  } finally { done(); }
});

test('nothing was sent to the site: the next chat can ask right away, still without the phone', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple']);
    await signIn(r, 'apple', 'no-form:check-shown');
    assert.equal((await signIn(r)).status, 'filled');
  } finally { done(); }
});

test('a third sign-in to one site in an hour goes to the phone', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple']);
    for (let i = 0; i < 2; i++) { assert.equal((await signIn(r)).status, 'filled'); r.advance(12 * MIN); }
    const third = await signIn(r);
    assert.equal(third.status, 'waiting');
    assert.equal(r.pushes.at(-1).title, 'Sign-in request: Apple');
    assert.equal((await approve(r, phone, third.id)).status, 200);
    assert.equal((await status(r, third.id)).status, 'approved');
  } finally { done(); }
});

test('asking with no sign-in page open does not use up the hourly limit', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple']);
    for (let i = 0; i < 5; i++) { assert.equal((await ask(r)).status, 201); r.advance(46_000); }
    assert.equal((await signIn(r)).status, 'filled');
  } finally { done(); }
});

test('the hand-over takes real logins for the picked sites only', async () => {
  const { r, phone, done } = await ready();
  try {
    const begin = async (sites) => {
      const q = (await r.phonePost('/api/day/begin', {})).data;
      const check = phone.get({ challenge: q.challenge, rpId: q.rpId, origin: r.publicOrigin, salt: q.sites[0].salt });
      return { q, res: await r.phonePost('/api/day/assert', { id: q.id, assertion: check.assertion, sites }) };
    };
    for (const sites of [undefined, [], 'apple', ['nope'], ['__proto__'], [['apple']], ['apple', null]]) assert.equal((await begin(sites)).res.status, 400);
    const { q, res } = await begin(['apple']);
    assert.deepEqual(Object.keys(res.data.blobs), ['apple'], 'only the picked login leaves, locked');
    const good = await env.sealForFiller(res.data.pubs.apple, q.id, 'apple', { username: 'u', password: 'p' });
    assert.equal((await r.phonePost('/api/day/sealed', { id: q.id, token: 'x'.repeat(22), sealed: { apple: good } })).status, 409, 'wrong token');
    const wrongSite = await env.sealForFiller(res.data.pubs.apple, q.id, 'zoho', { username: 'u', password: 'p' });
    assert.equal((await r.phonePost('/api/day/sealed', { id: q.id, token: res.data.token, sealed: { apple: wrongSite, zoho: wrongSite } })).status, 400, 'sealed for another site');
    assert.equal((await r.phonePost('/api/day/sealed', { id: q.id, token: res.data.token, sealed: { apple: good } })).status, 404, 'one try');
    assert.deepEqual(Object.values(await day(r)).map((s) => s.on), [false, false]);
    const slow = await approveDay(r, phone, ['apple'], { beforeSealed: async () => r.advance(61_000) });
    assert.equal(slow.status, 404, 'a minute between the two steps, no more');
    const swapped = await approveDay(r, phone, ['apple'], { beforeSealed: () => enrol(r, phone, { password: 'newer-one' }) });
    assert.equal(swapped.status, 409, 'the login was saved again meanwhile: the old one is not kept');
  } finally { done(); }
});

test('saving a login again throws the old one out of the day', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple', 'zoho']);
    await enrol(r, phone, { password: 'newer-one' });
    assert.deepEqual([(await day(r)).apple.on, (await day(r)).zoho.on], [false, true]);
  } finally { done(); }
});

test('the day page and Stop are the phone door\'s, and only our own page may post', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple']);
    for (const step of ['begin', 'assert', 'sealed', 'stop']) {
      assert.equal((await r.session('/api/day/' + step, {})).status, 404, 'local door');
      assert.equal((await r.raw(r.P, '/api/day/' + step, { body: {} })).status, 403, 'no origin');
      assert.equal((await r.raw(r.P, '/api/day/' + step, { body: {}, headers: { origin: 'https://evil.example' } })).status, 403);
      assert.equal((await r.phoneGet('/api/day/' + step)).status, 404);
    }
    assert.equal((await day(r)).apple.on, true);
    for (let i = 0; i < 60; i++) await r.phonePost('/api/day/begin', {});
    assert.ok(r.holder.starts.size <= 20);
  } finally { done(); }
});

test('the morning message: once a day at 5:30, not at night, not twice after a restart, not when it is already on', async () => {
  const at = (h, m, d = 29) => new Date(2026, 11, d, h, m).getTime();
  const { r, phone, done } = await ready({ morning: '05:30', at: at(20, 0, 28) });
  const flush = () => new Promise((x) => setImmediate(x));
  const go = async (t) => { r.advance(t - r.now()); r.holder.tick(); await flush(); return r.pushes.length; };
  try {
    assert.equal(await go(at(21, 0, 28)), 0, 'a holder started in the evening keeps quiet');
    assert.equal(await go(at(5, 29)), 0);
    assert.equal(await go(at(5, 30)), 1);
    assert.deepEqual([r.pushes[0].title, r.pushes[0].url], ['Approve today\'s sign-ins', r.publicOrigin + '/']);
    assert.equal(await go(at(5, 31)), 1);
    const again = new Holder({ stateDir: r.stateDir, publicOrigin: r.publicOrigin, rpId: 'localhost', wrap: plainWrap, now: r.now, morning: '05:30', push: async (p) => r.pushes.push(p) });
    again.tick(); await flush(); assert.equal(r.pushes.length, 1, 'restarted');
    await go(at(5, 0, 30)); await approveDay(r, phone, ['apple', 'zoho']);
    assert.equal(await go(at(6, 0, 30)), 1, 'already approved');
    assert.equal(await go(at(8, 0, 31)), 2, 'a late start still asks');
  } finally { done(); }
});

test('a push that fails does not lose the sign-in', async () => {
  const { r, phone, done } = await ready({ pushFails: true });
  try {
    await approveDay(r, phone, ['apple']);
    assert.equal((await signIn(r)).status, 'filled');
    assert.ok(logOf(r).some((l) => l.event === 'push.failed'));
  } finally { done(); }
});

test('no other program can switch the debugger on in a running holder', { skip: process.platform !== 'win32' }, async () => {
  for (const f of ['start.cmd', 'start-first-key.cmd']) assert.ok(readFileSync(join(ROOT, f), 'utf8').includes('node ' + NO_DEBUG + ' holder.mjs'), f);
  // A copy of the program with its own state folder and ports, started the careless way.
  const copy = mkdtempSync(join(ROOT, 'state', 'test-copy-'));
  try {
    for (const d of ['lib', 'phone']) cpSync(join(ROOT, d), join(copy, d), { recursive: true });
    for (const f of ['holder.mjs', 'package.json']) cpSync(join(ROOT, f), join(copy, f));
    const ports = join(copy, 'lib', 'ports.mjs');
    writeFileSync(ports, readFileSync(ports, 'utf8').replace('47441', '47451').replace('47442', '47452'));
    const start = async (flags, extra = {}) => {
      const child = spawn(process.execPath, [...flags, join(copy, 'holder.mjs'), '--dev'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...extra } });
      let out = ''; let code = null; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
      const over = new Promise((x) => child.once('exit', (c) => { code = c; x(); }));
      for (let i = 0; i < 100 && code === null && !/running/.test(out); i++) await new Promise((x) => setTimeout(x, 50));
      return { child, over, text: () => out, code: () => code };
    };
    const plain = await start([], { NODE_OPTIONS: '--inspect=0' });
    assert.match(plain.text(), /running/);
    const pid = Number(readFileSync(join(copy, 'state', 'dev', 'holder.lock'), 'utf8'));
    assert.notEqual(pid, plain.child.pid, 'it started itself again');
    const before = plain.text().match(/Debugger listening/g)?.length || 0;
    assert.equal(before, 1, 'only the outer process, which holds nothing');
    try { process._debugProcess(pid); } catch {}
    await new Promise((x) => setTimeout(x, 400));
    assert.equal(plain.text().match(/Debugger listening/g).length, before);
    try { process.kill(pid); } catch {}
    await plain.over;
    const asked = await start([NO_DEBUG, '--inspect=0']);
    await asked.over;
    assert.equal(asked.code(), 5); assert.match(asked.text(), /Not starting with a debugger open/);
  } finally { rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid) => { for (let i = 0; i < 60 && alive(pid); i++) await new Promise((x) => setTimeout(x, 25)); return !alive(pid); };

test('the login lives in a process of its own, and every ending kills that process', async () => {
  // The holder must have no way to open one itself: a string it opened could not be wiped.
  assert.ok(!/openSealed|openBlob|sealForFiller/.test(readFileSync(join(ROOT, 'lib/holder.mjs'), 'utf8')));
  const endings = {
    stop: (r) => r.phonePost('/api/day/stop', {}),
    midnight: async (r) => { r.advance(16 * HOUR); await r.phoneGet('/api/day'); },
    refusal: async (r) => { const { id } = await signIn(r); await say(r, id, 'refused'); },
    'saved again': (r, phone) => enrol(r, phone),
    'approved again': (r, phone) => approveDay(r, phone, ['apple']),
    'the holder closes': (r) => r.holder.close(),
  };
  await Promise.all(Object.entries(endings).map(async ([name, end]) => {
    const { r, phone, done } = await ready({}, ['apple']);
    try {
      await approveDay(r, phone, ['apple']);
      const { pid } = r.holder.today.get('apple').vault;
      assert.ok(alive(pid), name);
      await end(r, phone);
      assert.ok(await gone(pid), name);
    } finally { done(); }
  }));
});

test('a Face ID that is not finished leaves no process behind', async () => {
  const { r, phone, done } = await ready();
  try {
    const pids = () => [...r.holder.starts.values()].flatMap((s) => Object.values(s.vaults).map((v) => v.pid));
    let seen = [];
    await approveDay(r, phone, ['apple', 'zoho'], { beforeSealed: async () => { seen = pids(); r.advance(61_000); await r.phoneGet('/api/day'); } });
    assert.equal(seen.length, 2);
    for (const pid of seen) assert.ok(await gone(pid));
  } finally { done(); }
});

test('a vault answers for its own site only, and one that dies hands the site back to the owner', async () => {
  const v = await openVault('apple');
  try {
    const login = { username: 'u', password: 'p' };
    await assert.rejects(v.keep('start', await env.sealForFiller(v.pub, 'start', 'zoho', login)));
    await assert.rejects(v.seal(v.pub, 'x'), 'nothing kept yet');
    await v.keep('start', await env.sealForFiller(v.pub, 'start', 'apple', login));
  } finally { v.close(); }
  await assert.rejects(v.seal(v.pub, 'x'));
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple']);
    const { pid } = r.holder.today.get('apple').vault; process.kill(pid); await gone(pid);
    assert.equal((await signIn(r)).status, 'waiting');
    assert.equal((await day(r)).apple.on, false);
  } finally { done(); }
});

test('Stop lands while the approval is being written down: Stop wins', async () => {
  const { r, phone, done } = await ready();
  try {
    const real = r.holder.daySealed.bind(r.holder);
    r.holder.daySealed = (...a) => { const p = real(...a); r.holder.dayStop(); return p; };
    assert.equal((await approveDay(r, phone, ['apple', 'zoho'])).status, 409);
    assert.equal(r.holder.today.size, 0); assert.equal(r.holder.starts.size, 0);
  } finally { done(); }
});

test('a Face ID just before midnight does not buy the next day', async () => {
  const { r, phone, done } = await ready({ at: new Date(2026, 11, 28, 23, 59, 50).getTime() });
  try {
    const late = await approveDay(r, phone, ['apple'], { beforeSealed: async () => r.advance(15_000) });
    assert.equal(late.status, 409); assert.match(late.data.error, /past midnight/);
    assert.equal((await day(r)).apple.on, false);
  } finally { done(); }
});

test('a site stopped while the Face ID was under way is not switched on', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple']);
    const { id } = await signIn(r);
    const res = await approveDay(r, phone, ['apple', 'zoho'], { beforeSealed: () => say(r, id, 'refused') });
    assert.deepEqual(res.data.sites, ['zoho']);
    assert.equal((await day(r)).apple.on, false);
  } finally { done(); }
});

test('a refusal of the old password does not stop the new one', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple']);
    const { id } = await signIn(r);
    await enrol(r, phone, { password: 'newer-one' }); await approveDay(r, phone, ['apple']);
    assert.equal((await say(r, id, 'refused')).status, 200);
    assert.deepEqual([(await day(r)).apple.on, (await day(r)).apple.locked], [true, false]);
  } finally { done(); }
});

test('the page that asked goes away during the wait: another open page takes over, without a second message', async () => {
  const { r, phone, done } = await ready();
  try {
    const id = (await ask(r)).data.id; const first = await fillerOffer(r);
    const firstPub = await env.exportPub(first.keyPair.publicKey);
    const poll = async (pub) => (await r.ext('/ext/pending', { site: 'apple', pub })).data.request.state;
    const pair = await env.makeFillerKeyPair(); const pub = await env.exportPub(pair.publicKey);
    const offer = () => r.ext('/ext/offer', { site: 'apple', id, pub });
    for (let i = 0; i < 20; i++) { r.advance(61_000); assert.equal(await poll(firstPub), 'waiting'); }   // slow, but there
    assert.equal(await poll(null), 'waiting');
    assert.equal((await offer()).status, 409, 'the first page is still there');
    r.advance(91_000);
    assert.equal(await poll(null), 'opening');
    assert.equal((await offer()).status, 200);
    assert.equal(r.pushes.length, 1); assert.equal(r.holder.history.length, 1);
    await approve(r, phone, id);
    assert.equal(await poll(firstPub), 'waiting', 'the first page woke up: it is not told to take what it cannot open');
    assert.equal(await poll(pub), 'approved');
    const taken = await r.ext('/ext/take', { site: 'apple', id });
    assert.equal((await env.openSealed(pair.privateKey, id, 'apple', taken.data.sealed)).password, TEST_PASSWORD);
  } finally { done(); }
});

test('the caller is looked up once per connection, and never carried over to another one', async () => {
  let lookups = 0; const { Agent, request } = await import('node:http');
  const { server, port, attach } = await heldPort();
  attach(localDoor({ holder: { log() {}, listSites: () => [], extPending: () => ({ id: 'x', state: 'waiting' }) }, port, extensionOrigin: 'chrome-extension://me',
    peerProcess: async () => { lookups++; return { pid: 1, image: 'msedge.exe' }; }, isEdge: async () => true }));
  const call = (agent) => new Promise((x) => { const q = request({ port, host: '127.0.0.1', path: '/ext/pending', method: 'POST', agent, headers: { host: '127.0.0.1:' + port, 'x-signin-holder': '1', origin: 'chrome-extension://me', 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => x(res.statusCode)); }); q.end('{}'); });
  const one = new Agent({ keepAlive: true, maxSockets: 1 }); const two = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    for (let i = 0; i < 5; i++) assert.equal(await call(one), 200);
    assert.equal(lookups, 1);
    await call(two); assert.equal(lookups, 2);
  } finally { one.destroy(); two.destroy(); server.close(); }
});

test('Stop pressed while the vaults are starting: nothing is handed out and nothing is left running', async () => {
  const { r, phone, done } = await ready();
  try {
    const q = (await r.phonePost('/api/day/begin', {})).data;
    const { assertion } = phone.get({ challenge: q.challenge, rpId: q.rpId, origin: r.publicOrigin, salt: q.sites[0].salt });
    const start = r.holder.starts.get(q.id);
    const p = r.holder.dayAssert(q.id, { assertion, sites: ['apple', 'zoho'] });
    r.holder.dayStop();
    await assert.rejects(p, /stopped before it was finished/);
    assert.deepEqual([start.token, Object.keys(start.vaults).length, r.holder.starts.size], [null, 0, 0]);
  } finally { done(); }
});

test('the page changes while the vault is sealing: the fill is sealed for the page that is there now', async () => {
  const { r, phone, done } = await ready();
  try {
    const id = (await ask(r)).data.id; await fillerOffer(r);
    const pair = await env.makeFillerKeyPair(); const pub = await env.exportPub(pair.publicKey);
    const req = r.holder.requests.get(id); const real = r.holder._approve.bind(r.holder); let first = true;
    r.holder._approve = (...a) => { const p = real(...a); if (first) { first = false; req.fillerPub = pub; } return p; };
    await approve(r, phone, id);
    const taken = await r.ext('/ext/take', { site: 'apple', id });
    assert.equal((await env.openSealed(pair.privateKey, id, 'apple', taken.data.sealed)).password, TEST_PASSWORD);
  } finally { done(); }
});

test('approving a site again does not cancel a fill that is about to be picked up', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple']);
    const id = (await ask(r)).data.id; await fillerOffer(r);
    await approveDay(r, phone, ['apple']);
    assert.equal((await r.ext('/ext/take', { site: 'apple', id })).status, 200);
  } finally { done(); }
});

test('a page key that is not a real key gets nothing and does not end the approval', async () => {
  const { r, phone, done } = await ready();
  try {
    await approveDay(r, phone, ['apple']);
    const id = (await ask(r)).data.id;
    await r.ext('/ext/offer', { site: 'apple', id, pub: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url') });
    assert.equal((await status(r, id)).status, 'waiting');
    assert.equal((await day(r)).apple.on, true);
  } finally { done(); }
});
