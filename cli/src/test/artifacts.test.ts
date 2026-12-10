// otto artifact get: which artifact and version an id or link names.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { artifactRef } from '../artifacts.js';

test('artifactRef: an id, a link, a link to a version', () => {
  assert.deepEqual(artifactRef('nMYg9sC6QFqG6kiK9mhBKw'), { id: 'nMYg9sC6QFqG6kiK9mhBKw' });
  assert.deepEqual(artifactRef('https://artifacts.example.com/a/ab_c-1'), { id: 'ab_c-1', version: undefined });
  assert.deepEqual(artifactRef('https://artifacts.example.com/a/ab_c-1/v4'), { id: 'ab_c-1', version: 4 });
  assert.deepEqual(artifactRef('[t · HTML · v2](https://x/a/abc/v2)'.slice(16, -1)), { id: 'abc', version: 2 });
  assert.throws(() => artifactRef('../etc/passwd'));
});
