// Links into the Otto app (otto link): /go/<what>?<parameters>, and where the door's address comes from.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { doorBase, goLink } from '../links.js';

const base = 'https://door.example.com';

test('every link: the route names what opens, the rest are parameters', () => {
  assert.equal(goLink(base, 'files', { machine: 'lenovo', path: '/home/me/x.md' }), `${base}/go/files?machine=lenovo&path=%2Fhome%2Fme%2Fx.md`);
  assert.equal(goLink(base, 'terminal', { machine: 'devbox', window: 'phone:@3' }), `${base}/go/terminal?machine=devbox&window=phone%3A%403`);
  assert.equal(goLink(base, 'terminal', { machine: 'devbox', window: undefined }), `${base}/go/terminal?machine=devbox`);
  assert.equal(goLink(base, 'desktop', { machine: 'devbox' }), `${base}/go/desktop?machine=devbox`);
  assert.equal(goLink(base, 'chat', { machine: 'lenovo', id: 'a/b', agent: 'opencode' }), `${base}/go/chat?machine=lenovo&id=a%2Fb&agent=opencode`);
  assert.equal(goLink(base, 'browser', { tab: 't12' }), `${base}/go/browser?tab=t12`);
});

test('a value is encoded whole: brackets, quotes and + too, and it decodes back exactly', () => {
  assert.equal(goLink(base, 'files', { machine: 'm', path: '/a/report (final)!+.md' }), `${base}/go/files?machine=m&path=%2Fa%2Freport%20%28final%29%21%2B.md`);
  const odd = '/a/ü & é?#=%.txt';
  const raw = new URL(goLink(base, 'files', { machine: 'm', path: odd })).search.split('&')[1].slice(5);
  assert.equal(decodeURIComponent(raw), odd);
});

test('the door: the phone\'s pairing door first, else this machine\'s link; its port kept', () => {
  assert.equal(doorBase({ device: { relay: 'wss://door.example.com' } }), base);
  assert.equal(doorBase({ phone: { door_url: 'wss://box.ts.net:8466' }, device: { relay: 'box' } }), 'https://box.ts.net:8466');
  assert.throws(() => doorBase({ device: { relay: 'devbox' } }), /door address/);
});
