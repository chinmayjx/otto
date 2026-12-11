// Searching chats (GET /sessions/search): what was said in Claude Code and Codex transcripts (not tool output or the
// instructions an agent was given), and names and folders of any agent's chats. A home of its own with fake
// transcripts stands in for the machine's.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-search-'));
const A = '11111111-2222-4333-8444-555555555555', B = '66666666-7777-4888-9999-000000000000';
const T = '01a25fa2-4e29-7581-8890-ecda535f56eb';
const line = (o: object) => JSON.stringify(o) + '\n';

function transcripts() {
  const dir = path.join(root, '.claude/projects/-work-parser');
  fs.mkdirSync(dir, { recursive: true });
  const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  fs.writeFileSync(path.join(dir, `${A}.jsonl`),
    line({ type: 'user', cwd: '/work/parser', timestamp: at(30), promptSource: 'cli', message: { role: 'user', content: 'Make the tokenizer handle tabs' } }) +
    line({ type: 'user', cwd: '/work/parser', timestamp: at(29), message: { role: 'user', content: '<system-reminder>the zanzibar rules</system-reminder>' } }) +
    line({ type: 'user', cwd: '/work/parser', timestamp: at(28), message: { role: 'user', content: [{ type: 'tool_result', content: 'zanzibar in a file' }] } }) +
    line({ type: 'assistant', cwd: '/work/parser', timestamp: at(27), message: { role: 'assistant', content: [{ type: 'text', text: 'Done: the Tokenizer now reads tabs as spaces.' }] } }));
  fs.writeFileSync(path.join(dir, `${B}.jsonl`),
    line({ type: 'user', cwd: '/work/parser', timestamp: at(90), promptSource: 'cli', message: { role: 'user', content: 'Write the release notes' } }));
  const cx = path.join(root, 'codex/sessions/2026/12/10');
  fs.mkdirSync(cx, { recursive: true });
  const msg = (role: string, text: string) => line({ timestamp: at(5), type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
  fs.writeFileSync(path.join(cx, `rollout-2026-12-10T11-06-42-${T}.jsonl`),
    msg('user', '# AGENTS.md instructions\n\nMention zanzibar here') + msg('user', 'Is the tokenizer fast?') + msg('assistant', 'Yes, about 2 GB/s.'));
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

const search = async (q: string) => {
  const r = await fetch(`http://127.0.0.1:${port}/sessions/search?q=${encodeURIComponent(q)}`);
  return { status: r.status, body: r.status === 200 ? await r.json() : await r.text() };
};

test('what was said in a chat finds it, with a snippet around the words, any case', async () => {
  const r = await search('AS SPACES');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.sessions.map((s: any) => [s.id, s.match]), [[A, 'text']]);
  assert.equal(r.body.sessions[0].snippet, 'Done: the Tokenizer now reads tabs as spaces.');
  // in its title too: a title match, still with what was said around it (the newest mention)
  const t = (await search('tokenizer')).body.sessions.find((s: any) => s.agent === 'claude');
  assert.equal(t.match, 'title');
  assert.match(t.snippet, /Tokenizer now reads tabs/);
});

test("tool output and the instructions an agent was given aren't what was said", async () => {
  const r = await search('zanzibar');
  assert.deepEqual(r.body.sessions, []);
});

test("a chat's name or folder matches too", async () => {
  const r = await search('release notes');
  assert.deepEqual(r.body.sessions.map((s: any) => [s.id, s.match]), [[B, 'title']]);
  const byFolder = await search('parser');
  assert.deepEqual(byFolder.body.sessions.map((s: any) => s.id).sort(), [A, B].sort());
});

test("Codex's transcripts are searched too, a hit named by its thread", async () => {
  const { search: codex } = await import(path.resolve('../../adapters/codex/sessions.mjs'));
  const hits = await codex('tokenizer');
  assert.deepEqual(hits.map((h: any) => [h.id, h.snippet]), [[T, 'Is the tokenizer fast?']]);
});

test('no words: a 400', async () => {
  assert.equal((await search('  ')).status, 400);
});
