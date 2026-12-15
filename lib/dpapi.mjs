// Wraps bytes with Windows DPAPI (current user). Only ever handed the blob the phone already
// locked, so nothing readable crosses the pipe to PowerShell, and nothing is on a command line.
import { spawnSync } from 'node:child_process';

const SCRIPT = (verb) => [
  'Add-Type -AssemblyName System.Security;',
  '$t=[Console]::In.ReadToEnd().Trim();',
  '$b=[Convert]::FromBase64String($t);',
  `$o=[Security.Cryptography.ProtectedData]::${verb}($b,$null,'CurrentUser');`,
  '[Console]::Out.Write([Convert]::ToBase64String($o))',
].join(' ');

function run(verb, buf) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT(verb)], {
    input: buf.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 20000,
  });
  if (r.status !== 0 || !r.stdout) throw new Error('DPAPI ' + verb + ' failed');
  return Buffer.from(r.stdout.trim(), 'base64');
}

export const dpapi = {
  wrap: (buf) => run('Protect', buf),
  unwrap: (buf) => run('Unprotect', buf),
};

// For tests and dev mode: no Windows call, marks the bytes so a mix-up is caught.
export const plainWrap = {
  wrap: (buf) => Buffer.concat([Buffer.from('DEV1'), buf]),
  unwrap: (buf) => {
    if (buf.subarray(0, 4).toString() !== 'DEV1') throw new Error('not a dev-wrapped blob');
    return buf.subarray(4);
  },
};
