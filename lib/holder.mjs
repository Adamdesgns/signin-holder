// The holder's rules, with no network code in it (lib/server.mjs puts the two doors on top).
//
// What it keeps: the phone-locked blob (wrapped again by Windows DPAPI), the passkey's public
// key, the log. What it never has: the key to the blob, or any plain password. The sealed
// message for one fill passes through its memory once and is deleted when Edge takes it.

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { getSite, SITES } from './sites.mjs';
import { checkRegistration, checkAssertion } from './webauthn.mjs';

const id = (n = 16) => randomBytes(n).toString('base64url');
const B64U = /^[A-Za-z0-9_-]+$/;

export const DEFAULT_LIMITS = {
  offerMs: 45_000,        // Edge must be sitting on the sign-in page this soon after the ask
  answerMs: 10 * 60_000,  // the owner has this long to answer on the phone
  unlockMs: 60_000,       // phone: between the passkey check and sending the sealed fill
  takeMs: 2 * 60_000,     // Edge must take the sealed fill this soon after approval
  resultMs: 60_000,       // Edge must say "submitted" this soon after taking it
  settleMs: 90_000,       // after "submitted": no refusal reported in this time = done
  reaskMs: 10 * 60_000,   // asking again this soon after a fill means the fill did not work
  enrollMs: 15 * 60_000,
  perHour: 3,
};

export class HolderError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (status, message) => new HolderError(status, message);

function cleanLabel(text) {
  return String(text ?? '').replace(/[^\x20-\x7E]/g, '?').slice(0, 80) || '(no name given)';
}

export class Holder {
  constructor({ stateDir, publicOrigin, rpId, wrap, now = () => Date.now(), push = async () => {}, limits = {}, firstKeyCode = null }) {
    // The very first key can only be made with a code that the holder shows on the PC screen
    // when the owner starts it with --first-key. No code set = no first key. Five wrong tries close it.
    this.firstKeyCode = firstKeyCode; this.firstKeyTries = 5;
    this.stateDir = stateDir;
    this.publicOrigin = publicOrigin;
    this.rpId = rpId;
    this.wrap = wrap;
    this.now = now;
    this.push = push;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.requests = new Map();   // id -> request (memory only)
    this.history = [];           // { site, t } for the hourly limit
    this.enroll = null;          // the one open enrol window
    mkdirSync(join(stateDir, 'sites'), { recursive: true });
  }

  // ---- files ---------------------------------------------------------------------------
  _read(name) {
    const p = join(this.stateDir, name);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  }
  _write(name, value) {
    const p = join(this.stateDir, name);
    writeFileSync(p + '.tmp', JSON.stringify(value, null, 2));
    renameSync(p + '.tmp', p);
  }
  log(event, fields = {}) {
    const line = { t: new Date(this.now()).toISOString(), event, ...fields };
    appendFileSync(join(this.stateDir, 'log.jsonl'), JSON.stringify(line) + '\n');
  }
  owner() { return this._read('owner.json'); }
  siteRecord(siteId) { return this._read(join('sites', siteId + '.json')); }

  listSites() {
    return Object.values(SITES).map((s) => {
      const rec = this.siteRecord(s.id);
      return { id: s.id, name: s.name, shows: s.shows, enrolled: !!rec, locked: !!rec?.locked };
    });
  }

  // ---- asking for a sign-in (local door) ------------------------------------------------
  createRequest({ site: siteId, session, asker }) {
    this.tick();
    const site = getSite(siteId);
    if (!site) throw bad(404, 'unknown site');
    const rec = this.siteRecord(site.id);
    if (!rec || !this.owner()) throw bad(409, 'not set up: no login has been saved for this site yet');
    if (rec.locked) throw bad(423, 'stopped: the saved login for ' + site.name + ' did not work last time. The owner must save it again on the phone.');
    if (rec.lastSubmit && this.now() - rec.lastSubmit < this.limits.reaskMs) {
      // A fill went in minutes ago and a session is asking again: it cannot have worked.
      // Never send a second try. Sites lock accounts after a few.
      rec.locked = true; this._write(join('sites', site.id + '.json'), rec);
      this.log('site.locked', { site: site.id, why: 'asked again right after a fill', session: cleanLabel(session), asker });
      throw bad(423, 'stopped: asked again right after a fill, so the last one cannot have worked. The owner must save the login again on the phone.');
    }
    for (const r of this.requests.values()) {
      if (r.site === site.id && !r.final) throw bad(409, 'a sign-in for this site is already waiting');
    }
    const hourAgo = this.now() - 3_600_000;
    this.history = this.history.filter((h) => h.t > hourAgo);
    if (this.history.filter((h) => h.site === site.id).length >= this.limits.perHour) {
      this.log('request.limited', { site: site.id, session: cleanLabel(session), asker });
      throw bad(429, 'too many sign-in requests for this site in the last hour');
    }
    const req = {
      id: id(), site: site.id, session: cleanLabel(session), asker: asker || null,
      status: 'opening', reason: null, final: false,
      created: this.now(), deadline: this.now() + this.limits.offerMs,
      challenge: null, fillerPub: null, fillerPid: null, sealed: null, unlockToken: null,
    };
    this.requests.set(req.id, req);
    this.history.push({ site: site.id, t: this.now() });
    this.log('request.asked', { request: req.id, site: site.id, session: req.session, asker: req.asker });
    return { id: req.id, status: req.status };
  }

  _finish(req, status, reason, event) {
    req.status = status; req.reason = reason || null; req.final = true;
    req.sealed = null; req.unlockToken = null; req.challenge = null;
    this.log(event || 'request.' + status, { request: req.id, site: req.site, session: req.session, reason: req.reason });
  }

  tick() {
    const now = this.now();
    for (const req of this.requests.values()) {
      if (req.final || now <= req.deadline) continue;
      if (req.status === 'opening') this._finish(req, 'failed', 'Edge was not on the sign-in page. Open it and ask again.');
      else if (req.status === 'waiting' || req.status === 'unlocking') this._finish(req, 'expired', 'no answer on the phone in time');
      else if (req.status === 'approved') this._finish(req, 'failed', 'approved, but Edge never picked it up');
      else if (req.status === 'filling') this._finish(req, 'failed', 'Edge took the fill but never said what happened');
      else if (req.status === 'submitted') this._finish(req, 'done', 'filled and submitted; ' + getSite(req.site).name + ' did not refuse it');
    }
    for (const [key, req] of this.requests) if (req.final && now - req.created > 3_600_000) this.requests.delete(key);
    if (this.enroll && now > this.enroll.deadline) { this.log('enroll.expired', { site: this.enroll.site }); this.enroll = null; }
  }

  _get(reqId) {
    this.tick();
    const req = typeof reqId === 'string' ? this.requests.get(reqId) : null;
    if (!req) throw bad(404, 'no such request');
    return req;
  }

  requestStatus(reqId) {
    const req = this._get(reqId);
    return { id: req.id, site: req.site, status: req.status, reason: req.reason, final: req.final };
  }

  // ---- the Edge filler (local door) -----------------------------------------------------
  // The filler only ever learns: a request id, its state, and (once) the sealed fill.
  extPending(siteId) {
    this.tick();
    for (const req of this.requests.values()) {
      if (req.site === siteId && !req.final && ['opening', 'waiting', 'unlocking', 'approved'].includes(req.status)) {
        return { id: req.id, state: req.status };
      }
    }
    return null;
  }

  async extOffer(reqId, pub, pid) {
    const req = this._get(reqId);
    if (req.status !== 'opening') throw bad(409, 'not waiting for an offer');
    if (!Number.isInteger(pid)) throw bad(403, 'cannot tell which program is offering');
    if (typeof pub !== 'string' || !B64U.test(pub) || Buffer.from(pub, 'base64url').length !== 65) throw bad(400, 'bad key');
    req.fillerPub = pub;
    req.fillerPid = pid;
    req.challenge = id(32);
    req.status = 'waiting';
    req.deadline = this.now() + this.limits.answerMs;
    this.log('request.ready', { request: req.id, site: req.site, fillerPid: pid });
    const site = getSite(req.site);
    try {
      await this.push({ title: 'Sign-in request: ' + site.name, url: this.publicOrigin + '/r/' + req.id });
    } catch (err) {
      this.log('push.failed', { request: req.id, detail: String(err.message || err).slice(0, 120) });
    }
    return { ok: true };
  }

  extTake(reqId, pid) {
    const req = this._get(reqId);
    if (req.status !== 'approved' || !req.sealed) throw bad(409, 'nothing to take');
    if (!Number.isInteger(pid)) throw bad(403, 'cannot tell which program is taking');
    // From this moment the login is out of the holder's hands, so it counts as a try at the
    // site whether or not any report ever comes back.
    const rec = this.siteRecord(req.site);
    rec.lastSubmit = this.now(); this._write(join('sites', req.site + '.json'), rec);
    req.takenAt = this.now();
    const sealed = req.sealed;
    req.sealed = null;                       // handed out once, then gone
    req.status = 'filling';
    req.deadline = this.now() + this.limits.resultMs;
    this.log('request.taken', { request: req.id, site: req.site });
    return { sealed };
  }

  extResult(reqId, result, pid) {
    const req = this._get(reqId);
    if (!Number.isInteger(pid)) throw bad(403, 'cannot tell which program is reporting');
    if (!req.takenAt) throw bad(409, 'not filling');
    const site = getSite(req.site);
    const rec = this.siteRecord(req.site);
    const save = () => this._write(join('sites', req.site + '.json'), rec);
    if (result === 'refused') {
      // One wrong try is the limit: Apple locks accounts after a few. Stop until the owner re-saves.
      // Believed whenever it arrives, even late, even after the request was already called done.
      if (this.now() - req.takenAt > this.limits.reaskMs) throw bad(409, 'too late');
      if (!rec.locked) { rec.locked = true; save(); this.log('site.locked', { site: req.site, why: 'the site refused the saved login', request: req.id }); }
      if (!req.final) this._finish(req, 'failed', site.name + ' refused the saved login. Stopped until the owner saves it again on the phone.');
      return { ok: true };
    }
    if (req.status === 'filling') {
      if (result === 'submitted') {
        // Filled and Sign In pressed. Success is never guessed from the page going away: it is
        // "no refusal reported within settleMs".
        req.status = 'submitted';
        req.deadline = this.now() + this.limits.settleMs;
        this.log('request.submitted', { request: req.id, site: req.site });
      } else if (result === 'no-form' || result === 'cannot-open') {
        rec.lastSubmit = null; save();     // nothing was sent to the site, so this was not a try
        this._finish(req, 'failed', result === 'no-form' ? 'the sign-in form was not where the filler expected it' : 'Edge could not open the sealed fill');
      } else throw bad(400, 'unknown result');
      return { ok: true };
    }
    if (req.status === 'submitted') {
      if (result === 'needs-code') {
        rec.lastSubmit = null; save();     // the password was accepted; this is not a failed try
        this._finish(req, 'failed', site.name + ' is asking for a code. Only the owner can enter it.');
      } else if (result === 'unclear') this._finish(req, 'failed', 'filled and submitted, but the sign-in box is still there with no message. Look at the page.');
      else throw bad(400, 'unknown result');
      return { ok: true };
    }
    throw bad(409, 'not filling');
  }

  // ---- the phone (phone door) -----------------------------------------------------------
  phoneView(reqId) {
    const req = this._get(reqId);
    const site = getSite(req.site);
    const view = {
      id: req.id, status: req.status, reason: req.reason,
      site: { id: site.id, name: site.name, shows: site.shows, address: site.fillOrigin },
      session: req.session, askedAt: req.created, expiresAt: req.deadline,
    };
    if (req.status === 'waiting') {
      const rec = this.siteRecord(req.site);
      Object.assign(view, { rpId: this.rpId, challenge: req.challenge, credentialId: this.owner().credentialId, salt: rec.salt });
    }
    return view;
  }

  // Step 1 on the phone: prove the passkey check happened for THIS request. Only then does the
  // phone get the locked blob and the one-time filler key.
  phoneAssert(reqId, assertion) {
    const req = this._get(reqId);
    if (req.status !== 'waiting') throw bad(409, 'this request is not waiting for an answer');
    const owner = this.owner();
    const challenge = req.challenge;
    req.challenge = null;                    // one try per challenge
    try {
      checkAssertion(assertion || {}, {
        credentialId: owner.credentialId, publicKeySpki: owner.publicKeySpki,
        challenge, origin: this.publicOrigin, rpId: this.rpId,
      });
    } catch (err) {
      this._finish(req, 'refused', 'the passkey check did not pass', 'request.badproof');
      throw bad(403, 'passkey check failed: ' + err.message);
    }
    let blob;
    try {
      blob = JSON.parse(this.wrap.unwrap(Buffer.from(this.siteRecord(req.site).blob, 'base64')).toString('utf8'));
    } catch {
      this._finish(req, 'failed', 'could not read the saved login on this PC');
      throw bad(500, 'could not read the saved login on this PC');
    }
    req.status = 'unlocking';
    req.unlockToken = id();
    req.deadline = this.now() + this.limits.unlockMs;
    this.log('request.proved', { request: req.id, site: req.site });
    return { blob, fillerPub: req.fillerPub, token: req.unlockToken };
  }

  // Step 2 on the phone: hand over the fill, sealed to the filler's one-time key.
  phoneSealed(reqId, { token, sealed } = {}) {
    const req = this._get(reqId);
    if (req.status !== 'unlocking' || !token || token !== req.unlockToken) throw bad(409, 'not expecting a sealed fill');
    if (!sealed || sealed.v !== 1 || ![sealed.eph, sealed.iv, sealed.ct].every((x) => typeof x === 'string' && B64U.test(x) && x.length < 4096)) {
      throw bad(400, 'bad sealed fill');
    }
    req.unlockToken = null;
    req.sealed = { v: 1, eph: sealed.eph, iv: sealed.iv, ct: sealed.ct };
    req.status = 'approved';
    req.deadline = this.now() + this.limits.takeMs;
    this.log('request.approved', { request: req.id, site: req.site, session: req.session });
    return { ok: true };
  }

  phoneDeny(reqId) {
    const req = this._get(reqId);
    if (req.final) throw bad(409, 'already finished');
    if (!['waiting', 'unlocking'].includes(req.status)) throw bad(409, 'too late to deny');
    this._finish(req, 'refused', 'the owner said no', 'request.denied');
    return { ok: true };
  }

  // ---- enrolment: the owner saves a login, on the phone ---------------------------------------
  openEnroll(siteId, asker) {
    this.tick();
    const site = getSite(siteId);
    if (!site) throw bad(404, 'unknown site');
    // A window the owner's phone has already opened cannot be closed under them. One nobody has
    // opened yet can be replaced, so a stale one never blocks them.
    if (this.enroll && this.enroll.seen) throw bad(409, 'a save window is open on the phone; it closes by itself');
    if (!this.owner() && !this.firstKeyCode) throw bad(409, 'no key yet: the owner makes the first one, with the holder started for it (see README.md)');
    this.enroll = {
      token: id(), site: site.id, deadline: this.now() + this.limits.enrollMs,
      challengeCreate: id(32), challengeSave: id(32), salt: id(32), userId: id(16), newOwner: null, seen: false,
    };
    this.log('enroll.opened', { site: site.id, asker: asker || null });
    this.push({ title: 'Sign-in Holder: save a login for ' + site.name, url: this.publicOrigin + '/e/' + this.enroll.token }).catch(() => {});
    return { url: this.publicOrigin + '/e/' + this.enroll.token, minutes: Math.round(this.limits.enrollMs / 60000) };
  }

  _enroll(token) {
    this.tick();
    if (!this.enroll || typeof token !== 'string' || token !== this.enroll.token) throw bad(404, 'no enrol window is open');
    return this.enroll;
  }

  enrollInfo(token, fromPhone = false) {
    const e = this._enroll(token);
    if (fromPhone) e.seen = true;
    const site = getSite(e.site);
    const owner = this.owner() || e.newOwner;
    return {
      site: { id: site.id, name: site.name, shows: site.shows, address: site.fillOrigin },
      rpId: this.rpId, salt: e.salt, userId: e.userId,
      credentialId: owner ? owner.credentialId : null,
      challengeCreate: owner ? null : e.challengeCreate, challengeSave: e.challengeSave,
      replaces: !!this.siteRecord(e.site), needsCode: !owner,
    };
  }

  enrollPasskey(token, body) {
    const e = this._enroll(token);
    if (this.owner()) throw bad(409, 'a passkey is already enrolled');
    if (!this.firstKeyCode) throw bad(409, 'the first key can only be made while the owner started the holder for it');
    if (typeof body.code !== 'string' || body.code !== this.firstKeyCode) {
      if (--this.firstKeyTries <= 0) { this.firstKeyCode = null; this.log('firstkey.closed', { why: 'too many wrong codes' }); }
      this.log('firstkey.wrong', { left: Math.max(this.firstKeyTries, 0) });
      throw bad(403, 'that is not the code on the PC screen');
    }
    if (!e.challengeCreate) throw bad(409, 'passkey step already used');
    const challenge = e.challengeCreate; e.challengeCreate = null;
    if (typeof body?.credentialId !== 'string' || !B64U.test(body.credentialId)) throw bad(400, 'bad credential id');
    let checked;
    try {
      checked = checkRegistration(body, { challenge, origin: this.publicOrigin, rpId: this.rpId });
    } catch (err) { throw bad(403, 'passkey not accepted: ' + err.message); }
    // Kept in memory only. It becomes the owner key when the first save proves it can sign AND
    // hand over the PRF secret; a key that cannot do both never becomes the owner.
    e.newOwner = { credentialId: body.credentialId, publicKeySpki: checked.publicKeySpki, created: new Date(this.now()).toISOString() };
    this.log('enroll.passkey', { site: e.site });
    return { ok: true };
  }

  enrollSave(token, { assertion, blob } = {}) {
    const e = this._enroll(token);
    const owner = this.owner() || e.newOwner;
    if (!owner) throw bad(409, 'make the passkey first');
    if (!e.challengeSave) throw bad(409, 'save step already used');
    const challenge = e.challengeSave; e.challengeSave = null;
    try {
      checkAssertion(assertion || {}, {
        credentialId: owner.credentialId, publicKeySpki: owner.publicKeySpki,
        challenge, origin: this.publicOrigin, rpId: this.rpId,
      });
    } catch (err) { this.enroll = null; throw bad(403, 'passkey check failed: ' + err.message); }
    if (!blob || blob.v !== 1 || ![blob.iv, blob.ct].every((x) => typeof x === 'string' && B64U.test(x) && x.length < 8192)) {
      this.enroll = null; throw bad(400, 'bad blob');
    }
    const wrapped = this.wrap.wrap(Buffer.from(JSON.stringify({ v: 1, iv: blob.iv, ct: blob.ct }), 'utf8')).toString('base64');
    if (e.newOwner) {
      this._write('owner.json', e.newOwner);
      this.firstKeyCode = null;              // one key, made once
      this.log('owner.created', { site: e.site });
      this.push({ title: 'Sign-in Holder: a key was made on a phone', url: this.publicOrigin + '/' }).catch(() => {});
    }
    this._write(join('sites', e.site + '.json'), { salt: e.salt, blob: wrapped, saved: new Date(this.now()).toISOString(), locked: false });
    this.log('enroll.saved', { site: e.site });
    this.enroll = null;
    return { ok: true };
  }
}
