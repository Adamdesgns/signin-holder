// The holder's rules, with no network code in it (lib/server.mjs puts the two doors on top).
//
// On disk: the phone-locked blob (wrapped again by Windows DPAPI), the passkey's public key, the
// log. Never the key to the blob, and never a plain password.
//
// While the owner's approval for the day is on, each approved login lives in a process of its own
// (lib/vault.mjs), which seals it to the key of the page that asked. This process passes sealed
// messages only. The approval ends at midnight, on Stop, when the holder stops, and after a
// refusal; ending it kills that process.

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { getSite, SITES } from './sites.mjs';
import { checkRegistration, checkAssertion } from './webauthn.mjs';
import { openVault } from './vault.mjs';

const id = (n = 16) => randomBytes(n).toString('base64url');
const B64U = /^[A-Za-z0-9_-]+$/;

export const DEFAULT_LIMITS = {
  offerMs: 45_000,        // Edge must be sitting on the sign-in page this soon after the ask
  answerMs: 2 * 3_600_000, // the owner has this long to answer on the phone
  beginMs: 10 * 60_000,   // phone: one Face ID question is good for this long
  unlockMs: 60_000,       // phone: between the passkey check and handing over the logins
  takeMs: 2 * 60_000,     // Edge must take the sealed fill this soon after approval
  resultMs: 150_000,      // Edge must say "submitted" this soon after taking it (a hidden tab is slow)
  pageMs: 90_000,         // a page that has not checked in for this long is gone; another may take over
  settleMs: 90_000,       // after "submitted": no refusal reported in this time = done
  reaskMs: 10 * 60_000,   // no second fill at one site this soon after the last one
  enrollMs: 15 * 60_000,
  perHour: 3,             // asks that reached Edge, per site
  autoPerHour: 2,         // fills an hour without a phone; a third one asks the owner
};
export const DEFAULT_MORNING = '05:30';
const MORNING_ENDS = 12;  // a holder started later in the day does not send the morning message

// The approval always ends at the next midnight on this PC's own clock.
function nextMidnight(now) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}
const localDay = (now) => { const d = new Date(now); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].join('-'); };
const isSealed = (x) => !!x && x.v === 1 && [x.eph, x.iv, x.ct].every((t) => typeof t === 'string' && B64U.test(t) && t.length < 4096);

export class HolderError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (status, message) => new HolderError(status, message);

function cleanLabel(text) {
  return String(text ?? '').replace(/[^\x20-\x7E]/g, '?').slice(0, 80) || '(no name given)';
}

// The filler names the check that stopped it with one of these words. Anything else it sends is
// not repeated in the log or to the session.
const NO_FORM = {
  'no-account-box': 'the account box is missing',
  'odd-password-box': 'the password box is not a password box',
  'other-account': 'the page is holding a different account',
  'no-button': 'the Continue or Sign In button is missing',
  'error-shown': 'the page was already showing an error or alert. Reload the page and ask again',
  'code-shown': 'the page was already asking for a code',
  'check-shown': 'the page was showing a picture check or another screen',
  'password-never-opened': 'the password box never opened',
  'password-gone': 'the password box went away',
  'button-off': 'the Sign In button never switched on',
  'left-page': 'the page moved off the sign-in address',
  'too-slow': 'the page took too long, probably because the tab was in the background. Open the page again and ask again',
};
function noForm(result) {
  if (result === 'no-form') return 'the sign-in form was not where the filler expected it';
  const why = typeof result === 'string' && result.startsWith('no-form:') ? result.slice(8) : '';
  return Object.hasOwn(NO_FORM, why) ? 'stopped before signing in: ' + NO_FORM[why] : null;
}

export class Holder {
  constructor({ stateDir, publicOrigin, rpId, wrap, now = () => Date.now(), push = async () => {}, limits = {}, firstKeyCode = null, morning = null }) {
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
    this.history = [];           // { site, t } asks that reached Edge, for the hourly limit
    this.fills = [];             // { site, t } fills Edge took, for the limit on fills without a phone
    this.last = new Map();       // site -> { t, how } how the last fill ended: 'done', 'code' or 'unsure'
    this.today = new Map();      // site -> the owner's approval for today (memory only, never written)
    this.starts = new Map();     // open Face ID questions from the phone page
    this.stops = 0;              // how often Stop was pressed, so an approval on its way in can tell
    this.morning = morning === null ? null : /^([01]?\d|2[0-3]):([0-5]\d)$/.test(morning) ? morning : DEFAULT_MORNING;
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
    // Several sessions can need the same site at once. They share one sign-in: the browser is the
    // same, so one fill signs them all in.
    for (const r of this.requests.values()) {
      if (r.site !== site.id || r.final) continue;
      r.others++;
      this.log('request.joined', { request: r.id, site: site.id, session: cleanLabel(session), asker });
      return { id: r.id, status: r.status, joined: true };
    }
    // Never a second fill on the heels of the last one: sites lock accounts after a few wrong tries.
    const recent = this._recent(site, rec);
    if (recent) {
      this.log('request.recent', { site: site.id, session: cleanLabel(session), how: recent.how, asker });
      if (recent.how === 'done') return { id: null, status: 'recent', reason: recent.reason };
      throw bad(409, recent.reason);
    }
    if (this._lastHour(this.history, site.id) >= this.limits.perHour) {
      this.log('request.limited', { site: site.id, session: cleanLabel(session), asker });
      throw bad(429, 'too many sign-in requests for this site in the last hour');
    }
    const req = {
      id: id(), site: site.id, session: cleanLabel(session), asker: asker || null,
      status: 'opening', reason: null, final: false,
      created: this.now(), deadline: this.now() + this.limits.offerMs,
      others: 0, fillerPub: null, fillerPid: null, sealed: null,
    };
    this.requests.set(req.id, req);
    this.log('request.asked', { request: req.id, site: site.id, session: req.session, asker: req.asker });
    return { id: req.id, status: req.status };
  }

  _lastHour(list, siteId) {
    const hourAgo = this.now() - 3_600_000;
    for (let i = list.length - 1; i >= 0; i--) if (list[i].t <= hourAgo) list.splice(i, 1);
    return list.filter((h) => h.site === siteId).length;
  }

  // Was there a fill at this site in the last few minutes? Says so in words a session can act on.
  _recent(site, rec) {
    const last = this.last.get(site.id);
    const t = Math.max(rec.lastSubmit || 0, last ? last.t : 0);
    if (!t || this.now() - t >= this.limits.reaskMs) return null;
    const how = last && last.t >= (rec.lastSubmit || 0) ? last.how : 'unsure';
    const ago = Math.max(1, Math.round((this.now() - t) / 60_000)) + ' min ago';
    return { how, reason: {
      done: site.name + ' was signed in ' + ago + '. Reload the page. If it still wants a login, look at the page and tell the owner.',
      code: site.name + ' asked for a code ' + ago + '. Only the owner can enter it. Do not ask again until they have.',
      unsure: 'a sign-in at ' + site.name + ' ' + ago + ' did not end cleanly. Look at the page. No new try for 10 minutes, and the next one needs the owner.',
    }[how] };
  }

  _finish(req, status, reason, event) {
    req.status = status; req.reason = reason || null; req.final = true;
    req.sealed = null; req.fillerPub = null;
    const how = status === 'done' ? 'done' : req.how;
    if (how && req.takenAt) this.last.set(req.site, { t: req.takenAt, how });
    // Not a refusal anyone saw, but not a clean sign-in either: stop filling by itself.
    if (how === 'unsure') this._endToday(req.site, 'the last fill did not end cleanly');
    this.log(event || 'request.' + status, { request: req.id, site: req.site, session: req.session, reason: req.reason });
  }

  tick() {
    const now = this.now();
    for (const req of this.requests.values()) {
      if (req.final || now <= req.deadline) continue;
      if (req.status === 'opening') this._finish(req, 'failed', 'Edge was not on the sign-in page. Open it and ask again.');
      else if (req.status === 'waiting') this._finish(req, 'expired', 'no answer on the phone in time');
      else if (req.status === 'approved') this._finish(req, 'failed', 'approved, but Edge never picked it up: the sign-in page was closed or asleep. Open it again and ask again. The phone is not needed while today\'s approval is on.');
      else if (req.status === 'filling') { req.how = 'unsure'; this._finish(req, 'failed', 'Edge took the fill but never said what happened'); }
      else if (req.status === 'submitted') this._finish(req, 'done', 'filled and submitted; ' + getSite(req.site).name + ' did not refuse it');
    }
    for (const [siteId, ok] of this.today) if (now >= ok.until) this._endToday(siteId, 'midnight');
    for (const [key, start] of this.starts) if (now > start.deadline) this._dropStart(key);
    this._morningMessage();
    for (const [key, req] of this.requests) if (req.final && now - req.created > this.limits.answerMs + 3_600_000) this.requests.delete(key);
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
  // pub: the key this page offered, if it did. It shows the page is still there. Only the page whose
  // key a fill is sealed to hears "approved"; if that page has gone quiet, another one may offer.
  extPending(siteId, pub = null) {
    this.tick();
    for (const req of this.requests.values()) {
      if (req.site !== siteId || req.final || !['opening', 'waiting', 'approved'].includes(req.status)) continue;
      const mine = !!pub && pub === req.fillerPub;
      if (mine) req.pageSeen = this.now();
      const state = req.status === 'approved' && !mine ? 'waiting' : req.status === 'waiting' && !mine && this._pageGone(req) ? 'opening' : req.status;
      return { id: req.id, state };
    }
    return null;
  }

  _pageGone(req) { return this.now() - req.pageSeen > this.limits.pageMs; }

  // The add-on names the site its page is on (checked against the address Edge reports).
  extCheckSite(reqId, siteId) {
    if (this._get(reqId).site !== siteId) throw bad(404, 'no such request for this site');
  }

  async extOffer(reqId, pub, pid) {
    const req = this._get(reqId);
    const takesOver = req.status === 'waiting' && this._pageGone(req);
    if (req.status !== 'opening' && !takesOver) throw bad(409, 'not waiting for an offer');
    if (!Number.isInteger(pid)) throw bad(403, 'cannot tell which program is offering');
    if (typeof pub !== 'string' || !B64U.test(pub) || Buffer.from(pub, 'base64url').length !== 65) throw bad(400, 'bad key');
    req.fillerPub = pub;
    req.fillerPid = pid;
    req.pageSeen = this.now();
    if (takesOver) {                         // same request, same wait, no second message
      this.log('request.page', { request: req.id, site: req.site, fillerPid: pid });
      return { ok: true };
    }
    req.status = 'waiting';
    req.deadline = this.now() + this.limits.answerMs;
    this.history.push({ site: req.site, t: this.now() });
    this.log('request.ready', { request: req.id, site: req.site, fillerPid: pid });
    if (this._lastHour(this.fills, req.site) < this.limits.autoPerHour && await this._approve(req, 'today')) return { ok: true };
    if (req.status !== 'waiting') return { ok: true };   // answered, stopped or timed out meanwhile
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
    req.takenAt = this.now(); req.salt = rec.salt;
    const sealed = req.sealed;
    req.sealed = null;                       // handed out once, then gone
    this.fills.push({ site: req.site, t: this.now() });
    const ok = this._today(req.site);
    if (ok) { ok.used++; ok.lastUsed = this.now(); }
    req.status = 'filling';
    req.deadline = this.now() + this.limits.resultMs;
    this.log('request.taken', { request: req.id, site: req.site });
    // A quiet note for every use of the day's approval. The owner sees it even if no session says so.
    this._tell({ title: 'Signing in: ' + getSite(req.site).name, body: 'Used today\'s approval. Open to see it or press Stop.', url: this.publicOrigin + '/', quiet: true });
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
      // One wrong try is the limit: sites lock accounts after a few. Stop until the owner re-saves.
      // Believed whenever it arrives, even late, even after the request was already called done.
      if (this.now() - req.takenAt > this.limits.reaskMs) throw bad(409, 'too late');
      if (rec.salt !== req.salt) {             // a newer login was saved meanwhile; this is about the old one
        if (!req.final) this._finish(req, 'failed', site.name + ' refused the login that was saved before.');
        return { ok: true };
      }
      this._endToday(req.site, 'the site refused the login');
      if (!rec.locked) { rec.locked = true; save(); this.log('site.locked', { site: req.site, why: 'the site showed an error after the fill', request: req.id }); }
      if (!req.final) this._finish(req, 'failed', site.name + ' showed an error after the fill, so it counts as a refusal. Look at the page. Stopped until the owner saves the login again on the phone.');
      return { ok: true };
    }
    if (req.status === 'filling') {
      if (result === 'submitted') {
        // Filled and Sign In pressed. Success is never guessed from the page going away: it is
        // "no refusal reported within settleMs".
        req.status = 'submitted'; req.submitted = true;
        req.deadline = this.now() + this.limits.settleMs;
        this.log('request.submitted', { request: req.id, site: req.site });
      } else if (noForm(result) || result === 'cannot-open') {
        rec.lastSubmit = null; save();     // nothing was sent to the site, so this was not a try
        this._finish(req, 'failed', noForm(result) || 'Edge could not open the sealed fill');
      } else throw bad(400, 'unknown result');
      return { ok: true };
    }
    if (req.status === 'submitted') {
      if (result === 'needs-code') {
        rec.lastSubmit = null; save();     // the password was accepted; this is not a failed try
        req.how = 'code';
        this._finish(req, 'failed', site.name + ' is asking for a code. Only the owner can enter it.');
      } else if (result === 'needs-check') { req.how = 'unsure'; this._finish(req, 'failed', 'filled and submitted, but ' + site.name + ' is showing a picture check or another screen. Look at the page.'); }
      else if (result === 'unclear') { req.how = 'unsure'; this._finish(req, 'failed', 'filled and submitted, but the sign-in box is still there with no message. Look at the page.'); }
      else throw bad(400, 'unknown result');
      return { ok: true };
    }
    // Too late for this request, but "nothing was sent to the site" is still worth knowing: without
    // it the next ask would count this fill as a failed password. Only for this very fill, and it
    // never opens a site that is already stopped.
    if (req.final && !req.submitted && rec.lastSubmit === req.takenAt && (noForm(result) || result === 'cannot-open')) {
      rec.lastSubmit = null; save();
      this.last.delete(req.site);
      this.log('request.late-stop', { request: req.id, site: req.site, reason: noForm(result) || 'Edge could not open the sealed fill' });
      return { ok: true };
    }
    throw bad(409, 'not filling');
  }

  // ---- the owner's approval for today ------------------------------------------------------
  _tell(message) {
    Promise.resolve().then(() => this.push(message)).catch((err) => this.log('push.failed', { detail: String(err.message || err).slice(0, 120) }));
  }

  _today(siteId) {
    const ok = this.today.get(siteId);
    return ok && this.now() < ok.until ? ok : null;
  }

  // A question that is over takes the vaults it opened with it.
  _dropStart(startId) {
    const start = this.starts.get(startId);
    if (!start) return;
    this.starts.delete(startId);
    for (const vault of Object.values(start.vaults)) vault.close();
  }

  // The holder is going away: nothing stays open.
  close() {
    for (const startId of [...this.starts.keys()]) this._dropStart(startId);
    for (const siteId of [...this.today.keys()]) this._endToday(siteId, 'the holder stopped');
  }

  // Ends it for one site: the process that holds the login goes, and so does a fill that Edge has not taken yet.
  _endToday(siteId, why) {
    const ok = this.today.get(siteId);
    if (!ok) return;
    this.today.delete(siteId);
    ok.vault.close();
    this.log('today.off', { site: siteId, why });
    for (const req of this.requests.values()) {
      if (req.site === siteId && req.status === 'approved') this._finish(req, 'failed', 'today\'s approval ended (' + why + ') before Edge picked the fill up');
    }
  }

  // Seal the approved login for the page that asked. False = there is no approval for this site.
  async _approve(req, by) {
    const ok = this._today(req.site);
    if (!ok || !req.fillerPub) return false;
    const pub = req.fillerPub;
    let sealed;
    try { sealed = await ok.vault.seal(pub, req.id); }
    catch {
      if (ok.vault.closed && this._today(req.site) === ok) this._endToday(req.site, 'the process that held the login is gone');
      return false;
    }
    // Stop, midnight, a refusal or a denial can land while that was running.
    if (this._today(req.site) !== ok || req.status !== 'waiting') return false;
    if (req.fillerPub !== pub) return this._approve(req, by);   // another page took over meanwhile
    req.sealed = sealed;
    req.status = 'approved';
    req.deadline = this.now() + this.limits.takeMs;
    this.log('request.approved', { request: req.id, site: req.site, session: req.session, by });
    return true;
  }

  _morningMessage() {
    if (!this.morning) return;
    const now = new Date(this.now());
    const [h, m] = this.morning.split(':').map(Number);
    const at = now.getHours() * 60 + now.getMinutes();
    if (at < h * 60 + m || at >= Math.max(MORNING_ENDS * 60, h * 60 + m + 60)) return;
    const day = localDay(this.now());
    if (this.morningDay === day) return;
    this.morningDay = day;
    if (!this.owner() || (this._read('morning.json') || {}).day === day) return;
    this._write('morning.json', { day });     // once a day, even if the holder is restarted
    if (!this.listSites().some((s) => s.enrolled && !s.locked && !this._today(s.id))) return;
    this.log('today.morning');
    this._tell({ title: 'Approve today\'s sign-ins', body: 'Open to pick the sites. One Face ID, good until midnight.', url: this.publicOrigin + '/' });
  }

  // ---- the phone (phone door) -----------------------------------------------------------
  dayView() {
    this.tick();
    return {
      ready: !!this.owner(), endsAt: nextMidnight(this.now()),
      sites: this.listSites().filter((s) => s.enrolled).map((s) => {
        const ok = this._today(s.id);
        const waiting = [...this.requests.values()].some((r) => r.site === s.id && r.status === 'waiting');
        return { ...s, on: !!ok, used: ok ? ok.used : 0, lastUsed: ok ? ok.lastUsed : null, waiting };
      }),
    };
  }

  // One Face ID question. Good once.
  dayBegin() {
    this.tick();
    const owner = this.owner();
    if (!owner) throw bad(409, 'no key yet');
    while (this.starts.size >= 20) this._dropStart(this.starts.keys().next().value);
    const start = { id: id(), challenge: id(32), deadline: this.now() + this.limits.beginMs, token: null, salts: null, until: null, vaults: {} };
    this.starts.set(start.id, start);
    const sites = this.listSites().filter((s) => s.enrolled && !s.locked).map((s) => ({ id: s.id, salt: this.siteRecord(s.id).salt }));
    return { id: start.id, challenge: start.challenge, rpId: this.rpId, credentialId: owner.credentialId, sites };
  }

  _start(startId) {
    this.tick();
    const start = typeof startId === 'string' ? this.starts.get(startId) : null;
    if (!start) throw bad(404, 'this page is too old. Open it again');
    return start;
  }

  // Step 1 on the phone: prove the Face ID check happened for THIS question. Only then does the
  // phone get the locked logins it picked, and the one-time key to hand them over with.
  async dayAssert(startId, { assertion, sites } = {}) {
    const start = this._start(startId);
    if (!start.challenge) throw bad(409, 'already answered');
    const challenge = start.challenge; start.challenge = null;   // one try
    const owner = this.owner();
    try {
      checkAssertion(assertion || {}, {
        credentialId: owner.credentialId, publicKeySpki: owner.publicKeySpki,
        challenge, origin: this.publicOrigin, rpId: this.rpId,
      });
    } catch (err) {
      this._dropStart(start.id);
      this.log('today.badproof');
      throw bad(403, 'passkey check failed: ' + err.message);
    }
    const picked = Array.isArray(sites) ? [...new Set(sites)] : [];
    if (!picked.length || !picked.every((s) => typeof s === 'string' && getSite(s))) throw bad(400, 'pick at least one site');
    const blobs = {}; const salts = {};
    for (const siteId of picked) {
      const rec = this.siteRecord(siteId);
      if (!rec || rec.locked) throw bad(409, getSite(siteId).name + ' needs its login saved again first');
      try { blobs[siteId] = JSON.parse(this.wrap.unwrap(Buffer.from(rec.blob, 'base64')).toString('utf8')); }
      catch { throw bad(500, 'could not read the saved login on this PC'); }
      salts[siteId] = rec.salt;
    }
    // From the Face ID on: the day it was given for, and any Stop after it.
    const until = nextMidnight(this.now()); const stops = this.stops;
    const vaults = {};
    const opened = await Promise.allSettled(picked.map(async (siteId) => { vaults[siteId] = await openVault(siteId); }));
    if (opened.some((o) => o.status === 'rejected') || this.stops !== stops || !this.starts.has(start.id)) {
      for (const vault of Object.values(vaults)) vault.close();
      this._dropStart(start.id);
      throw bad(409, 'stopped before it was finished');
    }
    Object.assign(start, { salts, until, vaults, token: id(), deadline: this.now() + this.limits.unlockMs });
    this.log('today.proved', { sites: picked });
    return { blobs, pubs: Object.fromEntries(picked.map((s) => [s, vaults[s].pub])), token: start.token };
  }

  // Step 2 on the phone: hand over the picked logins, each sealed to its own vault.
  async daySealed(startId, { token, sealed } = {}) {
    const start = this._start(startId);
    if (!start.token || typeof token !== 'string' || token !== start.token) throw bad(409, 'not expecting a login');
    start.token = null;                      // one try
    const stops = this.stops;
    const picked = Object.keys(start.salts);
    const gone = () => { if (this.stops !== stops || !this.starts.has(start.id)) throw bad(409, 'stopped before it was finished'); };
    const on = [];
    try {
      for (const siteId of picked) {
        if (!sealed || typeof sealed !== 'object' || !Object.hasOwn(sealed, siteId) || !isSealed(sealed[siteId])) throw bad(400, 'bad sealed login');
        const { eph, iv, ct } = sealed[siteId];
        try { await start.vaults[siteId].keep(start.id, { v: 1, eph, iv, ct }); } catch { gone(); throw bad(400, 'bad sealed login'); }
      }
      this.tick();
      gone();
      if (this.now() >= start.until) throw bad(409, 'it is past midnight: approve the new day');
      for (const siteId of picked) {
        const rec = this.siteRecord(siteId);
        if (!rec || rec.locked || rec.salt !== start.salts[siteId]) continue;   // refused or saved again meanwhile
        this.today.get(siteId)?.vault.close();   // replaced; a fill already sealed for a page stays good
        this.today.set(siteId, { vault: start.vaults[siteId], until: start.until, used: 0, lastUsed: null });
        delete start.vaults[siteId];
        on.push(siteId);
      }
    } finally { this._dropStart(start.id); }
    if (!on.length) throw bad(409, 'nothing was approved: save the login again first');
    this.log('today.on', { sites: on, until: new Date(start.until).toISOString() });
    for (const req of this.requests.values()) if (req.status === 'waiting' && on.includes(req.site)) await this._approve(req, 'phone');
    return { sites: on.filter((s) => this._today(s)), until: start.until };
  }

  // No Face ID needed: turning it off is always safe.
  dayStop() {
    this.tick();
    this.stops++;
    for (const startId of [...this.starts.keys()]) this._dropStart(startId);
    for (const siteId of [...this.today.keys()]) this._endToday(siteId, 'the owner pressed Stop');
    return { ok: true };
  }

  phoneView(reqId) {
    const req = this._get(reqId);
    const site = getSite(req.site);
    const last = this.last.get(req.site);
    return {
      id: req.id, status: req.status, reason: req.reason,
      site: { id: site.id, name: site.name, shows: site.shows, address: site.fillOrigin },
      session: req.session, others: req.others, askedAt: req.created, expiresAt: req.deadline,
      lastTryUnsure: !!last && last.how === 'unsure',
    };
  }

  phoneDeny(reqId) {
    const req = this._get(reqId);
    if (req.final) throw bad(409, 'already finished');
    if (req.status !== 'waiting') throw bad(409, 'too late to deny');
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
      site: { id: site.id, name: site.name, shows: site.shows, address: site.fillOrigin, accountLabel: site.accountLabel },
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
    this._endToday(e.site, 'the login was saved again');
    this.last.delete(e.site);
    this.log('enroll.saved', { site: e.site });
    this.enroll = null;
    return { ok: true };
  }
}
