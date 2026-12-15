// What the filler does to Apple's sign-in form. Plain functions that take the document, so the
// tests can run them against a stand-in page. Fails closed: if a field is not where it should
// be, nothing is typed and the answer is 'no-form'.

const FILL_SELECTORS = {
  // Exact names only. A loose match ("any email box", "any submit button") could act on a
  // recovery or forgot-password form. If Apple renames these, the filler stops with 'no-form'.
  account: ['#account_name_text_field'],
  password: ['#password_text_field'],
  submit: ['#sign-in'],
  error: ['#errMsg', '.form-message-wrapper .form-message', '.pop-container.error', '[role="alert"]'],
  code: ['.form-security-code-inputs', 'input.form-security-code-input', '#char0', '.verify-device', '.verify-phone', '.trusteddevice'],
};

function fillFind(doc, names) {
  for (const sel of names) { const el = doc.querySelector(sel); if (el) return el; }
  return null;
}

// Can a person see and type in this box right now? Apple keeps the password box in the page
// before it is its turn (off the tab order, faded or collapsed), so every way of hiding counts.
function fillVisible(el, win) {
  if (!el || el.disabled) return false;
  if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
  if (el.tabIndex < 0) return false;
  for (let node = el, hops = 0; node && hops < 12; node = node.parentElement, hops++) {
    if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return false;
    if (win && typeof win.getComputedStyle === 'function') {
      const style = win.getComputedStyle(node);
      if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)) return false;
    }
  }
  if (typeof el.getBoundingClientRect === 'function') { const box = el.getBoundingClientRect(); if (box.width < 2 || box.height < 2) return false; }
  return true;
}

function fillSetValue(win, el, value) {
  // Apple's form is a framework app: it only notices a value set through the real setter
  // followed by the events a keyboard would cause.
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set;
  el.focus();
  setter.call(el, value);
  el.dispatchEvent(new win.Event('input', { bubbles: true }));
  el.dispatchEvent(new win.Event('change', { bubbles: true }));
}

function fillHasForm(doc) {
  // The Apple ID box and the button are enough: the password box may only appear after Continue.
  return !!(fillFind(doc, FILL_SELECTORS.account) && fillFind(doc, FILL_SELECTORS.submit));
}

// After a fill: is the password box still sitting there, open?
function fillStillAsking(win, doc) {
  return fillVisible(fillFind(doc, FILL_SELECTORS.password), win);
}

function fillOutcome(doc) {
  const code = fillFind(doc, FILL_SELECTORS.code);
  if (code && (typeof code.getClientRects !== 'function' || code.getClientRects().length)) return 'needs-code';
  for (const sel of FILL_SELECTORS.error) {
    const el = doc.querySelector(sel);
    if (el && (el.textContent || '').trim() && (typeof el.getClientRects !== 'function' || el.getClientRects().length)) return 'refused';
  }
  return null;
}

// Returns 'submitted' or 'no-form'. wait(ms) is injected so tests do not sleep.
async function fillSignIn(win, doc, login, wait) {
  const account = fillFind(doc, FILL_SELECTORS.account);
  let password = fillFind(doc, FILL_SELECTORS.password);
  if (!account || (password && password.type !== 'password')) return 'no-form';
  if (account.value !== login.username) {
    // Never put this password next to somebody else's Apple ID: if the box cannot be changed, stop.
    if (!fillVisible(account, win)) return 'no-form';
    fillSetValue(win, account, login.username);
  }
  if (!fillVisible(password, win)) {
    const next = fillFind(doc, FILL_SELECTORS.submit);
    if (!next) return 'no-form';
    next.click();
    for (let i = 0; i < 40; i++) {            // up to 10 seconds for the password box to open
      await wait(250);
      password = fillFind(doc, FILL_SELECTORS.password);
      if (password && password.type !== 'password') return 'no-form';
      if (fillVisible(password, win)) break;
      if (fillOutcome(doc)) return 'no-form';
    }
    if (!fillVisible(password, win)) return 'no-form';
  }
  if (fillFind(doc, FILL_SELECTORS.account).value !== login.username) return 'no-form';
  fillSetValue(win, password, login.password);
  const submit = fillFind(doc, FILL_SELECTORS.submit);
  if (!submit) { fillSetValue(win, password, ''); return 'no-form'; }
  submit.click();
  return 'submitted';
}
