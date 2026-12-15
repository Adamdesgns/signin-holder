// Which program is on the other end of a loopback connection to the holder.
// Used for the log, and to make sure the filler's calls really come from Microsoft Edge.
import { execFile } from 'node:child_process';

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 8000 }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });
}

// Pure, so the tests can feed it netstat text. The whole connection must match: the caller's
// port, the holder's port, an established state. More than one match (a second socket bound to
// the same port by a program trying to hide behind Edge) means "cannot tell", which is a no.
export function pidFromNetstat(text, remotePort, localPort) {
  const want = new RegExp(`^\\s*TCP\\s+127\\.0\\.0\\.1:${Number(remotePort)}\\s+127\\.0\\.0\\.1:${Number(localPort)}\\s+ESTABLISHED\\s+(\\d+)\\s*$`);
  const anyOnPort = new RegExp(`^\\s*TCP\\s+\\S+:${Number(remotePort)}\\s`);
  const lines = String(text).split(/\r?\n/);
  const hits = lines.map((l) => want.exec(l)).filter(Boolean);
  if (hits.length !== 1) return null;
  if (lines.filter((l) => anyOnPort.test(l)).length !== 1) return null;
  const pid = Number(hits[0][1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export async function peerProcess(remotePort, localPort) {
  try {
    const pid = pidFromNetstat(await run('netstat', ['-ano', '-p', 'TCP']), remotePort, localPort);
    if (!pid) return null;
    const out = (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$p = Get-Process -Id ${pid}; $p.ProcessName + '|' + $p.Path`])).trim();
    const cut = out.indexOf('|');
    if (cut < 1) return null;
    return { pid, image: out.slice(0, cut) + '.exe', path: out.slice(cut + 1) || null };
  } catch {
    return null;
  }
}

// Is that the real Microsoft Edge, from the folder only an administrator can change?
// A program merely NAMED msedge.exe somewhere else, or the WebView2 runtime, does not pass.
const EDGE_PATHS = new Set([
  'c:\\program files (x86)\\microsoft\\edge\\application\\msedge.exe',
  'c:\\program files\\microsoft\\edge\\application\\msedge.exe',
]);
export function isRealEdge(peer) {
  return !!peer && typeof peer.path === 'string' && EDGE_PATHS.has(peer.path.trim().toLowerCase());
}
