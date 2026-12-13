// Telegram's live reply against a fake Bot API: one message per turn, sent then edited, edits coalesced, the tool
// line, the closing line when another channel cuts in, overflow into a quiet new message, the "finished"
// notification, and Telegram's errors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Telegram } from '../channels/telegram.js';
import { pieces } from '../channels/telegram-live.js';

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

function setup(o: { finishedAfter?: number; progressAfter?: number; fail?: (method: string, body: any) => Error | null } = {}) {
  const calls: { method: string; body: any }[] = [];
  const notes: { text: string; username: string }[] = [];
  const tg = new Telegram('t', () => {}, {
    progressAfter: o.progressAfter ?? 0, finishedAfter: o.finishedAfter ?? 0, editEvery: 30, tick: 20,
    notify: async (text, username) => { notes.push({ text, username }); },
  });
  let id = 100;
  (tg as any).handle = '@otto_bot';
  (tg as any).call = async (method: string, body: any) => {
    const err = o.fail?.(method, body);
    if (err) throw err;
    calls.push({ method, body });
    return method === 'sendMessage' ? { message_id: ++id } : true;
  };
  const input = (turn: number, kind = 'telegram', label = 'Telegram') => tg.follow({ type: 'input', turn, kind, label, chat: kind === 'telegram' ? 7 : 'user' });
  return { tg, calls, notes, input };
}

test('live: the first block is a new message, later ones edit it, coalesced; the end can notify', async () => {
  const t = setup({ finishedAfter: 0.05 });
  t.tg.follow({ type: 'start', turn: 1 });
  assert.equal(t.tg.follow({ type: 'text', turn: 1, text: 'not ours' }), false, 'no Telegram message in this turn yet');
  t.input(1);
  assert.equal(t.tg.follow({ type: 'text', turn: 1, text: 'On it: **looking**.' }), true);
  await wait(10);
  assert.deepEqual(t.calls.map(c => c.method), ['sendMessage']);
  assert.equal(t.calls[0].body.text, 'On it: <b>looking</b>.');
  assert.equal(t.calls[0].body.chat_id, 7);
  assert.equal(t.calls[0].body.disable_notification, undefined, 'the first message notifies');

  t.tg.follow({ type: 'text', turn: 1, text: 'Two.' });
  t.tg.follow({ type: 'text', turn: 1, text: 'Three.' });
  await wait(80);
  assert.deepEqual(t.calls.map(c => c.method), ['sendMessage', 'editMessageText'], 'two blocks, one edit');
  assert.equal(t.calls[1].body.message_id, 101);
  assert.equal(t.calls[1].body.text, 'On it: <b>looking</b>.\n\nTwo.\n\nThree.');

  t.tg.follow({ type: 'end', turn: 1 });
  await wait(80);
  assert.equal(t.calls.length, 2, 'nothing left to change');
  assert.deepEqual(t.notes, [{ text: 'Replied on Telegram: Three.', username: 'otto_bot' }]);
  assert.equal(t.tg.follow({ type: 'text', turn: 1, text: 'late' }), false);
});

test('live: a quick reply brings no "finished" notification', async () => {
  const t = setup({ finishedAfter: 10 });
  t.input(1);
  t.tg.follow({ type: 'text', turn: 1, text: 'Hi.' });
  await wait(10);
  t.tg.follow({ type: 'end', turn: 1 });
  await wait(10);
  assert.equal(t.notes.length, 0);
});

test('live: a long tool shows on the last line while it runs', async () => {
  const t = setup();
  t.input(1);
  t.tg.follow({ type: 'text', turn: 1, text: 'Running the tests.' });
  t.tg.follow({ type: 'tool', turn: 1, id: 'a', name: 'Bash', phase: 'start', detail: 'npm test' });
  t.tg.follow({ type: 'tool', turn: 1, id: 'b', name: 'mcp__bot__send_message', phase: 'start' });
  await wait(60);
  const last = () => t.calls.at(-1)!.body.text;
  assert.equal(last(), 'Running the tests.\n\n<i>working: Bash (npm test) · 0 s</i>', 'the longest-running tool');
  t.tg.follow({ type: 'tool', turn: 1, id: 'a', name: '', phase: 'end' });
  await wait(60);
  assert.equal(last(), 'Running the tests.\n\n<i>working: send_message · 0 s</i>', 'an MCP tool by its own name');
  t.tg.follow({ type: 'tool', turn: 1, id: 'b', name: '', phase: 'end' });
  await wait(60);
  assert.equal(last(), 'Running the tests.');
  t.tg.follow({ type: 'end', turn: 1 });
});

test('live: a tool under the threshold doesn\'t show', async () => {
  const t = setup({ progressAfter: 30 });
  t.input(1);
  t.tg.follow({ type: 'text', turn: 1, text: 'Hi.' });
  t.tg.follow({ type: 'tool', turn: 1, id: 'a', name: 'Bash', phase: 'start' });
  await wait(60);
  t.tg.follow({ type: 'tool', turn: 1, id: 'a', name: '', phase: 'end' });
  t.tg.follow({ type: 'end', turn: 1 });
  await wait(60);
  assert.deepEqual(t.calls.map(c => c.method), ['sendMessage']);
});

test('live: another channel\'s message in the turn closes the message with a line; a new Telegram one starts afresh', async () => {
  const t = setup({ finishedAfter: 0.001 });
  t.input(1);
  t.tg.follow({ type: 'text', turn: 1, text: 'Half an answer.' });
  await wait(10);
  t.input(1, 'bot', 'bot'); // the bot's own reminder: no interruption
  t.input(1, 'otto_voice', 'Otto voice');
  assert.equal(t.tg.follow({ type: 'text', turn: 1, text: 'For the call.' }), false, 'no longer shown on Telegram');
  t.tg.follow({ type: 'end', turn: 1 });
  await wait(60);
  assert.equal(t.calls.at(-1)!.body.text, 'Half an answer.\n\n<i>— interrupted by Otto voice</i>');
  assert.equal(t.notes.length, 0, 'no "finished" for a reply that was cut off');

  t.input(2);
  t.tg.follow({ type: 'text', turn: 2, text: 'First.' });
  await wait(10);
  t.input(2); // another Telegram message into the same turn: its answer comes below it
  t.tg.follow({ type: 'text', turn: 2, text: 'Second.' });
  await wait(60);
  const sends = t.calls.filter(c => c.method === 'sendMessage').map(c => c.body.text);
  assert.deepEqual(sends, ['Half an answer.', 'First.', 'Second.']);
});

test('live: past the limit the reply goes on in a new message, without a notification', async () => {
  const t = setup();
  t.input(1);
  const para = 'word '.repeat(300).trim(); // 1499 characters
  for (let i = 0; i < 3; i++) t.tg.follow({ type: 'text', turn: 1, text: para });
  await wait(60);
  t.tg.follow({ type: 'text', turn: 1, text: 'The end.' });
  await wait(60);
  const sends = t.calls.filter(c => c.method === 'sendMessage');
  assert.equal(sends.length, 2);
  assert.equal(sends[1].body.disable_notification, true);
  assert.equal(sends[0].body.text, `${para}\n\n${para}`);
  assert.equal(t.calls.at(-1)!.body.text, `${para}\n\nThe end.`);
  assert.equal(t.calls.at(-1)!.body.message_id, 102);
  t.tg.follow({ type: 'end', turn: 1 });
});

test('live: "not modified" is no error, and HTML Telegram can\'t parse goes as plain text', async () => {
  let bad = true;
  const t = setup({
    fail: (m, b) => {
      if (m === 'editMessageText' && b.text === 'A\n\nB') return new Error('editMessageText: Bad Request: message is not modified');
      if (b.parse_mode && bad) { bad = false; return new Error("sendMessage: Bad Request: can't parse entities"); }
      return null;
    },
  });
  t.input(1);
  t.tg.follow({ type: 'text', turn: 1, text: 'A' });
  await wait(10);
  assert.deepEqual(t.calls[0].body, { chat_id: 7, link_preview_options: { is_disabled: true }, text: 'A' });
  t.tg.follow({ type: 'text', turn: 1, text: 'B' });
  await wait(60);
  t.tg.follow({ type: 'end', turn: 1 });
  await wait(60);
  assert.equal(t.calls.length, 1, 'the edit Telegram called unchanged is taken as done');
});

test('pieces: cuts at paragraphs, never moves a cut already made, and keeps code blocks whole', () => {
  assert.deepEqual(pieces('a\n\nb', 10), ['a\n\nb']);
  assert.deepEqual(pieces('aaaaaa\n\nbbbbbb', 10), ['aaaaaa', 'bbbbbb']);
  assert.deepEqual(pieces('aaaaaa\n\nbbbbbb\n\ncc', 10), ['aaaaaa', 'bbbbbb\n\ncc']);
  assert.deepEqual(pieces('aaaaaa\n\nbbbbbb\n\nccc', 10), ['aaaaaa', 'bbbbbb', 'ccc']);
  const code = '```js\nline1\nline2\nline3\n```';
  const ps = pieces(code, 14);
  assert.ok(ps.length > 1);
  assert.deepEqual(ps.join('\n').split('\n').filter(l => !l.startsWith('```')), ['line1', 'line2', 'line3'], 'every line, in order');
  for (const p of pieces(code, 14)) assert.equal((p.match(/^```/gm) ?? []).length % 2, 0, `balanced: ${JSON.stringify(p)}`);
});
