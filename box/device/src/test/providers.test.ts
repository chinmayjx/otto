// Chat providers ([providers.<name>]: a command): their chats in the list, and open, send and start through the
// chats server, as the hub asks. A fake provider (a node script) stands in, and records what it was asked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-providers-'));
const calls = path.join(root, 'calls.jsonl');
const fake = path.join(root, 'fake provider.mjs');
fs.writeFileSync(fake, `
import fs from 'node:fs';
const [verb, ...rest] = process.argv.slice(2);
let input = '';
for await (const c of process.stdin) input += c;
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ verb, rest, input }) + '\\n');
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
if (verb === 'list') out({ sessions: [
  { id: 'ses_a', title: 'Fix the parser', cwd: '/work/a', lastActive: Date.now() - 1000, state: 'not running', url: 'https://oc.example/a', wake: true },
  { id: 'ses_b', title: 'Old one', cwd: '/work/b', lastActive: 5, state: 'idle', url: 'https://oc.example/b' },
] });
else if (verb === 'open') rest[0] === 'ses_a' ? out({ url: 'https://oc.example/a' }) : (process.stderr.write('no session ' + rest[0] + '\\n'), process.exit(1));
else if (verb === 'send') out({ how: 'live', detail: 'sent' });
else if (verb === 'stop') out({ stopped: rest[0] === 'ses_a', detail: rest[0] === 'ses_a' ? 'cancelled' : 'nothing was running' });
else if (verb === 'start') out({ id: rest.includes('--name') ? 'ses_named' : 'ses_a', cwd: rest[1], detail: 'a new one', ...(rest.includes('--name') ? { url: 'https://oc.example/named' } : {}) });
else process.exit(2);
`);

let api: http.Server;
let port = 0;

before(async () => {
  // A home of its own: the built-in agents find nothing here.
  process.env.HOME = root;
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
  process.env.CODEX_HOME = path.join(root, 'codex');
  process.env.OTTO_CONFIG = path.join(root, 'config.toml');
  fs.writeFileSync(process.env.OTTO_CONFIG, `[providers.fakecode]\nlabel = "FakeCode"\ncommand = "${process.execPath} '${fake}'"\n`);
  const { chatsServer } = await import('../chats.js');
  api = chatsServer({ name: 'box', chats: true, cwd: root, forward: {} } as any, () => {});
  await new Promise<void>(r => api.listen(0, '127.0.0.1', r));
  port = (api.address() as any).port;
});

after(() => { api?.close(); fs.rmSync(root, { recursive: true, force: true }); });

async function ask(method: string, p: string, body?: unknown) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, body: r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text.trim() };
}
const asked = () => fs.readFileSync(calls, 'utf8').trim().split('\n').map(l => JSON.parse(l));

test("a provider's chats are listed with its name and label, and say when opening them needs waking", async () => {
  const r = await ask('GET', '/sessions?since=0');
  assert.equal(r.status, 200);
  const mine = r.body.sessions.filter((s: any) => s.agent === 'fakecode');
  assert.deepEqual(mine.map((s: any) => [s.id, s.agentLabel, s.state, !!s.wake, s.url]), [
    ['ses_a', 'FakeCode', 'not running', true, 'https://oc.example/a'],
    ['ses_b', 'FakeCode', 'idle', false, 'https://oc.example/b'],
  ]);
  assert.deepEqual(asked().at(-1), { verb: 'list', rest: ['--since', '0'], input: '' });
});

test('open goes to the provider for its agent; an id it refuses is its error', async () => {
  const r = await ask('POST', '/sessions/open', { chat: 'ses_a', agent: 'fakecode' });
  assert.equal(r.status, 200);
  assert.equal(r.body.url, 'https://oc.example/a');
  assert.deepEqual(asked().at(-1).rest, ['ses_a']);
  const bad = await ask('POST', '/sessions/open', { chat: 'ses_zz', agent: 'fakecode' });
  assert.equal(bad.status, 502);
  assert.match(bad.body, /FakeCode: no session ses_zz/);
  const none = await ask('POST', '/sessions/open', { chat: 'x', agent: 'nope' });
  assert.equal(none.status, 404);
});

test("send finds the chat in the provider's list and hands it the text on stdin; start makes one", async () => {
  const s = await ask('POST', '/sessions/send', { chat: 'Fix the parser', text: 'hello\nthere' });
  assert.equal(s.status, 200);
  assert.equal(s.body.id, 'ses_a');
  assert.deepEqual(asked().at(-1), { verb: 'send', rest: ['ses_a'], input: 'hello\nthere' });

  // The older route still starts one (its name passed on; the provider's own link)
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const n = await ask('POST', '/sessions', { text: 'build it', cwd: proj, name: 'n1', agent: 'fakecode' });
  assert.equal(n.status, 200);
  assert.deepEqual([n.body.agent, n.body.id, n.body.url], ['fakecode', 'ses_named', 'https://oc.example/named']);
  assert.deepEqual(asked().at(-1), { verb: 'start', rest: ['--cwd', proj, '--name', 'n1'], input: 'build it' });
});

test("start: a provider's new chat, its link from its list when the answer has none; what's wrong with the ask is a 400", async () => {
  const r = await ask('POST', '/sessions/start', { agent: 'fakecode', cwd: '~/proj', text: 'make it' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { agent: 'fakecode', id: 'ses_a', cwd: path.join(root, 'proj'), url: 'https://oc.example/a', how: 'started', detail: 'a new one' });
  assert.deepEqual(asked().filter(c => c.verb === 'start').at(-1), { verb: 'start', rest: ['--cwd', path.join(root, 'proj')], input: 'make it' });
  const nofolder = await ask('POST', '/sessions/start', { agent: 'fakecode', cwd: '~/nowhere', text: 'x' });
  assert.deepEqual([nofolder.status, nofolder.body], [400, 'no such folder: ~/nowhere']);
  assert.equal((await ask('POST', '/sessions/start', { agent: 'fakecode', cwd: '~/proj' })).status, 400);
  assert.equal((await ask('POST', '/sessions/start', { cwd: '~/proj', text: 'x' })).status, 400);
  assert.equal((await ask('POST', '/sessions/start', { agent: 'nope', cwd: '~/proj', text: 'x' })).status, 404);
});

test('the agents that can start chats: a provider unless its config says start = false', async () => {
  const { startAgents } = await import('@otto/cli/sessions');
  assert.deepEqual((await startAgents()).filter(a => a.agent === 'fakecode'), [{ agent: 'fakecode', label: 'FakeCode' }]);
  const was = fs.readFileSync(process.env.OTTO_CONFIG!, 'utf8');
  fs.writeFileSync(process.env.OTTO_CONFIG!, was + 'start = false\n');
  try { assert.deepEqual((await startAgents()).filter(a => a.agent === 'fakecode'), []); } finally { fs.writeFileSync(process.env.OTTO_CONFIG!, was); }
});

test("stop goes to the provider's stop verb; nothing running is no error", async () => {
  const r = await ask('POST', '/sessions/stop', { chat: 'Fix the parser', agent: 'fakecode' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { id: 'ses_a', name: null, title: 'Fix the parser', agent: 'fakecode', stopped: true, detail: 'cancelled' });
  assert.deepEqual(asked().at(-1), { verb: 'stop', rest: ['ses_a'], input: '' });
  const idle = await ask('POST', '/sessions/stop', { chat: 'ses_b', agent: 'fakecode' });
  assert.equal(idle.body.stopped, false);
  assert.equal((await ask('POST', '/sessions/stop', {})).status, 400);
});
