import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveChats, limited } from '../live.js';

/** A machine with agents a and b, whose chats and stamps the test sets. */
function machine() {
  const rows: Record<string, any[]> = { a: [], b: [] };
  const stamps: Record<string, string | null> = { a: '1', b: '1' };
  const reads: string[] = [];
  let freshes = 0;
  const said: any[] = [];
  const live = new LiveChats(() => {}, () => ['a', 'b'],
    async a => { reads.push(a); return rows[a].map(r => ({ ...r })); },
    async a => stamps[a],
    async () => { freshes++; });
  live.on('say', (j: string) => said.push(JSON.parse(j)));
  return { live, rows, stamps, reads, said, freshes: () => freshes };
}
const chat = (agent: string, id: string, lastActive: number, state = 'idle') => ({ agent, id, lastActive, state });

test('a watch says the whole list, then only what changed', async () => {
  const m = machine();
  m.rows.a = [chat('a', '1', 10), chat('a', '2', 20)];
  m.rows.b = [chat('b', '1', 15)];
  m.live.watch(50);
  await m.live.check();
  assert.equal(m.said.length, 1);
  assert.equal(m.said[0].full, true);
  assert.deepEqual(m.said[0].sessions.map((s: any) => `${s.agent}/${s.id}`), ['a/2', 'b/1', 'a/1']);
  const v = m.said[0].version;
  // The claude.ai answer asked for on watch reads every agent once more: nothing new in it here
  await new Promise(r => setTimeout(r, 10));
  await m.live.check();
  assert.equal(m.said.length, 1);

  // Nothing changed: nothing read, nothing said
  m.reads.length = 0;
  await m.live.check();
  assert.deepEqual(m.reads, []);
  assert.equal(m.said.length, 1);

  // a's stamp moved: only a read again; a chat went busy, one is gone
  m.rows.a = [chat('a', '2', 30, 'busy')];
  m.stamps.a = '2';
  await m.live.check();
  assert.deepEqual(m.reads, ['a']);
  const d = m.said[1];
  assert.equal(d.base, v);
  assert.equal(d.version, v + 1);
  assert.deepEqual(d.changed.map((s: any) => `${s.id}:${s.state}`), ['2:busy']);
  assert.deepEqual(d.removed, ['a/1']);
  m.live.unwatch();
});

test('touch reads every agent again; current() is the list while watched', async () => {
  const m = machine();
  m.rows.b = [chat('b', '1', 5)];
  assert.equal(m.live.current(), null);
  m.live.watch(50);
  await m.live.check();
  await new Promise(r => setTimeout(r, 10));
  await m.live.check();
  assert.equal(m.live.current()!.length, 1);
  m.reads.length = 0;
  m.rows.a = [chat('a', 'new', 99)]; // started here: no stamp change needed
  m.live.touch();
  assert.equal(m.live.current(), null); // stale until read again
  await m.live.check();
  assert.deepEqual(m.reads.sort(), ['a', 'b']);
  assert.deepEqual(m.said.at(-1).changed.map((s: any) => s.id), ['new']);
  m.live.unwatch();
});

test('each watch asks claude.ai once, after the list from disk', async () => {
  const m = machine();
  m.live.watch(50);
  await m.live.check();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(m.freshes(), 1);
  assert.equal(m.said[0].full, true);
  m.live.watch(50); // Chats opened again
  await new Promise(r => setTimeout(r, 20));
  assert.equal(m.freshes(), 2);
  assert.equal(m.said.filter(s => s.full).length, 2);
  m.live.unwatch();
});

test('the limit is per agent, and more says some agent has older chats', () => {
  const list = [chat('a', '1', 5), chat('a', '2', 4), chat('b', '1', 3), chat('a', '3', 2)];
  const r = limited(list, 2);
  assert.deepEqual(r.sessions.map(s => `${s.agent}/${s.id}`), ['a/1', 'a/2', 'b/1']);
  assert.equal(r.more, true);
  assert.equal(limited(list, 0).more, false);
});
