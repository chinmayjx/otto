// Requests between chats (requests.ts): opened, capped, answered once, and the reminders: a chat that worked and went
// idle with its request open is reminded, up to MAX_NUDGES times, and then the asking chat is told.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-requests-'));
process.env.OTTO_REQUESTS_FILE = path.join(dir, 'requests.json');
const rq = await import('../requests.js');
const config: any = { device: 'lenovo', relay: 'http://127.0.0.1:9' };
const from = { device: 'lenovo', id: 'session_A', label: 'Planner (lenovo)' };
const to = { device: 'lenovo', id: 'thread-b', agent: 'codex', label: 'Builder' };

test('a request is capped per pair of chats, and answered once, into the chat that asked', async () => {
  const a = rq.openRequest(from, to);
  assert.match(a.token, /^r[0-9a-f]{6}$/);
  rq.openRequest(from, to); rq.openRequest(from, to);
  assert.throws(() => rq.openRequest(from, to), /already owes Planner \(lenovo\) 3 answers/);
  const sent: [string, string][] = [];
  await rq.answer(config, a.token, 'done: see PR 12', 'session Builder on lenovo', async (q, t) => { sent.push([q, t]); });
  assert.deepEqual(sent, [['session_A', `[Reply from session Builder on lenovo via Otto, to request ${a.token}]\n\ndone: see PR 12`]]);
  assert.equal(rq.findRequest(a.token)?.state, 'answered');
  await assert.rejects(rq.answer(config, a.token, 'again', 'x', async () => {}), /already answered; to say more/);
  await assert.rejects(rq.answer(config, 'rnope00', 'x', 'x', async () => {}), /no request rnope00 on this machine/);
  for (const r of rq.openRequests()) rq.closeRequest(r.token, 'answered');
});

test('reminders: after a turn without an answer, then the asking chat is told', async () => {
  const r = rq.openRequest(from, to);
  const sent: [string, string][] = [];
  const deliver = async (q: string, t: string) => { sent.push([q, t]); };
  const chat = (state: string, lastActive = 0) => [{ id: 'thread-b', state, lastActive }];
  // Idle, not seen working, nothing written: not yet its turn's end
  await rq.check(config, chat('idle'), deliver);
  assert.equal(sent.length, 0);
  for (let n = 1; n <= rq.MAX_NUDGES; n++) {
    await rq.check(config, chat('busy'), deliver); // working on it
    assert.equal(sent.length, n - 1, 'no reminder while it works');
    await rq.check(config, chat('idle'), deliver); // its turn ended, no answer
    assert.equal(sent.length, n);
    assert.equal(sent[n - 1][0], 'thread-b');
    assert.match(sent[n - 1][1], new RegExp(`still waiting for your response to request ${r.token} \\(reminder ${n} of 3\\)`));
  }
  await rq.check(config, chat('busy'), deliver);
  await rq.check(config, chat('idle'), deliver);
  assert.equal(sent.at(-1)![0], 'session_A', 'the asking chat is told');
  assert.match(sent.at(-1)![1], /Builder finished 4 turns without answering/);
  assert.equal(rq.findRequest(r.token)?.state, 'unanswered');
  await rq.check(config, chat('idle'), deliver);
  assert.equal(sent.length, rq.MAX_NUDGES + 1, 'nothing more once closed');
});

test("a short turn between looks counts, once the grace is over: it wrote since it was asked", async () => {
  const r = rq.openRequest(from, to);
  const sent: string[] = [];
  rq.update(l => { const q = l.find(x => x.token === r.token)!; q.last = q.at = Date.now() - 60_000; });
  await rq.check(config, [{ id: 'thread-b', state: 'idle', lastActive: Date.now() - 50_000 }], async (_q, t) => { sent.push(t); });
  assert.equal(sent.length, 1);
  rq.closeRequest(r.token, 'answered');
});

test('closed requests are kept a week, then dropped', () => {
  const r = rq.openRequest(from, to);
  rq.closeRequest(r.token, 'answered');
  rq.update(l => { l.find(x => x.token === r.token)!.closed = Date.now() - 8 * 86400_000; });
  rq.update(() => {});
  assert.equal(rq.findRequest(r.token), null);
});

test('a stopped turn is not an unanswered one: reminders wait until the chat works again', async () => {
  const r = rq.openRequest(from, to);
  const sent: string[] = [];
  const deliver = async (_q: string, t: string) => { sent.push(t); };
  const chat = (state: string) => [{ id: 'thread-b', state, lastActive: Date.now() }];
  await rq.check(config, chat('busy'), deliver);
  rq.pauseRequests(['thread-b']); // the user stopped its turn
  await rq.check(config, chat('idle'), deliver);
  rq.update(l => { const q = l.find(x => x.token === r.token)!; q.last = Date.now() - 60_000; });
  await rq.check(config, chat('idle'), deliver);
  assert.equal(sent.length, 0, 'no reminder for the stopped turn, however long it stays idle');
  assert.equal(rq.findRequest(r.token)?.state, 'open');
  await rq.check(config, chat('busy'), deliver); // it works again
  await rq.check(config, chat('idle'), deliver);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /reminder 1 of 3/);
  rq.closeRequest(r.token, 'answered');
});

