// The voice channel's parts that need no network: the transcript's bundles, speakable text, the config's old shape,
// and an android call end to end through the voice server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Transcript, weight, worth } from '../channels/voice/transcript.js';
import { Stale } from '../channel.js';
import { speakable } from '../channels/voice/call.js';
import { normalize } from '../config.js';
import { Voice } from '../channels/voice/index.js';
import { accessTokenUsable, jwtExp } from '../channels/voice/codex-auth.js';
import { serveVoice } from '../channels/voice/server.js';
import type { Incoming } from '../channel.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { History } from '../channels/voice/history.js';

test('transcript: each line goes once, in the order said, waiting for words still being transcribed', async () => {
  const t = new Transcript();
  t.hold('u1', 'user');
  t.add('voice', 'Hi there!');
  setTimeout(() => t.fill('u1', 'hello'), 20);
  await t.settled(1000);
  assert.deepEqual(t.take().lines, ['User: hello', 'Voice: Hi there!']);
  t.add('otto', 'Done.');
  t.add('user', 'thanks');
  assert.equal(t.unheard, true);
  assert.deepEqual(t.take().lines, ['User: thanks'], "Otto's own words aren't sent back");
  assert.deepEqual(t.take().lines, []);
  t.hold('u2', 'user');
  assert.equal(await Promise.race([t.settled(30).then(() => 'gave up'), new Promise(r => setTimeout(() => r('hung'), 200))]), 'gave up');
});

test('speakable text', () => {
  assert.equal(speakable('**Done.** See [the report](https://x.y/z) and https://a.b\n- one\n- two'), 'Done. See the report and the link\none\ntwo');
  assert.equal(speakable('my_file and `code`'), 'my_file and code');
});

test('openai voice: an API key, or the Codex sign-in', () => {
  const deps = { notify: async () => {}, log: () => {} };
  assert.equal(new Voice({ provider: 'openai-realtime', auth: 'codex' }, deps).provider, 'openai-realtime');
  assert.throws(() => new Voice({ provider: 'openai-realtime' }, deps), /apiKey/);
  assert.throws(() => new Voice({ provider: 'openai-realtime', auth: 'nope' }, deps), /unknown voice auth/);
});

test('a Codex access token is used until shortly before it expires', () => {
  const jwt = (exp: number) => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.x`;
  const now = 1_000_000;
  assert.equal(jwtExp(jwt(now + 600)), now + 600);
  assert.equal(accessTokenUsable(jwt(now + 600), now), true);
  assert.equal(accessTokenUsable(jwt(now + 30), now), false);
  assert.equal(accessTokenUsable('not-a-jwt', now), true);
});

test('config: the first shape reads as the new one', () => {
  assert.deepEqual(normalize({ channel: 'telegram', token: 't', owner: 5, session: 's' }), { session: 's', channels: { telegram: { token: 't', owner: 5 } } });
  assert.deepEqual(normalize({ channels: {} }), { channels: {} }, 'a bot with no channel left is kept');
  assert.throws(() => normalize({ session: 's' }), /needs a channels object/);
});

test('an android call through the voice server: heard, spoken, ended; a reply with no call is a notification', async () => {
  const notes: string[] = [];
  const got: Incoming[] = [];
  const voice = new Voice({ provider: 'android' }, { notify: async t => { notes.push(t); }, log: () => {} });
  await voice.start(m => got.push(m));
  const server = serveVoice(0, { assistant: () => ({ bot: 'otto', agent: 'Claude Code', voice }), bots: () => ['otto'], assign: async () => {}, log: () => {} });
  await new Promise(r => server.once('listening', r));
  const port = (server.address() as any).port;
  const call = (p: string, body?: unknown) => fetch(`http://127.0.0.1:${port}${p}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }).then(r => r.json().catch(() => null));

  assert.deepEqual(await call('/voice/assistant'), { bot: 'otto', agent: 'Claude Code', provider: 'android', mode: 'android', bots: ['otto'], telegram: null });
  const s = await call('/voice/sessions', {});
  assert.equal(s.mode, 'android');
  await call(`/voice/sessions/${s.id}/heard`, { text: 'what time is it' });
  assert.equal(got[0].text, 'what time is it');
  await voice.typing();
  await voice.send('user', 'It is **noon**.');
  const ev = await call(`/voice/sessions/${s.id}/events?after=0`);
  assert.deepEqual(ev.events.map((e: any) => e.type === 'state' ? e.state : `${e.type}:${e.text}`), ['listening', 'thinking', 'speak:It is noon.']);
  await call(`/voice/sessions/${s.id}/stop`, {});
  assert.equal(voice.call, null);
  await voice.send('user', 'later');
  assert.deepEqual(notes, ['later']);
  server.close();
});

test('fillers wait for the next real sentence', async () => {
  const { filler } = await import('../channels/voice/android.js');
  for (const t of ['so', 'yeah so', 'Um...', 'and then', 'oh well', '']) assert.equal(filler(t), true, t);
  for (const t of ['yes', 'no', 'okay', 'stop', 'so what time is it', 'of the open work on Iraq']) assert.equal(filler(t), false, t);
});

test("realtime: Otto's message refused while the voice starts an answer is said after that answer", async () => {
  const { OpenAICall } = await import('../channels/voice/openai.js');
  const call: any = new OpenAICall({ toAgent: () => {}, log: () => {} }, { apiKey: 'k' });
  const sent: any[] = [];
  call.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  call.up = true;
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
  const creates = () => sent.filter(e => e.type === 'response.create' && e.response?.tool_choice === 'none').length;
  call.say('The build passed.');
  await wait(20);
  assert.equal(creates(), 1);
  call.event({ type: 'error', error: { code: 'conversation_already_has_active_response', message: 'busy' } });
  await wait(400);
  assert.equal(creates(), 1, 'waits for the answer under way');
  call.event({ type: 'response.done', response: { output: [] } });
  await wait(400);
  assert.equal(creates(), 2, 'then says it');
  assert.match(sent.filter(e => e.type === 'conversation.item.create').at(-1).item.content[0].text, /The build passed/);
  call.event({ type: 'response.created' });
  call.event({ type: 'response.done', response: { output: [] } });
  clearTimeout(call.gapTimer);
});

test('history: lines on disk, marked once delivered, the last 50 kept, what never reached the agent left over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-voice-'));
  const h = History.in(dir);
  const t = new Transcript(h);
  t.add('user', 'remind me to call mum');
  t.add('voice', "I'll pass that on.");
  const b = t.take();
  t.hold('u2', 'user');
  t.fill('u2', 'and buy milk');
  t.add('otto', 'Done.');
  assert.equal((fs.statSync(h.file).mode & 0o777).toString(8), '600');
  b.delivered();
  // Read again, as a restarted service would: only what the agent never got is left over.
  const again = new (History as any)(h.file) as History;
  assert.deepEqual(again.pending().lines, ['User: and buy milk']);
  assert.deepEqual(again.all.map(e => e.delivered), [true, true, false, true]);

  for (let i = 0; i < 60; i++) h.add('voice', `line ${i}`, true);
  assert.equal(h.all.length, 51, 'the last 50, and the line still waiting');
  assert.equal(h.all[0].text, 'and buy milk');

  // The voice's own words alone aren't worth a record: they're settled, not sent.
  const h2 = History.in(fs.mkdtempSync(path.join(os.tmpdir(), 'otto-voice-')));
  h2.add('voice', 'Hello!', false);
  assert.deepEqual(h2.pending().lines, []);
  assert.equal(h2.all[0].delivered, true);
});

test('a call that ends leaves its unheard lines as a record, delivered when the agent gets them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-voice-'));
  const h = History.in(dir);
  const got: Incoming[] = [];
  const voice = new Voice({ provider: 'android' }, { notify: async () => {}, log: () => {}, history: h });
  await voice.start(m => got.push(m));
  await voice.open({});
  (voice.call as any).heard('what is on my calendar');
  got[0].delivered?.();
  (voice.call as any).transcript.add('user', 'never mind');
  await voice.hangUp('test');
  assert.equal(got.length, 2);
  assert.equal(got[1].record, true);
  assert.deepEqual(h.all.map(e => e.delivered), [true, false]);
  got[1].delivered?.();
  assert.deepEqual(h.all.map(e => e.delivered), [true, true]);
});

test("acknowledging depends on the voice: a realtime voice already did, the phone's own speech didn't", async () => {
  const deps = { notify: async () => {}, log: () => {} };
  assert.match(new Voice({ provider: 'openai-realtime', auth: 'codex' }, deps).formatting, /don't acknowledge/);
  assert.match(new Voice({ provider: 'android' }, deps).formatting, /first send a short acknowledgement/);
  const { OpenAICall } = await import('../channels/voice/openai.js');
  const handed: string[] = [];
  const call: any = new OpenAICall({ toAgent: t => handed.push(t), log: () => {} }, { apiKey: 'k' });
  const sent: any[] = [];
  call.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  call.up = true;
  call.event({ type: 'response.done', response: { output: [{ type: 'function_call', name: 'ask_otto', call_id: 'c1', arguments: '{"request":"book a table"}' }] } });
  assert.equal(sent.length, 0, "ask_otto's call stays open while Otto works: nothing for the voice to say meanwhile");
  await new Promise(r => setTimeout(r, 20));
  assert.match(handed[0], /The voice passes on: book a table\n\(The user knows you're on it: send only the answer/);
  assert.deepEqual((await call.poll(0, 0)).events.filter((e: any) => e.type !== 'state'), [], 'no mute: the user can talk and interrupt');
  clearTimeout(call.gapTimer);
});

test('realtime: the hand-off stays open until Otto is done; the voice then tells the result in its own words', async () => {
  const { OpenAICall } = await import('../channels/voice/openai.js');
  let deliver = () => {};
  const call: any = new OpenAICall({ toAgent: (_t, _r, d) => { deliver = d ?? (() => {}); }, log: () => {} }, { apiKey: 'k' });
  const sent: any[] = [];
  call.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  call.up = true;
  call.event({ type: 'response.done', response: { output: [{ type: 'function_call', name: 'ask_otto', call_id: 'c1', arguments: '{"request":"weather?"}' }] } });
  await new Promise(r => setTimeout(r, 20));
  call.idle();
  assert.equal(sent.length, 0, "a turn that ends before the hand-off reached Otto doesn't close it");
  deliver();
  call.event({ type: 'response.done', response: { output: [{ type: 'function_call', name: 'ask_otto', call_id: 'c2', arguments: '{"request":"and tomorrow"}' }] } });
  assert.match(sent[sent.length - 1].item.output, /steer/, 'a second ask while Otto works steers it, answered at once');
  sent.length = 0;
  call.say('Sunny, 24 degrees.', { reply: true });
  assert.deepEqual(sent.map(e => e.item?.content?.[0]?.text), ['[OTTO] Sunny, 24 degrees.'], "Otto's message goes in silently");
  call.idle();
  assert.equal(sent[1].item.call_id, 'c1');
  assert.match(sent[1].item.output, /Otto finished/);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(sent[2].type, 'response.create');
  assert.match(sent[2].response.instructions, /own words/);
  call.event({ type: 'response.created' });
  assert.deepEqual(call.unsaid, []);
  clearTimeout(call.gapTimer);
});

test('realtime: a message marked [verbatim] is said word for word, even with a hand-off open', async () => {
  const { OpenAICall } = await import('../channels/voice/openai.js');
  const call: any = new OpenAICall({ toAgent: () => {}, log: () => {} }, { apiKey: 'k' });
  const sent: any[] = [];
  call.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  call.up = true;
  call.handoff = { callId: 'c1', delivered: true };
  call.say('[verbatim] Dear Sam, see you at nine.', { reply: true });
  await new Promise(r => setTimeout(r, 20));
  assert.match(sent[0].item.content[0].text, /word for word: Dear Sam, see you at nine\.$/);
  assert.match(sent[1].response.instructions, /word for word/);
  clearTimeout(call.gapTimer);
});

test('realtime: a new call starts with what was said on earlier calls, marked as earlier', async () => {
  const { OpenAICall } = await import('../channels/voice/openai.js');
  const h = History.in(fs.mkdtempSync(path.join(os.tmpdir(), 'otto-voice-')));
  h.add('user', 'I parked on level three.', true);
  h.add('voice', 'Got it.', true);
  h.add('otto', 'Saved it to your notes.', true);
  await new Promise(r => setTimeout(r, 5));
  const call: any = new OpenAICall({ toAgent: () => {}, log: () => {}, history: h }, { apiKey: 'k' });
  const sent: any[] = [];
  call.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  call.remember();
  const items = sent.map(e => [e.item.role, e.item.content[0].type, e.item.content[0].text]);
  assert.match(items[0][2], /earlier calls, oldest first .*don't answer it again/);
  assert.deepEqual(items.slice(1), [
    ['user', 'input_text', 'I parked on level three.'],
    ['assistant', 'output_text', 'Got it.'],
    ['assistant', 'output_text', '(Otto) Saved it to your notes.'],
    ['system', 'input_text', 'This call starts now.'],
  ]);
});

test('realtime: muting mid-sentence takes what was said as the turn; muted for long, the call is hung up with a reason', async () => {
  const { OpenAICall } = await import('../channels/voice/openai.js');
  const call: any = new OpenAICall({ toAgent: () => {}, log: () => {} }, { apiKey: 'k' });
  const sent: any[] = [];
  call.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  call.up = true;
  call.mute(true);
  call.mute(false);
  assert.equal(sent.length, 0, 'muting in silence sends nothing');
  assert.equal(call.mutedSince, 0);
  call.event({ type: 'input_audio_buffer.speech_started' });
  call.mute(true);
  assert.deepEqual(sent.map(e => e.type), ['input_audio_buffer.commit', 'response.create']);
  assert.ok(call.mutedSince > 0);
  clearTimeout(call.gapTimer);

  // The box ending a call itself tells the phone why before it ends.
  const { AndroidCall } = await import('../channels/voice/android.js');
  const a = new AndroidCall({ toAgent: () => {}, log: () => {} });
  await a.begin();
  await a.stop('muted', 'Hung up after 10 minutes on mute.');
  const { events } = await a.poll(0, 10);
  const bye = events.findIndex(e => e.type === 'bye'), ended = events.findIndex(e => e.type === 'state' && e.state === 'ended');
  assert.ok(bye >= 0 && bye < ended);
  assert.equal(events[bye].message, 'Hung up after 10 minutes on mute.');
});

test('what counts as newer talk on a call: real words, not noise, from the user or the voice', () => {
  const u = (text: string) => ({ role: 'user' as const, text }), v = (text: string) => ({ role: 'voice' as const, text });
  for (const l of ['hmm', 'Uh, okay.', 'yes', 'yeah so', 'Thanks!']) assert.equal(weight([u(l)]), 0, l);
  assert.equal(worth([v('On it.'), v('Checking.')]), false, 'an acknowledgement');
  assert.equal(weight([u('um, so what is on at six')]), 'what is on at six'.length, 'fillers dropped');
  assert.equal(worth([u('what time?')]), false, 'a short question alone is under the line');
  assert.equal(worth([u('what time?'), v("It's three fifteen.")]), true, "with the answer the voice gave it, it is");
  assert.equal(worth([v("It's about three in the afternoon.")]), true, 'the voice answering on its own counts');
  assert.equal(worth([{ role: 'otto', text: 'Your meeting moved to four this afternoon.' }]), false, "Otto's own words, never");
});

/** A voice with an android call on, lines put straight in its transcript. */
async function onCall() {
  const h = History.in(fs.mkdtempSync(path.join(os.tmpdir(), 'otto-voice-')));
  const got: Incoming[] = [], notes: string[] = [], logs: string[] = [];
  const voice = new Voice({ provider: 'android' }, { notify: async t => { notes.push(t); }, log: m => logs.push(m), history: h });
  await voice.start(m => got.push(m));
  await voice.open({});
  const call: any = voice.call;
  const spoken = async () => (await call.poll(0, 0)).events.filter((e: any) => e.type === 'speak').map((e: any) => e.text);
  return { voice, call, t: call.transcript as Transcript, got, notes, logs, h, spoken };
}

test("a reply that's behind the call isn't said: the agent gets the newer lines instead, at most twice in a row", async () => {
  const c = await onCall();
  c.t.add('user', 'hmm');
  await c.voice.send('user', 'Your flight is at nine.', { reply: true });
  assert.deepEqual(await c.spoken(), ['Your flight is at nine.'], 'noise holds nothing back');

  c.t.add('user', 'what is the weather tomorrow');
  c.t.add('voice', 'It looks sunny, about twenty five degrees.');
  await assert.rejects(c.voice.send('user', 'Tomorrow is sunny.', { reply: true }), (e: any) => e instanceof Stale
    && e.message === 'Not said: the call has moved on since you wrote this. Newer on the call:\nUser: hmm\nUser: what is the weather tomorrow\n'
      + 'Voice: It looks sunny, about twenty five degrees.\nTake it into account and send your reply again, or send nothing if the call already covered it.');
  assert.deepEqual(c.t.unseen(), [], 'the lines went to the agent: seen');
  assert.ok(c.h.all.filter(e => e.role !== 'otto').every(e => e.delivered), 'and delivered on disk');
  assert.ok(c.logs.some(l => /held back a reply for 3 newer lines on the call \(1 in a row\)/.test(l)));

  c.t.add('user', 'and what about Saturday and Sunday');
  await assert.rejects(c.voice.send('user', 'Sunny.', { reply: true }), Stale);
  c.t.add('user', 'actually also check on Monday please');
  await c.voice.send('user', 'Sunny all week.', { reply: true });
  assert.equal((await c.spoken()).at(-1), 'Sunny all week.', 'the third in a row is said');

  // Not the agent's own reply (`otto send` from a scheduled run): said whatever's new.
  c.t.add('user', 'one more thing about the trip');
  await c.voice.send('user', 'Reminder: pack.');
  assert.equal((await c.spoken()).at(-1), 'Reminder: pack.');
  await c.voice.hangUp('test');

  // No call: a notification, never held back.
  await c.voice.send('user', 'Done.', { reply: true });
  assert.deepEqual(c.notes, ['Done.']);
});

test("a call's new lines go into the agent's turn as one block; a reply sent after them is said", async () => {
  const c = await onCall();
  c.t.add('user', 'uh');
  c.t.add('user', 'and add milk to the list');
  c.t.add('voice', 'Sure, milk too.');
  await new Promise(r => setTimeout(r, 1100));
  assert.equal(c.got.length, 1);
  assert.equal(c.got[0].steer, true);
  assert.equal(c.got[0].text, 'On the call just now:\nUser: uh\nUser: and add milk to the list\nVoice: Sure, milk too.');
  assert.equal(c.t.unseen().length, 3, 'unseen until the core writes it (an idle agent drops it)');
  c.got[0].delivered!();
  assert.deepEqual(c.t.unseen(), []);
  await c.voice.send('user', 'Added eggs and milk.', { reply: true });
  assert.deepEqual(await c.spoken(), ['Added eggs and milk.'], 'not held back: the agent had seen it');

  c.t.add('user', 'okay');
  await new Promise(r => setTimeout(r, 1100));
  assert.equal(c.got.length, 1, 'noise alone steers nothing');
  await c.voice.hangUp('test');
});

test('gpt-live: a delegation goes to Otto; its messages go back into that delegation, then into the session', async () => {
  const { LiveCall } = await import('../channels/voice/live.js');
  const handed: string[] = [];
  let deliver = () => {};
  const call: any = new LiveCall({ toAgent: (t, _r, d) => { handed.push(t); deliver = d ?? (() => {}); }, log: () => {} });
  const sent: any[] = [];
  call.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  call.up = true;
  call.event({ type: 'turn.done', turn: { role: 'user', transcript: 'what is on my calendar' } });
  call.event({ type: 'delegation.created', item: { id: 'd1', type: 'delegation', target: 'client', content: [{ type: 'input_text', text: 'calendar today' }] } });
  await new Promise(r => setTimeout(r, 1600));
  assert.match(handed[0], /User: what is on my calendar[\s\S]*The voice passes on: calendar today/);
  call.say('Two meetings, at ten and at four.', { reply: true });
  assert.deepEqual(sent[0], { type: 'delegation.context.append', delegation_item_id: 'd1', channel: 'speakable',
    content: [{ type: 'input_text', text: 'Two meetings, at ten and at four.' }] });
  call.idle();
  assert.ok(call.delegation, "a turn that ends before the hand-off reached Otto doesn't close the delegation");
  deliver();
  call.idle();
  call.say('[verbatim] ' + 'word '.repeat(150), { reply: true });
  assert.equal(sent[1].type, 'session.context.append', 'with no delegation open, into the session');
  assert.match(sent[1].content[0].text, /^Say this to the user word for word/);
  assert.ok(sent.slice(1).every((e: any) => Buffer.byteLength(e.content[0].text) <= 500), 'in pieces of at most 500 bytes');
  assert.equal(sent.slice(1).map((e: any) => e.content[0].text).join(''), `Say this to the user word for word, and nothing else: ${'word '.repeat(150).trim()}`);
});

test('voice settings: described with OpenAI defaults, changed and checked, kept, and a realtime call retuned', async () => {
  const saved: any[] = [];
  const config: any = { provider: 'openai-realtime', auth: 'codex' };
  const v = new Voice(config, { notify: async () => {}, log: () => {}, save: c => saved.push(structuredClone(c)) });
  const get = (k: string) => v.settings().find(s => s.key === k)!.value;
  assert.equal(get('threshold'), 0.5);
  assert.equal(get('noise'), 'far_field');
  assert.throws(() => v.configure({ threshold: 2 }), /0.3 to 0.95/);
  assert.throws(() => v.configure({ nope: 1 }), /no setting/);
  v.configure({ threshold: 0.8, noise: 'near_field' });
  assert.deepEqual(config.turnDetection, { type: 'server_vad', threshold: 0.8, prefix_padding_ms: 300, silence_duration_ms: 500, interrupt_response: true, create_response: true });
  assert.deepEqual(config.noiseReduction, { type: 'near_field' });
  assert.deepEqual(saved.at(-1).turnDetection, config.turnDetection);
  v.configure({ turnMode: 'semantic_vad', eagerness: 'low' });
  assert.deepEqual(config.turnDetection, { type: 'semantic_vad', eagerness: 'low', interrupt_response: true, create_response: true });
  v.configure({ noise: 'off', provider: 'openai-live' });
  assert.equal(config.noiseReduction, null);
  assert.equal(config.provider, 'openai-live');
  // Dictation's own, kept apart from the call's: the phone in hand (near) and the Kindle's, across the room (far)
  assert.deepEqual([get('micThreshold'), get('micSilenceMs'), get('micNoise')], [0.3, 800, 'off']);
  assert.deepEqual([get('kindleThreshold'), get('kindleSilenceMs'), get('kindleNoise')], [0.2, 500, 'off']);
  assert.throws(() => v.configure({ kindleThreshold: 0.95 }), /0.05 to 0.9/);
  v.configure({ kindleThreshold: 0.1, kindleNoise: 'far_field' });
  assert.deepEqual(config.dictation, { near: { threshold: 0.3, silenceMs: 800, noise: 'off' }, far: { threshold: 0.1, silenceMs: 500, noise: 'far_field' } });
  v.configure({ micSilenceMs: 1000 });
  assert.equal(config.dictation.near.silenceMs, 1000);
  assert.equal(config.dictation.far.threshold, 0.1);
  assert.equal(config.noiseReduction, null);
  // The first version's one flat hearing was the Kindle's
  const { dictation } = await import('../channels/voice/settings.js');
  assert.deepEqual(dictation({ dictation: { threshold: 0.15, silenceMs: 600, noise: 'off' } }, 'far'), { threshold: 0.15, silenceMs: 600, noise: 'off' });
  assert.deepEqual(dictation({ dictation: { threshold: 0.15, silenceMs: 600, noise: 'off' } }, 'near'), { threshold: 0.3, silenceMs: 800, noise: 'off' });
  const { OpenAICall } = await import('../channels/voice/openai.js');
  const call: any = new OpenAICall({ toAgent: () => {}, log: () => {} }, { apiKey: 'k' });
  const sent: any[] = [];
  call.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  call.retune({ type: 'server_vad', threshold: 0.9 }, null);
  assert.deepEqual(sent[0].session.audio.input, { turn_detection: { type: 'server_vad', threshold: 0.9 }, noise_reduction: null });
});

test("dictation at /transcribe (the hub's) and /voice/transcribe: with no engine, a plain reason, then done", async () => {
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'no-codex-'));
  const server = serveVoice(0, { assistant: () => null, bots: () => [], assign: async () => {}, log: () => {} });
  await new Promise(r => server.once('listening', r));
  const port = (server.address() as any).port;
  const { default: WebSocket } = await import('ws');
  try {
    for (const p of ['/transcribe', '/voice/transcribe']) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${p}`);
      const got: any[] = [];
      await new Promise<void>(resolve => {
        ws.on('message', d => got.push(JSON.parse(String(d))));
        ws.on('close', () => resolve());
      });
      assert.deepEqual(got.map(m => m.type), ['error', 'done'], p);
      assert.match(got[0].message, /^Codex isn't signed in on the assistant's machine \(run codex login there\), and there's no Deepgram key/);
    }
    const other = new WebSocket(`ws://127.0.0.1:${port}/elsewhere`);
    await new Promise<void>(resolve => { other.on('error', () => resolve()); other.on('close', () => resolve()); });
  } finally {
    server.close();
    if (prev === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prev;
  }
});

test("dictation hears as the assistant's calls do: its transcription settings win over the defaults", async () => {
  const { settings, plain } = await import('../transcribe.js');
  assert.deepEqual(settings({ log: () => {} }), { language: 'en', prompt: 'English, sometimes with Hindi words; write everything in Latin letters.', model: 'gpt-4o-transcribe' });
  assert.deepEqual(settings({ log: () => {}, transcription: { model: 'gpt-transcribe', languages: ['en', 'hi'], keywords: ['aiRA'] } }),
    { model: 'gpt-transcribe', languages: ['en', 'hi'], keywords: ['aiRA'] });
  assert.equal(settings({ log: () => {}, transcription: { languages: ['en'] } }).model, 'gpt-4o-transcribe');
  assert.match(plain('The Codex sign-in has expired. Run any codex command'), /sign-in on the assistant's machine has expired/);
  assert.match(plain('OpenAI refused a realtime key (401): bad sk-abcdefghijklmnop'), /OpenAI refused the sign-in/);
  assert.doesNotMatch(plain('OpenAI refused a realtime key (500): sk-abcdefghijklmnop'), /sk-abc/);
});

test('message_chat names a device: the assistant may run on the hub, which has no chats', async () => {
  const { sessionTool } = await import('../channels/voice/sessions.js');
  for (const device of [undefined, '', ' ', 'all']) {
    assert.equal(await sessionTool('message_chat', { chat: 'x', text: 'hi', device }), 'Failed: say which device the chat is on, as list_chats names it');
  }
});

test('dictation finishing waits while text is still coming, up to a limit', async () => {
  const { quietWait } = await import('../transcribe.js');
  const at = Date.now(), took = () => Date.now() - at;
  // Nothing comes: over after the quiet time
  assert.ok(await new Promise<number>(r => { quietWait(40, 1000, () => r(took())); }) < 200);
  // Words keep coming every 25 ms for 150 ms: the wait outlasts the quiet time, and ends 40 ms after the last
  const start = Date.now();
  const long = await new Promise<number>(r => {
    const w = quietWait(40, 1000, () => r(Date.now() - start));
    let n = 0;
    const i = setInterval(() => { w.touch(); if (++n === 6) clearInterval(i); }, 25);
  });
  assert.ok(long >= 150 && long < 500, `waited ${long} ms`);
  // They never stop: over at the limit all the same
  const s2 = Date.now();
  const capped = await new Promise<number>(r => {
    const w = quietWait(40, 120, () => { clearInterval(i); r(Date.now() - s2); });
    const i = setInterval(() => w.touch(), 10);
  });
  assert.ok(capped >= 110 && capped < 400, `capped at ${capped} ms`);
  // Stopped (the text all came): over() isn't called
  let called = false;
  quietWait(20, 100, () => { called = true; }).stop();
  await new Promise(r => setTimeout(r, 60));
  assert.equal(called, false);
});

test('a finished recording is written down whole: no speech detection, all the audio, one commit, the text back', async () => {
  const { transcribeWhole, pieces } = await import('../transcribe.js');
  const { EventEmitter } = await import('node:events');
  // OpenAI's side: answers the commit with what `answer` gives
  const fake = (answer: (say: (e: unknown) => void, commit: number) => void) => {
    const sent: any[] = [];
    let session: any = null, closed = false, commits = 0;
    const open = async (_o: unknown, s: unknown) => {
      session = s;
      const ws = new EventEmitter() as any;
      ws.send = (data: string) => {
        const m = JSON.parse(data);
        sent.push(m);
        if (m.type === 'input_audio_buffer.commit') { const n = ++commits; setImmediate(() => answer(e => ws.emit('message', JSON.stringify(e)), n)); }
      };
      ws.close = () => { closed = true; };
      return ws;
    };
    return { open, sent, session: () => session, closed: () => closed };
  };
  const pcm = Buffer.alloc(48_000, 1); // a second
  const o = { log: () => {}, auth: 'api-key', apiKey: 'sk-test', hearing: { threshold: 0.3, silenceMs: 800, noise: 'far_field' } };
  const f = fake(say => {
    say({ type: 'input_audio_buffer.committed', item_id: 'a' });
    say({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'a', delta: 'Hello' });
    say({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: ' Hello there. ' });
  });
  assert.equal(await transcribeWhole(o, pcm, f.open), 'Hello there.');
  const input = f.session().audio.input;
  assert.equal(f.session().type, 'transcription');
  assert.equal(input.turn_detection, null);
  assert.deepEqual(input.noise_reduction, { type: 'far_field' });
  assert.equal(input.transcription.model, 'gpt-4o-transcribe');
  assert.equal(input.transcription.language, 'en');
  // All the audio, in order, then one commit, and the session closed
  const appended = f.sent.filter(m => m.type === 'input_audio_buffer.append');
  assert.deepEqual(Buffer.concat(appended.map(m => Buffer.from(m.audio, 'base64'))), pcm);
  assert.deepEqual(f.sent.filter(m => m.type !== 'input_audio_buffer.append'), [{ type: 'input_audio_buffer.commit' }]);
  assert.equal(f.sent.at(-1).type, 'input_audio_buffer.commit');
  assert.equal(f.closed(), true);
  // Nothing said in it: no text, no failure
  assert.equal(await transcribeWhole(o, pcm, fake(say => say({ type: 'error', error: { code: 'input_audio_buffer_commit_empty', message: 'buffer too small' } })).open), '');
  // OpenAI failing is a failure, with no key in it
  await assert.rejects(transcribeWhole(o, pcm, fake(say => say({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'a', error: { message: 'bad sk-abcdefgh' } })).open),
    (e: any) => /couldn't write it down: bad \[key\]/.test(e.message));
  await assert.rejects(transcribeWhole(o, pcm, fake(say => say({ type: 'error', error: { message: 'boom' } })).open), /boom/);
  await assert.rejects(transcribeWhole(o, pcm, async () => { throw new Error('no OpenAI API key'); }), /no OpenAI API key/);

  // A long recording goes in pieces of at most 2 minutes, cut where it's quietest; nothing lost, nothing twice
  const long = Buffer.alloc(300 * 48_000);
  for (let i = 0; i < long.length; i += 2) long.writeInt16LE(1000, i);
  long.fill(0, 100 * 48_000, 101 * 48_000);   // a second of silence at 100 s, and at 200 s
  long.fill(0, 200 * 48_000, 201 * 48_000);
  const cut = pieces(long);
  assert.equal(cut.length, 3);
  assert.deepEqual(Buffer.concat(cut), long);
  for (const at of [cut[0].length, cut[0].length + cut[1].length]) assert.ok([100, 200].some(s => at >= s * 48_000 && at <= (s + 1) * 48_000), `cut in a silence (${at / 48_000} s)`);
  assert.equal(pieces(pcm).length, 1);
  // Their texts joined in the order committed, though the second's comes first
  const g = fake((say, n) => {
    say({ type: 'input_audio_buffer.committed', item_id: `i${n}` });
    if (n === 3) for (const k of [2, 1, 3]) say({ type: 'conversation.item.input_audio_transcription.completed', item_id: `i${k}`, transcript: `part ${k}.` });
  });
  assert.equal(await transcribeWhole(o, long, g.open), 'part 1. part 2. part 3.');
  assert.equal(g.sent.filter(m => m.type === 'input_audio_buffer.commit').length, 3);
});
