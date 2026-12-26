import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { build } from '../scripts/sync-extension.mjs';
import { EXTENSION_ID, PORTS } from '../lib/ports.mjs';
import { SITES } from '../lib/sites.mjs';
import { ROOT } from './helpers.mjs';
import * as env from '../lib/envelope.mjs';

const read = (p) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const manifest = JSON.parse(read('extension/manifest.json'));

test('the filler may touch the listed sign-in addresses and the holder, nothing else', () => {
  assert.deepEqual(manifest.host_permissions, ['https://idmsa.apple.com/*', 'https://accounts.zoho.com/*', `http://127.0.0.1:${PORTS.real.local}/*`]);
  assert.equal(manifest.permissions, undefined);
  assert.equal(manifest.content_scripts.length, 2);
  assert.deepEqual(manifest.content_scripts[0].matches, ['https://idmsa.apple.com/*']);
  assert.deepEqual(manifest.content_scripts[1].matches, ['https://accounts.zoho.com/signin*'], 'the sign-in page, not the account settings on the same address');
  assert.equal(manifest.content_scripts[1].all_frames, undefined, 'never inside another page');
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  for (const site of Object.values(SITES)) assert.ok(manifest.host_permissions.includes(site.fillOrigin + '/*'));
  assert.deepEqual(Object.keys(lib.FILL_FORMS), Object.keys(SITES), 'every site has its own field names');
  for (const site of Object.values(SITES)) assert.ok(site.accountLabel, site.id);
});

test('the extension id the holder pins is the one this manifest gives', () => {
  const hex = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32);
  assert.equal([...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join(''), EXTENSION_ID);
});

test('the extension copies of the shared code are up to date', () => {
  for (const [file, text] of Object.entries(build())) assert.equal(read(file), text, file + ' is stale: run node scripts/sync-extension.mjs');
});

test('no extension file logs, stores or sends anything except to the holder', () => {
  for (const f of ['content.js', 'background.js', 'fill.js', 'popup.js']) {
    const src = read('extension/' + f);
    assert.ok(!/console\.|localStorage|sessionStorage|indexedDB|chrome\.storage|XMLHttpRequest|WebSocket|sendBeacon|clipboard/.test(src), f);
    if (f !== 'background.js') assert.ok(!/\bfetch\(/.test(src), f + ' must not fetch');
  }
  assert.equal((read('extension/background.js').match(/\bfetch\(/g) || []).length, 1);
  assert.match(read('extension/background.js'), /fetch\(SIGNIN_HOLDER \+ path/);
});

// ---- the form filling, against a stand-in page -------------------------------------------
const lib = new Function(read('extension/fill.js') + '\nreturn { FILL_FORMS, fillSignIn, fillOutcome, fillHasForm, fillVisible, fillStillAsking, fillEmpty };')();
const apple = lib.FILL_FORMS.apple; const zoho = lib.FILL_FORMS.zoho;

function fakePage({ passwordOpen = false, withAccount = true, onSubmit = () => {} } = {}) {
  const events = [];
  class Input {
    constructor(id, open) { this.id = id; this._v = ''; this.tabIndex = open ? 0 : -1; this.disabled = false; this.open = open; this.type = id === 'password' ? 'password' : 'text'; }
    getClientRects() { return this.open ? [1] : []; }
    getAttribute() { return null; }
    focus() { events.push('focus ' + this.id); }
    dispatchEvent(e) { events.push(e.type + ' ' + this.id); }
    get value() { return this._v; }
  }
  const HTMLInputElement = function () {};
  HTMLInputElement.prototype = {};
  Object.defineProperty(HTMLInputElement.prototype, 'value', { set(v) { this._v = v; }, get() { return this._v; } });
  const els = {};
  if (withAccount) els['#account_name_text_field'] = new Input('account', true);
  els['#password_text_field'] = new Input('password', passwordOpen);
  els['#sign-in'] = { click() { events.push('click'); onSubmit(els); } };
  const doc = { querySelector: (sel) => els[sel] || null };
  const win = { HTMLInputElement, Event: class { constructor(type) { this.type = type; } } };
  return { doc, win, els, events };
}
const login = { username: 'me@example.test', password: 'pw-test' };
const noWait = async () => {};
const ok = { onPage: () => true, late: () => false };

test('two-step form: Apple ID, Continue, then the password, then Sign In', async () => {
  const page = fakePage({ onSubmit: (els) => { els['#password_text_field'].open = true; els['#password_text_field'].tabIndex = 0; } });
  assert.equal(await lib.fillSignIn(apple, page.win, page.doc, login, noWait, ok), 'submitted');
  assert.equal(page.els['#account_name_text_field'].value, login.username);
  assert.equal(page.els['#password_text_field'].value, login.password);
  assert.deepEqual(page.events.filter((e) => e === 'click').length, 2);
  assert.ok(page.events.includes('input password') && page.events.includes('change password'));
});

test('password box already open: one click', async () => {
  const page = fakePage({ passwordOpen: true });
  assert.equal(await lib.fillSignIn(apple, page.win, page.doc, login, noWait, ok), 'submitted');
  assert.equal(page.events.filter((e) => e === 'click').length, 1);
});

test('fails closed: no form, or a password box that never opens, types no password', async () => {
  assert.equal(await lib.fillSignIn(apple, {}, { querySelector: () => null }, login, noWait, ok), 'no-form:no-account-box');
  const page = fakePage();
  assert.equal(await lib.fillSignIn(apple, page.win, page.doc, login, noWait, ok), 'no-form:password-never-opened');
  assert.equal(page.els['#password_text_field'].value, '');
});

test('never types the password next to another Apple ID, or into a box that is not a password box', async () => {
  const other = fakePage({ passwordOpen: true });
  other.els['#account_name_text_field']._v = 'someone-else@example.test';
  other.els['#account_name_text_field'].open = false; other.els['#account_name_text_field'].tabIndex = -1;   // pre-set and locked
  assert.equal(await lib.fillSignIn(apple, other.win, other.doc, login, noWait, ok), 'no-form:other-account');
  assert.equal(other.els['#password_text_field'].value, '');
  const text = fakePage({ passwordOpen: true }); text.els['#password_text_field'].type = 'text';
  assert.equal(await lib.fillSignIn(apple, text.win, text.doc, login, noWait, ok), 'no-form:odd-password-box');
  assert.equal(text.els['#password_text_field'].value, '');
  // Only Apple's exact field names count: a look-alike form with generic boxes is not touched.
  const generic = { querySelector: (s) => (s === 'input[type="email"]' || s === 'input[type="password"]' || s === 'button[type="submit"]' ? { click() { throw new Error('clicked'); } } : null) };
  assert.equal(lib.fillHasForm(apple, generic), false);
  assert.equal(await lib.fillSignIn(apple, {}, generic, login, noWait, ok), 'no-form:no-account-box');
});

test('the filler never reports success by itself, least of all when the page goes away', () => {
  const src = read('extension/content.js');
  assert.ok(!/pagehide|unload|signed-in/.test(src));
});

test('reads the outcome: an error is a refusal, a code prompt is the owner\'s', () => {
  const shown = (text) => ({ textContent: text, getClientRects: () => [1] });
  assert.equal(lib.fillOutcome(apple, {}, { querySelector: () => null }), null);
  assert.equal(lib.fillOutcome(apple, {}, { querySelector: (s) => (s === '#errMsg' ? shown('Check the account information you entered and try again.') : null) }), 'refused');
  assert.equal(lib.fillOutcome(apple, {}, { querySelector: (s) => (s === '#errMsg' ? shown('  ') : null) }), null);
  assert.equal(lib.fillOutcome(apple, {}, { querySelector: (s) => (s === '#char0' ? shown('') : null) }), 'needs-code');
  assert.equal(lib.fillHasForm(apple, { querySelector: (s) => (['#account_name_text_field', '#password_text_field', '#sign-in'].includes(s) ? {} : null) }), true);
});

test('a box hidden by fading, collapsing or a hidden parent is not "ready"; the still-asking check uses the same rule', () => {
  const styleOf = new Map();
  const win = { getComputedStyle: (n) => styleOf.get(n) || { display: 'block', visibility: 'visible', opacity: '1' } };
  const parent = { getAttribute: () => null, parentElement: null };
  const box = (over = {}) => ({ disabled: false, tabIndex: 0, type: 'password', getAttribute: () => null, getClientRects: () => [1], getBoundingClientRect: () => ({ width: 200, height: 40 }), parentElement: parent, ...over });
  assert.equal(lib.fillVisible(box(), win), true);
  assert.equal(lib.fillVisible(box({ getBoundingClientRect: () => ({ width: 200, height: 0 }) }), win), false, 'collapsed');
  styleOf.set(parent, { display: 'block', visibility: 'visible', opacity: '0' });
  assert.equal(lib.fillVisible(box(), win), false, 'faded-out parent');
  styleOf.set(parent, { display: 'block', visibility: 'hidden', opacity: '1' });
  assert.equal(lib.fillVisible(box(), win), false);
  styleOf.clear();
  const hiddenParent = { getAttribute: (a) => (a === 'aria-hidden' ? 'true' : null), parentElement: null };
  assert.equal(lib.fillVisible(box({ parentElement: hiddenParent }), win), false);
  const open = box(); 
  assert.equal(lib.fillStillAsking(apple, win, { querySelector: (s) => (s === '#password_text_field' ? open : null) }), true);
  assert.equal(lib.fillStillAsking(apple, win, { querySelector: () => null }), false, 'the box is gone: say nothing');
});

// ---- Zoho: one page that holds every step at once, hidden in different ways ------------------
// Built from the real page (read 2026-12-25): the password box is full size and in the tab order
// from the start, inside a wrapper collapsed to 0x0 with overflow hidden. The button is switched
// off while Zoho looks the account up.
function zohoPage({ onNext = () => {}, onSignIn = () => {} } = {}) {
  const events = [];
  const styles = new Map();
  const win = { HTMLInputElement: function () {}, Event: class { constructor(type) { this.type = type; } },
    getComputedStyle: (n) => ({ display: 'block', visibility: 'visible', opacity: '1', overflow: 'visible', ...styles.get(n) }) };
  Object.defineProperty(win.HTMLInputElement.prototype, 'value', { configurable: true, set(v) { this._v = v; }, get() { return this._v; } });
  const node = (id, w, h, parentElement = null, more = {}) => ({ id, w, h, parentElement, tabIndex: 0, disabled: false, _v: '', textContent: '',
    getAttribute: () => null, getClientRects() { return this.gone ? [] : [1]; }, getBoundingClientRect() { return { width: this.w, height: this.h }; },
    focus() { events.push('focus ' + id); }, dispatchEvent() {}, get value() { return this._v; }, ...more });
  const wrap = node('password_container', 0, 0); styles.set(wrap, { overflow: 'hidden' });
  const els = {
    '#login_id': node('login_id', 400, 44, null, { type: 'text' }),
    '#password': node('password', 54, 44, wrap, { type: 'password' }),
    '#nextbtn': node('nextbtn', 400, 44),
    '#captcha_container': node('captcha', 400, 60, null, { gone: true }),
    '#mfa_totp_container': node('totp', 400, 60, null, { gone: true }),
    '#password_container .errorlabel': null, '#login_id_container .errorlabel': null,
  };
  const page = { win, els, events, doc: { querySelector: (sel) => els[sel] || null },
    openPassword() { wrap.w = 400; wrap.h = 68; els['#login_id'].gone = true; },
    error: (box, text) => { els['#' + box + '_container .errorlabel'] = node('err', 300, 20, null, { textContent: text }); } };
  let step = 0;
  els['#nextbtn'].click = () => { if (els['#nextbtn'].disabled) { events.push('dead click'); return; } events.push('click'); (step++ ? onSignIn : onNext)(page); };
  return page;
}
const typed = (page) => page.els['#password']._v;

test('Zoho: the hidden password box is not mistaken for a ready one', async () => {
  const page = zohoPage();
  assert.equal(lib.fillHasForm(zoho, page.doc), true);
  assert.equal(lib.fillVisible(page.els['#password'], page.win), false, 'full size, but inside a collapsed wrapper');
  assert.equal(await lib.fillSignIn(zoho, page.win, page.doc, login, noWait, ok), 'no-form:password-never-opened');
  assert.equal(typed(page), '');
});

test('Zoho: address, Next, wait for the button, password, Sign in', async () => {
  let waits = 0;
  let sent = null;
  const page = zohoPage({ onNext: (p) => { p.els['#nextbtn'].disabled = true; p.openPassword(); }, onSignIn: (p) => { sent = typed(p); } });
  const wait = async () => { if (++waits === 4) { assert.equal(typed(page), '', 'nothing typed while the button is off'); page.els['#nextbtn'].disabled = false; } };
  assert.equal(await lib.fillSignIn(zoho, page.win, page.doc, login, wait, ok), 'submitted');
  assert.equal(sent, login.password);
  assert.equal(typed(page), '', 'gone from the box as soon as the button has been pressed');
  assert.deepEqual(page.events.filter((e) => /click/.test(e)), ['click', 'click']);
});

test('Zoho: a button that never comes back leaves no password in the page', async () => {
  const page = zohoPage({ onNext: (p) => { p.openPassword(); p.els['#nextbtn'].disabled = true; } });
  assert.equal(await lib.fillSignIn(zoho, page.win, page.doc, login, noWait, ok), 'no-form:button-off');
  assert.equal(typed(page), '');
});

test('Zoho: unknown account, picture check, code screen or an old error before the password: nothing is typed', async () => {
  const cases = {
    'unknown account': ['error-shown', (p) => p.error('login_id', 'This account cannot be found.')],
    'picture check': ['check-shown', (p) => { p.openPassword(); p.els['#captcha_container'].gone = false; }],
    'code instead of a password': ['code-shown', (p) => { p.els['#mfa_totp_container'].gone = false; }],
    'old error': ['error-shown', (p) => { p.openPassword(); p.error('password', 'Incorrect password.'); }],
  };
  for (const [name, [why, onNext]] of Object.entries(cases)) {
    const page = zohoPage({ onNext });
    assert.equal(await lib.fillSignIn(zoho, page.win, page.doc, login, noWait, ok), 'no-form:' + why, name);
    assert.equal(typed(page), '', name);
  }
});

test('Zoho: what the page says after the fill', () => {
  const page = zohoPage(); page.openPassword();
  const says = () => lib.fillOutcome(zoho, page.win, page.doc);
  assert.equal(says(), null, 'hidden code screens and picture check do not count');
  page.els['#captcha_container'].gone = false;
  assert.equal(says(), 'needs-check', 'a picture check is not "password accepted" and not a refusal');
  page.error('password', 'Incorrect password. Try again.');
  assert.equal(says(), 'refused');
  const code = zohoPage(); code.els['#mfa_totp_container'].gone = false;
  assert.equal(lib.fillOutcome(zoho, code.win, code.doc), 'needs-code');
});

test('the messenger only listens to a listed site\'s own sign-in page', () => {
  const calls = []; let heard = null;
  const chrome = { runtime: { id: 'me', lastError: null, getURL: () => 'chrome-extension://me/', onInstalled: { addListener() {} }, onStartup: { addListener() {} }, onMessage: { addListener(fn) { heard = fn; } } } };
  new Function('chrome', 'importScripts', 'fetch', read('extension/sites.js') + read('extension/background.js'))(
    chrome, () => {}, async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, json: async () => ({}) }; });
  const from = (origin, path, site, ancestors = []) => heard({ t: 'offer', site, id: 'x', pub: 'k', ancestors }, { id: 'me', tab: {}, origin, url: origin + path }, () => {});
  assert.equal(from('https://accounts.zoho.com', '/signin', 'zoho'), true);
  assert.deepEqual(calls.pop(), { site: 'zoho', id: 'x', pub: 'k' });
  assert.equal(from('https://accounts.zoho.com', '/home', 'zoho'), false, 'account settings, same address');
  assert.equal(from('https://accounts.zoho.com', '/signin', 'apple'), false, 'Zoho naming Apple');
  assert.equal(from('https://accounts.zoho.com', '/signin', 'zoho', ['https://evil.test']), false, 'framed by another site');
  assert.equal(from('https://accounts.zoho.com.evil.test', '/signin', 'zoho'), false);
  assert.equal(from('https://idmsa.apple.com', '/appleauth/auth/signin', 'apple', ['https://appstoreconnect.apple.com']), true);
  assert.equal(calls.length, 1);
});

test('every reason the filler can give has a sentence in the holder, and page words never travel', () => {
  const holder = read('lib/holder.mjs');
  const given = new Set([...(read('extension/fill.js') + read('extension/content.js')).matchAll(/'no-form:([a-z-]+)'/g)].map((m) => m[1]));
  const known = new Set([...holder.slice(holder.indexOf('const NO_FORM'), holder.indexOf('function noForm')).matchAll(/^  '([a-z-]+)':/gm)].map((m) => m[1]));
  assert.ok(given.size >= 12);
  assert.deepEqual([...given].sort(), [...known].sort());
});

test('Continue starts switched off: wait for it, and stop if it never comes on', async () => {
  let waits = 0;
  const slow = zohoPage({ onNext: (p) => p.openPassword() });
  slow.els['#nextbtn'].disabled = true;
  assert.equal(await lib.fillSignIn(zoho, slow.win, slow.doc, login, async () => { if (++waits === 3) slow.els['#nextbtn'].disabled = false; }, ok), 'submitted');
  assert.ok(!slow.events.includes('dead click'));
  const dead = zohoPage(); dead.els['#nextbtn'].disabled = true;
  assert.equal(await lib.fillSignIn(zoho, dead.win, dead.doc, login, noWait, ok), 'no-form:button-off');
  assert.equal(typed(dead), '');
});

test('Zoho: screens that are not a sign-in are reported, not taken for success', () => {
  for (const sel of ['#problemsignin_container', '#recovery_container', '#restict_signin', '.password_expiry_container', '.terminate_session_container', '.sim-inactive-block-container']) {
    const page = zohoPage(); page.els[sel] = page.els['#captcha_container'];
    assert.equal(lib.fillOutcome(zoho, page.win, page.doc), null, sel + ' hidden');
    page.els[sel].gone = false; delete page.els['#captcha_container'];
    assert.equal(lib.fillOutcome(zoho, page.win, page.doc), 'needs-check', sel);
  }
});

test('an error is believed even when it is faded, tiny or for screen readers only', () => {
  const win = { getComputedStyle: (n) => ({ display: 'block', visibility: 'visible', opacity: n.faded ? '0' : '1' }) };
  const err = (over) => ({ textContent: 'Wrong password.', parentElement: null, getAttribute: () => null, getClientRects: () => [1], getBoundingClientRect: () => ({ width: 200, height: 20 }), ...over });
  const says = (el) => lib.fillOutcome(apple, win, { querySelector: (q) => (q === '#errMsg' ? el : null) });
  assert.equal(says(err({ faded: true })), 'refused');
  assert.equal(says(err({ getBoundingClientRect: () => ({ width: 1, height: 1 }) })), 'refused');
  assert.equal(says(err({ parentElement: { parentElement: null, getAttribute: (a) => (a === 'aria-hidden' ? 'true' : null) } })), 'refused');
  assert.equal(says(err({ getClientRects: () => [] })), null, 'not on the page at all');
});

test('Apple: the steps are the ones that have worked: its button is pressed, not waited for', async () => {
  let waits = 0;
  const page = fakePage({ passwordOpen: true }); page.els['#sign-in'].disabled = true;
  assert.equal(await lib.fillSignIn(apple, page.win, page.doc, login, async () => { waits++; }, ok), 'submitted');
  assert.equal(waits, 0);
  assert.equal(page.els['#password_text_field'].value, login.password, 'Apple reads the box a little later, so it is not emptied here');
  const old = fakePage(); old.els['#errMsg'] = { textContent: 'Check the account information.', getClientRects: () => [1] };
  assert.equal(await lib.fillSignIn(apple, old.win, old.doc, login, noWait, ok), 'no-form:error-shown');
  assert.equal(old.els['#password_text_field'].value, '');
});

test('nothing is typed if the account changes, the box goes away or the page moves while waiting', async () => {
  const cases = {
    'no-form:other-account': { onNext: (p) => { p.openPassword(); p.els['#login_id']._v = 'someone-else@example.test'; } },
    'no-form:password-gone': { onNext: (p) => { p.openPassword(); p.els['#nextbtn'].disabled = true; }, turn: (p, n) => { if (n === 3) { p.els['#password'].gone = true; p.els['#nextbtn'].disabled = false; } } },
    'no-form:left-page': { onNext: (p) => { p.openPassword(); p.els['#nextbtn'].disabled = true; }, turn: (p, n) => { if (n === 3) p.left = true; } },
    'no-form:too-slow': { onNext: (p) => { p.openPassword(); p.els['#nextbtn'].disabled = true; }, turn: (p, n) => { if (n === 3) p.slow = true; } },
  };
  for (const [why, { onNext, turn = () => {} }] of Object.entries(cases)) {
    const page = zohoPage({ onNext }); let n = 0; let everTyped = false;
    const set = Object.getOwnPropertyDescriptor(page.win.HTMLInputElement.prototype, 'value').set;
    Object.defineProperty(page.win.HTMLInputElement.prototype, 'value', { set(v) { if (v === login.password) everTyped = true; set.call(this, v); }, get() { return this._v; } });
    const got = await lib.fillSignIn(zoho, page.win, page.doc, login, async () => turn(page, ++n), { onPage: () => !page.left, late: () => !!page.slow });
    assert.equal(got, why);
    assert.equal(everTyped, false, why);
  }
});

test('page moved or too slow after typing: not submitted, and the box is emptied', async () => {
  for (const [flag, why] of [['left', 'no-form:left-page'], ['slow', 'no-form:too-slow']]) {
    const page = zohoPage({ onNext: (p) => p.openPassword(), onSignIn: () => assert.fail('signed in') });
    const pw = page.els['#password']; pw.dispatchEvent = () => { if (pw._v) page.els['#nextbtn'].disabled = true; };
    const got = await lib.fillSignIn(zoho, page.win, page.doc, login, async () => { if (typed(page)) page[flag] = true; }, { onPage: () => !page.left, late: () => !!page.slow });
    assert.equal(got, why);
    assert.equal(typed(page), '');
  }
});

test('emptying the box does not take the cursor away from the owner', () => {
  const page = fakePage({ passwordOpen: true }); page.els['#password_text_field']._v = 'x';
  lib.fillEmpty(apple, page.win, page.doc);
  assert.equal(page.els['#password_text_field'].value, '');
  assert.deepEqual(page.events, ['input password', 'change password']);
});

// ---- content.js itself, with a pretend holder, a pretend clock and the real sealing ----------
// tick(ms) says how long a timer really takes: a background tab's timers are slowed down.
async function runContent({ page, siteId, origin, path = '/', ancestors = [], tick = (ms) => ms, onTurn = () => {}, runFor = 120_000, badPolls = 0, lostOffers = 0 }) {
  const location = { origin, pathname: path, ancestorOrigins: ancestors };
  const sent = []; let pub = null; let taken = false; let now = 1_000_000; const end = now + runFor;
  let finished; const over = new Promise((r) => { finished = r; });
  const answer = async (msg) => {
    if (msg.t === 'pending' && pub && badPolls > 0) return --badPolls % 2 ? null : { error: 'only Edge may do this' };
    if (msg.t === 'pending') return { request: taken ? null : { id: 'req-1', state: pub ? 'approved' : 'opening' } };
    if (msg.t === 'offer' && lostOffers > 0) { lostOffers--; return null; }
    if (msg.t === 'offer') { pub = msg.pub; return { ok: true }; }
    if (msg.t === 'take') { taken = true; return { sealed: await env.sealForFiller(pub, 'req-1', siteId, login) }; }
    return { ok: true };
  };
  const chrome = { runtime: { lastError: null, sendMessage: (msg, cb) => {
    sent.push({ ...msg, at: now, box: page.box() });
    answer(msg).then(cb);
  } } };
  const setTimeout = (fn, ms) => { if (now >= end) { finished(); return; } now += tick(ms); setImmediate(() => { onTurn({ now, location, taken }); fn(); }); };
  new Function('location', 'chrome', 'window', 'document', 'setTimeout', 'Date',
    read('extension/envelope.js') + read('extension/sites.js') + read('extension/fill.js') + read('extension/content.js'))(
    location, chrome, page.win, page.doc, setTimeout, { now: () => now });
  const started = now > 1_000_000;
  if (started) await over;
  return { sent, started, results: sent.filter((m) => m.t === 'result').map((m) => m.result), asked: sent.map((m) => m.t) };
}
const zohoRun = (page, more = {}) => { page.box = () => typed(page); return runContent({ page, siteId: 'zoho', origin: 'https://accounts.zoho.com', path: '/signin', ...more }); };
const appleRun = (page, more = {}) => { page.box = () => page.els['#password_text_field'].value; return runContent({ page, siteId: 'apple', origin: 'https://idmsa.apple.com', path: '/appleauth/auth/signin', ancestors: ['https://appstoreconnect.apple.com'], ...more }); };

test('content script: runs only on the sign-in page, and only inside listed pages', async () => {
  assert.equal((await zohoRun(zohoPage())).started, true);
  assert.equal((await zohoRun(zohoPage(), { path: '/signin/other' })).started, false, 'another page on the same address');
  assert.equal((await zohoRun(zohoPage(), { ancestors: ['https://evil.test'] })).started, false, 'inside another site');
  assert.equal((await appleRun(fakePage(), { ancestors: ['https://appstoreconnect.apple.com', 'https://evil.test'] })).started, false);
  assert.equal((await zohoRun(zohoPage(), { origin: 'https://accounts.zoho.com.evil.test' })).started, false);
  const moved = await zohoRun(zohoPage(), { onTurn: ({ location }) => { location.pathname = '/home'; } });
  assert.deepEqual(moved.asked, [], 'moved on before anything was asked: silent');
});

test('content script: a Zoho sign-in, and the password is out of the box before anyone is told', async () => {
  let got = null;
  const page = zohoPage({ onNext: (p) => p.openPassword(), onSignIn: (p) => { got = typed(p); p.els['#captcha_container'].gone = false; } });
  const run = await zohoRun(page);
  assert.equal(got, login.password);
  assert.deepEqual(run.results, ['submitted', 'needs-check']);
  assert.ok(run.sent.every((m) => m.box === ''));
  assert.ok(!JSON.stringify(run.sent).includes(login.password));
});

test('content script: Apple box is emptied on every ending, and before it is reported', async () => {
  const shown = (text) => ({ textContent: text, getClientRects: () => [1] });
  const endings = {
    refused: (p) => { p.els['#errMsg'] = shown('Wrong password.'); },
    'needs-code': (p) => { p.els['#char0'] = shown(''); },
    unclear: () => {},
  };
  for (const [name, then] of Object.entries(endings)) {
    const page = fakePage({ passwordOpen: true }); page.els['#sign-in'].click = () => then(page);
    const run = await appleRun(page);
    assert.deepEqual(run.results, ['submitted', name]);
    assert.equal(run.sent.find((m) => m.result === name).box, '', name + ': still in the box when it was reported');
    assert.equal(page.box(), '', name);
  }
  const quiet = fakePage({ passwordOpen: true });      // the site moves on: box hidden, no message
  quiet.els['#sign-in'].click = () => { quiet.els['#password_text_field'].open = false; };
  assert.deepEqual((await appleRun(quiet)).results, ['submitted']);
  assert.equal(quiet.box(), '');
});

test('content script: polls that fail during a long wait do not lose the key, and each poll shows it', async () => {
  let got = null;
  const page = zohoPage({ onNext: (p) => p.openPassword(), onSignIn: (p) => { got = typed(p); } });
  const run = await zohoRun(page, { badPolls: 6 });
  assert.equal(got, login.password);
  const offered = run.sent.find((m) => m.t === 'offer').pub;
  const polls = run.sent.filter((m) => m.t === 'pending').map((m) => m.pub);
  assert.equal(polls[0], null); assert.ok(polls.slice(1, 7).every((p) => p === offered));
});

test('content script: an offer whose answer got lost is made again when the holder asks', async () => {
  let got = null;
  const page = zohoPage({ onNext: (p) => p.openPassword(), onSignIn: (p) => { got = typed(p); } });
  const run = await zohoRun(page, { lostOffers: 2 });
  assert.equal(got, login.password);
  const pubs = run.sent.filter((m) => m.t === 'offer').map((m) => m.pub);
  assert.equal(new Set(pubs).size, 3, 'a new key each time');
});

test('content script: the page moves while Zoho looks the account up: nothing is typed', async () => {
  const page = zohoPage({ onNext: (p) => { p.openPassword(); p.moved = true; }, onSignIn: () => assert.fail('signed in') });
  const run = await zohoRun(page, { onTurn: ({ location }) => { if (page.moved) location.pathname = '/home'; } });
  assert.deepEqual(run.results, ['no-form:left-page']);
  assert.equal(typed(page), '');
});

test('content script: a background tab with timers a minute apart gives up instead of signing in late', async () => {
  let pressed = 0;
  const page = zohoPage({ onNext: (p) => p.openPassword(), onSignIn: () => { pressed++; } });
  const run = await zohoRun(page, { tick: (ms) => Math.max(ms, 60_000), runFor: 40 * 60_000 });
  assert.deepEqual(run.results, ['no-form:too-slow']);
  assert.equal(pressed, 0);
  const apples = fakePage({ passwordOpen: true });     // pressed in time, then a slow watch
  const slow = await appleRun(apples, { tick: (ms) => Math.max(ms, 60_000), runFor: 40 * 60_000 });
  assert.deepEqual(slow.results, ['submitted', 'unclear']);
  const [first, last] = slow.sent.filter((m) => m.t === 'result');
  assert.ok(last.at - first.at <= 60_000, 'the watch is 30 real seconds, not 60 slow turns');
});
