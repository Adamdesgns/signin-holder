// What the filler does to a site's sign-in form. Plain functions that take the document, so the
// tests can run them against a stand-in page. Fails closed: if a field is not where it should
// be, nothing is typed and the answer is 'no-form'.

// One entry per site id in lib/sites.mjs.
// Exact names only. A loose match ("any email box", "any submit button") could act on a
// recovery or forgot-password form. If a site renames these, the filler stops with 'no-form'.
// error = the site said no. code = the password was accepted and a code is wanted.
// check = a picture check or some other screen that is not a sign-in: it says nothing about the
// password, so it is never read as either.
// waitButton = the site switches its button off while it looks the account up, and a press then is
// lost, so wait for the button before every press and before typing.
// emptyAtOnce = the site copies the password the moment the button is pressed, so the box can be
// emptied straight away. Apple reads it a little later, so there it waits for the outcome.
const FILL_FORMS = {
  apple: {
    account: ['#account_name_text_field'],
    password: ['#password_text_field'],
    submit: ['#sign-in'],
    error: ['#errMsg', '.form-message-wrapper .form-message', '.pop-container.error', '[role="alert"]'],
    code: ['.form-security-code-inputs', 'input.form-security-code-input', '#char0', '.verify-device', '.verify-phone', '.trusteddevice'],
    check: [],
    waitButton: false,
    emptyAtOnce: false,
  },
  zoho: {
    account: ['#login_id'],
    password: ['#password'],
    submit: ['#nextbtn'],
    error: ['#password_container .errorlabel', '#login_id_container .errorlabel'],
    // All of these sit in the page from the start, hidden; only a shown one counts.
    code: ['#mfa_totp_container', '#mfa_otp_container', '#mfa_email_container', '#mfa_device_container', '#mfa_pin_container', '#mfa_scanqr_container', '#yubikey_container', '#otp_container'],
    check: ['#captcha_container', '#problemsignin_container', '#recovery_container', '#restict_signin',   // Zoho's spelling
      '.password_expiry_container', '.terminate_session_container', '.sim-inactive-block-container'],
    waitButton: true,
    emptyAtOnce: true,
  },
};

function fillFind(doc, names) {
  for (const sel of names) { const el = doc.querySelector(sel); if (el) return el; }
  return null;
}

// Can a person see this right now? Sites keep the password box and the code screens in the page
// before it is their turn (faded, or full size inside a box collapsed to nothing), so every way
// of hiding counts.
function fillShown(el, win) {
  if (!el) return false;
  if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
  for (let node = el, hops = 0; node && hops < 12; node = node.parentElement, hops++) {
    if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return false;
    if (win && typeof win.getComputedStyle === 'function') {
      const style = win.getComputedStyle(node);
      if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)) return false;
      if (style && node !== el && fillClips(style) && typeof node.getBoundingClientRect === 'function') {
        const outer = node.getBoundingClientRect();
        if (outer.width < 2 || outer.height < 2) return false;
      }
    }
  }
  if (typeof el.getBoundingClientRect === 'function') { const box = el.getBoundingClientRect(); if (box.width < 2 || box.height < 2) return false; }
  return true;
}

function fillClips(style) {
  return ['overflow', 'overflowX', 'overflowY'].some((k) => /hidden|clip/.test(style[k] || ''));
}

// Shown, and ready to be typed in.
function fillVisible(el, win) {
  return !!el && !el.disabled && !(el.tabIndex < 0) && fillShown(el, win);
}

function fillSetValue(win, el, value) {
  // These forms are framework apps: they only notice a value set through the real setter
  // followed by the events a keyboard would cause.
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set;
  el.focus();
  setter.call(el, value);
  el.dispatchEvent(new win.Event('input', { bubbles: true }));
  el.dispatchEvent(new win.Event('change', { bubbles: true }));
}

function fillHasForm(form, doc) {
  // The account box and the button are enough: the password box may only appear after Continue.
  return !!(fillFind(doc, form.account) && fillFind(doc, form.submit));
}

// After a fill: is the password box still sitting there, open?
function fillStillAsking(form, win, doc) {
  return fillVisible(fillFind(doc, form.password), win);
}

// Take the password back out of the page. A filled box is one click on a "show password" eye away
// from being readable. No focus: the owner may already be typing a code somewhere else.
function fillEmpty(form, win, doc) {
  const el = fillFind(doc, form.password);
  if (!el || !el.value) return;
  Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set.call(el, '');
  el.dispatchEvent(new win.Event('input', { bubbles: true }));
  el.dispatchEvent(new win.Event('change', { bubbles: true }));
}

// An error counts even when it is faded, tiny or for screen readers only: a missed refusal would
// end as "done". (Typing uses the strict test instead, where a hidden box must not count.)
function fillHasError(form, doc) {
  return form.error.some((sel) => {
    const el = doc.querySelector(sel);
    return !!el && !!(el.textContent || '').trim() && (typeof el.getClientRects !== 'function' || el.getClientRects().length > 0);
  });
}

// What the page says now: 'needs-code', 'refused', 'needs-check' (a picture check or another
// screen in the way), or null.
function fillOutcome(form, win, doc) {
  const shown = (sel) => fillShown(doc.querySelector(sel), win);
  if (form.code.some(shown)) return 'needs-code';
  if (fillHasError(form, doc)) return 'refused';
  if (form.check.some(shown)) return 'needs-check';
  return null;
}

// Why a fill stopped: a word from this list, never words from the page (the page could hold the
// account name or the password, and the reason ends up in the log). lib/holder.mjs has the
// sentence for each one.
const FILL_BLOCKED = { refused: 'no-form:error-shown', 'needs-code': 'no-form:code-shown', 'needs-check': 'no-form:check-shown' };

// Returns 'submitted' or 'no-form:<why>'. wait(ms) is injected so tests do not sleep.
// onPage: still on the sign-in page? late: has too much real time gone by? (A tab in the
// background gets its timers slowed to one a minute, so counting turns is not enough.) Both are
// asked right before every press and right before the password goes in.
async function fillSignIn(form, win, doc, login, wait, { onPage, late }) {
  const halt = () => (!onPage() ? 'no-form:left-page' : late() ? 'no-form:too-slow' : null);
  const button = () => fillFind(doc, form.submit);
  const buttonOff = () => form.waitButton && !!(button() || {}).disabled;
  const buttonOn = async () => { for (let i = 0; i < 20 && buttonOff() && !halt(); i++) await wait(250); };

  let stop = halt();
  if (stop) return stop;
  const account = fillFind(doc, form.account);
  let password = fillFind(doc, form.password);
  if (!account) return 'no-form:no-account-box';
  if (password && password.type !== 'password') return 'no-form:odd-password-box';
  if (account.value !== login.username) {
    // Never put this password next to somebody else's account: if the box cannot be changed, stop.
    if (!fillVisible(account, win)) return 'no-form:other-account';
    fillSetValue(win, account, login.username);
  }
  if (!fillVisible(password, win)) {
    await buttonOn();
    if ((stop = halt())) return stop;
    const next = button();
    if (!next) return 'no-form:no-button';
    if (buttonOff()) return 'no-form:button-off';
    next.click();
    for (let i = 0; i < 40; i++) {            // up to 10 seconds for the password box to open
      await wait(250);
      if ((stop = halt())) return stop;
      password = fillFind(doc, form.password);
      if (password && password.type !== 'password') return 'no-form:odd-password-box';
      if (fillVisible(password, win)) break;
      const early = fillOutcome(form, win, doc);
      if (early) return FILL_BLOCKED[early];
    }
    if (!fillVisible(password, win)) return 'no-form:password-never-opened';
  }
  await buttonOn();
  // An old error, a code screen or a picture check already on the page: stop. Read after the
  // fill, an old error would look like a refusal of this password.
  const blocked = fillOutcome(form, win, doc);
  if (blocked) return FILL_BLOCKED[blocked];
  password = fillFind(doc, form.password);
  if (!password || password.type !== 'password' || !fillVisible(password, win)) return 'no-form:password-gone';
  if ((fillFind(doc, form.account) || {}).value !== login.username) return 'no-form:other-account';
  if ((stop = halt())) return stop;
  fillSetValue(win, password, login.password);
  await buttonOn();
  const submit = button();
  stop = halt() || (!submit ? 'no-form:no-button' : buttonOff() ? 'no-form:button-off' : null);
  if (stop) { fillEmpty(form, win, doc); return stop; }
  submit.click();
  if (form.emptyAtOnce) fillEmpty(form, win, doc);
  return 'submitted';
}
