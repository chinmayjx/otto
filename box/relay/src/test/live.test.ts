import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { LiveChats } from '../live.js';

/** A tunnel with one phone and machines a and b: what was sent to each, by name. */
function setup() {
  const sent: Record<string, string[]> = { phone: [], a: [], b: [] };
  const t: any = new EventEmitter();
  t.devices = new Map([['a', { kind: 'device', name: 'a' }], ['b', { kind: 'device', name: 'b' }]]);
  t.send = (peer: any, line: string) => sent[peer.name ?? 'phone'].push(line);
  const live = new LiveChats(() => {});
  live.attach(t);
  const phone = { app: 'x', info: {} };
  const said = () => sent.phone.filter(l => l.startsWith('chats ')).map(l => {
    const [, name, ...rest] = l.split(' ');
    return { name, ...JSON.parse(rest.join(' ')) };
  });
  return { t, live, sent, phone, said, a: t.devices.get('a'), b: t.devices.get('b') };
}
const row = (id: string, at: number, state = 'idle') => ({ agent: 'claude', id, lastActive: at, state });

test('a watch has every machine watch; their lists reach the phone, then only changes', () => {
  const s = setup();
  s.t.emit('line', s.phone, ['chats', 'watch', '40']);
  assert.deepEqual(s.sent.phone, ['chats-on']);
  assert.deepEqual(s.sent.a, ['chats watch 40']);
  assert.deepEqual(s.sent.b, ['chats watch 40']);

  s.t.emit('device-chats', s.a, JSON.stringify({ epoch: 'e', version: 1, full: true, sessions: [row('1', 5), row('2', 9)], more: false }));
  let m = s.said().at(-1)!;
  assert.equal(m.name, 'a');
  assert.equal(m.full, true);
  assert.deepEqual(m.sessions.map((x: any) => x.id), ['2', '1']);
  const v = m.version;

  s.t.emit('device-chats', s.a, JSON.stringify({ epoch: 'e', version: 2, base: 1, changed: [row('1', 12, 'busy')], removed: ['claude/2'], more: false }));
  m = s.said().at(-1)!;
  assert.equal(m.base, v);
  assert.deepEqual(m.changed.map((x: any) => x.state), ['busy']);
  assert.deepEqual(m.removed, ['claude/2']);

  // The machine's next full list (a watch again): only what changed in it goes on; nothing, here
  const n = s.said().length;
  s.t.emit('device-chats', s.a, JSON.stringify({ epoch: 'e', version: 3, full: true, sessions: [row('1', 12, 'busy')], more: false }));
  assert.equal(s.said().length, n);
});

test('a change the relay can not place asks the machine for its full list', () => {
  const s = setup();
  s.t.emit('line', s.phone, ['chats', 'watch', '40']);
  s.sent.a.length = 0;
  s.t.emit('device-chats', s.a, JSON.stringify({ epoch: 'e', version: 5, base: 4, changed: [], removed: [], more: false }));
  assert.deepEqual(s.sent.a, ['chats watch 40']);
});

test('a phone coming back with what it has gets nothing again; the last one gone unwatches the machines', () => {
  const s = setup();
  s.t.emit('line', s.phone, ['chats', 'watch', '40']);
  s.t.emit('device-chats', s.a, JSON.stringify({ epoch: 'e', version: 1, full: true, sessions: [row('1', 5)], more: false }));
  const m = s.said().at(-1)!;
  s.t.emit('line', s.phone, ['chats', 'unwatch']);
  assert.equal(s.sent.a.at(-1), 'chats unwatch');

  // Watching again with that version: the relay forgot (unwatched), so nothing from it until the machine says
  s.sent.phone.length = 0;
  s.t.emit('line', s.phone, ['chats', 'watch', '40', JSON.stringify({ a: `${m.epoch}:${m.version}` })]);
  assert.deepEqual(s.sent.phone, ['chats-on']);

  // A second phone, while the relay has a's list: the first is up to date, the second gets the list at once
  s.t.emit('device-chats', s.a, JSON.stringify({ epoch: 'e', version: 2, full: true, sessions: [row('1', 5)], more: false }));
  const now = s.said().at(-1)!;
  const other = { app: 'y', info: {} };
  const before = s.sent.phone.length;
  s.t.emit('line', s.phone, ['chats', 'watch', '40', JSON.stringify({ a: `${now.epoch}:${now.version}` })]);
  assert.deepEqual(s.sent.phone.slice(before), ['chats-on']);
  s.t.emit('line', other, ['chats', 'watch', '40']);
  s.t.emit('gone', s.phone);
  s.t.emit('device-gone', s.a);
  s.t.devices.delete('a');
});

test('a machine going offline is said', () => {
  const s = setup();
  s.t.emit('line', s.phone, ['chats', 'watch', '40']);
  s.t.emit('device-chats', s.b, JSON.stringify({ epoch: 'e', version: 1, full: true, sessions: [], more: false }));
  s.t.devices.delete('b');
  s.t.emit('device-gone', s.b);
  assert.deepEqual(s.said().at(-1), { name: 'b', gone: true });
});
