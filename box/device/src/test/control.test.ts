// otto desktop on the device (control.ts, and its Mac backend): who may ask, the helper's requests and refs, and what
// goes through the screen. The helper here is a stand-in that answers with what it was asked; the real one needs a Mac's screen and permissions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { DeviceConfig } from '../config.js';
import { combo, keysym, pointerEvent, typed } from '../vnc-input.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-mac-'));
const fake = path.join(dir, 'helper');
fs.writeFileSync(fake, `#!${process.execPath}
let n = Number(process.argv[2]);
require('node:readline').createInterface({ input: process.stdin }).on('line', l => {
  const q = JSON.parse(l);
  if (q.app === 'crash') process.exit(3);
  if (q.app === 'nobody') return console.log(JSON.stringify({ id: q.id, error: 'no app "nobody" is open', status: 404 }));
  if (q.op === 'ui') n += 10;
  console.log(JSON.stringify({ id: q.id, text: JSON.stringify(q), ...(q.op === 'ui' ? { next: n } : {}) }));
});
`, { mode: 0o755 });
process.env.OTTO_MAC_HELPER = fake;
process.env.OTTO_CONTROL_STATE = dir;
const { control } = await import('../control.js');
const { arrive, macControl, onFramebuffer } = await import('../control-mac.js');
const { chatsServer } = await import('../chats.js');

const quiet = () => {};
const backend = macControl(null, quiet);
after(() => backend.stop());
const ask = (q: any) => control(backend, q, 'lenovo', quiet);

test('a request reaches the helper, and its refusal comes back with its status', async () => {
  assert.deepEqual(JSON.parse((await ask({ op: 'click', ref: 'e3' })).text), { ref: 'e3', op: 'click', id: 1 });
  await assert.rejects(ask({ op: 'ui', app: 'nobody' }), (e: any) => e.status === 404 && /no app/.test(e.message));
  await assert.rejects(ask({ op: 'rm' }), (e: any) => e.status === 400);
});

test('a helper that dies is an error, and the next request starts another, its refs numbered on', async () => {
  await ask({ op: 'ui' });
  const next = Number(fs.readFileSync(path.join(dir, 'control-ref'), 'utf8'));
  assert.equal(next, 11);
  await assert.rejects(ask({ op: 'ui', app: 'crash' }), (e: any) => e.status === 502);
  await ask({ op: 'ui' });
  assert.equal(Number(fs.readFileSync(path.join(dir, 'control-ref'), 'utf8')), next + 10);
});

test('acts are logged with who asked, never with what was typed', async () => {
  await ask({ op: 'type', ref: 'e1', value: 'hunter2' });
  const log = fs.readFileSync(path.join(dir, 'control.log'), 'utf8');
  assert.match(log, /"from":"lenovo","op":"type","ref":"e1"/);
  assert.doesNotMatch(log, /hunter2/);
});

test('what goes through the screen needs Screen Sharing set up, and a place', async () => {
  await assert.rejects(ask({ op: 'click', x: 1, y: 2 }), (e: any) => e.status === 501);
  await assert.rejects(ask({ op: 'click', x: 1 }), (e: any) => e.status === 400);
  await assert.rejects(ask({ op: 'type', value: 'x' }), (e: any) => e.status === 501);
  await assert.rejects(ask({ op: 'key', key: 'hyper+x' }), (e: any) => e.status === 400);
  assert.match((await ask({ op: 'key', key: 'enter', app: 'Slack' })).text, /"app":"Slack"/); // to an app: the helper's
});

const screen = (over: any) => ({ name: '', x: 0, y: 0, w: 1512, h: 982, pw: 3024, ph: 1964, builtin: true, otto: false, ...over });

test('a point on a screen, in Screen Sharing\'s framebuffer', () => {
  const own = screen({}), otto = screen({ x: 1512, w: 1080, h: 2160, pw: 1080, ph: 2160, builtin: false, otto: true });
  assert.deepEqual(onFramebuffer([own], { w: 3024, h: 1964 }, 100, 50), { x: 200, y: 100 });
  assert.deepEqual(onFramebuffer([own, otto], { w: 4104, h: 2160 }, 1522, 20), { x: 3034, y: 20 });
  assert.equal(onFramebuffer([own], { w: 3024, h: 1964 }, 2000, 50), null);
  assert.equal(onFramebuffer([own], { w: 999, h: 999 }, 100, 50), null); // a layout that doesn't explain the framebuffer
});

test('an empty name is refused, never taken as what the user has in front', async () => {
  for (const q of [{ op: 'key', key: 'enter', app: '' }, { op: 'type', value: 'x', ref: '' }, { op: 'type', value: 'x', window: ' ' },
                   { op: 'click', text: '' }, { op: 'ui', app: '' }, { op: 'key', key: '' }]) {
    await assert.rejects(ask(q), (e: any) => e.status === 400 && /is empty/.test(e.message), JSON.stringify(q));
  }
  assert.equal(JSON.parse((await ask({ op: 'type', ref: 'e3', value: '' })).text).value, ''); // a field emptied
});

test('the wheel with no place is refused on a Mac', async () => {
  await assert.rejects(ask({ op: 'scroll', dir: 'down', app: 'Files' }), (e: any) => e.status === 400 && /scroll where/.test(e.message));
});

test('a click waits for the pointer to get there, and is refused if it never does', async () => {
  let moves = 0;
  await arrive(() => { moves++; }, async () => (moves < 3 ? { x: 5, y: 5 } : { x: 100.4, y: 50 }), 100, 50);
  assert.equal(moves, 3);
  await assert.rejects(arrive(() => {}, async () => ({ x: 5, y: 5 }), 100, 50, 100), (e: any) => e.status === 409 && /nothing was clicked/.test(e.message));
});

test('keys as VNC sends them', () => {
  const keys = (l: Buffer[]) => l.map(m => `${m[1] ? '+' : '-'}${m.readUInt32BE(4).toString(16)}`).join(' ');
  assert.equal(keys(combo('cmd+shift+p')), '+ffe9 +ffe1 +70 -70 -ffe1 -ffe9');
  assert.equal(keys(typed('a\n')), '+61 -61 +ffe1 +ff0d -ff0d -ffe1');
  assert.equal(keysym('é'), 0xe9);
  assert.equal(keysym('🙂'), 0x0101f642);
  assert.deepEqual([...pointerEvent(1, 258, 3)], [5, 1, 1, 2, 0, 3]);
});

function config(over: Partial<DeviceConfig>): DeviceConfig {
  return {
    name: 'mac', relay: 'hub', port: 9401, pipePort: 9402, token: null, tokenFile: '', keyFile: '',
    localPort: 9334, cwd: '/tmp', chats: true, exec: true, files: true, terminal: true,
    terminalSession: 'phone', status: true, desktopVnc: null, desktopPasswordFile: null, desktopUser: null,
    desktopDisplay: null, botsPort: null, forward: {}, ...over,
  };
}

async function post(c: DeviceConfig, from?: string) {
  const server = chatsServer(c, quiet);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/desktop/control`, {
      method: 'POST', headers: from ? { 'x-otto-from': from } : {}, body: JSON.stringify({ op: 'windows' }),
    });
    return r.status;
  } finally { server.close(); }
}

test('only a machine the relay names asks, and not with exec or control = false', async () => {
  assert.equal(await post(config({})), 403);
  assert.equal(await post(config({}), 'phone'), 403);
  assert.equal(await post(config({ exec: false }), 'lenovo'), 403);
  assert.equal(await post(config({ desktopControl: false }), 'lenovo'), 403);
  assert.equal(await post(config({}), 'lenovo'), process.platform === 'darwin' ? 200 : 404);
});
