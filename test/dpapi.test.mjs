import test from 'node:test';
import assert from 'node:assert/strict';
import { dpapi, plainWrap } from '../lib/dpapi.mjs';

test('Windows DPAPI wraps and unwraps the locked blob', { skip: process.platform !== 'win32' }, () => {
  const blob = Buffer.from(JSON.stringify({ v: 1, iv: 'abc', ct: 'already-locked-by-the-phone' }));
  const wrapped = dpapi.wrap(blob);
  assert.ok(!wrapped.includes(Buffer.from('already-locked')));
  assert.deepEqual(dpapi.unwrap(wrapped), blob);
  assert.throws(() => dpapi.unwrap(Buffer.from('not a dpapi blob')));
});

test('the dev wrapper refuses bytes it did not wrap', () => {
  assert.deepEqual(plainWrap.unwrap(plainWrap.wrap(Buffer.from('x'))), Buffer.from('x'));
  assert.throws(() => plainWrap.unwrap(Buffer.from('nope-nope')));
});
