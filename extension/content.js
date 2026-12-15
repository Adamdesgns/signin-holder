// Runs only inside Apple's sign-in frame (Edge enforces the address from manifest.json).
// It makes a one-time key for one request, and that key never leaves this frame's memory.
// The password exists here only between opening the sealed fill and typing it into the form.
(() => {
  const site = SIGNIN_SITES.apple;
  if (location.origin !== site.fillOrigin) return;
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

  let mine = null;       // { id, keyPair } for the request this frame offered a key for
  let busy = false;
  const used = new Set();

  async function finish(id, result) { await ask('result', { id, result }); }

  async function fill(id) {
    busy = true;
    let login = null;
    try {
      const taken = await ask('take', { id });
      if (!taken || !taken.sealed) return;
      try { login = await openSealed(mine.keyPair.privateKey, id, site.id, taken.sealed); }
      catch { await finish(id, 'cannot-open'); return; }
      const step = await fillSignIn(window, document, login, sleep);
      login = null;
      await finish(id, step);                       // 'submitted' or 'no-form'
      if (step !== 'submitted') return;
      // Watch this frame for 30 seconds. Only bad news is reported: a refusal, a code prompt, or
      // the box still sitting there. A frame that goes away says nothing; the holder treats
      // "submitted and no refusal" as done, and never guesses success from a page closing.
      for (let i = 0; i < 60; i++) {
        await sleep(500);
        const outcome = fillOutcome(document);
        if (outcome) { await finish(id, outcome); return; }
      }
      if (fillStillAsking(window, document)) await finish(id, 'unclear');
    } finally { login = null; mine = null; busy = false; }
  }

  async function loop() {
    for (;;) {
      await sleep(mine ? 1500 : 3000);
      if (busy || !fillHasForm(document)) continue;
      const answer = await ask('pending', {});
      const req = answer && answer.request;
      if (!req) { mine = null; continue; }
      if (req.state === 'opening' && !used.has(req.id)) {
        used.add(req.id);
        const keyPair = await makeFillerKeyPair();
        const ok = await ask('offer', { id: req.id, pub: await exportPub(keyPair.publicKey) });
        mine = ok && ok.ok ? { id: req.id, keyPair } : null;
      } else if (req.state === 'approved' && mine && mine.id === req.id) {
        await fill(req.id);
      } else if (mine && mine.id !== req.id) mine = null;
    }
  }
  loop();
})();
