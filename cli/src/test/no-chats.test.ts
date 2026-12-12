// On a machine with no chats of its own (the hub's assistant container), chat commands need a device named.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'main.js');

function otto(toml: string, ...args: string[]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-nochats-'));
  fs.writeFileSync(path.join(home, 'config.toml'), toml);
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, HOME: home, OTTO_CONFIG: path.join(home, 'config.toml') }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

const HUB = '[device]\nname = "hub"\nlocal_port = 1\nchats = false\n';

test('the hub\'s container: local chat verbs say to name a device', () => {
  for (const args of [['sessions', 'list'], ['sessions', 'send', 'abc', 'hi'], ['sessions', 'start', 'do it'], ['sessions', 'messages', 'abc'], ['sessions', 'list', '--device', 'hub']]) {
    const r = otto(HUB, ...args);
    assert.notEqual(r.code, 0, args.join(' '));
    assert.match(r.out, /hub has no chats of its own: name a device \(--device <name>/, args.join(' '));
  }
});

test('with a device named it goes to the relay (here: none, so it fails differently)', () => {
  const r = otto(HUB, 'sessions', 'list', '--device', 'devbox');
  assert.doesNotMatch(r.out, /no chats of its own/);
});
