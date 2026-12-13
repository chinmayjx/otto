// Remote Control servers (adapters/claude/servers.mjs): listed from Claude Code's pointers, started in tmux and
// stopped, and a new chat on one. A fake `claude` stands in (it records itself in the pointer and sleeps), on a tmux
// server of the test's own, and a fake claude.ai.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-servers-'));
const claudeDir = path.join(root, 'claude');
const folder = path.join(root, 'work', 'proj');
const other = path.join(root, 'work', 'gone');
const fresh = path.join(root, 'work', 'fresh');
const untrusted = path.join(root, 'work', 'untrusted');
const dirName = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-');
const pointer = (cwd: string) => path.join(claudeDir, 'projects', dirName(cwd), 'bridge-pointer.json');
const hasTmux = (() => { try { execFileSync('tmux', ['-V']); return true; } catch { return false; } })();
// The test's own tmux server, on a socket in its temp folder.
const sock = path.join(root, 'tmux.sock');
const tmux = (...args: string[]) => execFileSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

let servers: typeof import('@otto/cli/sessions');
let api: http.Server;
const calls: string[] = [];
const made: { url: string; body: any }[] = [];
const sleepers: ChildProcess[] = [];
let offline = false;

before(async () => {
  fs.mkdirSync(folder, { recursive: true });
  for (const cwd of [folder, other]) fs.mkdirSync(path.dirname(pointer(cwd)), { recursive: true });
  fs.writeFileSync(pointer(folder), JSON.stringify({ sessionId: 'session_01Last', environmentId: 'env_1', source: 'standalone', pid: 999999 }));
  fs.writeFileSync(pointer(other), JSON.stringify({ sessionId: 'session_02', environmentId: 'env_2', source: 'standalone' }));
  fs.writeFileSync(path.join(root, 'claude.json'), JSON.stringify({ projects: { [folder]: {}, [other]: {} }, oauthAccount: { organizationUuid: 'org-1' } }));
  // The fake: records its pid (and, on Linux, its start time) in its folder's pointer, as the real server does.
  const fake = path.join(root, 'fake-claude');
  fs.writeFileSync(fake, `#!/bin/sh
[ "$1" = remote-control ] || exit 2
f="${claudeDir}/projects/$(pwd | sed 's/[^A-Za-z0-9]/-/g')/bridge-pointer.json"
[ -n "$FAKE_FAIL" ] && { echo "Error: not signed in"; exit 1; }
# Claude's refusal for minutes after a server in the folder stopped: as many times as the file has lines.
if [ -s "${root}/busy" ]; then sed -i '1d' "${root}/busy"; echo "This folder is already served by a terminal \`claude remote-control\` on this device. Stop it first."; exit 1; fi
# A slow start (a Mac's first run of Claude after a restart): the run is counted, and takes 3 s to come up.
[ -f "${root}/slow" ] && { echo run >> "${root}/slow"; sleep 3; }
# A folder named "untrusted" asks Claude's trust question until ~/.claude.json says it's trusted.
case "$(pwd)" in */untrusted) grep -q '"hasTrustDialogAccepted": true' "${root}/claude.json" || { echo "Trust this folder? [y/N]"; exec sleep 600; } ;; esac
# A folder that never had a server: a new device, and the empty chat a new server opens with.
[ -f "$f" ] || { mkdir -p "$(dirname "$f")"; printf '{"sessionId":"session_05Opened","environmentId":"env_new","source":"standalone"}' > "$f"; }
start=$( [ -r /proc/$$/stat ] && awk '{print $22}' /proc/$$/stat || echo "")
env=$(sed 's/.*"environmentId":"\\([^"]*\\)".*/\\1/' "$f")
chat=$(sed 's/.*"sessionId":"\\([^"]*\\)".*/\\1/' "$f")
printf '{"sessionId":"%s","environmentId":"%s","source":"standalone","pid":%s,"procStart":"%s","dir":"%s"}' "$chat" "$env" $$ "$start" "$(pwd)" > "$f"
# The chat it brings back gets its Claude (here: this same process, recorded as the chat's).
mkdir -p "${claudeDir}/sessions"
printf '{"pid":%s,"procStart":"%s","sessionId":"u-1","bridgeSessionId":"%s","cwd":"%s","status":"idle"}' $$ "$start" "$chat" "$(pwd)" > "${claudeDir}/sessions/$$.json"
exec sleep 600
`, { mode: 0o755 });
  // A fake claude.ai: the chats, one chat's device, and taking a chat back (which gives it a Claude: a sleep).
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 't0k' } }));
  api = http.createServer((req, res) => {
    if (offline) return void req.socket.destroy();
    calls.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    const json = (b: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (req.url?.startsWith('/v1/sessions?')) return json({ data: [
      { id: 'session_01Last', title: 'Ship it', environment_id: 'env_1', session_status: 'idle', updated_at: new Date().toISOString() },
      { id: 'session_03Old', title: 'Pinned one', environment_id: 'env_3', updated_at: new Date().toISOString() },
      { id: 'session_09Other', title: 'Elsewhere', environment_id: 'env_9', updated_at: new Date().toISOString() }] });
    if (req.url === '/v1/sessions/session_01Last') return json({ environment_id: 'env_1' });
    if (req.url === '/v1/sessions/session_03Old') return json({ environment_id: 'env_3' });
    if (req.method === 'POST' && (req.url === '/v1/sessions' || req.url?.includes('/dust/generate_title_and_branch'))) {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        made.push({ url: req.url!, body: JSON.parse(body) });
        json(req.url === '/v1/sessions' ? { id: 'session_07New' } : { title: 'Named by claude.ai' });
      });
      return;
    }
    if (req.method === 'POST' && req.url?.endsWith('/archive')) return json({ session_status: 'archived' });
    if (req.url === '/v1/environments/env_1/bridge/reconnect') {
      const child = spawn('sleep', ['600'], { stdio: 'ignore', detached: true });
      sleepers.push(child);
      const st = fs.existsSync(`/proc/${child.pid}/stat`) ? fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8') : '';
      const procStart = st ? st.slice(st.lastIndexOf(') ') + 2).split(' ')[19] : '';
      fs.writeFileSync(path.join(claudeDir, 'sessions', `${child.pid}.json`),
        JSON.stringify({ pid: child.pid, procStart, sessionId: 'u-2', bridgeSessionId: 'session_01Last', cwd: folder, status: 'idle' }));
      return json({});
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise<void>(r => api.listen(0, '127.0.0.1', r));
  Object.assign(process.env, {
    OTTO_CLAUDE_DIR: claudeDir, OTTO_CLAUDE_JSON: path.join(root, 'claude.json'), CLAUDE_BIN: fake,
    OTTO_TMUX_SOCKET: sock, OTTO_SERVER_START_MS: '5000', OTTO_CHAT_OPEN_MS: '5000', OTTO_SERVER_BUSY_RETRY_MS: '200',
    XDG_STATE_HOME: path.join(root, 'state'),
    OTTO_CLAUDE_API: `http://127.0.0.1:${(api.address() as any).port}`,
  });
  servers = await import('@otto/cli/sessions');
});

after(() => {
  try { tmux('kill-server'); } catch {}
  for (const c of sleepers) c.kill();
  api?.close();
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

test("a start slower than the wait is left starting, and the next one waits on it", { skip: !hasTmux && 'no tmux' }, async () => {
  fs.writeFileSync(path.join(root, 'slow'), '');
  process.env.OTTO_SERVER_START_MS = '1000';
  try {
    await assert.rejects(servers.startServer(folder), /still starting after 1 s/);
  } finally {
    delete process.env.OTTO_SERVER_START_MS;
  }
  const up = await servers.startServer(folder);
  assert.equal(up.running, true);
  assert.equal(fs.readFileSync(path.join(root, 'slow'), 'utf8'), 'run\n', 'Claude was run once, not begun again');
  fs.rmSync(path.join(root, 'slow'));
  await servers.stopServer(folder);
});

test('an unknown folder is refused', async () => {
  await assert.rejects(servers.startServer(path.join(root, 'nowhere')), /no Remote Control server has run/);
});

test("a chat is brought back: its stopped server started with it, then asked to take it back", { skip: !hasTmux && 'no tmux' }, async () => {
  const up = await servers.openChat('session_01Last');
  assert.deepEqual([up.how, up.url], ['started', 'https://claude.ai/code/session_01Last']);
  assert.equal(JSON.parse(fs.readFileSync(pointer(folder), 'utf8')).sessionId, 'session_01Last');
  assert.equal((await servers.openChat('session_01Last')).how, 'live', 'a live chat is left as it is');
  // Its Claude gone, the server still up: claude.ai is asked to give the chat back to the server.
  for (const f of fs.readdirSync(path.join(claudeDir, 'sessions'))) fs.rmSync(path.join(claudeDir, 'sessions', f));
  assert.equal((await servers.openChat('session_01Last')).how, 'reconnected');
  assert.ok(calls.some(c => c.startsWith('POST /v1/environments/env_1/bridge/reconnect') && c.endsWith('Bearer t0k')));
  // In the list: claude.ai's title, its server's state; another machine's chat isn't here.
  const list = await servers.listSessions(0);
  const c = list.find(x => x.id === 'session_01Last');
  assert.deepEqual([c?.title, c?.server, c?.state, c?.cwd], ['Ship it', 'running', 'idle', folder]);
  assert.ok(!list.some(x => x.id === 'session_09Other'));
  await servers.stopServer(folder);
});

test('a chat of no server here is refused', async () => {
  await assert.rejects(servers.openChat('nope'), /a claude.ai chat id/);
});

test('a new chat in a folder that never had a server: one is made for it, the chat made on it, its own empty one archived', { skip: !hasTmux && 'no tmux' }, async () => {
  fs.mkdirSync(fresh, { recursive: true });
  const r = await servers.startSession({ agent: 'claude', cwd: fresh, text: 'Build the thing\nwith care', permissionMode: 'auto' });
  assert.deepEqual([r.agent, r.id, r.cwd, r.url, r.how], ['claude', 'session_07New', fresh, 'https://claude.ai/code/session_07New', 'server started']);
  assert.ok(tmux('ls').includes('rcf-' + crypto.createHash('sha1').update(fresh).digest('hex').slice(0, 10)), 'the server runs in its tmux session');
  assert.equal(made[0].body.first_session_message, 'Build the thing\nwith care');
  const create = made.find(m => m.url === '/v1/sessions')!.body;
  assert.equal(create.environment_id, 'env_new');
  assert.equal(create.title, 'Named by claude.ai');
  assert.deepEqual(create.events.map((e: any) => e.data.type), ['control_request', 'user']);
  assert.equal(create.events[0].data.request.mode, 'auto');
  assert.deepEqual(create.events[1].data.message, { role: 'user', content: 'Build the thing\nwith care' });
  assert.ok(calls.some(c => c.startsWith('POST /v1/sessions/session_05Opened/archive')), 'the server\'s own empty chat is archived');
  assert.ok(!calls.some(c => c.includes('session_07New/archive')));
  assert.equal(JSON.parse(fs.readFileSync(pointer(fresh), 'utf8')).sessionId, 'session_07New', 'the new chat is the one a restart brings back');
  // Again, with the server up: only the chat is made, nothing archived; a name given is its title.
  const before = calls.length;
  const again = await servers.startSession({ agent: 'claude', cwd: fresh, text: 'More', name: 'my name' });
  assert.equal(again.how, 'started');
  assert.equal(made.at(-1)!.body.title, 'my name');
  assert.ok(!calls.slice(before).some(c => c.includes('/archive')));
  await servers.stopServer(fresh);
});

test("a folder Claude doesn't trust: refused, unless the start says to trust it, which records it as Claude's dialog does", { skip: !hasTmux && 'no tmux' }, async () => {
  fs.mkdirSync(untrusted, { recursive: true });
  await assert.rejects(servers.startSession({ agent: 'claude', cwd: untrusted, text: 'go' }), /doesn't trust .*untrusted yet: start the chat with --trust/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'claude.json'), 'utf8')).projects[untrusted], undefined, 'nothing recorded without --trust');
  const r = await servers.startSession({ agent: 'claude', cwd: untrusted, text: 'go', trust: true });
  assert.equal(r.how, 'server started');
  assert.match(r.detail ?? '', /now trusts .*untrusted/);
  const json = JSON.parse(fs.readFileSync(path.join(root, 'claude.json'), 'utf8'));
  assert.equal(json.projects[untrusted].hasTrustDialogAccepted, true);
  assert.equal(json.oauthAccount.organizationUuid, 'org-1', 'the rest of the file is kept');
  await servers.stopServer(untrusted);
});

const kept = path.join(root, 'work', 'kept');
const record = () => JSON.parse(fs.readFileSync(path.join(root, 'state', 'otto', 'claude-servers.json'), 'utf8'));

test("a server stopped and its pointer gone: its chats still listed, and waking one starts it as the same device", { skip: !hasTmux && 'no tmux' }, async () => {
  fs.mkdirSync(kept, { recursive: true });
  fs.mkdirSync(path.dirname(pointer(kept)), { recursive: true });
  fs.writeFileSync(pointer(kept), JSON.stringify({ sessionId: 'session_03Old', environmentId: 'env_3', source: 'standalone', dir: kept }));
  assert.ok((await servers.listServers()).some(s => s.env === 'env_3'));
  assert.equal(record().env_3.cwd, kept, 'the device is written down when seen');
  fs.rmSync(pointer(kept));
  const rows = await servers.listServers();
  const s = rows.find(x => x.env === 'env_3');
  assert.deepEqual([s?.cwd, s?.running, s?.last], [kept, false, 'session_03Old'], 'listed from the record, as stopped');
  const c = (await servers.listSessions(0)).find(x => x.id === 'session_03Old');
  assert.deepEqual([c?.title, c?.server, c?.cwd], ['Pinned one', 'stopped', kept], 'its chats are still listed');
  const up = await servers.openChat('session_03Old');
  assert.equal(up.how, 'started');
  assert.equal(JSON.parse(fs.readFileSync(pointer(kept), 'utf8')).environmentId, 'env_3', 'woken as its own device, not a new one');
  await servers.stopServer(kept);
});

test("a new chat in a folder whose pointer holds a newer device: the old device's chats stay listed; a new chat goes to the folder's current one", { skip: !hasTmux && 'no tmux' }, async () => {
  // The pointer overwritten by another device (as a server made where the pointer was missing would)
  fs.writeFileSync(pointer(kept), JSON.stringify({ sessionId: 'session_04Newer', environmentId: 'env_4', source: 'standalone', dir: kept }));
  const rows = (await servers.listServers()).filter(x => x.cwd === kept);
  assert.deepEqual(rows.map(x => x.env).sort(), ['env_3', 'env_4']);
  assert.equal((await servers.listSessions(0)).find(x => x.id === 'session_03Old')?.server, 'stopped');
  const r = await servers.startSession({ agent: 'claude', cwd: kept, text: 'go' });
  assert.equal(made.at(-1)!.body.environment_id, 'env_4');
  assert.equal(r.how, 'server started');
  // env_3's chat can't be woken while env_4 serves the folder: said plainly
  await assert.rejects(servers.openChat('session_03Old'), /served by another of its Remote Control devices now \(env_4\)/);
  await servers.stopServer(kept);
  fs.writeFileSync(pointer(kept), JSON.stringify({ sessionId: 'session_03Old', environmentId: 'env_3', source: 'standalone', dir: kept }));
});

test("Claude's 'already served' refusal after a stop is waited through, as the same device", { skip: !hasTmux && 'no tmux' }, async () => {
  await servers.listServers(); // seen back on env_3 (as the 2 s watch would)
  fs.rmSync(pointer(kept));
  fs.writeFileSync(path.join(root, 'busy'), 'x\nx\n');
  const up = await servers.startServer(kept);
  assert.equal(up.running, true);
  assert.equal(fs.readFileSync(path.join(root, 'busy'), 'utf8'), '', 'refused twice, then taken');
  assert.equal(up.env, 'env_3', 'the folder\'s known device, not a new one');
  await servers.stopServer(kept);
});

const lost = path.join(root, 'work', 'lost');
const procStart = (pid: number) => { try { const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return st.slice(st.lastIndexOf(') ') + 2).split(' ')[19]; } catch { return ''; } };

test("a server Claude gave up on offline (gone with its pointer) is started again as itself once claude.ai answers, its chats asked back; one stopped on purpose isn't", { skip: !hasTmux && 'no tmux' }, async () => {
  fs.mkdirSync(lost, { recursive: true });
  fs.mkdirSync(path.dirname(pointer(lost)), { recursive: true });
  fs.writeFileSync(pointer(lost), JSON.stringify({ sessionId: 'session_08Lost', environmentId: 'env_8', source: 'standalone', dir: lost }));
  const up = await servers.startServer(lost);
  assert.equal(up.env, 'env_8');
  // A second chat it serves (its own Claude: a sleep)
  const child = spawn('sleep', ['600'], { stdio: 'ignore', detached: true });
  sleepers.push(child);
  fs.writeFileSync(path.join(claudeDir, 'sessions', `${child.pid}.json`),
    JSON.stringify({ pid: child.pid, procStart: procStart(child.pid!), sessionId: 'u-9', bridgeSessionId: 'session_06Second', cwd: lost, status: 'idle' }));
  await servers.listServers(); // seen up, with both chats
  // Claude gives up: its server and chats quit, its pointer deleted
  tmux('kill-session', '-t', `=rcf-${crypto.createHash('sha1').update(lost).digest('hex').slice(0, 10)}`);
  child.kill();
  fs.rmSync(pointer(lost));
  const { reviveServers } = servers as any;
  offline = true;
  try {
    assert.deepEqual(await reviveServers(), [], 'nothing while claude.ai is out of reach');
    assert.ok(!fs.existsSync(pointer(lost)));
  } finally { offline = false; }
  const before = calls.length;
  const done = await reviveServers();
  assert.deepEqual(done.map((d: any) => [d.env, d.cwd, d.how]), [['env_8', lost, 'restarted']]);
  const now = (await servers.listServers()).find(x => x.cwd === lost);
  assert.deepEqual([now?.env, now?.running], ['env_8', true], 'as its own device');
  assert.equal(JSON.parse(fs.readFileSync(pointer(lost), 'utf8')).sessionId, 'session_08Lost', 'its last chat brought back');
  assert.ok(calls.slice(before).some(c => c.startsWith('POST /v1/environments/env_8/bridge/reconnect')), 'its other chat asked back');
  assert.deepEqual(await reviveServers(), [], 'once only');
  // Stopped on purpose: its pointer stays, and it's left stopped
  await servers.stopServer(lost);
  await servers.listServers();
  assert.deepEqual(await reviveServers(), []);
  assert.equal((await servers.listServers()).find(x => x.cwd === lost)?.running, false);
});
