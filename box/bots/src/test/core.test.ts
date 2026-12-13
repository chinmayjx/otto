// The bot's core against a fake channel and a fake agent: pairing, the owner-only rule, commands, steering, the
// reply rule, and the tools' socket (as tools.ts reaches it, and through the real tools server).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { type Channel, type Id, type Incoming, Stale, type TurnEvent } from '../channel.js';
import type { BotConfig } from '../config.js';
import { Bot } from '../core.js';
import type { Agent, AgentEvents, AgentOptions, Provider } from '../provider.js';

class FakeChannel implements Channel {
  constructor(public kind = 'fake', public owned = true) {}
  follow?: (e: TurnEvent) => boolean;
  following?: () => boolean;
  label = 'Fake';
  formatting = 'Markdown shows as is.';
  handle: string | null = null;
  sent: { chat: Id; text?: string; file?: string }[] = [];
  typings = 0;
  cleared = 0;
  deliver!: (m: Incoming) => void;
  /** How many starts fail before one works, as Telegram's getMe does while its API is down. */
  failures = 0;
  starts = 0;
  stops = 0;
  async start(on: (m: Incoming) => void) {
    this.starts++;
    if (this.failures-- > 0) throw new Error('getMe: Bad Gateway');
    this.handle = '@fake_bot';
    this.deliver = on;
  }
  stop() { this.stops++; }
  pairLink(code: string) { return `https://fake/${code}`; }
  /** Throws the next send as one the conversation has moved past. */
  stale: string | null = null;
  async send(chat: Id, text: string, o?: { reply?: boolean }) {
    if (this.stale && o?.reply) { const m = this.stale; this.stale = null; throw new Stale(m); }
    this.sent.push({ chat, text });
  }
  async sendFile(chat: Id, file: string) { this.sent.push({ chat, file }); }
  async typing() { this.typings++; }
  async clearCommands() { this.cleared++; }
  texts() { return this.sent.map(s => s.text); }
}

class FakeAgent implements Agent {
  running = false;
  writes: string[] = [];
  starts = 0;
  constructor(public options: AgentOptions, public events: AgentEvents) {}
  write(text: string) { if (!this.running) { this.running = true; this.starts++; } this.writes.push(text); }
  stop() { this.running = false; }
}

function setup({ owner, voice, follow, ...config }: Partial<BotConfig> & { owner?: Id; voice?: boolean; follow?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-bots-test-'));
  const channel = new FakeChannel();
  const events: TurnEvent[] = [];
  // A channel that follows turns, as Telegram does: it shows text from a turn its own message went into.
  if (follow) channel.follow = (e: TurnEvent) => { events.push(e); return e.type === 'text'; };
  const speaker = new FakeChannel('speaker', false);
  let agent!: FakeAgent;
  const provider: Provider = { label: 'Agent', toolName: t => `x_${t}`, create: (o, e) => (agent = new FakeAgent(o, e)) };
  let file: BotConfig = { channels: { fake: { token: 't', ...(owner !== undefined ? { owner } : {}) }, ...(voice ? { speaker: {} } : {}) }, ...config };
  const logs: string[] = [];
  const logged: { kind: string; dir: string; by: string; text?: string }[] = [];
  const bot = new Bot({
    name: 'test', config: file, channels: voice ? [channel, speaker] : [channel], provider, stateDir: dir, tools: { command: 'node', args: [] },
    save: patch => {
      const channels = { ...file.channels };
      for (const [k, v] of Object.entries(patch.channels ?? {})) channels[k] = { ...channels[k], ...v };
      return (file = { ...file, ...patch, channels });
    },
    log: m => logs.push(m), typingEvery: 20, retry: { first: 10, max: 20 },
    channelLog: (kind, e) => logged.push({ kind, ...e }),
  });
  const msg = (text: string, from: Id = 42, attachments: Incoming['attachments'] = []) => bot.onMessage('fake', { chat: 7, from, text, attachments });
  const said = (text: string, record = false) => bot.onMessage('speaker', { chat: 'user', from: 'user', text, attachments: [], record });
  return { dir, channel, speaker, bot, msg, said, logs, logged, events, agent: () => agent, file: () => file };
}

/** A message as the agent gets it. */
const w = (text: string, kind = 'fake') => `<message channel="${kind}">\n${text}\n</message>`;

const status = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));

/** A request to the bot's socket, as tools.ts makes it. */
function tool(dir: string, body: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(dir, 'tools.sock'), path: '/send', method: 'POST' }, res => {
      let text = '';
      res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode!, text }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('an unowned bot pairs with whoever sends its code, and then answers only them', async () => {
  const t = setup();
  await t.bot.start();
  const s = status(t.dir);
  assert.equal(s.owned, false);
  assert.match(s.pair.code, /^[0-9a-f]{8}$/);
  assert.equal(s.pair.link, `https://fake/${s.pair.code}`);
  assert.equal(t.channel.cleared, 1, 'no command menu: a list from before is cleared');

  await t.msg('/start wrong', 1);
  await t.msg('hello', 1);
  assert.equal(t.channel.sent.length, 0);
  await t.msg(`/start ${s.pair.code}`, 42);
  assert.equal(t.file().channels.fake.owner, 42);
  assert.match(t.channel.texts()[0]!, /^Paired/);
  assert.equal(status(t.dir).pair, null);

  await t.msg('from someone else', 1);
  assert.equal(t.agent().writes.length, 0);
  await t.msg('from the owner');
  assert.deepEqual(t.agent().writes, [w('from the owner')]);
  t.bot.stop();
});

test('the instructions name the tools the agent\'s way, and the tools get the socket', async () => {
  const t = setup({ owner: 42, cwd: '/tmp' });
  const o = t.agent().options;
  assert.match(o.instructions, /x_send_message/);
  assert.match(o.instructions, /- fake \(Fake\): Markdown shows as is/);
  assert.equal(o.tools.env.OTTO_BOT_CHANNELS, '[{"kind":"fake","label":"Fake"}]');
  assert.equal(o.tools.env.OTTO_BOT_SOCKET, path.join(t.dir, 'tools.sock'));
  assert.equal(o.cwd, '/tmp');
  assert.equal(o.permissionMode, 'auto');
  assert.equal(o.env.OTTO_SESSION, 'bot-test');
});

test('a turn that replies ends quietly; a message during a turn steers it', async () => {
  const t = setup({ owner: 42 });
  await t.bot.start();
  await t.msg('first');
  await t.msg('and also');
  assert.deepEqual(t.agent().writes, [w('first'), w('and also')]);
  assert.equal(t.agent().starts, 1);
  await new Promise(r => setTimeout(r, 50));
  assert.ok(t.channel.typings >= 2, 'typing while busy');

  assert.deepEqual(await tool(t.dir, { kind: 'message', text: 'done' }), { status: 200, text: 'sent' });
  t.agent().events.session('s-1');
  assert.equal(t.file().session, 's-1');
  t.agent().events.result({ error: false, text: 'final' });
  assert.deepEqual(t.channel.texts(), ['done']);
  const typings = t.channel.typings;
  await new Promise(r => setTimeout(r, 50));
  assert.equal(t.channel.typings, typings, 'no typing once idle');
  t.bot.stop();
});

test('a turn that sends nothing is reminded once, then the user gets a notice', async () => {
  const t = setup({ owner: 42 });
  await t.bot.start();
  await t.msg('hi');
  t.agent().events.result({ error: false, text: '' });
  assert.equal(t.agent().writes.length, 2);
  assert.match(t.agent().writes[1], /From the bot, not the user: you ended your turn without replying on fake/);
  t.agent().events.result({ error: false, text: 'I said it in plain text' });
  assert.deepEqual(t.channel.texts(), ["⚠️ Otto didn't reply.\nIts last words: I said it in plain text"]);
  t.bot.stop();
});

test('errors, crashes and turns the agent starts on its own', async () => {
  const t = setup({ owner: 42 });
  await t.bot.start();
  await t.msg('hi');
  t.agent().events.result({ error: true, text: 'overloaded' });
  assert.equal(t.channel.texts().at(-1), '⚠️ overloaded');

  await t.msg('again');
  t.agent().events.exit(1, 'boom');
  assert.equal(t.channel.texts().at(-1), '⚠️ Agent stopped (exit 1).\nboom');

  // Idle, then output: a turn of its own, which also has to reply.
  t.agent().events.activity();
  t.agent().events.result({ error: false, text: '' });
  assert.match(t.agent().writes.at(-1)!, /From the bot/);
  t.bot.stop();
});

test('/new, /stop and /status', async () => {
  const t = setup({ owner: 42, session: 'old', cwd: '/w' });
  await t.bot.start();
  await t.msg('/status');
  assert.equal(t.channel.texts().at(-1), 'Session: old\nFolder: /w\nNot running');
  await t.msg('/stop');
  assert.equal(t.channel.texts().at(-1), 'Nothing running.');
  await t.msg('work');
  await t.msg('/status@fake_bot');
  assert.match(t.channel.texts().at(-1)!, /Working$/);
  await t.msg('/stop');
  assert.equal(t.channel.texts().at(-1), '⏹ Stopped.');
  assert.equal(t.agent().running, false);
  assert.equal(t.file().session, 'old', '/stop keeps the conversation');
  await t.msg('/new');
  assert.equal(t.channel.texts().at(-1), '🆕 New conversation.');
  assert.equal(t.file().session, null);
  assert.equal(t.agent().options.session(), null);
  t.bot.stop();
});

test('attachments are saved and their paths handed to the agent', async () => {
  const t = setup({ owner: 42 });
  await t.bot.start();
  const att = (kind: 'photo' | 'file', name: string) => ({ kind, name, download: async (dir: string) => path.join(dir, name) });
  await t.msg('look', 42, [att('photo', 'p.jpg'), att('file', 'a.pdf')]);
  const w = t.agent().writes[0];
  assert.match(w, /^<message channel="fake">\nlook\n\n\[The user sent a photo, saved at .*files\/p\.jpg\. Look at it with the Read tool\.\]/);
  assert.match(w, /\[The user sent a file, saved at .*files\/a\.pdf\.\]\n<\/message>$/);
  t.bot.stop();
});

test('the socket: to the owner before they write, bad requests, files; only this user can open it', async () => {
  const t = setup({ owner: 42 });
  await t.bot.start();
  assert.equal((fs.statSync(path.join(t.dir, 'tools.sock')).mode & 0o777), 0o600);
  assert.deepEqual(await tool(t.dir, { kind: 'message', text: 'x' }), { status: 200, text: 'sent' });
  assert.deepEqual(t.channel.sent.at(-1), { chat: 42, text: 'x' });
  await t.msg('hi');
  assert.equal((await tool(t.dir, { kind: 'nope' })).status, 400);
  assert.equal((await tool(t.dir, { kind: 'file', path: '/tmp/a.png' })).status, 200);
  assert.deepEqual(t.channel.sent.at(-1), { chat: 7, file: '/tmp/a.png' });
  t.bot.stop();
});

test('the tools server speaks MCP and forwards calls to the socket', async () => {
  const t = setup({ owner: 42 });
  await t.bot.start();
  await t.msg('hi');
  const tools = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools.js');
  const p = spawn(process.execPath, [tools], { env: { ...process.env, OTTO_BOT_SOCKET: path.join(t.dir, 'tools.sock'), OTTO_BOT_CHANNELS: '[{"kind":"fake","label":"Fake"}]' } });
  const replies: any[] = [];
  let buf = '';
  p.stdout.on('data', d => { buf += d; let n; while ((n = buf.indexOf('\n')) >= 0) { replies.push(JSON.parse(buf.slice(0, n))); buf = buf.slice(n + 1); } });
  const send = (m: unknown) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...(m as object) }) + '\n');
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/list' });
  send({ id: 3, method: 'tools/call', params: { name: 'send_message', arguments: { text: 'from the tool' } } });
  send({ id: 4, method: 'tools/call', params: { name: 'send_file', arguments: { path: 'relative.txt' } } });
  send({ id: 5, method: 'nope' });
  for (let i = 0; i < 100 && replies.length < 5; i++) await new Promise(r => setTimeout(r, 20));
  p.kill();
  const by = (id: number) => replies.find(r => r.id === id);
  assert.equal(by(1).result.serverInfo.name, 'otto-bot');
  assert.deepEqual(by(2).result.tools.map((x: any) => x.name), ['send_message', 'send_file']);
  assert.match(by(2).result.tools[0].description, /fake \(Fake\)/);
  assert.deepEqual(by(2).result.tools[0].inputSchema.required, ['text'], 'one channel: no need to name it');
  assert.equal(by(3).result.content[0].text, 'sent');
  assert.ok(t.channel.texts().includes('from the tool'));
  assert.equal(by(4).result.isError, undefined, 'the fake channel takes any path; Telegram checks it');
  assert.equal(by(5).error.code, -32601);
  t.bot.stop();
});

test('two channels: messages tagged, replies by channel, each channel answered, records ride along', async () => {
  const t = setup({ owner: 42, voice: true });
  await t.bot.start();
  assert.match(t.agent().options.instructions, /- speaker \(Fake\)/);
  assert.equal(t.speaker.cleared, 0, 'nothing to clear where commands can\'t be typed');
  assert.equal(status(t.dir).owned, true, 'the unowned channel needs no pairing');

  await t.said('small talk', true);
  assert.equal(t.agent().writes.length, 0, 'a record starts no turn');
  await t.said('/new');
  assert.deepEqual(t.agent().writes, [`${w('small talk', 'speaker')}\n\n${w('/new', 'speaker')}`], 'no commands on a voice');
  await t.msg('and on chat');
  assert.equal(t.agent().writes[1], w('and on chat'));

  assert.equal((await tool(t.dir, { kind: 'message', text: 'which?' })).text, 'name the channel: fake or speaker');
  assert.equal((await tool(t.dir, { kind: 'message', channel: 'nope', text: 'x' })).status, 400);
  assert.equal((await tool(t.dir, { kind: 'message', channel: 'speaker', text: 'heard you' })).status, 200);
  assert.deepEqual(t.speaker.texts(), ['heard you']);
  t.agent().events.result({ error: false, text: '' });
  assert.match(t.agent().writes.at(-1)!, /without replying on fake\. The user sees only/, 'reminded about the channel left unanswered only');
  t.agent().events.result({ error: false, text: '' });
  assert.deepEqual(t.channel.texts(), ["⚠️ Otto didn't reply."]);
  assert.deepEqual(t.speaker.texts(), ['heard you']);
  await new Promise(r => setTimeout(r, 30));
  t.bot.stop();
});

test('a telegram reply goes to the owner even before they write after a restart', async () => {
  const t = setup({ owner: 42, voice: true });
  await t.bot.start();
  await t.said('send it to my chat');
  assert.equal((await tool(t.dir, { kind: 'message', channel: 'fake', text: 'here' })).status, 200);
  assert.deepEqual(t.channel.sent.at(-1), { chat: 42, text: 'here' });
  t.bot.stop();
});

test("a record's delivery is known once the agent gets it; remember() takes one from outside a channel", async () => {
  const t = setup({ owner: 42, voice: true });
  await t.bot.start();
  const marks: string[] = [];
  t.bot.remember('otto_voice', 'Said on an earlier voice call', () => marks.push('earlier'));
  await t.bot.onMessage('speaker', { chat: 'user', from: 'user', text: 'aside', attachments: [], record: true, delivered: () => marks.push('aside') });
  assert.equal(marks.length, 0, 'not yet: only queued');
  await t.bot.onMessage('speaker', { chat: 'user', from: 'user', text: 'hi', attachments: [], delivered: () => marks.push('hi') });
  assert.deepEqual(marks, ['earlier', 'aside', 'hi']);
  assert.equal(t.agent().writes[0], `${w('Said on an earlier voice call', 'otto_voice')}\n\n${w('aside', 'speaker')}\n\n${w('hi', 'speaker')}`);
  t.bot.stop();
});

test("a channel that can't start tries again on its own; the bot and its other channels stay up", async ctx => {
  const t = setup({ owner: 42, voice: true });
  ctx.after(() => t.bot.stop());
  t.channel.failures = 3;
  await t.bot.start();
  assert.equal(t.speaker.stops, 0);
  assert.deepEqual(status(t.dir).channels.map((c: any) => c.handle), [null, '@fake_bot'], 'the channel that failed has no name yet');
  assert.equal(t.logs.filter(l => /can't start/.test(l)).length, 1);
  assert.match(t.logs.find(l => /can't start/.test(l))!, /^fake: can't start: getMe: Bad Gateway; trying again on its own/);
  assert.match(t.logs.at(-1)!, /^Fake @fake_bot: up/, 'up with the channel that started');

  // The voice works meanwhile: a message from it reaches the agent, and the reply comes back.
  await t.said('what time is it');
  assert.equal((await tool(t.dir, { kind: 'message', channel: 'speaker', text: 'noon' })).status, 200);
  assert.deepEqual(t.speaker.texts(), ['noon']);

  for (let i = 0; i < 50 && t.channel.starts < 4; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(t.channel.starts, 4, 'tried again until it started');
  assert.equal(t.logs.filter(l => /can't start/.test(l)).length, 1, 'logged once for the streak');
  assert.ok(t.logs.includes('fake: up after 4 tries (@fake_bot)'));
  assert.equal(status(t.dir).channels[0].handle, '@fake_bot');
  assert.equal(t.speaker.stops, 0, 'the other channel never stopped');
  assert.equal(t.agent().writes.length, 1, 'nor the agent');
  t.bot.stop();
});

test("stopping a bot stops a channel's retries", async () => {
  const t = setup({ owner: 42 });
  t.channel.failures = 100;
  await t.bot.start();
  t.bot.stop();
  const starts = t.channel.starts;
  await new Promise(r => setTimeout(r, 60));
  assert.equal(t.channel.starts, starts);
});

test("a channel's context steers a running turn and asks no reply; with the agent idle it's left with the channel", async () => {
  const t = setup({ owner: 42, voice: true });
  await t.bot.start();
  const marks: string[] = [];
  const steer = (text: string) => t.bot.onMessage('speaker', { chat: 'user', from: 'user', text, attachments: [], steer: true, delivered: () => marks.push(text) });
  await steer('On the call just now:\nUser: idle');
  assert.equal(t.agent()?.writes.length ?? 0, 0, 'no turn for it');
  assert.deepEqual(marks, [], 'not delivered: the channel keeps it');

  await t.msg('plan my day');
  await steer('On the call just now:\nUser: and lunch');
  assert.deepEqual(t.agent().writes, [w('plan my day'), w('On the call just now:\nUser: and lunch', 'speaker')]);
  assert.deepEqual(marks, ['On the call just now:\nUser: and lunch']);
  await tool(t.dir, { kind: 'message', channel: 'fake', text: 'planned' });
  t.agent().events.result({ error: false, text: '' });
  assert.equal(t.agent().writes.length, 2, 'the speaker is owed nothing');

  // The agent took the context only after the turn ended, as a turn of its own: it needs no reply either.
  t.agent().events.activity();
  t.agent().events.result({ error: false, text: '' });
  assert.equal(t.agent().writes.length, 2, 'no reminder');
  assert.deepEqual(t.speaker.texts(), []);
  t.bot.stop();
});

test("a reply the channel holds back comes back to the agent's tool, and counts as answered", async () => {
  const t = setup({ owner: 42, voice: true });
  await t.bot.start();
  await t.said('what time is it');
  t.speaker.stale = 'Not said: newer on the call.';
  assert.deepEqual(await tool(t.dir, { kind: 'message', channel: 'speaker', text: 'noon' }), { status: 409, text: 'Not said: newer on the call.' });
  assert.deepEqual(t.speaker.texts(), []);
  t.agent().events.result({ error: false, text: '' });
  assert.equal(t.agent().writes.length, 1, 'no reminder: sending nothing more is a fine answer');
  assert.deepEqual(t.speaker.texts(), []);
  t.bot.stop();
});

test('a channel that follows turns gets their events: the messages taken in, text, tools, the end', async () => {
  const t = setup({ owner: 42, voice: true, follow: true });
  await t.bot.start();
  assert.match(t.agent().options.instructions, /- fake \(Fake\): Markdown shows as is\. On Fake, your text in a turn that a Fake message started is shown there/);
  assert.doesNotMatch(t.agent().options.instructions, /- speaker \(Fake\): Markdown shows as is\. On/, 'only the channel that follows');
  assert.equal(t.agent().options.tools.env.OTTO_BOT_CHANNELS, '[{"kind":"fake","label":"Fake","follows":true},{"kind":"speaker","label":"Fake"}]',
    'the tools are told too, so send_message doesn\'t claim to be the only way');
  const e = t.agent().events;

  await t.msg('hi');
  e.taken!(w('hi'));
  e.tool!({ id: 't1', name: 'Bash', phase: 'start', detail: 'look' });
  e.tool!({ id: 't1', name: '', phase: 'end' });
  e.text!('Hello.');
  e.taken!('something never written'); // not ours: nothing
  await t.said('and by voice');
  e.taken!(w('and by voice', 'speaker'));
  e.result({ error: false, text: 'Hello.' });
  assert.deepEqual(t.events, [
    { type: 'start', turn: 1 },
    { type: 'input', turn: 1, kind: 'fake', label: 'Fake', chat: 7 },
    { type: 'tool', turn: 1, id: 't1', name: 'Bash', phase: 'start', detail: 'look' },
    { type: 'tool', turn: 1, id: 't1', name: '', phase: 'end' },
    { type: 'text', turn: 1, text: 'Hello.' },
    { type: 'input', turn: 1, kind: 'speaker', label: 'Fake', chat: 'user' },
  ], 'the voice message went into the same turn; the turn waits for its reply');
  assert.equal(t.channel.sent.length, 0, 'the shown text was the reply on the channel: no reminder, no notice for it');
  assert.match(t.agent().writes.at(-1)!, /without replying on speaker/);

  // While the channel shows the turn, a send there is refused (it would come twice); the shown text is logged.
  t.channel.following = () => true;
  const refused = await tool(t.dir, { kind: 'message', channel: 'fake', text: 'Hello.' });
  assert.equal(refused.status, 400);
  assert.match(refused.text, /already shown on Fake as you write it, so this wasn't sent/);
  assert.equal(t.channel.sent.length, 0);
  t.channel.following = undefined;
  // The reminder is the bot's own input; once answered, the turn ends.
  e.taken!(t.agent().writes.at(-1)!);
  assert.equal((await tool(t.dir, { kind: 'message', channel: 'speaker', text: 'ok' })).status, 200);
  e.result({ error: false, text: '' });
  assert.deepEqual(t.events.slice(6), [{ type: 'input', turn: 1, kind: 'bot', label: 'bot', chat: null }, { type: 'end', turn: 1 }]);
  assert.deepEqual(t.logged.filter(x => x.by.endsWith('(as written)')), [{ kind: 'fake', dir: 'out', by: 'bot test (as written)', text: 'Hello.' }],
    'what the channel showed, in its log as one message');

  // A message taken in while idle starts the next turn.
  await t.msg('again');
  e.taken!(w('again'));
  assert.deepEqual(t.events.slice(8, 10), [{ type: 'start', turn: 2 }, { type: 'input', turn: 2, kind: 'fake', label: 'Fake', chat: 7 }]);
  await t.msg('/stop');
  assert.deepEqual(t.events.at(-1), { type: 'end', turn: 2 });
  t.bot.stop();
});

test('the send tool says a channel that shows the agent\'s text needs no send of the reply', async () => {
  const tools = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools.js');
  const describe = async (channels: string) => {
    const p = spawn(process.execPath, [tools], { env: { ...process.env, OTTO_BOT_SOCKET: '/nowhere', OTTO_BOT_CHANNELS: channels } });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
    for (let i = 0; i < 100 && !out.includes('\n'); i++) await new Promise(r => setTimeout(r, 20));
    p.kill();
    return JSON.parse(out.split('\n')[0]).result.tools[0].description as string;
  };
  const shown = await describe('[{"kind":"telegram","label":"Telegram","follows":true},{"kind":"otto_voice","label":"Otto voice"}]');
  assert.match(shown, /On Telegram, your reply to a message from there is your plain text, shown there as you write it, and this tool is refused there while you answer one/);
  assert.doesNotMatch(shown, /^[^.]*\. This is the only way/);
  const plain = await describe('[{"kind":"telegram","label":"Telegram"}]');
  assert.match(plain, /This is the only way the user sees anything from you/);
});

test('what others send the user on a channel, the agent is told of: into a turn, or before its next message', async () => {
  const t = setup({ owner: 42 });
  await t.bot.start();
  // Idle: it waits for the next message.
  await t.bot.deliver('fake', { text: 'The build is green.' }, 'session build');
  assert.deepEqual(t.channel.texts(), ['The build is green.']);
  assert.equal(t.agent().writes.length, 0, 'no turn of its own');
  await t.msg('anything new?');
  assert.match(t.agent().writes[0], /^\[From the bot, not the user: session build just sent this to the user on fake; they have it, so don't send it again: "The build is green\."\]\n\n<message channel="fake">/);

  // During a turn: written into it, as a steer that needs no reply.
  await t.bot.deliver('fake', { file: '/tmp/report.pdf', caption: 'Weekly' }, 'schedule weekly');
  assert.match(t.agent().writes[1], /schedule weekly just sent this .*"Weekly \[file report\.pdf\]"/);
  assert.equal((await tool(t.dir, { kind: 'message', text: 'Nothing new.' })).status, 200);
  t.agent().events.result({ error: false, text: '' });
  // The note taken after the turn ended is a turn of its own, which needs no reply: no reminder.
  t.agent().events.activity();
  t.agent().events.result({ error: false, text: '' });
  assert.equal(t.agent().writes.length, 2, 'no reminder');
  assert.deepEqual(t.channel.texts().slice(-1), ['Nothing new.']);
  t.bot.stop();
});
