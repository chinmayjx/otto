// Remote Control servers (adapters/claude/servers.mjs): listed from Claude Code's pointers, started in tmux and
// stopped. A fake `claude` stands in (it records itself in the pointer and sleeps), on a tmux server of the test's own.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-servers-'));
const claudeDir = path.join(root, 'claude');
const folder = path.join(root, 'work', 'proj');
const other = path.join(root, 'work', 'gone');
const dirName = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-');
const pointer = (cwd: string) => path.join(claudeDir, 'projects', dirName(cwd), 'bridge-pointer.json');
const hasTmux = (() => { try { execFileSync('tmux', ['-V']); return true; } catch { return false; } })();
// The test's own tmux server, on a socket in its temp folder.
const sock = path.join(root, 'tmux.sock');
const tmux = (...args: string[]) => execFileSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

let servers: typeof import('@otto/cli/sessions');

before(async () => {
  fs.mkdirSync(folder, { recursive: true });
  for (const cwd of [folder, other]) fs.mkdirSync(path.dirname(pointer(cwd)), { recursive: true });
  fs.writeFileSync(pointer(folder), JSON.stringify({ sessionId: 'session_01Last', environmentId: 'env_1', source: 'standalone', pid: 999999 }));
  fs.writeFileSync(pointer(other), JSON.stringify({ sessionId: 'session_02', environmentId: 'env_2', source: 'standalone' }));
  fs.writeFileSync(path.join(root, 'claude.json'), JSON.stringify({ projects: { [folder]: {}, [other]: {} } }));
  // The fake: records its pid (and, on Linux, its start time) in its folder's pointer, as the real server does.
  const fake = path.join(root, 'fake-claude');
  fs.writeFileSync(fake, `#!/bin/sh
[ "$1" = remote-control ] || exit 2
f="${claudeDir}/projects/$(pwd | sed 's/[^A-Za-z0-9]/-/g')/bridge-pointer.json"
[ -n "$FAKE_FAIL" ] && { echo "Error: not signed in"; exit 1; }
start=$( [ -r /proc/$$/stat ] && awk '{print $22}' /proc/$$/stat || echo "")
env=$(sed 's/.*"environmentId":"\\([^"]*\\)".*/\\1/' "$f")
printf '{"sessionId":"session_01Last","environmentId":"%s","source":"standalone","pid":%s,"procStart":"%s"}' "$env" $$ "$start" > "$f"
exec sleep 600
`, { mode: 0o755 });
  Object.assign(process.env, {
    OTTO_CLAUDE_DIR: claudeDir, OTTO_CLAUDE_JSON: path.join(root, 'claude.json'), CLAUDE_BIN: fake,
    OTTO_TMUX_SOCKET: sock, OTTO_SERVER_START_MS: '5000',
  });
  servers = await import('@otto/cli/sessions');
});

after(() => {
  try { tmux('kill-server'); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
});

test('lists the folders that had a server, leaving out ones that are gone', async () => {
  const list = await servers.listServers();
  assert.deepEqual(list.map(s => s.cwd), [folder]);
  assert.equal(list[0].running, false);
  assert.equal(list[0].last, 'session_01Last');
});

test('starts a server in tmux as its device, and stops it', { skip: !hasTmux && 'no tmux' }, async () => {
  const up = await servers.startServer(folder);
  assert.equal(up.running, true);
  const p = JSON.parse(fs.readFileSync(pointer(folder), 'utf8'));
  assert.equal(p.environmentId, 'env_1');
  const name = tmux('ls', '-F', '#{session_name}').trim();
  assert.match(name, /^rcf-[0-9a-f]{10}$/);
  assert.equal((await servers.startServer(folder)).pid, up.pid, 'starting a running one leaves it be');
  const down = await servers.stopServer(folder);
  assert.equal(down.running, false);
});

test("says why a server didn't start", { skip: !hasTmux && 'no tmux' }, async () => {
  process.env.FAKE_FAIL = '1';
  try {
    await assert.rejects(servers.startServer(folder), /not signed in/);
  } finally {
    delete process.env.FAKE_FAIL;
  }
});

test('an unknown folder is refused', async () => {
  await assert.rejects(servers.startServer(path.join(root, 'nowhere')), /no Remote Control server has run/);
});
