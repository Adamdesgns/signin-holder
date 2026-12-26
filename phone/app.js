// The phone page. The saved logins are unlocked here, in this page's memory, after Face ID, and
// go to the PC sealed, each to a process that holds that one login in memory until midnight or Stop. Nothing is kept in this page's storage.
import { b64, unb64, lockBlob, openBlob, sealForFiller, randomBytes } from '/envelope.mjs';

const $ = (id) => document.getElementById(id);
const tag = document.querySelector('.tag');

function show({ eyebrow, title, sub = '', note = '', step = null, kind = '' }) {
  if (eyebrow !== undefined) $('eyebrow').textContent = eyebrow;
  $('title').textContent = title;
  $('sub').textContent = sub;
  $('note').textContent = note;
  $('step').hidden = !step; $('step').textContent = step || '';
  tag.classList.toggle('done', kind === 'done');
  tag.classList.toggle('stop', kind === 'stop');
}
function buttons(yes, no) {
  $('yes').hidden = !yes; $('no').hidden = !no;
  if (yes) $('yes').textContent = yes;
  $('stop').hidden = true; $('picks').hidden = true;
  for (const name of ['yes', 'no', 'stop']) $(name).disabled = false;
}
function facts(rows) {
  const dl = $('facts'); dl.textContent = ''; dl.hidden = !rows;
  for (const [k, v, small] of rows || []) {
    const div = document.createElement('div');
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    if (small) { const s = document.createElement('small'); s.textContent = small; dd.append(s); }
    div.append(dt, dd); dl.append(div);
  }
}
async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'The PC answered ' + res.status);
  return data;
}
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const host = (address) => new URL(address).host;

// One Face ID can hand over the keys for two logins (the passkey takes two salts at a time).
async function passkeyCheck({ rpId, challenge, credentialId, salts }) {
  const got = await navigator.credentials.get({ publicKey: {
    challenge: unb64(challenge), rpId, userVerification: 'required',
    allowCredentials: [{ type: 'public-key', id: unb64(credentialId) }],
    extensions: { prf: { eval: { first: unb64(salts[0]), ...(salts[1] ? { second: unb64(salts[1]) } : {}) } } },
  } });
  const keys = got.getClientExtensionResults().prf?.results;
  if (!keys?.first) throw new Error('This phone did not hand over the key. It needs iOS 18 or newer.');
  return {
    keys: [new Uint8Array(keys.first), keys.second && salts[1] ? new Uint8Array(keys.second) : null],
    assertion: {
      credentialId: b64(got.rawId), clientDataJSON: b64(got.response.clientDataJSON),
      authenticatorData: b64(got.response.authenticatorData), signature: b64(got.response.signature),
    },
  };
}

// ---- today's approval --------------------------------------------------------------------
// The question is fetched before the tap, because Safari wants Face ID to start right at the tap.
let busy = false;          // a Face ID is under way: do not redraw the page under it
let question = null;       // { id, challenge, rpId, credentialId, sites, at }
async function askQuestion() { question = { ...await api('/api/day/begin', {}), at: Date.now() }; }

async function approveToday(picked, step) {
  if (!question || Date.now() - question.at > 9 * 60_000) await askQuestion();
  const q = question; question = null;
  const saltOf = (site) => (q.sites.find((s) => s.id === site) || {}).salt;
  if (!picked.every(saltOf)) throw new Error('One of those logins needs saving again first.');
  const keys = {};
  try {
    step('Waiting for Face ID');
    const check = await passkeyCheck({ ...q, salts: picked.slice(0, 2).map(saltOf) });
    picked.slice(0, 2).forEach((site, i) => { keys[site] = check.keys[i]; });
    step('Checking with the PC that this is your key');
    const { blobs, pubs, token } = await api('/api/day/assert', { id: q.id, assertion: check.assertion, sites: picked });
    // More than two logins, or a phone that hands over one key at a time: ask again for the rest.
    for (const site of picked) {
      if (keys[site]) continue;
      step('One more Face ID');
      keys[site] = (await passkeyCheck({ ...q, challenge: b64(randomBytes(32)), salts: [saltOf(site)] })).keys[0];
    }
    step('Unlocking on this phone');
    const sealed = {};
    for (const site of picked) sealed[site] = await sealForFiller(pubs[site], q.id, site, await openBlob(keys[site], site, blobs[site]));
    step('Sending it sealed to the PC');
    return await api('/api/day/sealed', { id: q.id, token, sealed });
  } finally { for (const key of Object.values(keys)) key?.fill(0); }
}

const names = (sites) => sites.map((s) => s.name).join(' and ');
const times = (n) => (n === 1 ? 'once' : n + ' times');

// The list of sites. mode: which ones get a hole to tap; the others just say how they stand.
function showSites(sites, { label, picked, canPick, onChange }) {
  const rows = $('rows'); rows.textContent = '';
  $('picks').hidden = !sites.length; $('pickslabel').textContent = label;
  for (const site of sites) {
    const pickable = canPick(site);
    const row = document.createElement(pickable ? 'label' : 'div'); row.className = 'row';
    const text = document.createElement('span');
    const name = document.createElement('b'); name.textContent = site.name;
    const small = document.createElement('small');
    small.textContent = site.locked ? 'The password was refused. Save it again from the PC.'
      : site.on ? (site.used ? 'Used ' + times(site.used) + ', last at ' + clock(site.lastUsed) : 'Not used yet')
      : site.waiting ? 'A chat is waiting for this one' : site.shows;
    text.append(name, small); row.append(text);
    if (pickable) {
      const box = document.createElement('input'); box.type = 'checkbox'; box.checked = picked.has(site.id);
      box.onchange = () => { if (box.checked) picked.add(site.id); else picked.delete(site.id); onChange(); };
      row.append(box);
    } else {
      const state = document.createElement('span'); state.className = 'state' + (site.on ? '' : ' off');
      state.textContent = site.on ? 'On' : 'Stopped'; row.append(state);
    }
    rows.append(row);
  }
}

function stopButton() {
  $('stop').hidden = false;
  $('stop').onclick = async () => {
    $('stop').disabled = true; $('yes').disabled = true;
    try { await api('/api/day/stop', {}); await dayView('Stopped. The PC can no longer open your logins.'); }
    catch (err) { $('stop').disabled = false; $('note').textContent = 'Could not reach the PC, so it is NOT stopped yet. ' + err.message; }
  };
}

function notApproved(err, eyebrow) {
  busy = false;
  buttons(null, null); facts(null);
  const cancelled = err && err.name === 'NotAllowedError';
  show({ eyebrow, title: cancelled ? 'Face ID was cancelled' : 'Not approved', sub: cancelled ? 'Nothing was approved.' : 'Tap Try again to see how things stand.',
    note: cancelled ? '' : String(err.message || err), kind: 'stop' });
  buttons('Try again', null);
  $('yes').onclick = () => location.reload();
}

async function dayView(note = '') {
  let day;
  try { day = await api('/api/day'); if (day.sites.some((s) => !s.locked)) await askQuestion(); }
  catch (err) { buttons(null, null); return show({ title: 'Cannot reach the PC', sub: 'The holder may not be running.', note: err.message, kind: 'stop' }); }
  if (!day.sites.length) { buttons(null, null); return show({ title: 'Nothing saved yet', sub: 'Save a login from the PC first.' }); }
  const on = day.sites.filter((s) => s.on);
  const canPick = (s) => !s.locked && (!s.on || s.waiting);
  const open = day.sites.filter(canPick);
  const picked = new Set(on.length ? open.filter((s) => s.waiting).map((s) => s.id) : open.map((s) => s.id));
  const eyebrow = 'Today\'s sign-ins';
  const ready = () => { $('yes').disabled = !picked.size; };

  if (on.length) show({ eyebrow, title: 'On until midnight', sub: 'Chats on your PC can sign in to ' + names(on) + ' without asking you.', note, kind: 'done' });
  else show({ eyebrow, title: 'Approve today', sub: 'Chats on your PC can sign in to the sites you pick, until midnight, without asking you each time.',
    note: note || 'Until midnight the PC keeps these logins unlocked in its memory. You get a quiet note each time one is used, and you can stop it here.' });
  facts(null);
  buttons(open.length ? (on.length ? 'Add with Face ID' : 'Approve with Face ID') : null, null);
  showSites(day.sites, { label: on.length ? 'Your sites' : 'Pick the sites', picked, canPick, onChange: ready });
  ready();
  if (on.length) stopButton();
  $('yes').onclick = async () => {
    const chosen = [...picked]; busy = true;
    $('yes').disabled = true; $('stop').disabled = true; $('picks').disabled = true;
    try {
      await approveToday(chosen, (step) => { $('step').hidden = false; $('step').textContent = step; });
      $('picks').disabled = false; busy = false;
      await dayView();
    } catch (err) { $('picks').disabled = false; notApproved(err, eyebrow); }
  };
}

// ---- a sign-in request: a chat needs a site that is not approved yet today -----------------
async function requestView(id) {
  const eyebrow = 'Sign-in request';
  let view; let day;
  try { view = await api('/api/r/' + id); day = await api('/api/day'); }
  catch (err) {
    buttons(null, null); facts(null);
    return show(err instanceof TypeError ? { eyebrow, title: 'Cannot reach the PC', sub: 'The holder may not be running.', kind: 'stop' }
      : { eyebrow, title: 'Request not found', sub: 'It may be old. Nothing was approved.', note: err.message, kind: 'stop' });
  }
  const name = view.site.name;
  const ended = {
    refused: ['Denied', 'Nothing was filled.', 'stop'],
    expired: ['Too late', 'This request ran out of time. Nothing was filled.', 'stop'],
    failed: ['Did not finish', view.reason || '', 'stop'],
    done: ['Done', 'The login was sent and ' + name + ' did not refuse it.', 'done'],
    approved: ['Approved', 'Waiting for the sign-in page on the PC to pick it up.', 'done'],
    filling: ['Approved', 'Edge is filling it in now.', 'done'],
    submitted: ['Approved', 'The login was sent. Watching for a refusal.', 'done'],
    opening: ['Not ready yet', 'Edge has not opened the sign-in page.', ''],
  }[view.status];
  if (ended) {
    buttons(null, null); facts(null); show({ eyebrow, title: ended[0], sub: ended[1], kind: ended[2] });
    if (day.sites.some((s) => s.on)) stopButton();
    return;
  }
  try { await askQuestion(); }
  catch (err) { buttons(null, null); facts(null); return show({ eyebrow, title: 'Cannot reach the PC', note: err.message, kind: 'stop' }); }

  const others = day.sites.filter((s) => s.id !== view.site.id && !s.on && !s.locked);
  const picked = new Set(others.filter((s) => s.waiting).map((s) => s.id));
  show({ eyebrow, title: name, sub: view.site.shows,
    note: 'Approving covers ' + name + ' until midnight, so chats can sign in again today without you. The PC keeps the login unlocked in its memory until then. You can stop it any time.' });
  facts([
    ['Fills only at', host(view.site.address)],
    ['Asked by', view.session, view.others ? 'and ' + view.others + ' more waiting on the same sign-in' : 'the name the asking chat gave'],
    ['Asked', clock(view.askedAt), 'answer by ' + clock(view.expiresAt)],
  ].concat(view.lastTryUnsure ? [['Last try', 'Did not end cleanly', 'if the password changed, save it again first']] : []));
  buttons('Approve for today', true);
  showSites(others, { label: 'Add to the same Face ID', picked, canPick: () => true, onChange: () => {} });

  $('no').onclick = async () => {
    buttons(null, null); facts(null);
    try { await api('/api/r/' + id + '/deny', {}); show({ eyebrow, title: 'Denied', sub: 'Nothing was filled.', kind: 'stop' }); }
    catch (err) { show({ title: 'Could not deny', note: err.message, kind: 'stop' }); }
  };
  $('yes').onclick = async () => {
    $('yes').disabled = true; $('no').disabled = true; $('picks').disabled = true; busy = true;
    try {
      const done = await approveToday([view.site.id, ...picked], (step) => show({ eyebrow, title: name, sub: view.site.shows, step }));
      const sites = day.sites.filter((s) => done.sites.includes(s.id));
      const now = await api('/api/r/' + id).catch(() => ({}));
      $('picks').disabled = false; busy = false; buttons(null, null); facts(null);
      show({ eyebrow, title: 'Approved for today', sub: names(sites) + ', until midnight. ' + (now.status === 'expired' ? 'This request had run out, so the chat has to ask again. It will not need you.' : 'The chat that asked can sign in now.'), kind: 'done' });
      stopButton();
    } catch (err) { $('picks').disabled = false; notApproved(err, eyebrow); }
  };
}

// ---- saving a login ----------------------------------------------------------------------
async function enrolView(token) {
  let info;
  try { info = await api('/api/e/' + token); }
  catch (err) { return show({ title: 'Nothing to save right now', sub: 'The save window is closed. Open a new one from the PC.', note: err.message, kind: 'stop' }); }
  const name = info.site.name;
  if (!window.PublicKeyCredential) return show({ title: 'This browser cannot make the key', sub: 'Open this link in Safari on your iPhone.', kind: 'stop' });

  const askLogin = () => {
    show({ eyebrow: 'Save a login', title: name, sub: info.site.shows,
      note: 'Typed here, it is locked on this phone before anything leaves it. The PC only stores the locked copy.' });
    facts([['Fills only at', host(info.site.address)]].concat(info.replaces ? [['Replaces', 'the login saved before']] : []));
    $('accountlabel').textContent = info.site.accountLabel;
    $('login').hidden = false;
    buttons('Lock it with Face ID', false);
    $('yes').onclick = async () => {
      const username = $('username').value.trim(); const password = $('password').value;
      if (!username || !password) return show({ eyebrow: 'Save a login', title: name, sub: info.site.shows, note: 'Fill in both boxes first.' });
      $('yes').disabled = true;
      try {
        show({ eyebrow: 'Save a login', title: name, sub: info.site.shows, step: 'Waiting for Face ID' });
        const check = await passkeyCheck({ rpId: info.rpId, challenge: info.challengeSave, credentialId: info.credentialId, salts: [info.salt] });
        show({ eyebrow: 'Save a login', title: name, sub: info.site.shows, step: 'Locking it on this phone' });
        let blob;
        try { blob = await lockBlob(check.keys[0], info.site.id, { username, password }); } finally { check.keys[0].fill(0); }
        $('password').value = ''; $('username').value = '';
        show({ eyebrow: 'Save a login', title: name, sub: info.site.shows, step: 'Sending the locked copy to the PC' });
        await api('/api/e/' + token + '/save', { assertion: check.assertion, blob });
        $('login').hidden = true; buttons(null, null); facts(null);
        show({ eyebrow: 'Save a login', title: 'Saved', sub: 'Locked with a key only your devices can make. The PC cannot open it until you approve with Face ID.', kind: 'done' });
      } catch (err) {
        $('password').value = ''; $('username').value = '';
        $('login').hidden = true; buttons(null, null);
        show({ eyebrow: 'Save a login', title: 'Not saved', sub: 'Nothing was stored.', note: String(err.message || err) + ' Open a new save window from the PC to try again.', kind: 'stop' });
      }
    };
  };

  if (info.credentialId) return askLogin();
  show({ eyebrow: 'Save a login', title: 'First, make the key', sub: 'One time. The key stays in your iPhone\'s passwords, behind Face ID.', note: info.needsCode ? 'The code is on the PC, in the window where the holder was started.' : '' });
  $('codebox').hidden = !info.needsCode;
  $('codebox').onsubmit = (ev) => ev.preventDefault();
  buttons('Make the key', false);
  $('yes').onclick = async () => {
    const code = $('code').value.trim();
    if (info.needsCode && !/^[0-9]{6}$/.test(code)) { $('code').focus(); return; }
    $('yes').disabled = true; $('codebox').hidden = true;
    try {
      const made = await navigator.credentials.create({ publicKey: {
        challenge: unb64(info.challengeCreate), rp: { id: info.rpId, name: 'Sign-in Holder' },
        user: { id: unb64(info.userId), name: 'sign-in-holder', displayName: 'Sign-in Holder key' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required', authenticatorAttachment: 'platform' },
        attestation: 'none', extensions: { prf: {} },
      } });
      const prf = made.getClientExtensionResults().prf;
      if (!prf || prf.enabled !== true) throw new Error('This phone made a key that cannot lock things (no PRF). Nothing was stored; the key can be deleted in Passwords.');
      const credentialId = b64(made.rawId);
      await api('/api/e/' + token + '/passkey', {
        code, credentialId, clientDataJSON: b64(made.response.clientDataJSON),
        authenticatorData: b64(made.response.getAuthenticatorData()), publicKeySpki: b64(made.response.getPublicKey()),
      });
      info.credentialId = credentialId;
      askLogin();
    } catch (err) {
      buttons(null, null);
      $('codebox').hidden = true;
      show({ eyebrow: 'Save a login', title: 'Key not made', sub: 'Nothing was stored.', note: String(err.message || err), kind: 'stop' });
    }
  };
}

// Coming back to a page left open: show how things stand now, not this morning.
function refresh(view) { document.addEventListener('visibilitychange', () => { if (!document.hidden && !busy) view(); }); }

const parts = location.pathname.split('/').filter(Boolean);
if (parts[0] === 'r' && parts[1]) { requestView(parts[1]); refresh(() => requestView(parts[1])); }
else if (parts[0] === 'e' && parts[1]) enrolView(parts[1]);
else { dayView(); refresh(() => dayView()); }
