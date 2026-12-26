// Runs only on a listed site's sign-in address (Edge enforces the addresses in manifest.json).
// It makes a one-time key for one request, and that key never leaves this frame's memory.
// The password exists here only between opening the sealed fill and typing it into the form.
(() => {
  const site = Object.values(SIGNIN_SITES).find((s) => s.fillOrigin === location.origin);
  const form = site && Object.hasOwn(FILL_FORMS, site.id) ? FILL_FORMS[site.id] : null;
  if (!form) return;
  const onPage = () => !site.fillPath || location.pathname === site.fillPath;
  if (!onPage()) return;
  const ancestors = Array.from(location.ancestorOrigins || []);
  if (!ancestors.every((o) => o === site.fillOrigin || site.parents.includes(o))) return;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ask = (t, body) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ t, site: site.id, ancestors, ...body }, (answer) => {
        resolve(chrome.runtime.lastError ? null : answer);
      });
    } catch { resolve(null); }
  });

  // The holder gives up on a fill after 150 seconds, so nothing may be typed or pressed long after
  // the take. Real time, because a background tab's timers can run a minute apart.
  const FILL_MS = 40_000;
  const WATCH_MS = 30_000;

  let mine = null;       // { id, keyPair, pub } for the request this frame offered a key for
  let busy = false;
  const used = new Set();

  async function finish(id, result) { await ask('result', { id, result }); }

  async function fill(id) {
    busy = true;
    let login = null;
    let filled = false;
    const began = Date.now();
    try {
      const taken = await ask('take', { id });
      if (!taken || !taken.sealed) return;
      try { login = await openSealed(mine.keyPair.privateKey, id, site.id, taken.sealed); }
      catch { await finish(id, 'cannot-open'); return; }
      const late = () => Date.now() - began > FILL_MS;
      const step = await fillSignIn(form, window, document, login, sleep, { onPage, late });
      login = null;
      filled = step === 'submitted';
      await finish(id, step);                       // 'submitted' or 'no-form:<why>'
      if (step !== 'submitted') return;
      // Watch this frame for 30 seconds. Only bad news is reported: a refusal, a code prompt, a
      // picture check, or the box still sitting there. A frame that goes away says nothing; the
      // holder treats "submitted and no refusal" as done, and never guesses success from a page
      // closing. The password comes out of the box before anything is reported.
      for (const until = Date.now() + WATCH_MS; Date.now() < until;) {
        await sleep(500);
        const outcome = fillOutcome(form, window, document);
        if (outcome) { fillEmpty(form, window, document); await finish(id, outcome); return; }
      }
      const asking = fillStillAsking(form, window, document);
      fillEmpty(form, window, document);
      if (asking) await finish(id, 'unclear');
    } finally {
      if (filled) fillEmpty(form, window, document);   // whatever happened above, not left behind
      login = null; mine = null; busy = false;
    }
  }

  async function loop() {
    for (;;) {
      await sleep(mine ? 1500 : 3000);
      if (busy || !onPage() || !fillHasForm(form, document)) continue;
      const answer = await ask('pending', { pub: mine ? mine.pub : null });
      // No answer, or an error, says nothing about the request. Keep the key: the wait can be two hours.
      if (!answer || answer.error) continue;
      const req = answer.request;
      if (!req) { mine = null; continue; }
      // "opening" for a request this page had a key for: its place was lost, so it may offer again.
      if (req.state === 'opening' && mine && mine.id === req.id) { mine = null; used.delete(req.id); }
      if (req.state === 'opening' && !used.has(req.id)) {
        used.add(req.id);
        const keyPair = await makeFillerKeyPair();
        const pub = await exportPub(keyPair.publicKey);
        const ok = await ask('offer', { id: req.id, pub });
        mine = ok && ok.ok ? { id: req.id, keyPair, pub } : null;
        if (!mine) used.delete(req.id);          // the answer got lost: try again when the holder asks
      } else if (req.state === 'approved' && mine && mine.id === req.id) {
        await fill(req.id);
      } else if (mine && mine.id !== req.id) mine = null;
    }
  }
  loop();
})();
