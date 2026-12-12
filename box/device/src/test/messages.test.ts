// A chat's history (GET /sessions/messages): pages from the end of the agent's transcript, older ones by cursor, only
// what's new after one, tool inputs and outputs cut, a line still being written left for the next read. A home of
// its own with fake transcripts stands in for the machine's.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-messages-'));
const A = '11111111-2222-4333-8444-555555555555', T = '01a25fa2-4e29-7581-8890-ecda535f56eb';
const line = (o: object) => JSON.stringify(o) + '\n';
const claudeFile = path.join(root, '.claude/projects/-work-parser', `${A}.jsonl`);
const at = '2026-12-12T10:00:00.000Z';
const u = (content: unknown, more: object = {}) => line({ type: 'user', timestamp: at, origin: { kind: 'human' }, message: { role: 'user', content }, ...more });
const a = (block: object, stop = 'tool_use') => line({ type: 'assistant', timestamp: at, effort: 'high', message: { role: 'assistant', model: 'claude-x', stop_reason: stop, usage: { input_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 20 }, content: [block] } });

function transcripts() {
  fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
  fs.writeFileSync(claudeFile,
    u('Make the tokenizer handle tabs') +
    line({ type: 'attachment', attachment: { type: 'date', date: '2026-12-12' } }) +
    a({ type: 'thinking', thinking: '', signature: 'x' }) +
    a({ type: 'text', text: 'Looking at the tokenizer.' }) +
    a({ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'cat ' + 'x'.repeat(900), description: 'Read the tokenizer' } }) +
    u([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'y'.repeat(2000) }]) +
    u('Another Claude session sent a message:\n[From session Parser lead on lenovo via Otto]\n\nAlso keep CRLF.\n\nThis came from another Claude session — not typed by your user.', { isMeta: true, origin: { kind: 'peer' } }) +
    u('<system-reminder>not said</system-reminder>') +
    line({ type: 'some-new-kind', payload: 1 }) +
    a({ type: 'text', text: 'Done: tabs are read as spaces.' }, 'end_turn'));
  const cx = path.join(root, 'codex/sessions/2026/12/10');
  fs.mkdirSync(cx, { recursive: true });
  const rollout = path.join(cx, `rollout-2026-12-10T11-06-42-${T}.jsonl`);
  const ri = (payload: object) => line({ timestamp: at, type: 'response_item', payload });
  fs.writeFileSync(rollout,
    ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n\nrules' }] }) +
    line({ timestamp: at, type: 'turn_context', payload: { model: 'gpt-x', effort: 'low' } }) +
    ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Is the tokenizer fast?' }] }) +
    ri({ type: 'reasoning', summary: [], encrypted_content: 'zzz' }) +
    ri({ type: 'custom_tool_call', call_id: 'call_1', name: 'exec', input: 'await tools.exec_command({cmd:"bench"})' }) +
    ri({ type: 'custom_tool_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: '2 GB/s' }] }) +
    ri({ type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Yes, about 2 GB/s.' }] }) +
    line({ timestamp: at, type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 1234 }, model_context_window: 5000 } } }));
  const { DatabaseSync } = (process as any).getBuiltinModule('node:sqlite');
  const d = new DatabaseSync(path.join(root, 'codex/state_5.sqlite'));
  d.exec('create table threads (id text, rollout_path text)');
  d.prepare('insert into threads values (?, ?)').run(T, rollout);
  d.close();
}

let api: http.Server;
let port = 0;

before(async () => {
  process.env.HOME = root;
  process.env.CODEX_HOME = path.join(root, 'codex');
  process.env.OTTO_CONFIG = path.join(root, 'config.toml');
  fs.writeFileSync(process.env.OTTO_CONFIG, '');
  transcripts();
  const { chatsServer } = await import('../chats.js');
  api = chatsServer({ name: 'box', chats: true, cwd: root, forward: {} } as any, () => {});
  await new Promise<void>(r => api.listen(0, '127.0.0.1', r));
  port = (api.address() as any).port;
});

after(() => { api?.close(); fs.rmSync(root, { recursive: true, force: true }); });

const get = async (q: Record<string, string>) => {
  const r = await fetch(`http://127.0.0.1:${port}/sessions/messages?${new URLSearchParams(q)}`);
  return { status: r.status, body: r.status === 200 ? await r.json() : await r.text() };
};
const kinds = (items: any[]) => items.map(i => i.type);

test("a Claude chat: who spoke, its tools and results, and nothing for lines that aren't the conversation", async () => {
  const { status, body } = await get({ agent: 'claude', chat: A });
  assert.equal(status, 200);
  assert.deepEqual(kinds(body.items), ['user', 'assistant', 'tool_call', 'tool_result', 'user', 'assistant']);
  const [asked, , call, result, peer, done] = body.items;
  assert.deepEqual([asked.from, asked.text], ['user', 'Make the tokenizer handle tabs']);
  assert.deepEqual([call.name, call.summary, call.call], ['Bash', 'Read the tokenizer', 'toolu_1']);
  assert.equal(call.input.command.length, 301); // cut, with its ellipsis
  assert.ok(call.cut > 900);
  assert.deepEqual([result.call, result.output.length, result.cut], ['toolu_1', 301, 2000]);
  assert.deepEqual([peer.from, peer.by, peer.text], ['chat', 'Parser lead on lenovo', 'Also keep CRLF.']);
  assert.equal(done.final, true);
  assert.deepEqual([body.state, body.model, body.effort, body.context.used, body.older], ['not running', 'claude-x', 'high', 1025, null]);
});

test("Otto's own reminders (a request still unanswered) are from otto, not the user", async () => {
  const { convert } = await import('../../../../adapters/claude/messages.mjs' as any);
  const codex = await import('../../../../adapters/codex/messages.mjs' as any);
  const t = '[From Otto: Parser lead (lenovo) is still waiting for your response to request r1a2b3 (reminder 1 of 3). Answer with: otto sessions send --reply r1a2b3 "…".]';
  const wrapped = `Another Claude session sent a message:\n${t}\n\nThis came from another Claude session — not typed by your user.`;
  assert.deepEqual(convert({ type: 'user', isMeta: true, origin: { kind: 'peer' }, message: { content: wrapped } }).map((i: any) => [i.from, i.text]), [['otto', t]]);
  assert.equal(codex.convert({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: t }] } })[0].from, 'otto');
});

test('in full, nothing is cut', async () => {
  const { body } = await get({ agent: 'claude', chat: A, full: '1' });
  assert.equal(body.items[3].output.length, 2000);
  assert.equal(body.items[3].cut, undefined);
});

test('older pages by cursor, each item once, until the start', async () => {
  let { body } = await get({ agent: 'claude', chat: A, limit: '2' });
  const seen = [...body.items];
  assert.deepEqual(kinds(body.items), ['user', 'assistant']);
  while (body.older) { ({ body } = await get({ agent: 'claude', chat: A, limit: '2', before: body.older })); seen.unshift(...body.items); }
  assert.deepEqual(kinds(seen), ['user', 'assistant', 'tool_call', 'tool_result', 'user', 'assistant']);
  assert.equal(new Set(seen.map(i => i.id)).size, 6);
});

test('after a cursor: nothing while nothing is written, a line once it is whole, then only that', async () => {
  const { body: first } = await get({ agent: 'claude', chat: A });
  let { body } = await get({ agent: 'claude', chat: A, after: first.cursor });
  assert.deepEqual([body.items, body.cursor], [[], first.cursor]);
  const next = u('And form feeds?');
  fs.appendFileSync(claudeFile, next.slice(0, 40)); // half a line: Claude is still writing it
  ({ body } = await get({ agent: 'claude', chat: A, after: first.cursor }));
  assert.deepEqual(body.items, []);
  assert.equal((await get({ agent: 'claude', chat: A, limit: '1' })).body.items[0].text, 'Done: tabs are read as spaces.');
  fs.appendFileSync(claudeFile, next.slice(40));
  ({ body } = await get({ agent: 'claude', chat: A, after: first.cursor }));
  assert.deepEqual(body.items.map((i: any) => i.text), ['And form feeds?']);
  assert.deepEqual((await get({ agent: 'claude', chat: A, after: body.cursor })).body.items, []);
});

test("a cursor that isn't this transcript's starts over, and says so", async () => {
  const { body } = await get({ agent: 'claude', chat: A, after: 'deadbeef-zz', limit: '1' });
  assert.equal(body.reset, true);
  assert.equal(body.items.length, 1);
});

test('a Codex chat, in the same shape', async () => {
  const { status, body } = await get({ agent: 'codex', chat: T });
  assert.equal(status, 200);
  assert.deepEqual(kinds(body.items), ['user', 'tool_call', 'tool_result', 'assistant']);
  assert.deepEqual([body.items[0].from, body.items[0].text], ['user', 'Is the tokenizer fast?']);
  assert.deepEqual([body.items[1].name, body.items[1].call, body.items[2].call, body.items[2].output], ['exec', 'call_1', 'call_1', '2 GB/s']);
  assert.equal(body.items[3].final, true);
  assert.deepEqual([body.model, body.effort, body.context], ['gpt-x', 'low', { used: 1234, window: 5000 }]);
});

test('by name, through the list, with which chat it is', async () => {
  const { status, body } = await get({ chat: 'tokenizer handle tabs', limit: '1' });
  assert.equal(status, 200);
  assert.deepEqual([body.chat.agent, body.chat.id], ['claude', A]);
});

test('no such chat is a 404, for every agent', async () => {
  assert.equal((await get({ agent: 'claude', chat: 'nope' })).status, 404);
  const r = await get({ agent: 'antigravity', chat: 'x' });
  assert.equal(r.status, 404);
  assert.match(r.body, /no transcript/);
});

test("an Antigravity transcript's steps: the user's words out of their wrapper, calls paired with the steps after them, messages from other chats", async () => {
  const { convert } = await import('../../../../adapters/antigravity/messages.mjs' as any);
  const step = (o: object) => convert({ status: 'DONE', created_at: at, ...o });
  assert.deepEqual(step({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nFix the tabs\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x.\n</ADDITIONAL_METADATA>' })
    .map((i: any) => [i.type, i.from, i.text]), [['user', 'user', 'Fix the tabs']]);
  const turn = step({ step_index: 4, type: 'PLANNER_RESPONSE', model: 'gemini-x', thinking: 'Reading first.\n\n', tool_calls: [
    { name: 'run_command', args: { CommandLine: 'ls -la', toolSummary: 'List the folder' } }, { name: 'read_file', args: { Path: '/work/a.txt' } }] });
  assert.deepEqual(turn.map((i: any) => [i.type, i.call ?? null, i.summary ?? i.text]), [['thinking', null, 'Reading first.'], ['tool_call', '5', 'ls -la'], ['tool_call', '6', '/work/a.txt']]);
  assert.deepEqual(turn[1].input, { CommandLine: 'ls -la' });
  assert.deepEqual(step({ step_index: 5, type: 'GENERIC', content: 'Created At: a\nCompleted At: b\nCommand exited with code 0.' }).map((i: any) => [i.type, i.call, i.output]), [['tool_result', '5', 'Command exited with code 0.']]);
  assert.equal(step({ step_index: 7, type: 'PLANNER_RESPONSE', content: 'Done.' })[0].final, true);
  const sys = (sender: string, said: string) => step({ step_index: 8, type: 'SYSTEM_MESSAGE', content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=${at} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${said}\n</SYSTEM_MESSAGE>` });
  assert.deepEqual(sys('system', '[From session Parser lead via Otto]\n\nKeep CRLF.').map((i: any) => [i.from, i.by, i.text]), [['chat', 'Parser lead', 'Keep CRLF.']]);
  assert.deepEqual(sys('system', '[From the user (typed on their Kindle) via Otto]\n\nGo on.').map((i: any) => [i.from, i.via, i.text]), [['user', 'Kindle', 'Go on.']]);
  assert.deepEqual(sys('system', '[Notice] All your subagents have been stopped'), []);
  assert.equal(sys('11111111-2222-4333-8444-555555555555/task-5', 'Task id "x/task-5" finished with result:\nDuration: 4s')[0].kind, 'task');
  assert.deepEqual(convert({ type: 'A_NEW_KIND', step_index: 9 }), []);
});
