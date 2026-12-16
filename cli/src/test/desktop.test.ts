// otto desktop's command lines as the requests they make (desktop.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { desktopRequest } from '../desktop.js';

const req = (op: string, _: string[], flags = {}) => JSON.parse(JSON.stringify(desktopRequest(op, { _, ...flags })));

test('click: a ref, what it says, or a place', () => {
  assert.deepEqual(req('click', ['e12']), { op: 'click', ref: 'e12' });
  assert.deepEqual(req('click', [], { text: 'Save', app: 'Notes', index: '1' }), { op: 'click', text: 'Save', index: 1, app: 'Notes' });
  assert.deepEqual(req('click', ['10', '-20'], { double: true }), { op: 'click', x: 10, y: -20, double: true });
  assert.throws(() => req('click', ['Save']), /not a ref/);
  assert.throws(() => req('click', ['10']), /not a ref/);
  assert.throws(() => req('click', []), /missing a ref/);
});

test('type: into a ref, an element by what it says, or what has the focus', () => {
  assert.deepEqual(req('type', ['e3', 'hello', 'there'], { submit: true }), { op: 'type', ref: 'e3', value: 'hello there', submit: true });
  assert.deepEqual(req('type', ['hello'], { text: 'Name', app: 'Notes' }), { op: 'type', value: 'hello', text: 'Name', app: 'Notes' });
  assert.deepEqual(req('type', ['-', 'hello']), { op: 'type', value: 'hello' });
  assert.deepEqual(req('type', ['e3', '']), { op: 'type', ref: 'e3', value: '' }); // emptied
  assert.throws(() => req('type', ['e3']), /missing the text/);
  assert.throws(() => req('type', ['hello']), /where/); // not into whatever has the focus, unless said
});

test('scroll: into view, or the wheel at an element or a place', () => {
  assert.deepEqual(req('scroll', ['e3']), { op: 'scroll', ref: 'e3' });
  assert.deepEqual(req('scroll', ['e3', 'down', '5']), { op: 'scroll', ref: 'e3', dir: 'down', n: 5 });
  assert.deepEqual(req('scroll', ['10', '20', 'up']), { op: 'scroll', x: 10, y: 20, dir: 'up' });
  assert.deepEqual(req('scroll', ['down'], { app: 'Files' }), { op: 'scroll', app: 'Files', dir: 'down' });
  assert.throws(() => req('scroll', ['10', '20']), /which way/);
  assert.throws(() => req('scroll', ['e3', 'sideways']), /which way/);
});

test('focus: an element, a window or an app', () => {
  assert.deepEqual(req('focus', ['e3']), { op: 'focus', ref: 'e3' });
  assert.deepEqual(req('focus', ['w12']), { op: 'focus', window: 'w12' });
  assert.deepEqual(req('focus', [], { app: 'Slack' }), { op: 'focus', app: 'Slack' });
  assert.throws(() => req('focus', []), /missing/);
  assert.throws(() => req('close', []), /missing a window/);
  assert.throws(() => req('dance', []), /unknown command/);
});
