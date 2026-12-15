// Dev only: puts a made-up login and one waiting request into the DEV holder (node holder.mjs --dev)
// so the phone page can be looked at without a phone. Uses the test stand-ins; nothing real.
import { softPhone, enrol, fillerOffer, TEST_USER } from '../test/helpers.mjs';
import { PORTS, EXTENSION_ORIGIN } from '../lib/ports.mjs';

const L = `http://127.0.0.1:${PORTS.dev.local}`; const P = `http://127.0.0.1:${PORTS.dev.phone}`;
const publicOrigin = `http://localhost:${PORTS.dev.phone}`;
const http = async (base, path, body, headers) => {
  const res = await fetch(base + path, { method: body !== undefined ? 'POST' : 'GET', headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch {}
  return { status: res.status, data, text };
};
const r = {
  publicOrigin,
  session: (path, body) => http(L, path, body, { 'x-signin-holder': '1' }),
  ext: (path, body) => http(L, path, body, { 'x-signin-holder': '1', origin: EXTENSION_ORIGIN }),
  phoneGet: (path) => http(P, path),
  phonePost: (path, body) => http(P, path, body, { origin: publicOrigin }),
};
const phone = softPhone();
const sites = (await r.session('/sites')).data.sites;
if (!sites[0].enrolled) console.log('enrol:', (await enrol(r, phone, { username: TEST_USER })).status);
const asked = await r.session('/request', { site: 'apple', session: process.argv[2] || 'TestFlight upload session' });
if (asked.status !== 201) { console.log('ask failed:', asked.text); process.exit(1); }
await fillerOffer(r);
console.log(publicOrigin + '/r/' + asked.data.id);
const again = await r.session('/enroll', { site: 'apple' });
console.log(again.data.url);
