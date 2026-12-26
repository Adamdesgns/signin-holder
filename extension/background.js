// The filler's messenger. Content scripts on an https page cannot call 127.0.0.1 themselves, so
// they ask this worker, which checks who is asking and passes the call to the holder's local
// door. It never sees a password: sealed fills pass through it still sealed.
importScripts('sites.js');

const ROUTES = { pending: '/ext/pending', offer: '/ext/offer', take: '/ext/take', result: '/ext/result' };

async function call(path, body) {
  const res = await fetch(SIGNIN_HOLDER + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signin-holder': '1' },
    body: JSON.stringify(body),
  });
  return res.ok ? res.json() : { error: (await res.json().catch(() => ({}))).error || 'HTTP ' + res.status };
}

const hello = () => call('/ext/hello', {}).catch(() => {});
chrome.runtime.onInstalled.addListener(hello);
chrome.runtime.onStartup.addListener(hello);

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !msg || !ROUTES[msg.t]) return false;
  if (msg.t === 'pending' && !sender.tab && sender.url && sender.url.startsWith(chrome.runtime.getURL(''))) {
    // The popup's check: is the holder running, and does it recognise this Edge?
    call('/ext/hello', {}).then((a) => reply({ up: true, known: !a.error }), () => reply({ up: false, known: false }));
    return true;
  }
  const site = SIGNIN_SITES[msg.site];
  // sender.origin is filled in by Edge, not by the page: the frame really is on the site's address.
  if (!site || sender.origin !== site.fillOrigin || !sender.tab) return false;
  // Same for the page: on an address that also serves account settings, only the sign-in page may ask.
  if (site.fillPath && new URL(sender.url || 'about:blank').pathname !== site.fillPath) return false;
  const parents = Array.isArray(msg.ancestors) ? msg.ancestors : [];
  if (!parents.every((o) => o === site.fillOrigin || site.parents.includes(o))) return false;
  const body = msg.t === 'pending' ? { site: site.id, pub: msg.pub }
    : msg.t === 'offer' ? { site: site.id, id: msg.id, pub: msg.pub }
    : msg.t === 'take' ? { site: site.id, id: msg.id }
    : { site: site.id, id: msg.id, result: msg.result };
  call(ROUTES[msg.t], body).then(reply, () => reply(null));
  return true;
});
