import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { build } from '../scripts/sync-extension.mjs';
import { EXTENSION_ID, PORTS } from '../lib/ports.mjs';
import { SITES } from '../lib/sites.mjs';
import { ROOT } from './helpers.mjs';

const read = (p) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const manifest = JSON.parse(read('extension/manifest.json'));

test('the filler may touch exactly one web address and the holder, nothing else', () => {
  assert.deepEqual(manifest.host_permissions, ['https://idmsa.apple.com/*', `http://127.0.0.1:${PORTS.real.local}/*`]);
  assert.equal(manifest.permissions, undefined);
  assert.equal(manifest.content_scripts.length, 1);
  assert.deepEqual(manifest.content_scripts[0].matches, ['https://idmsa.apple.com/*']);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  for (const site of Object.values(SITES)) assert.ok(manifest.host_permissions.includes(site.fillOrigin + '/*'));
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
const lib = new Function(read('extension/fill.js') + '\nreturn { fillSignIn, fillOutcome, fillHasForm, fillVisible, fillStillAsking };')();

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

test('two-step form: Apple ID, Continue, then the password, then Sign In', async () => {
  const page = fakePage({ onSubmit: (els) => { els['#password_text_field'].open = true; els['#password_text_field'].tabIndex = 0; } });
  assert.equal(await lib.fillSignIn(page.win, page.doc, login, noWait), 'submitted');
  assert.equal(page.els['#account_name_text_field'].value, login.username);
  assert.equal(page.els['#password_text_field'].value, login.password);
  assert.deepEqual(page.events.filter((e) => e === 'click').length, 2);
  assert.ok(page.events.includes('input password') && page.events.includes('change password'));
});

test('password box already open: one click', async () => {
  const page = fakePage({ passwordOpen: true });
  assert.equal(await lib.fillSignIn(page.win, page.doc, login, noWait), 'submitted');
  assert.equal(page.events.filter((e) => e === 'click').length, 1);
});

test('fails closed: no form, or a password box that never opens, types no password', async () => {
  assert.equal(await lib.fillSignIn({}, { querySelector: () => null }, login, noWait), 'no-form');
  const page = fakePage();
  assert.equal(await lib.fillSignIn(page.win, page.doc, login, noWait), 'no-form');
  assert.equal(page.els['#password_text_field'].value, '');
});

test('never types the password next to another Apple ID, or into a box that is not a password box', async () => {
  const other = fakePage({ passwordOpen: true });
  other.els['#account_name_text_field']._v = 'someone-else@example.test';
  other.els['#account_name_text_field'].open = false; other.els['#account_name_text_field'].tabIndex = -1;   // pre-set and locked
  assert.equal(await lib.fillSignIn(other.win, other.doc, login, noWait), 'no-form');
  assert.equal(other.els['#password_text_field'].value, '');
  const text = fakePage({ passwordOpen: true }); text.els['#password_text_field'].type = 'text';
  assert.equal(await lib.fillSignIn(text.win, text.doc, login, noWait), 'no-form');
  assert.equal(text.els['#password_text_field'].value, '');
  // Only Apple's exact field names count: a look-alike form with generic boxes is not touched.
  const generic = { querySelector: (s) => (s === 'input[type="email"]' || s === 'input[type="password"]' || s === 'button[type="submit"]' ? { click() { throw new Error('clicked'); } } : null) };
  assert.equal(lib.fillHasForm(generic), false);
  assert.equal(await lib.fillSignIn({}, generic, login, noWait), 'no-form');
});

test('the filler never reports success by itself, least of all when the page goes away', () => {
  const src = read('extension/content.js');
  assert.ok(!/pagehide|unload|signed-in/.test(src));
});

test('reads the outcome: an error is a refusal, a code prompt is the owner\'s', () => {
  const shown = (text) => ({ textContent: text, getClientRects: () => [1] });
  assert.equal(lib.fillOutcome({ querySelector: () => null }), null);
  assert.equal(lib.fillOutcome({ querySelector: (s) => (s === '#errMsg' ? shown('Check the account information you entered and try again.') : null) }), 'refused');
  assert.equal(lib.fillOutcome({ querySelector: (s) => (s === '#errMsg' ? shown('  ') : null) }), null);
  assert.equal(lib.fillOutcome({ querySelector: (s) => (s === '#char0' ? shown('') : null) }), 'needs-code');
  assert.equal(lib.fillHasForm({ querySelector: (s) => (['#account_name_text_field', '#password_text_field', '#sign-in'].includes(s) ? {} : null) }), true);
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
  assert.equal(lib.fillStillAsking(win, { querySelector: (s) => (s === '#password_text_field' ? open : null) }), true);
  assert.equal(lib.fillStillAsking(win, { querySelector: () => null }), false, 'the box is gone: say nothing');
});
