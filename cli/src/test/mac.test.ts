// otto mac's command lines as the requests they make (mac.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { macRequest } from '../mac.js';

const req = (cmd: string, _: string[], flags = {}) => JSON.parse(JSON.stringify(macRequest(cmd, { _, ...flags })));

test('an element is a ref, or what it says', () => {
  assert.deepEqual(req('click', ['e12']), { cmd: 'click', ref: 'e12' });
  assert.deepEqual(req('click', [], { text: 'Save', app: 'Notes', index: '1' }), { cmd: 'click', text: 'Save', index: 1, app: 'Notes' });
  assert.throws(() => req('click', ['Save']), /not a ref/);
  assert.throws(() => req('click', []), /missing a ref/);
});

test('type: into a ref, an element by what it says, or whatever has the keyboard', () => {
  assert.deepEqual(req('type', ['e3', 'hello', 'there'], { submit: true }), { cmd: 'type', ref: 'e3', value: 'hello there', submit: true });
  assert.deepEqual(req('type', ['hello'], { text: 'Name', app: 'Notes' }), { cmd: 'type', value: 'hello', text: 'Name', app: 'Notes' });
  assert.deepEqual(req('type', ['hello']), { cmd: 'type', value: 'hello' });
  assert.deepEqual(req('type', ['e3', '']), { cmd: 'type', ref: 'e3', value: '' }); // emptied
  assert.throws(() => req('type', ['e3']), /missing the text/);
});

test('tap takes a place, front a window', () => {
  assert.deepEqual(req('tap', ['10', '20'], { double: true }), { cmd: 'tap', x: 10, y: 20, double: true });
  assert.throws(() => req('tap', ['10']), /where/);
  assert.throws(() => req('front', []), /--app or --window/);
  assert.throws(() => req('dance', []), /unknown command/);
});
