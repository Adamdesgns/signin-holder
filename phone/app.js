// The phone page. This is the only place the saved login is ever unlocked: in this page's
// memory, after Face ID, for one request. It is sent on only as a sealed fill that the Edge
// filler's one-time key can open. Nothing is kept in this page's storage.
import { b64, unb64, lockBlob, openBlob, sealForFiller } from '/envelope.mjs';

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
  $('yes').disabled = false; $('no').disabled = false;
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

async function passkeyCheck({ rpId, challenge, credentialId, salt }) {
  const got = await navigator.credentials.get({ publicKey: {
    challenge: unb64(challenge), rpId, userVerification: 'required',
    allowCredentials: [{ type: 'public-key', id: unb64(credentialId) }],
    extensions: { prf: { eval: { first: unb64(salt) } } },
  } });
  const prf = got.getClientExtensionResults().prf?.results?.first;
  if (!prf) throw new Error('This phone did not hand over the key. It needs iOS 18 or newer.');
  return {
    prf: new Uint8Array(prf),
    assertion: {
      credentialId: b64(got.rawId), clientDataJSON: b64(got.response.clientDataJSON),
      authenticatorData: b64(got.response.authenticatorData), signature: b64(got.response.signature),
    },
  };
}

// ---- a sign-in request -------------------------------------------------------------------
async function requestView(id) {
  let view;
  try { view = await api('/api/r/' + id); }
  catch (err) { return show({ title: 'Request not found', sub: 'It may be old. Nothing was approved.', note: err.message, kind: 'stop' }); }
  const name = view.site.name;
  const ended = {
    refused: ['Denied', 'Nothing was filled.', 'stop'],
    expired: ['Too late', 'This request ran out of time. Nothing was filled.', 'stop'],
    failed: ['Did not finish', view.reason || '', 'stop'],
    done: ['Signed in', 'Edge is signed in to ' + name + '.', 'done'],
    approved: ['Approved', 'Edge is filling it in now.', 'done'],
    filling: ['Approved', 'Edge is filling it in now.', 'done'],
    opening: ['Not ready yet', 'Edge has not opened the sign-in page.', ''],
    unlocking: ['Already being answered', 'Another screen is answering this one.', ''],
  }[view.status];
  if (ended) { buttons(null, null); facts(null); return show({ eyebrow: 'Sign-in request', title: ended[0], sub: ended[1], kind: ended[2] }); }

  show({ eyebrow: 'Sign-in request', title: name, sub: view.site.shows,
    note: 'Approving fills your saved login once, on Apple\'s real sign-in page, in Edge on your PC.' });
  facts([
    ['Fills only at', host(view.site.address)],
    ['Asked by', view.session, 'the name the asking session gave'],
    ['Asked', clock(view.askedAt), 'answer by ' + clock(view.expiresAt)],
  ]);
  buttons('Approve with Face ID', true);

  $('no').onclick = async () => {
    buttons(null, null);
    try { await api('/api/r/' + id + '/deny', {}); show({ eyebrow: 'Sign-in request', title: 'Denied', sub: 'Nothing was filled.', kind: 'stop' }); }
    catch (err) { show({ title: 'Could not deny', note: err.message, kind: 'stop' }); }
  };
  $('yes').onclick = async () => {
    $('yes').disabled = true; $('no').disabled = true;
    let login = null;
    try {
      show({ eyebrow: 'Sign-in request', title: name, sub: view.site.shows, step: 'Waiting for Face ID' });
      const check = await passkeyCheck(view);
      show({ eyebrow: 'Sign-in request', title: name, sub: view.site.shows, step: 'Checking with the PC that this is your key' });
      const { blob, fillerPub, token } = await api('/api/r/' + id + '/assert', { assertion: check.assertion });
      show({ eyebrow: 'Sign-in request', title: name, sub: view.site.shows, step: 'Unlocking the saved login on this phone' });
      try { login = await openBlob(check.prf, view.site.id, blob); } finally { check.prf.fill(0); }
      const sealed = await sealForFiller(fillerPub, id, view.site.id, login);
      login = null;
      show({ eyebrow: 'Sign-in request', title: name, sub: view.site.shows, step: 'Sending it sealed to Edge' });
      await api('/api/r/' + id + '/sealed', { token, sealed });
      buttons(null, null); facts(null);
      show({ eyebrow: 'Sign-in request', title: 'Approved', sub: 'Edge is filling it in now.', kind: 'done' });
    } catch (err) {
      login = null;
      buttons(null, null);
      const cancelled = err && err.name === 'NotAllowedError';
      show({ eyebrow: 'Sign-in request', title: cancelled ? 'Face ID was cancelled' : 'Not approved',
        sub: 'Nothing was filled.', note: cancelled ? 'Open the link again to retry.' : String(err.message || err), kind: 'stop' });
    }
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
      note: 'Typed here, it is locked on this phone before anything leaves it. The PC only ever gets the locked copy.' });
    facts([['Fills only at', host(info.site.address)]].concat(info.replaces ? [['Replaces', 'the login saved before']] : []));
    $('login').hidden = false;
    buttons('Lock it with Face ID', false);
    $('yes').onclick = async () => {
      const username = $('username').value.trim(); const password = $('password').value;
      if (!username || !password) return show({ eyebrow: 'Save a login', title: name, sub: info.site.shows, note: 'Fill in both boxes first.' });
      $('yes').disabled = true;
      try {
        show({ eyebrow: 'Save a login', title: name, sub: info.site.shows, step: 'Waiting for Face ID' });
        const check = await passkeyCheck({ rpId: info.rpId, challenge: info.challengeSave, credentialId: info.credentialId, salt: info.salt });
        show({ eyebrow: 'Save a login', title: name, sub: info.site.shows, step: 'Locking it on this phone' });
        let blob;
        try { blob = await lockBlob(check.prf, info.site.id, { username, password }); } finally { check.prf.fill(0); }
        $('password').value = ''; $('username').value = '';
        show({ eyebrow: 'Save a login', title: name, sub: info.site.shows, step: 'Sending the locked copy to the PC' });
        await api('/api/e/' + token + '/save', { assertion: check.assertion, blob });
        $('login').hidden = true; buttons(null, null); facts(null);
        show({ eyebrow: 'Save a login', title: 'Saved', sub: 'Locked with a key only your devices can make. The PC cannot open it.', kind: 'done' });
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

const parts = location.pathname.split('/').filter(Boolean);
if (parts[0] === 'r' && parts[1]) requestView(parts[1]);
else if (parts[0] === 'e' && parts[1]) enrolView(parts[1]);
else show({ title: 'Nothing waiting', sub: 'A link arrives here when a session asks for a sign-in.' });
