// The two doors. Local door: 127.0.0.1 only, for sessions (through cli.mjs) and the Edge filler.
// Phone door: a separate port that Tailscale's HTTPS address points at; it has the approval page
// and nothing else. Neither door has a route that returns a password. While the owner's approval for
// the day is on, a fill leaves only through /ext/take, sealed to a key made by the page that asked.

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HolderError } from './holder.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BODY = 64 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function send(res, status, body, headers = {}) {
  const text = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' || Buffer.isBuffer(body) ? 'text/plain; charset=utf-8' : 'application/json',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    ...headers,
  });
  res.end(text);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return reject(new HolderError(415, 'send JSON'));
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new HolderError(413, 'too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      let data;
      try { data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return reject(new HolderError(400, 'bad JSON')); }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return reject(new HolderError(400, 'send a JSON object'));
      resolve(data);
    });
    req.on('error', reject);
  });
}

function guard(handler, onError) {
  return async (req, res) => {
    try { await handler(req, res); } catch (err) {
      if (err instanceof HolderError) return send(res, err.status, { error: err.message });
      onError?.(err);
      send(res, 500, { error: 'internal error' });
    }
  };
}

// ---- local door ------------------------------------------------------------------------
// isEdge(peer): true only if that process is the real Microsoft Edge. The header and Origin checks
// below stop web pages, but any local program can send those headers; what a local program
// cannot fake without writing its own tooling is being Edge. Every /ext call is checked this way.
// (Not "the same process as the offer": Edge makes all its network calls from one shared helper
// process, so that would prove nothing more and would break if the helper restarted.)
export function localDoor({ holder, port, extensionOrigin, peerProcess = async () => null, isEdge = async () => false, remember = true }) {
  // Finding the caller starts two programs, and an open sign-in page asks every few seconds for up to
  // two hours. A connection cannot change hands, so the answer is kept for as long as it stays open.
  const known = new WeakMap();
  const who = async (req) => {
    if (remember && known.has(req.socket)) return known.get(req.socket);
    const peer = await peerProcess(req.socket.remotePort, port);
    if (peer) known.set(req.socket, peer);
    return peer;
  };
  const edgePid = async (req) => {
    const peer = await who(req);
    if (!peer || !Number.isInteger(peer.pid) || String(peer.image || '').toLowerCase() !== 'msedge.exe') throw new HolderError(403, 'only Edge may do this');
    if (!(await isEdge(peer))) throw new HolderError(403, 'only the real Edge may do this');
    return peer.pid;
  };
  const host = `127.0.0.1:${port}`;
  return http.createServer(guard(async (req, res) => {
    if (!LOOPBACK.has(req.socket.remoteAddress)) return send(res, 403, { error: 'local only' });
    if (req.headers.host !== host) return send(res, 403, { error: 'wrong host' });           // stops DNS rebinding
    if (req.headers['x-signin-holder'] !== '1') return send(res, 403, { error: 'missing header' }); // a web page cannot add it without asking
    const url = new URL(req.url, 'http://' + host);
    const path = url.pathname;
    const origin = req.headers.origin;
    const isExt = path.startsWith('/ext/');
    if (isExt ? origin !== extensionOrigin : origin !== undefined) return send(res, 403, { error: 'wrong origin' });

    if (req.method === 'GET' && path === '/sites') return send(res, 200, { sites: holder.listSites() });
    let m;
    if (req.method === 'GET' && (m = /^\/request\/([A-Za-z0-9_-]{10,64})$/.exec(path))) return send(res, 200, holder.requestStatus(m[1]));
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    const body = await readJson(req);
    if (path === '/request') {
      const peer = await who(req);
      const asker = { pid: peer?.pid ?? null, program: peer?.image ?? null, claimedPid: Number.isInteger(body.pid) ? body.pid : null };
      const made = holder.createRequest({ site: body.site, session: body.session, asker });
      return send(res, made.id && !made.joined ? 201 : 200, made);
    }
    if (path === '/enroll') {
      const peer = await who(req);
      return send(res, 201, holder.openEnroll(body.site, { pid: peer?.pid ?? null, program: peer?.image ?? null }));
    }
    if (path === '/ext/hello') {
      // The filler says hello when it loads and when its popup opens. Nothing is handed out;
      // the log shows whether this PC recognises the caller as the real Edge.
      const peer = await who(req);
      const ok = !!peer && String(peer.image || '').toLowerCase() === 'msedge.exe' && (await isEdge(peer));
      holder.log(ok ? 'filler.hello' : 'filler.hello.refused', { pid: peer?.pid ?? null, program: peer?.image ?? null, path: peer?.path ?? null });
      return send(res, ok ? 200 : 403, ok ? { ok: true } : { error: 'only the real Edge may do this' });
    }
    if (path === '/ext/pending') {
      const pending = holder.extPending(String(body.site || ''), typeof body.pub === 'string' ? body.pub : null);
      if (pending) await edgePid(req);            // a request id is only told to Edge
      return send(res, 200, { request: pending });
    }
    if (path === '/ext/offer' || path === '/ext/take' || path === '/ext/result') {
      const pid = await edgePid(req);
      holder.extCheckSite(body.id, body.site);    // one site's page may not answer for another site's request
      if (path === '/ext/offer') return send(res, 200, await holder.extOffer(body.id, body.pub, pid));
      if (path === '/ext/take') return send(res, 200, holder.extTake(body.id, pid));
      return send(res, 200, holder.extResult(body.id, body.result, pid));
    }
    return send(res, 404, { error: 'not found' });
  }, (err) => holder.log('error.local', { detail: String(err?.message || err).slice(0, 160) })));
}

// ---- phone door ------------------------------------------------------------------------
const STATIC = {
  '/app.js': ['phone/app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['phone/style.css', 'text/css; charset=utf-8'],
  '/envelope.mjs': ['lib/envelope.mjs', 'text/javascript; charset=utf-8'],
};
const PAGE_HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
};

export function phoneDoor({ holder, port, publicOrigin }) {
  const publicHost = new URL(publicOrigin).host;
  const hosts = new Set([publicHost, `127.0.0.1:${port}`]);
  return http.createServer(guard(async (req, res) => {
    if (!hosts.has(req.headers.host)) return send(res, 403, { error: 'wrong host' });
    const path = new URL(req.url, 'http://x').pathname;
    let m;
    if (req.method === 'GET') {
      if (path === '/' || /^\/(r|e)\/[A-Za-z0-9_-]{10,64}$/.test(path)) {
        return send(res, 200, readFileSync(join(ROOT, 'phone/index.html')), { 'content-type': 'text/html; charset=utf-8', ...PAGE_HEADERS });
      }
      if (Object.hasOwn(STATIC, path)) return send(res, 200, readFileSync(join(ROOT, STATIC[path][0])), { 'content-type': STATIC[path][1], ...PAGE_HEADERS });
      if (path === '/api/day') return send(res, 200, holder.dayView());
      if ((m = /^\/api\/r\/([A-Za-z0-9_-]{10,64})$/.exec(path))) return send(res, 200, holder.phoneView(m[1]));
      if ((m = /^\/api\/e\/([A-Za-z0-9_-]{10,64})$/.exec(path))) return send(res, 200, holder.enrollInfo(m[1], true));
      return send(res, 404, { error: 'not found' });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'not allowed' });
    if (req.headers.origin !== publicOrigin) return send(res, 403, { error: 'wrong origin' });   // only our own page may post
    const body = await readJson(req);
    if ((m = /^\/api\/r\/([A-Za-z0-9_-]{10,64})\/deny$/.exec(path))) return send(res, 200, holder.phoneDeny(m[1]));
    if (path === '/api/day/begin') return send(res, 200, holder.dayBegin());
    if (path === '/api/day/stop') return send(res, 200, holder.dayStop());
    if (path === '/api/day/assert') return send(res, 200, await holder.dayAssert(body.id, body));
    if (path === '/api/day/sealed') return send(res, 200, await holder.daySealed(body.id, body));
    if ((m = /^\/api\/e\/([A-Za-z0-9_-]{10,64})\/(passkey|save)$/.exec(path))) {
      if (m[2] === 'passkey') return send(res, 200, holder.enrollPasskey(m[1], body));
      return send(res, 200, holder.enrollSave(m[1], body));
    }
    return send(res, 404, { error: 'not found' });
  }, (err) => holder.log('error.phone', { detail: String(err?.message || err).slice(0, 160) })));
}
