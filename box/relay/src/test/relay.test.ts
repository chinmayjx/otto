// The relay end to end: a real relay process, a fake phone (headless Chromium as its browser), and Playwright
// connecting as two agent sessions. Like people at a shared browser, each session sees every tab; the tabs it
// opens go into a group of its own.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { FakePhone } from './fake-phone.js';

const base = 19300 + Math.floor(Math.random() * 600);
const ports = { tunnel: base, pipe: base + 1, local: base + 3, voice: base + 4, web: base + 5 };
const api = `http://127.0.0.1:${ports.local}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-relay-test-'));
let relay: ChildProcess;
const app = new FakePhone();

before(async () => {
  fs.writeFileSync(path.join(dir, 'token'), 'phone-secret\n');
  fs.writeFileSync(path.join(dir, 'config.toml'), `
[relay]
tailnet_host = "127.0.0.1"
tunnel_port = ${ports.tunnel}
pipe_port = ${ports.pipe}
local_port = ${ports.local}
web_port = ${ports.web}
state_file = "${dir}/state.json"
clips_dir = "${dir}/clips"
[phone]
token_file = "${dir}/token"
[voice]
port = ${ports.voice}
[devices]
registry = "${dir}/devices.json"
state_file = "${dir}/devices-state.json"
`);
  const main = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'main.js');
  relay = spawn(process.execPath, [main], { env: { ...process.env, OTTO_CONFIG: path.join(dir, 'config.toml') }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>(resolve => relay.stdout!.on('data', d => { if (String(d).includes('local API')) resolve(); }));
});

after(() => {
  app.stop();
  relay?.kill();
});

const post = (p: string, body?: any) => fetch(api + p, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

test('without a phone, the browser and the device say so', async () => {
  const r = await post('/show?url=https://example.com');
  assert.equal(r.status, 503);
  assert.match(await r.text(), /not connected/);
  assert.equal((await post('/phone/current', {})).status, 503);
});

test('a wrong token is refused', async () => {
  const bad = new FakePhone();
  await bad.start('127.0.0.1', ports.tunnel, ports.pipe, 'nope').catch(() => {});
  await new Promise(r => setTimeout(r, 200));
  const s = await (await fetch(api + '/status')).json();
  assert.equal(s.browser.phones.length, 0);
  assert.equal(s.device.connected, false);
  bad.stop();
});

test('each session sees every tab, and the tabs it opens go into a group of its own', async () => {
  await app.start('127.0.0.1', ports.tunnel, ports.pipe, 'phone-secret');
  await post('/sessions/alpha?title=' + encodeURIComponent('Alpha work'));

  const a = await chromium.connectOverCDP(`${api}/s/alpha`);
  const b = await chromium.connectOverCDP(`${api}/s/beta`);
  // No tab is made for a session until it opens one: both see the browser's own tab, in no group.
  assert.equal(a.contexts()[0].pages().length, 1, 'alpha sees the user\'s tab');
  assert.equal(b.contexts()[0].pages().length, 1, 'beta sees the user\'s tab');
  const pa = await a.contexts()[0].newPage(), pb = await b.contexts()[0].newPage();
  await pa.goto('data:text/html,<title>A</title>');
  await pb.goto('data:text/html,<title>B</title>');
  assert.equal(await pa.title(), 'A');
  assert.equal(await pb.title(), 'B');

  // A second tab for alpha lands in alpha's group; beta sees it too.
  const pa2 = await a.contexts()[0].newPage();
  await pa2.goto('data:text/html,<title>A2</title>');
  await until(() => b.contexts()[0].pages().length === 4, 'beta sees all four tabs');
  assert.equal(a.contexts()[0].pages().length, 4);

  const s = await (await fetch(api + '/status')).json();
  assert.equal(s.sessions.alpha.title, 'Alpha work');
  assert.equal(s.sessions.beta.title, '');
  assert.notEqual(s.sessions.alpha.group, s.sessions.beta.group);
  assert.equal(app.groupTitles.get(s.sessions.alpha.group), 'Alpha work');
  const groups = [...app.tabs.values()].map(t => t.group);
  assert.equal(groups.filter(g => g === s.sessions.alpha.group).length, 2);
  assert.equal(groups.filter(g => g === s.sessions.beta.group).length, 1);

  await a.close();
  await b.close();
});

test('a session comes back to its group', async () => {
  const before = (await (await fetch(api + '/status')).json()).sessions.alpha.group;
  const a = await chromium.connectOverCDP(`${api}/s/alpha`);
  assert.equal(a.contexts()[0].pages().length, app.tabs.size, 'every tab, its two woken');
  const p = await a.contexts()[0].newPage();
  await p.goto('data:text/html,<title>A3</title>');
  assert.equal((await (await fetch(api + '/status')).json()).sessions.alpha.group, before);
  assert.equal([...app.tabs.values()].filter(t => t.group === before).length, 3, 'its new tab in its old group');
  await a.close();
});

test('show and close reach the phone', async () => {
  assert.equal((await post('/show?url=https://example.com/x')).status, 200);
  const group = (await (await fetch(api + '/status')).json()).sessions.beta.group;
  assert.match(await (await post('/close?session=beta')).text(), new RegExp(group));
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(app.shown, ['https://example.com/x']);
  assert.deepEqual(app.closedGroups, [group]);
  assert.equal((await (await fetch(api + '/status')).json()).sessions.beta, undefined);
});

test('device commands over HTTP pipes: JSON, text and bytes', async () => {
  const s = await (await fetch(api + '/status')).json();
  assert.deepEqual([s.device.connected, s.device.device, s.device.android], [true, 'Test Phone', '16']);
  const cur = await post('/phone/current', {});
  assert.deepEqual((await cur.json()).result, { package: 'me.test.app', activity: '.Main' });
  const shot = await post('/phone/screenshot', { scale: 0.5 });
  assert.equal(Buffer.from(await shot.arrayBuffer()).toString(), 'PNGBYTES');
  assert.deepEqual(JSON.parse(shot.headers.get('x-otto-result')!), { width: 2, height: 1, format: 'png', scale: '0.5' });
  assert.equal((await (await post('/phone/ui', { all: true })).json()).result, 'Button "OK" all=true');
  const log = await post('/phone/logcat', { tags: ['A', 'B'], lines: 5 });
  assert.equal(Buffer.from(await log.arrayBuffer()).toString(), 'log lines tags=A,B\n');
  assert.deepEqual(JSON.parse(log.headers.get('x-otto-result')!), { fullAccess: true });
  assert.equal((await (await post('/phone/tap', { x: 1, y: 2 })).json()).result, 'tapped 1,2');
  const bad = await post('/phone/nonsense', {});
  assert.equal(bad.status, 502);
  assert.match(await bad.text(), /unknown command nonsense/);
  const tap = await post('/phone/tap', {});
  assert.equal(tap.status, 502);
  assert.match(await tap.text(), /give x and y/);
  const apk = await fetch(api + '/phone/install?name=t.apk', { method: 'POST', body: Buffer.alloc(1000, 1) });
  assert.equal((await apk.json()).result, 'Success: t.apk (1000 bytes)');
  assert.ok(app.deviceRequests.includes('GET /screenshot?scale=0.5'), app.deviceRequests.join(', '));
});

test('device pipes are kept alive: ten commands, a few pipes', async () => {
  const before = app.devicePipes;
  const t0 = Date.now();
  for (let i = 0; i < 10; i++) assert.equal((await post('/phone/current', {})).status, 200);
  const ms = Date.now() - t0;
  assert.ok(app.devicePipes - before <= 2, `${app.devicePipes - before} new pipes`);
  assert.ok(ms < 1000, `${ms} ms`);
  // Several at once (reading commands don't queue) open more pipes, kept for later.
  const all = await Promise.all(Array.from({ length: 4 }, () => post('/phone/info', {})));
  assert.deepEqual(all.map(r => r.status), [200, 200, 200, 200]);
});

test('the browser going down leaves the device up; it comes back with its tabs', async () => {
  const tabs = app.tabs.size;
  app.browserDown();
  await new Promise(r => setTimeout(r, 100));
  let s = await (await fetch(api + '/status')).json();
  assert.equal(s.browser.phones.length, 0);
  assert.equal(s.device.connected, true);
  assert.equal((await post('/show?url=https://example.com/down')).status, 503);
  assert.equal((await post('/phone/current', {})).status, 200);
  await app.browserUp();
  await new Promise(r => setTimeout(r, 100));
  s = await (await fetch(api + '/status')).json();
  assert.equal(Object.keys(s.browser.phones[0].tabs).length, tabs);
});

test('browser commands: open, snapshot refs, click, type, tabs, screenshot', async () => {
  const run = async (cmd: string, args: any = {}) => {
    const r = await post(`/browser/gamma/${cmd}?title=Gamma`, args);
    assert.equal(r.status, 200, `${cmd}: ${r.status} ${r.status !== 200 ? await r.clone().text() : ''}`);
    return r;
  };
  const html = '<title>Form</title><input aria-label="Name"><button onclick="document.title=document.querySelector(\'input\').value">Go</button>';
  assert.match(await (await run('open', { url: 'data:text/html,' + encodeURIComponent(html) })).text(), /"Form"/);
  const snap = await (await run('snapshot')).text();
  const name = snap.match(/textbox "Name" \[ref=(e\d+)\]/)?.[1];
  const go = snap.match(/button "Go" \[ref=(e\d+)\]/)?.[1];
  assert.ok(name && go, snap);
  await run('type', { ref: name, text: 'Otto' });
  assert.match(await (await run('click', { ref: go })).text(), /"Otto"/);
  assert.match(await (await run('eval', { js: 'document.title' })).text(), /^Otto/);
  await run('open', { url: 'data:text/html,<title>Second</title>', new: true });
  const tabs = await (await run('tabs')).text();
  assert.match(tabs, /\* 1 {2}Second/);
  assert.match(tabs, /0 {2}Otto/);
  const png = Buffer.from(await (await run('screenshot')).arrayBuffer());
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  const s = await (await fetch(api + '/status')).json();
  assert.equal(s.sessions.gamma.title, 'Gamma');
});

test('the otto CLI, against this relay', async () => {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../../cli/dist/main.js');
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-shots-'));
  const otto = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>(resolve => {
    const p = spawn(process.execPath, [cli, ...args], { env: { ...process.env, OTTO_CONFIG: path.join(dir, 'config.toml'), OTTO_SESSION: 'delta', OTTO_SESSION_TITLE: 'Delta task', OTTO_SHOTS: shots } });
    let out = '', err = '';
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('close', code => resolve({ code: code ?? 1, out, err }));
  });
  let r = await otto('browser', 'open', 'data:text/html,<title>CLI</title><a href="/x">Link here</a>');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /"CLI"/);
  assert.match(r.out, /name your tab group/); // the session's title isn't its group's name: the session names it
  r = await otto('browser', 'name', 'Delta', 'task');
  assert.match(r.out, /now "Delta task"/);
  r = await otto('browser', 'snapshot');
  assert.match(r.out, /link "Link here" \[ref=e\d+\]/);
  r = await otto('browser', 'screenshot');
  assert.ok(fs.existsSync(r.out.trim()), r.out + r.err);
  r = await otto('status');
  assert.match(r.out, /session: delta \(group tg\d+, "Delta task"\)/);
  r = await otto('phone', 'current');
  assert.match(r.out, /me\.test\.app/);
  r = await otto('phone', 'screenshot');
  const [file, size] = r.out.trim().split('\n');
  assert.equal(fs.readFileSync(file).toString(), 'PNGBYTES');
  assert.equal(size, '2x1');
  r = await otto('show', 'https://example.com/cli');
  assert.equal(r.code, 0, r.err);
  r = await otto('phone', 'tap');
  assert.notEqual(r.code, 0);
  r = await otto('frobnicate');
  assert.match(r.err, /unknown command/);
});

/** Waits for a condition (Playwright learns of another session's tab a moment after it opens). */
async function until(ok: () => boolean, what: string, ms = 5000) {
  for (const t0 = Date.now(); !ok(); await new Promise(r => setTimeout(r, 50))) if (Date.now() - t0 > ms) assert.fail(`timed out: ${what}`);
}

/** A PNG of w × h pixels: only its header matters to the relay. */
function png(w: number, h: number, fill = 0): Buffer {
  const b = Buffer.alloc(64, fill);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(b);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

function multipart(parts: { name: string; type: string; data: Buffer }[]): { type: string; body: Buffer } {
  const boundary = 'otto' + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${p.name}"; filename="${p.name}"\r\ncontent-type: ${p.type}\r\n\r\n`), p.data, Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { type: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat(chunks) };
}

test('clips: the phone uploads one through its own pipe; the CLI lists, reads and deletes it', async () => {
  const source = { kind: 'artifact', id: 'a1', version: 3, title: 'Plan', url: 'https://hub.example/a/a1', notes: [{ where: 'p.4', text: 'this table' }] };
  const big = Buffer.concat([png(1080, 2340), Buffer.alloc(3 << 20, 7)]); // a few MB, like a full screenshot
  const up = multipart([
    { name: 'clip', type: 'application/json', data: Buffer.from(JSON.stringify({ text: 'Why is this red?', source })) },
    { name: 'image', type: 'image/png', data: png(300, 200) },
    { name: 'image', type: 'image/png', data: big },
    { name: 'thumb', type: 'image/jpeg', data: Buffer.from('JPEGTHUMB') },
  ]);
  const r = await app.box('POST', '/clips', up.body, { 'content-type': up.type });
  assert.equal(r.status, 201, r.body.toString());
  const clip = JSON.parse(r.body.toString());
  assert.match(clip.id, /^[0-9a-hjkmnp-tv-z]{6}$/);
  assert.deepEqual(clip.images, [{ file: '1.png', width: 300, height: 200 }, { file: '2.png', width: 1080, height: 2340 }]);
  assert.deepEqual(clip.source, source);
  assert.equal(fs.readFileSync(path.join(dir, 'clips', clip.id, '2.png')).length, big.length);

  // Not an upload: refused.
  assert.equal((await app.box('POST', '/clips', Buffer.from('{}'), { 'content-type': 'application/json' })).status, 400);
  // Only the phone uploads; the local API reads.
  assert.equal((await fetch(api + '/clips', { method: 'POST', body: new Uint8Array(up.body), headers: { 'content-type': up.type } })).status, 405);

  // The phone's list, image and thumbnail.
  const list = JSON.parse((await app.box('GET', '/clips')).body.toString());
  assert.deepEqual(list.map((c: any) => c.id), [clip.id]);
  const img = await app.box('GET', `/clips/${clip.id}/1.png`);
  assert.equal(img.type, 'image/png');
  assert.deepEqual(img.body, png(300, 200));
  assert.equal((await app.box('GET', `/clips/${clip.id}/thumb.jpg`)).body.toString(), 'JPEGTHUMB');
  assert.equal((await app.box('GET', `/clips/${clip.id}/9.png`)).status, 404);

  // The local API, and the CLI on it.
  const local = await (await fetch(`${api}/clips/${clip.id.toUpperCase()}`)).json();
  assert.equal(local.dir, path.join(dir, 'clips', clip.id));
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../../cli/dist/main.js');
  const otto = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>(resolve => {
    const p = spawn(process.execPath, [cli, ...args], { env: { ...process.env, OTTO_CONFIG: path.join(dir, 'config.toml') } });
    let out = '', err = '';
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('close', code => resolve({ code: code ?? 1, out, err }));
  });
  let o = await otto('clip', clip.id);
  assert.equal(o.code, 0, o.err);
  assert.match(o.out, /Why is this red\?/);
  assert.match(o.out, /Plan/);
  assert.match(o.out, /https:\/\/hub\.example\/a\/a1/);
  assert.match(o.out, /p\.4: this table/);
  assert.ok(o.out.includes(path.join(dir, 'clips', clip.id, '1.png')), o.out);
  assert.ok(o.out.includes(path.join(dir, 'clips', clip.id, '2.png')), o.out);
  o = await otto('clip', 'list');
  assert.match(o.out, new RegExp(clip.id));
  o = await otto('clip', 'rm', clip.id);
  assert.equal(o.code, 0, o.err);
  assert.equal((await fetch(`${api}/clips/${clip.id}`)).status, 404);
  assert.ok(!fs.existsSync(path.join(dir, 'clips', clip.id)));

  // And from the phone: a second clip, deleted there.
  const two = multipart([{ name: 'clip', type: 'application/json', data: Buffer.from(JSON.stringify({ text: 'just text' })) }]);
  const id2 = JSON.parse((await app.box('POST', '/clips', two.body, { 'content-type': two.type })).body.toString()).id;
  assert.equal((await app.box('DELETE', `/clips/${id2}`)).status, 200);
  assert.equal((await app.box('GET', `/clips/${id2}`)).status, 404);
});

test('clips: a pipe for an unknown service is refused, and a bad token gets no box API', async () => {
  await assert.rejects(app.dial('nonsense'), /no nonsense pipe/);
  // A phone with the wrong token is cut off before it can ask for anything.
  const net = await import('node:net');
  const s = net.connect(ports.tunnel, '127.0.0.1');
  await new Promise(r => s.once('connect', r));
  let got = '';
  s.on('data', d => got += d);
  s.write('hello me.test.otto wrong 2\ndial x1 box\n');
  await new Promise(r => s.once('close', r));
  assert.equal(got, '');
  // Nor does a made-up pipe id reach it.
  const p = net.connect(ports.pipe, '127.0.0.1');
  await new Promise(r => p.once('connect', r));
  p.write('0123456789abcdef01234567\nGET /clips HTTP/1.1\r\nhost: x\r\n\r\n');
  let reply = '';
  p.on('data', d => reply += d);
  await new Promise(r => p.once('close', r));
  assert.equal(reply, '');
});

test('the box API passes the voice server\'s WebSockets through, and says so when it isn\'t running', async () => {
  const { WebSocket, WebSocketServer } = await import('ws');
  const ws = (s: import('node:net').Socket) => new WebSocket('ws://otto-relay/voice/transcribe', { createConnection: () => s } as any);
  // No voice server yet: the upgrade is answered 503.
  const refused = ws(await app.dial());
  const status = await new Promise(r => refused.once('unexpected-response', (_q, res) => r(res.statusCode)));
  assert.equal(status, 503);

  const voice = new WebSocketServer({ host: '127.0.0.1', port: ports.voice });
  await new Promise(r => voice.once('listening', r));
  voice.on('connection', (c, req) => c.on('message', (d, binary) => c.send(`${req.url} ${binary ? 'bytes' : 'text'} ${(d as Buffer).length}`)));
  const c = ws(await app.dial());
  await new Promise(r => c.once('open', r));
  const got: string[] = [];
  c.on('message', d => got.push(String(d)));
  c.send(Buffer.alloc(9600));
  c.send('{"type":"stop"}');
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(got, ['/voice/transcribe bytes 9600', '/voice/transcribe text 15']);
  c.close();
  voice.close();
});

test('the box API passes /schedules… on to otto-bots, as it does /voice/…', async () => {
  const bots = http.createServer((req, res) => res.end(`${req.method} ${req.url}`));
  await new Promise<void>(r => bots.listen(ports.voice, '127.0.0.1', r));
  const get = async (p: string, method = 'GET') => {
    const s = await app.dial();
    return new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request({ method, path: p, host: 'otto-relay', createConnection: () => s } as any, res => {
        let text = '';
        res.on('data', d => { text += d; });
        res.on('end', () => resolve({ status: res.statusCode!, text }));
      });
      req.on('error', reject);
      req.end();
    });
  };
  assert.equal((await get('/schedules')).text, 'GET /schedules');
  assert.equal((await get('/schedules/gym/run', 'POST')).text, 'POST /schedules/gym/run');
  assert.equal((await get('/schedulesx')).status, 404);
  bots.close();
});
