// Links into the Otto app (otto link): their shape, and where the door's address comes from.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { doorBase, goLink } from '../links.js';

const base = 'https://door.example.com';

test('a file keeps its slashes; odd characters are escaped', () => {
  assert.equal(goLink(base, 'lenovo', 'files', '/home/me/a b#c.txt'), `${base}/go/lenovo/files/home/me/a%20b%23c.txt`);
  assert.equal(goLink(base, 'lenovo', 'files', '/'), `${base}/go/lenovo/files/`);
});

test('a tmux window stays readable; other targets are one segment', () => {
  assert.equal(goLink(base, 'devbox', 'terminal', 'phone:@3'), `${base}/go/devbox/terminal/phone:@3`);
  assert.equal(goLink(base, 'devbox', 'terminal'), `${base}/go/devbox/terminal`);
  assert.equal(goLink(base, 'phone', 'browser', 't12'), `${base}/go/phone/browser/t12`);
  assert.equal(goLink(base, 'lenovo', 'chat', 'a/b', { agent: 'opencode' }), `${base}/go/lenovo/chat/a%2Fb?agent=opencode`);
});

test('the door: the phone\'s pairing door first, else this machine\'s link; its port kept', () => {
  assert.equal(doorBase({ device: { relay: 'wss://door.example.com' } }), base);
  assert.equal(doorBase({ phone: { door_url: 'wss://box.ts.net:8466' }, device: { relay: 'box' } }), 'https://box.ts.net:8466');
  assert.throws(() => doorBase({ device: { relay: 'devbox' } }), /door address/);
});
