import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as env from '../lib/envelope.mjs';
import { rig, softPhone, enrol, fillerOffer, approve, approveDay, allFiles, fileText, TEST_PASSWORD, TEST_USER } from './helpers.mjs';

async function ready(opts) {
  const r = await rig(opts); const phone = softPhone();
  assert.equal((await enrol(r, phone)).status, 200);
  assert.deepEqual(r.pushes.map((p) => p.title), ['Sign-in Holder: save a login for Apple', 'Sign-in Holder: a key was made on a phone'], 'the owner is told when a key is made');
  r.pushes.length = 0;
  return { r, phone, done: () => { r.close(); rmSync(r.stateDir, { recursive: true, force: true }); } };
}
const status = async (r, id) => (await r.session('/request/' + id)).data;
const logOf = (r) => readFileSync(join(r.stateDir, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('the whole trip: ask, Edge offers a key, the owner approves, Edge fills, done', async () => {
  const { r, phone, done } = await ready();
  try {
    const asked = await r.session('/request', { site: 'apple', session: 'test session' });
    assert.equal(asked.status, 201);
    const id = asked.data.id;
    assert.equal((await status(r, id)).status, 'opening');
    assert.equal(r.pushes.length, 0, 'no push until Edge is really on the sign-in page');
    const filler = await fillerOffer(r);
    assert.equal(filler.id, id);
    assert.equal((await status(r, id)).status, 'waiting');
    assert.deepEqual(r.pushes, [{ title: 'Sign-in request: Apple', url: r.publicOrigin + '/r/' + id }]);
    assert.equal((await approve(r, phone, id)).status, 200);
    assert.equal((await status(r, id)).status, 'approved');
    const taken = await r.ext('/ext/take', { site: 'apple', id });
    const login = await env.openSealed(filler.keyPair.privateKey, id, 'apple', taken.data.sealed);
    assert.deepEqual(login, { username: TEST_USER, password: TEST_PASSWORD });
    assert.equal((await r.ext('/ext/take', { site: 'apple', id })).status, 409, 'a sealed fill is handed out once');
    assert.equal((await r.ext('/ext/result', { site: 'apple', id, result: 'submitted' })).status, 200);
    assert.equal((await status(r, id)).status, 'submitted', 'not called done until the site has had time to refuse');
    r.advance(91_000);
    const end = await status(r, id);
    assert.deepEqual([end.status, end.final], ['done', true]);
    const events = logOf(r).map((l) => l.event);
    for (const e of ['enroll.opened', 'enroll.passkey', 'enroll.saved', 'request.asked', 'request.ready', 'today.proved', 'today.on', 'request.approved', 'request.taken', 'request.submitted', 'request.done', 'owner.created']) assert.ok(events.includes(e), 'log has ' + e);
    const askedLine = logOf(r).find((l) => l.event === 'request.asked');
    assert.equal(askedLine.session, 'test session'); assert.equal(askedLine.asker.program, 'test.exe'); assert.equal(askedLine.site, 'apple');

    // Secrecy: the password and Apple ID are in no file, no log line and no HTTP reply.
    for (const needle of [TEST_PASSWORD, TEST_USER, Buffer.from(TEST_PASSWORD).toString('base64'), Buffer.from(TEST_PASSWORD).toString('base64url'), Buffer.from(TEST_PASSWORD).toString('hex')]) {
      for (const f of allFiles(r.stateDir)) assert.ok(!fileText(f).includes(needle), 'secret found in ' + f);
      for (const body of r.seen) assert.ok(!body.includes(needle), 'secret found in an HTTP reply');
    }
  } finally { done(); }
});

test('the holder cannot open what it stores: no method or route returns a login', async () => {
  const { r, done } = await ready();
  try {
    for (const path of ['/get', '/show', '/export', '/password', '/secret', '/sites/apple', '/blob', '/debug', '/state', '/owner']) {
      assert.equal((await r.session(path)).status, 404, 'GET ' + path);
      assert.equal((await r.session(path, {})).status, 404, 'POST ' + path);
      assert.equal((await r.phoneGet(path)).status, 404, 'phone GET ' + path);
    }
    assert.deepEqual((await r.session('/sites')).data, { sites: [
      { id: 'apple', name: 'Apple', shows: 'App Store Connect and developer.apple.com', enrolled: true, locked: false },
      { id: 'zoho', name: 'Zoho', shows: 'Zoho Mail and other Zoho apps (US accounts, zoho.com)', enrolled: false, locked: false },
    ] });
  } finally { done(); }
});

test('the owner says no: refused, nothing to take', async () => {
  const { r, done } = await ready();
  try {
    const id = (await r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(r);
    assert.equal((await r.phonePost('/api/r/' + id + '/deny', {})).status, 200);
    assert.equal((await status(r, id)).status, 'refused');
    assert.equal((await r.ext('/ext/take', { site: 'apple', id })).status, 409);
    assert.ok(logOf(r).some((l) => l.event === 'request.denied'));
  } finally { done(); }
});

test('nobody can approve without the enrolled passkey, and a failed try gets one shot', async () => {
  const { r, done } = await ready();
  try {
    const id = (await r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(r);
    const q = (await r.phonePost('/api/day/begin', {})).data;
    const forged = softPhone().get({ challenge: q.challenge, rpId: q.rpId, origin: r.publicOrigin, salt: q.sites[0].salt }).assertion;
    const body = { id: q.id, assertion: { ...forged, credentialId: q.credentialId }, sites: ['apple'] };
    const res = await r.phonePost('/api/day/assert', body);
    assert.equal(res.status, 403);
    assert.ok(!/"blobs"|"token"/.test(res.text), 'no locked login without proof');
    assert.equal((await r.phonePost('/api/day/assert', body)).status, 404, 'that question is spent');
    assert.equal((await r.phonePost('/api/day/sealed', { id: q.id, token: null, sealed: { apple: { v: 1, eph: 'AA', iv: 'AA', ct: 'AA' } } })).status, 404);
    const q2 = (await r.phonePost('/api/day/begin', {})).data;
    assert.equal((await r.phonePost('/api/day/sealed', { id: q2.id, token: null, sealed: {} })).status, 409, 'step 2 without step 1');
    assert.equal((await status(r, id)).status, 'waiting', 'a stranger cannot spoil the request');
    assert.equal((await r.ext('/ext/take', { site: 'apple', id })).status, 409);
    assert.equal((await r.phoneGet('/api/day')).data.sites[0].on, false);
    assert.ok(logOf(r).some((l) => l.event === 'today.badproof'));
  } finally { done(); }
});

test('an old Face ID answer cannot be used again, on its own question or another', async () => {
  const { r, phone, done } = await ready();
  try {
    const q = (await r.phonePost('/api/day/begin', {})).data;
    const old = phone.get({ challenge: q.challenge, rpId: q.rpId, origin: r.publicOrigin, salt: q.sites[0].salt }).assertion;
    assert.equal((await r.phonePost('/api/day/assert', { id: q.id, assertion: old, sites: ['apple'] })).status, 200);
    assert.equal((await r.phonePost('/api/day/assert', { id: q.id, assertion: old, sites: ['apple'] })).status, 409);
    const q2 = (await r.phonePost('/api/day/begin', {})).data;
    assert.equal((await r.phonePost('/api/day/assert', { id: q2.id, assertion: old, sites: ['apple'] })).status, 403);
    assert.equal((await r.phoneGet('/api/day')).data.sites[0].on, false);
  } finally { done(); }
});

test('time limits: Edge not on the page, no answer, approved but never taken', async () => {
  const { r, phone, done } = await ready({ limits: { perHour: 10 } });
  try {
    let id = (await r.session('/request', { site: 'apple', session: 's' })).data.id;
    r.advance(46_000);
    assert.deepEqual([(await status(r, id)).status, r.pushes.length], ['failed', 0]);
    id = (await r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(r); r.advance(2 * 3_600_000 - 1000);
    assert.equal((await status(r, id)).status, 'waiting', 'still waiting after almost two hours');
    r.advance(2000);
    assert.equal((await status(r, id)).status, 'expired');
    assert.equal((await r.phonePost('/api/r/' + id + '/deny', {})).status, 409);
    id = (await r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(r); await approve(r, phone, id); r.advance(2 * 60_000 + 1000);
    const s = await status(r, id);
    assert.equal(s.status, 'failed'); assert.match(s.reason, /Open it again and ask again/);
    assert.equal((await r.ext('/ext/take', { site: 'apple', id })).status, 409, 'a late filler gets nothing');
  } finally { done(); }
});

test('one sign-in per site at a time, three an hour, unknown and unsaved sites refused', async () => {
  const { r, done } = await ready();
  try {
    assert.equal((await r.session('/request', { site: 'nope', session: 's' })).status, 404);
    const first = await r.session('/request', { site: 'apple', session: 's' });
    const second = await r.session('/request', { site: 'apple', session: 's2' });
    assert.deepEqual([second.status, second.data], [200, { id: first.data.id, status: 'opening', joined: true }], 'a second session shares it');
    await fillerOffer(r); await r.phonePost('/api/r/' + first.data.id + '/deny', {});
    for (let i = 0; i < 2; i++) {
      const again = await r.session('/request', { site: 'apple', session: 's' });
      assert.equal(again.status, 201); await fillerOffer(r); await r.phonePost('/api/r/' + again.data.id + '/deny', {});
    }
    assert.equal((await r.session('/request', { site: 'apple', session: 's' })).status, 429);
    r.advance(3_600_001);
    assert.equal((await r.session('/request', { site: 'apple', session: 's' })).status, 201);
  } finally { done(); }
  const empty = await rig();
  try { assert.equal((await empty.session('/request', { site: 'apple', session: 's' })).status, 409); }
  finally { empty.close(); rmSync(empty.stateDir, { recursive: true, force: true }); }
});

test('one refusal by the site stops everything until the owner saves the login again', async () => {
  const { r, phone, done } = await ready();
  try {
    const id = (await r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(r); await approve(r, phone, id);
    await r.ext('/ext/take', { site: 'apple', id });
    await r.ext('/ext/result', { site: 'apple', id, result: 'submitted' });
    await r.ext('/ext/result', { site: 'apple', id, result: 'refused' });
    assert.equal((await status(r, id)).status, 'failed');
    r.advance(3_600_000);
    assert.equal((await r.session('/request', { site: 'apple', session: 's' })).status, 423, 'still stopped an hour later');
    assert.equal((await enrol(r, phone)).status, 200);
    assert.equal((await r.session('/request', { site: 'apple', session: 's' })).status, 201);
  } finally { done(); }
});

test('a code prompt is reported, never handled', async () => {
  const { r, phone, done } = await ready();
  try {
    const id = (await r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(r); await approve(r, phone, id); await r.ext('/ext/take', { site: 'apple', id });
    await r.ext('/ext/result', { site: 'apple', id, result: 'submitted' });
    await r.ext('/ext/result', { site: 'apple', id, result: 'needs-code' });
    const s = await status(r, id);
    assert.equal(s.status, 'failed'); assert.match(s.reason, /Only the owner/);
    assert.equal((await r.session('/sites')).data.sites[0].locked, false);
  } finally { done(); }
});

test('saving a login needs the open window and, after the first time, the same passkey', async () => {
  const r = await rig(); const phone = softPhone();
  try {
    assert.equal((await r.phoneGet('/api/e/AAAAAAAAAAAAAAAAAAAAAA')).status, 404, 'no window, no enrol');
    assert.equal((await enrol(r, phone)).status, 200);
    const stranger = softPhone();
    const opened = await r.session('/enroll', { site: 'apple' });
    const token = opened.data.url.split('/e/')[1];
    const info = (await r.phoneGet('/api/e/' + token)).data;
    assert.equal(info.challengeCreate, null, 'a second passkey cannot be added');
    assert.equal((await r.phonePost('/api/e/' + token + '/passkey', stranger.create({ challenge: 'AAAA', rpId: 'localhost', origin: r.publicOrigin }))).status, 409);
    const check = stranger.get({ challenge: info.challengeSave, rpId: info.rpId, origin: r.publicOrigin, salt: info.salt });
    const blob = await env.lockBlob(check.prf, 'apple', { username: 'x', password: 'y' });
    assert.equal((await r.phonePost('/api/e/' + token + '/save', { assertion: { ...check.assertion, credentialId: info.credentialId }, blob })).status, 403);
    assert.equal((await r.phoneGet('/api/e/' + token)).status, 404, 'a failed save closes the window');
    r.advance(1); const again = await r.session('/enroll', { site: 'apple' });
    r.advance(15 * 60_000 + 1000);
    assert.equal((await r.phoneGet('/api/e/' + again.data.url.split('/e/')[1])).status, 404, 'the window closes by itself');
  } finally { r.close(); rmSync(r.stateDir, { recursive: true, force: true }); }
});

test('a program that is not Edge cannot play the filler, even with the extension\'s exact headers', async () => {
  const { r, phone, done } = await ready();
  try {
    const node = { pid: 5150, image: 'node.exe' };
    const fakeEdge = { pid: 5151, image: 'msedge.exe' };          // right name, wrong folder
    const id = (await r.session('/request', { site: 'apple', session: 's' })).data.id;
    const mine = await env.makeFillerKeyPair(); const pub = await env.exportPub(mine.publicKey);
    assert.equal((await r.extAs(node, '/ext/pending', { site: 'apple' })).status, 403, 'not even the request id');
    assert.equal((await r.extAs(node, '/ext/offer', { site: 'apple', id, pub })).status, 403);
    assert.equal((await r.extAs(fakeEdge, '/ext/offer', { site: 'apple', id, pub })).status, 403, 'a program only NAMED msedge.exe');
    assert.equal((await r.extAs(null, '/ext/offer', { site: 'apple', id, pub })).status, 403, 'unknown caller fails closed');
    assert.equal((await status(r, id)).status, 'opening');
    assert.equal(r.pushes.length, 0, 'the owner is never asked on behalf of a fake filler');
    assert.equal((await r.extAs(node, '/ext/hello', {})).status, 403);
    assert.equal((await r.ext('/ext/hello', {})).status, 200);
    assert.deepEqual(logOf(r).filter((l) => l.event.startsWith('filler.hello')).map((l) => [l.event, l.program]), [['filler.hello.refused', 'node.exe'], ['filler.hello', 'msedge.exe']]);
    // The real Edge offers and the owner approves; another program still cannot take or report.
    await fillerOffer(r); await approve(r, phone, id);
    const stolen = await r.extAs(node, '/ext/take', { site: 'apple', id });
    assert.equal(stolen.status, 403); assert.ok(!stolen.text.includes('sealed'));
    assert.equal((await r.extAs({ pid: 7002, image: 'msedge.exe' }, '/ext/take', { site: 'apple', id })).status, 403, 'an Edge-named process that is not the real Edge');
    assert.equal((await r.extAs(node, '/ext/result', { site: 'apple', id, result: 'submitted' })).status, 403);
    assert.equal((await r.ext('/ext/take', { site: 'apple', id })).status, 200, 'the Edge that offered still can');
  } finally { done(); }
});

test('no second fill in ten minutes: a clean one says reload, and nothing is stopped by asking', async () => {
  const { r, phone, done } = await ready();
  try {
    const id = (await r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(r); await approve(r, phone, id); await r.ext('/ext/take', { site: 'apple', id });
    await r.ext('/ext/result', { site: 'apple', id, result: 'submitted' });
    r.advance(91_000);
    assert.equal((await status(r, id)).status, 'done');
    r.advance(60_000);                                             // minutes later another chat asks
    for (let i = 0; i < 12; i++) {
      const again = await r.session('/request', { site: 'apple', session: 's' + i });
      assert.deepEqual([again.status, again.data.id, again.data.status], [200, null, 'recent']);
      assert.match(again.data.reason, /signed in 3 min ago\. Reload the page/);
    }
    assert.equal((await r.session('/sites')).data.sites[0].locked, false);
    r.advance(8 * 60_000);
    assert.equal((await r.session('/request', { site: 'apple', session: 's' })).status, 201, 'a normal ask later is fine');
  } finally { done(); }
});

test('the first key needs the code from the PC screen; a key that cannot unlock never becomes the owner', async () => {
  const closed = await rig({ firstKeyCode: null });               // holder started the normal way
  try {
    assert.equal((await closed.session('/enroll', { site: 'apple' })).status, 409);
    assert.equal(closed.holder.owner(), null);
  } finally { closed.close(); rmSync(closed.stateDir, { recursive: true, force: true }); }
  const r = await rig(); const phone = softPhone(); const thief = softPhone();
  try {
    const token = (await r.session('/enroll', { site: 'apple' })).data.url.split('/e/')[1];
    const info = (await r.phoneGet('/api/e/' + token)).data;
    assert.equal(info.needsCode, true);
    assert.equal((await r.session('/enroll', { site: 'apple' })).status, 409, 'a window the phone has opened cannot be closed under the owner');
    // A local program holds the link but not the code on the PC screen.
    const steal = (code) => r.phonePost('/api/e/' + token + '/passkey', { code, ...thief.create({ challenge: info.challengeCreate, rpId: info.rpId, origin: r.publicOrigin }) });
    assert.equal((await steal(undefined)).status, 403);
    assert.equal((await steal('123456')).status, 403);
    await r.phonePost('/api/e/' + token + '/passkey', { code: '000000', ...phone.create({ challenge: info.challengeCreate, rpId: info.rpId, origin: r.publicOrigin }) });
    assert.equal(r.holder.owner(), null, 'not the owner until a save proves it');
    r.advance(15 * 60_000 + 1000);                                 // the window closes with no save
    assert.equal(r.holder.owner(), null);
    assert.equal((await enrol(r, phone)).status, 200);
    assert.equal(r.holder.owner().credentialId, phone.credentialId);
    assert.equal(r.holder.firstKeyCode, null, 'one key, made once');
  } finally { r.close(); rmSync(r.stateDir, { recursive: true, force: true }); }
  const guess = await rig();
  try {
    const token = (await guess.session('/enroll', { site: 'apple' })).data.url.split('/e/')[1];
    const info = (await guess.phoneGet('/api/e/' + token)).data;
    for (let i = 0; i < 5; i++) assert.equal((await guess.phonePost('/api/e/' + token + '/passkey', { code: String(100000 + i), ...thief.create({ challenge: info.challengeCreate, rpId: info.rpId, origin: guess.publicOrigin }) })).status, 403);
    const right = await guess.phonePost('/api/e/' + token + '/passkey', { code: '000000', ...thief.create({ challenge: info.challengeCreate, rpId: info.rpId, origin: guess.publicOrigin }) });
    assert.equal(right.status, 409, 'five wrong codes close it, even for the right code');
    assert.equal(guess.holder.owner(), null);
  } finally { guess.close(); rmSync(guess.stateDir, { recursive: true, force: true }); }
});

test('a save window nobody has opened can be replaced; one open on the phone cannot', async () => {
  const { r, done } = await ready();
  try {
    const first = (await r.session('/enroll', { site: 'apple' })).data.url.split('/e/')[1];
    const second = await r.session('/enroll', { site: 'apple' });
    assert.equal(second.status, 201);
    assert.equal((await r.phoneGet('/api/e/' + first)).status, 404, 'the stale link is dead');
    assert.equal((await r.phoneGet('/api/e/' + second.data.url.split('/e/')[1])).status, 200);
    assert.equal((await r.session('/enroll', { site: 'apple' })).status, 409);
  } finally { done(); }
});

test('a taken fill counts as a try even if Edge never reports; a late refusal is still believed', async () => {
  const lost = await ready();
  try {
    const id = (await lost.r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(lost.r); await approve(lost.r, lost.phone, id); await lost.r.ext('/ext/take', { site: 'apple', id });
    lost.r.advance(151_000);                                          // no report at all
    assert.equal((await status(lost.r, id)).status, 'failed');
    const again = await lost.r.session('/request', { site: 'apple', session: 's' });
    assert.equal(again.status, 409, 'never a second try on the heels of an unknown one');
    assert.match(again.data.error, /did not end cleanly/);
    lost.r.advance(10 * 60_000);
    const later = (await lost.r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(lost.r);
    assert.equal((await status(lost.r, later)).status, 'waiting', 'and the next one needs the owner');
    assert.equal((await lost.r.phoneGet('/api/r/' + later)).data.lastTryUnsure, true);
  } finally { lost.done(); }
  const late = await ready();
  try {
    const id = (await late.r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(late.r); await approve(late.r, late.phone, id); await late.r.ext('/ext/take', { site: 'apple', id });
    await late.r.ext('/ext/result', { site: 'apple', id, result: 'submitted' });
    late.r.advance(91_000);
    assert.equal((await status(late.r, id)).status, 'done');
    assert.equal((await late.r.ext('/ext/result', { site: 'apple', id, result: 'refused' })).status, 200, 'the refusal arrives after "done"');
    assert.equal((await late.r.session('/sites')).data.sites[0].locked, true);
    late.r.advance(3_600_000);
    assert.equal((await late.r.session('/request', { site: 'apple', session: 's' })).status, 423);
  } finally { late.done(); }
  const early = await ready();
  try {                                                              // refusal with the "submitted" report lost
    const id = (await early.r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(early.r); await approve(early.r, early.phone, id); await early.r.ext('/ext/take', { site: 'apple', id });
    assert.equal((await early.r.ext('/ext/result', { site: 'apple', id, result: 'refused' })).status, 200);
    assert.equal((await status(early.r, id)).status, 'failed');
    assert.equal((await early.r.session('/sites')).data.sites[0].locked, true);
  } finally { early.done(); }
  const none = await ready();
  try {                                                              // nothing was sent: not a try
    const id = (await none.r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(none.r); await approve(none.r, none.phone, id); await none.r.ext('/ext/take', { site: 'apple', id });
    for (const made of ['no-form:my-secret-pw', 'no-form:constructor', 'no-form:', ['no-form']])
      assert.equal((await none.r.ext('/ext/result', { site: 'apple', id, result: made })).status, 400, 'a made-up reason is refused');
    await none.r.ext('/ext/result', { site: 'apple', id, result: 'no-form:error-shown' });
    assert.equal((await status(none.r, id)).reason, 'stopped before signing in: the page was already showing an error or alert. Reload the page and ask again');
    for (const f of allFiles(none.r.stateDir)) assert.ok(!fileText(f).includes('my-secret-pw'), f);
    assert.equal((await none.r.session('/request', { site: 'apple', session: 's' })).status, 201);
  } finally { none.done(); }
});

test('the caller lookup matches the whole connection and refuses a doubled port', async () => {
  const { pidFromNetstat, isRealEdge, peerProcess } = await import('../lib/peer.mjs');
  const row = (l, f, state, pid) => `  TCP    ${l}    ${f}    ${state}    ${pid}`;
  const good = row('127.0.0.1:50123', '127.0.0.1:47431', 'ESTABLISHED', 6052);
  assert.equal(pidFromNetstat(['Active Connections', good, row('127.0.0.1:47431', '127.0.0.1:50123', 'ESTABLISHED', 900)].join('\r\n'), 50123, 47431), 6052);
  assert.equal(pidFromNetstat(row('127.0.0.1:50123', '127.0.0.1:3000', 'ESTABLISHED', 6052), 50123, 47431), null, 'Edge talking to some other local server');
  assert.equal(pidFromNetstat([row('127.0.0.1:50123', '127.0.0.1:3000', 'ESTABLISHED', 6052), good.replace('6052', '777')].join('\n'), 50123, 47431), null, 'two sockets on one port: cannot tell');
  assert.equal(pidFromNetstat(row('127.0.0.1:50123', '0.0.0.0:0', 'LISTENING', 6052), 50123, 47431), null);
  assert.equal(pidFromNetstat('', 50123, 47431), null);
  assert.equal(isRealEdge({ pid: 1, path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' }), true);
  assert.equal(isRealEdge({ pid: 1, path: 'C:\\Users\\x\\msedge.exe' }), false);
  assert.equal(isRealEdge({ pid: 1, path: 'C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\1\\msedgewebview2.exe' }), false);
  assert.equal(isRealEdge(null), false);
  // The real thing, once: a Node client connecting to a real listener is seen as node, not Edge.
  const { createServer } = await import('node:http');
  const seen = await new Promise((resolve) => {
    const srv = createServer(async (req, res) => { const who = await peerProcess(req.socket.remotePort, srv.address().port); res.end('ok'); srv.close(); resolve(who); });
    srv.listen(0, '127.0.0.1', () => fetch(`http://127.0.0.1:${srv.address().port}/`).catch(() => {}));
  });
  assert.equal(seen.pid, process.pid);
  assert.equal(seen.image.toLowerCase(), 'node.exe');
  assert.equal(isRealEdge(seen), false);
});

test('a saved login this PC cannot read approves nothing', async () => {
  const { r, phone, done } = await ready();
  try {
    const id = (await r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(r);
    r.holder.wrap = { unwrap: () => { throw new Error('boom'); } };
    assert.equal((await approve(r, phone, id)).status, 500);
    assert.equal((await status(r, id)).status, 'waiting');
    assert.equal((await r.phoneGet('/api/day')).data.sites[0].on, false);
  } finally { done(); }
});

test('odd bodies and paths are refused, not crashed on', async () => {
  const { r, done } = await ready();
  try {
    for (const body of [null, [1], 'x', 5]) assert.equal((await r.session('/request', body)).status, 400);
    for (const path of ['/__proto__', '/constructor', '/toString']) assert.equal((await r.phoneGet(path)).status, 404, path);
    assert.equal((await r.session('/request', { site: '__proto__', session: 's' })).status, 404);
  } finally { done(); }
});

test('the local door: only this PC, only with the header, no web page, the extension\'s origin on /ext', async () => {
  const { r, done } = await ready();
  try {
    assert.equal((await r.raw(r.L, '/sites')).status, 403, 'no header');
    assert.equal((await r.raw(r.L, '/sites', { headers: { 'x-signin-holder': '1', origin: 'https://evil.example' } })).status, 403, 'a web page origin');
    assert.equal((await r.raw(r.L, '/request', { body: { site: 'apple' }, headers: { 'x-signin-holder': '1', origin: 'https://appstoreconnect.apple.com' } })).status, 403);
    assert.equal((await r.raw(r.L, '/ext/pending', { body: { site: 'apple' }, headers: { 'x-signin-holder': '1' } })).status, 403, '/ext without the extension origin');
    assert.equal((await r.raw(r.L, '/ext/pending', { body: { site: 'apple' }, headers: { 'x-signin-holder': '1', origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } })).status, 403, 'another extension');
    const rebound = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: r.ports.lp, path: '/sites', headers: { host: 'evil.example:' + r.ports.lp, 'x-signin-holder': '1' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.end();
    });
    assert.equal(rebound, 403, 'a DNS-rebinding host name');
    const text = await fetch(r.L + '/request', { method: 'POST', headers: { 'x-signin-holder': '1', 'content-type': 'text/plain' }, body: '{"site":"apple"}' });
    assert.equal(text.status, 415, 'form-style posts are refused');
    assert.equal((await r.session('/sites')).status, 200);
  } finally { done(); }
});

test('the phone door has the page and the answers, and nothing that can ask or fill', async () => {
  const { r, done } = await ready();
  try {
    for (const path of ['/request', '/enroll', '/ext/pending', '/ext/take', '/ext/offer', '/ext/result']) {
      assert.equal((await r.phonePost(path, { site: 'apple', id: 'x' })).status, 404, path);
    }
    assert.equal((await r.phoneGet('/sites')).status, 404);
    const id = (await r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(r);
    assert.equal((await r.raw(r.P, '/api/r/' + id + '/deny', { body: {} })).status, 403, 'a post with no origin');
    assert.equal((await r.raw(r.P, '/api/r/' + id + '/deny', { body: {}, headers: { origin: 'https://evil.example' } })).status, 403, 'a post from another site');
    const view = (await r.phoneGet('/api/r/' + id)).data;
    assert.ok(!('blob' in view) && !('fillerPub' in view), 'the locked copy is not shown before proof');
    assert.ok(!/blob|salt|challenge/.test((await r.phoneGet('/api/day')).text));
    const page = await r.phoneGet('/r/' + id);
    assert.equal(page.status, 200); assert.match(page.text, /<script type="module" src="\/app.js">/);
    assert.equal((await r.phoneGet('/..%2fholder.mjs')).status, 404);
    assert.equal((await r.phoneGet('/lib/holder.mjs')).status, 404);
  } finally { done(); }
});

test('a session name cannot smuggle odd characters into the page or log', async () => {
  const { r, done } = await ready();
  try {
    const id = (await r.session('/request', { site: 'apple', session: 'x‮\n<b>' + 'y'.repeat(200) })).data.id;
    await fillerOffer(r);
    const shown = (await r.phoneGet('/api/r/' + id)).data.session;
    assert.equal(shown.length, 80); assert.match(shown, /^[\x20-\x7E]+$/);
  } finally { done(); }
});

test('two sites, one key: each keeps its own login, and one site cannot answer for the other', async () => {
  const { r, phone, done } = await ready();
  try {
    const zoho = { site: 'zoho', username: 'me@zoho.example.test', password: 'zoho-only-secret-91' };
    assert.equal((await r.session('/request', { site: 'zoho', session: 's' })).status, 409, 'no login saved yet');
    assert.equal((await enrol(r, phone, zoho)).status, 200, 'the second site uses the key the phone already has');
    const appleId = (await r.session('/request', { site: 'apple', session: 's' })).data.id;
    const zohoId = (await r.session('/request', { site: 'zoho', session: 's' })).data.id;
    const key = await env.makeFillerKeyPair(); const pub = await env.exportPub(key.publicKey);
    assert.equal((await r.ext('/ext/offer', { site: 'zoho', id: appleId, pub })).status, 404, 'a Zoho page offering for the Apple request');
    assert.equal((await r.ext('/ext/offer', { id: appleId, pub })).status, 404, 'no site named');
    assert.equal((await status(r, appleId)).status, 'opening');
    const apple = await fillerOffer(r, 'apple'); const zf = await fillerOffer(r, 'zoho');
    assert.deepEqual([apple.id, zf.id], [appleId, zohoId]);
    const view = (await r.phoneGet('/api/r/' + zohoId)).data;
    assert.deepEqual(view.site, { id: 'zoho', name: 'Zoho', shows: 'Zoho Mail and other Zoho apps (US accounts, zoho.com)', address: 'https://accounts.zoho.com' });
    await approve(r, phone, zohoId);
    assert.equal((await r.ext('/ext/take', { site: 'apple', id: zohoId })).status, 404, 'an Apple page taking the Zoho fill');
    const taken = await r.ext('/ext/take', { site: 'zoho', id: zohoId });
    assert.equal(taken.status, 200);
    assert.deepEqual(await env.openSealed(zf.keyPair.privateKey, zohoId, 'zoho', taken.data.sealed), { username: zoho.username, password: zoho.password });
    await assert.rejects(env.openSealed(zf.keyPair.privateKey, zohoId, 'apple', taken.data.sealed), 'sealed for Zoho, no use at Apple');
    await r.ext('/ext/result', { site: 'zoho', id: zohoId, result: 'submitted' });
    assert.equal((await r.ext('/ext/result', { site: 'apple', id: zohoId, result: 'refused' })).status, 404);
    await r.ext('/ext/result', { site: 'zoho', id: zohoId, result: 'refused' });
    const sites = Object.fromEntries((await r.session('/sites')).data.sites.map((s) => [s.id, s.locked]));
    assert.deepEqual(sites, { apple: false, zoho: true }, 'a refusal stops only its own site');
    for (const f of allFiles(r.stateDir)) assert.ok(!fileText(f).includes(zoho.password), f);
    for (const reply of r.seen) assert.ok(!reply.includes(zoho.password));
  } finally { done(); }
});

test('a stop reported too late still says "not a try", but never for a submitted fill or a stopped site', async () => {
  const take = async (x) => {
    const id = (await x.r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(x.r); await approve(x.r, x.phone, id); await x.r.ext('/ext/take', { site: 'apple', id });
    return id;
  };
  const again = async (x) => (await x.r.session('/request', { site: 'apple', session: 's' })).status;
  const say = (x, id, result) => x.r.ext('/ext/result', { site: 'apple', id, result });
  const a = await ready();
  try {
    const id = await take(a); a.r.advance(151_000);
    assert.equal((await status(a.r, id)).status, 'failed');
    assert.equal((await say(a, id, 'submitted')).status, 409);
    assert.equal((await say(a, id, 'no-form:made-up')).status, 409);
    assert.equal((await say(a, id, 'no-form:too-slow')).status, 200);
    assert.equal(await again(a), 201, 'nothing was sent, so asking again is fine');
  } finally { a.done(); }
  const b = await ready();
  try {
    const id = await take(b); await say(b, id, 'submitted'); b.r.advance(100_000);
    assert.equal((await status(b.r, id)).status, 'done');
    assert.equal((await say(b, id, 'no-form:too-slow')).status, 409);
    assert.equal(await again(b), 200, 'signed in a moment ago');
  } finally { b.done(); }
  const d = await ready();
  try {
    const first = await take(d); d.r.advance(11 * 60_000);
    const second = await take(d); d.r.advance(151_000);
    assert.equal((await say(d, first, 'no-form:too-slow')).status, 409, 'an old fill says nothing about a newer one');
    assert.equal((await status(d.r, second)).status, 'failed');
    assert.equal(await again(d), 409);
  } finally { d.done(); }
  const c = await ready();
  try {
    const id = await take(c); await say(c, id, 'refused');
    assert.equal(await again(c), 423);
    await say(c, id, 'no-form:too-slow');
    assert.equal(await again(c), 423, 'a stopped site stays stopped');
  } finally { c.done(); }
});

test('a picture check after the fill gets its own words', async () => {
  const x = await ready();
  try {
    const id = (await x.r.session('/request', { site: 'apple', session: 's' })).data.id;
    await fillerOffer(x.r); await approve(x.r, x.phone, id); await x.r.ext('/ext/take', { site: 'apple', id });
    await x.r.ext('/ext/result', { site: 'apple', id, result: 'submitted' });
    await x.r.ext('/ext/result', { site: 'apple', id, result: 'needs-check' });
    const s = await status(x.r, id);
    assert.equal(s.status, 'failed'); assert.match(s.reason, /picture check or another screen/);
  } finally { x.done(); }
});
