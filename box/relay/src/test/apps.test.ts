// Apps on the hub (apps.ts): the tailnet listener's gate, and a dictation stream joined to a fake engine, on the
// tailnet and as a site behind the edge's login.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { Apps } from '../apps.js';
import { Exposures } from '../expose.js';

// The engine (otto-bots' /transcribe): ready; a draft per audio frame; on stop, a final of all it heard, then done
let engine: http.Server;
let heard = 0;
let mics: (string | null)[] = []; // the mic each engine stream was asked for
let wholes: (string | null)[] = []; // and whether it was a finished recording
before(async () => {
  const wss = new WebSocketServer({ noServer: true });
  engine = http.createServer();
  engine.on('upgrade', (req, sock, head) => wss.handleUpgrade(req, sock, head, ws => {
    mics.push(new URL(req.url ?? '/', 'http://x').searchParams.get('mic'));
    wholes.push(new URL(req.url ?? '/', 'http://x').searchParams.get('whole'));
    ws.send(JSON.stringify({ type: 'ready', engine: 'fake' }));
    let bytes = 0;
    ws.on('message', (d, binary) => {
      if (binary) { bytes += (d as Buffer).length; heard = bytes; ws.send(JSON.stringify({ type: 'draft', text: `${bytes} bytes` })); return; }
      if (JSON.parse(String(d)).type === 'stop') {
        ws.send(JSON.stringify({ type: 'final', text: `heard ${bytes} bytes` }));
        ws.send(JSON.stringify({ type: 'done' }));
        ws.close();
      }
    });
  }));
  await new Promise<void>(r => engine.listen(0, '127.0.0.1', () => r()));
});
after(() => engine.close());

const pipe = (): Promise<net.Socket> => new Promise((resolve, reject) => {
  const s = net.connect((engine.address() as net.AddressInfo).port, '127.0.0.1', () => resolve(s.pause()));
  s.on('error', reject);
});

async function listening(apps: Apps): Promise<{ server: http.Server; port: number }> {
  const server = apps.listen()!;
  await new Promise(r => server.once('listening', r));
  return { server, port: (server.address() as net.AddressInfo).port };
}

/** A stream: audio frames, then stop; everything the app is told. Or the refusal's status. */
function dictate(url: string, headers: Record<string, string>, frames = 3): Promise<{ got: any[] } | { status: number }> {
  return new Promise(resolve => {
    const ws = new WebSocket(url, { headers });
    const got: any[] = [];
    ws.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode! }));
    ws.on('open', () => {
      for (let i = 0; i < frames; i++) ws.send(Buffer.alloc(9600));
      ws.send(JSON.stringify({ type: 'stop' }));
    });
    ws.on('message', d => got.push(JSON.parse(String(d))));
    ws.on('close', () => resolve({ got }));
    ws.on('error', () => {});
  });
}

const config = { port: 0 as number | null, host: '127.0.0.1', tailnetOwner: 'owner@example.com', from: [] as string[], dictationSite: 'dictation' };

test('apps on the tailnet: only the owner, only from the host, only the apps\' paths', async () => {
  const { server, port } = await listening(new Apps(config, { enginePipe: pipe, log: () => {} }));
  const url = `ws://127.0.0.1:${port}/dictation/transcribe`;
  try {
    assert.deepEqual(await dictate(url, {}), { status: 403 });
    assert.deepEqual(await dictate(url, { 'tailscale-user-login': 'someone@example.com' }), { status: 403 });
    assert.deepEqual(await dictate(`ws://127.0.0.1:${port}/elsewhere`, { 'tailscale-user-login': 'owner@example.com' }), { status: 404 });
  } finally { server.close(); }
  const { server: s2, port: p2 } = await listening(new Apps({ ...config, from: ['10.0.0.1'] }, { enginePipe: pipe, log: () => {} }));
  try {
    assert.deepEqual(await dictate(`ws://127.0.0.1:${p2}/dictation/transcribe`, { 'tailscale-user-login': 'owner@example.com' }), { status: 403 });
  } finally { s2.close(); }
  const { server: s3, port: p3 } = await listening(new Apps({ ...config, tailnetOwner: null }, { enginePipe: pipe, log: () => {} }));
  try {
    assert.deepEqual(await dictate(`ws://127.0.0.1:${p3}/dictation/transcribe`, { 'tailscale-user-login': '' }), { status: 403 });
  } finally { s3.close(); }
});

test('a dictation on the tailnet: audio through to the engine, ready, drafts, final, then done', async () => {
  const { server, port } = await listening(new Apps({ ...config, from: ['127.0.0.1'] }, { enginePipe: pipe, log: () => {} }));
  try {
    const r = await dictate(`ws://127.0.0.1:${port}/dictation/transcribe`, { 'tailscale-user-login': 'owner@example.com' }) as { got: any[] };
    assert.deepEqual(r.got.map(m => m.type), ['ready', 'draft', 'draft', 'draft', 'final', 'done']);
    assert.equal(r.got.at(-2).text, 'heard 28800 bytes');
    assert.equal(heard, 28800);
    // The phone in hand unless the app says otherwise
    await dictate(`ws://127.0.0.1:${port}/dictation/transcribe?mic=far`, { 'tailscale-user-login': 'owner@example.com' }, 1);
    assert.deepEqual(mics.slice(-2), ['near', 'far']);
  } finally { server.close(); }
});

test('no engine: the reason, then done', async () => {
  const apps = new Apps(config, { enginePipe: () => Promise.reject(new Error("No machine does the hub's dictation")), log: () => {} });
  const { server, port } = await listening(apps);
  try {
    const r = await dictate(`ws://127.0.0.1:${port}/dictation/transcribe`, { 'tailscale-user-login': 'owner@example.com' }) as { got: any[] };
    assert.deepEqual(r.got, [{ type: 'error', message: "No machine does the hub's dictation" }, { type: 'done' }]);
  } finally { server.close(); }
});

test('the dictation site off the tailnet: behind the edge\'s login, WebSocket /transcribe', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apps-'));
  const free = await new Promise<number>(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });
  const x = new Exposures({ file: path.join(dir, 'exposed.json'), domain: 'example.test', aliases: [], port: free, host: '127.0.0.1', reserved: [], requireUser: true }, () => {});
  const apps = new Apps({ ...config, port: null }, { enginePipe: pipe, log: () => {} });
  x.site('dictation', (_req, res) => res.end('ws only'), apps.site);
  const server = x.listen()!;
  await new Promise(r => server.once('listening', r));
  const port = (server.address() as net.AddressInfo).port;
  try {
    const url = `ws://127.0.0.1:${port}/transcribe`;
    assert.deepEqual(await dictate(url, { host: 'dictation.example.test' }), { status: 403 });
    assert.deepEqual(await dictate(`ws://127.0.0.1:${port}/other`, { host: 'dictation.example.test', 'x-otto-user': 'owner@example.com' }), { status: 404 });
    const r = await dictate(url, { host: 'dictation.example.test', 'x-otto-user': 'owner@example.com' }, 1) as { got: any[] };
    assert.deepEqual(r.got.map(m => m.type), ['ready', 'draft', 'final', 'done']);
    assert.deepEqual(x.grant('devbox', 5173, 'dictation'), { error: '"dictation" is the hub\'s own: pick another name', code: 403 });
  } finally { server.close(); }
});

test('streams side by side: a new one doesn\'t end the one going; past the most, a refusal the app can show', async () => {
  const { server, port } = await listening(new Apps({ ...config, from: ['127.0.0.1'] }, { enginePipe: pipe, log: () => {}, maxStreams: 2 }));
  const url = `ws://127.0.0.1:${port}/dictation/transcribe`;
  const headers = { 'tailscale-user-login': 'owner@example.com' };
  try {
    // The first stream: open, some audio, no stop yet.
    const first = new WebSocket(url, { headers });
    const got: any[] = [];
    first.on('message', d => got.push(JSON.parse(String(d))));
    await new Promise(r => first.on('open', r));
    first.send(Buffer.alloc(4800));
    for (let i = 0; i < 50 && !got.some(m => m.type === 'draft'); i++) await new Promise(r => setTimeout(r, 20));

    const second = await dictate(url, headers, 2) as { got: any[] };
    assert.deepEqual(second.got.map(m => m.type), ['ready', 'draft', 'draft', 'final', 'done']);
    assert.ok(!got.some(m => m.type === 'done'), 'the first is still going');

    // The second is over: a third takes its place; with two going (the most here), a fourth is refused, with a reason.
    const third = new WebSocket(url, { headers });
    const refused: any[] = [];
    third.on('message', d => refused.push(JSON.parse(String(d))));
    first.send(Buffer.alloc(4800));
    await new Promise(r => third.on('open', r));
    const fourth = new WebSocket(url, { headers });
    const told: any[] = [];
    fourth.on('message', d => told.push(JSON.parse(String(d))));
    await new Promise(r => fourth.on('close', r));
    assert.equal(told[0].type, 'error');
    assert.match(told[0].message, /Dictation is busy: 2 dictations are already going/);
    assert.equal(told.at(-1).type, 'done');

    // The first ends when it says so, with all it heard.
    first.send(JSON.stringify({ type: 'stop' }));
    await new Promise(r => first.on('close', r));
    assert.deepEqual(got.slice(-2), [{ type: 'final', text: 'heard 9600 bytes' }, { type: 'done' }]);
    third.close();
    assert.ok(refused.every(m => m.type !== 'error'), 'the third had a slot');
  } finally { server.close(); }
});

test('a finished recording (?whole=1): said to the engine, and all of it gets there though sent before the engine is up', async () => {
  const slowPipe = () => new Promise<void>(r => setTimeout(r, 300)).then(pipe);
  const { server, port } = await listening(new Apps({ ...config, from: ['127.0.0.1'] }, { enginePipe: slowPipe, log: () => {} }));
  try {
    // 1000 frames of 200 ms (3 min 20 s), all sent at once: once more than the 600 frames held before
    const r = await dictate(`ws://127.0.0.1:${port}/dictation/transcribe?whole=1`, { 'tailscale-user-login': 'owner@example.com' }, 1000) as { got: any[] };
    assert.equal(r.got.find(m => m.type === 'final')?.text, `heard ${1000 * 9600} bytes`);
    assert.equal(wholes.at(-1), '1');
    await dictate(`ws://127.0.0.1:${port}/dictation/transcribe`, { 'tailscale-user-login': 'owner@example.com' }, 1);
    assert.equal(wholes.at(-1), null);
  } finally { server.close(); }
});
