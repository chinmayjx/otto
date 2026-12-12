// A dictation end to end, with stand-ins: a fake phone that dials in with audio, the real engine server
// (box/device/src/dictation.ts) on a socket pair, and a fake Deepgram that answers with words.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { Dictations } from '../dictation.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-dictation-'));
const keyFile = path.join(dir, 'deepgram.key');
fs.writeFileSync(keyFile, 'DEEPGRAM_API_KEY=k-123\n');
let deepgram: http.Server, engine: http.Server, box: http.Server, boxPort = 0, heardKey = '', audio = 0;
let dictations: Dictations, asked: string[] = [], phoneAnswers = true;
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('timed out'); await wait(15); } };

before(async () => {
  // Deepgram: a draft at the first audio, then a final; "CloseStream" ends it with one more final
  deepgram = http.createServer();
  const dg = new WebSocketServer({ server: deepgram });
  dg.on('connection', (ws, req) => {
    heardKey = String(req.headers.authorization);
    let n = 0;
    const results = (t: string, final: boolean) => ws.send(JSON.stringify({ type: 'Results', is_final: final, channel: { alternatives: [{ transcript: t }] } }));
    ws.on('message', (d, binary) => {
      if (binary) { audio += (d as Buffer).length; if (++n === 1) results('hello', false); if (n === 2) results('Hello there.', true); return; }
      if (JSON.parse(String(d)).type === 'CloseStream') { results('Over.', true); ws.close(); }
    });
  });
  await new Promise<void>(r => deepgram.listen(0, '127.0.0.1', r));
  const { dictationServer } = await import('../../../device/dist/dictation.js' as any);
  engine = dictationServer(keyFile, () => {}, `ws://127.0.0.1:${(deepgram.address() as net.AddressInfo).port}`);
  await new Promise<void>(r => engine.listen(0, '127.0.0.1', r));
  dictations = new Dictations({
    askPhone: async id => { asked.push(id); if (!phoneAnswers) throw new Error('The phone is not connected: open the Otto app'); },
    // paused, as the tunnel hands its pipes over
    enginePipe: () => new Promise((resolve, reject) => { const s = net.connect((engine.address() as net.AddressInfo).port, '127.0.0.1', () => resolve(s.pause())); s.on('error', reject); }),
    log: () => {}, pickupMs: 300, idleMs: 600, keepMs: 200,
  });
  box = http.createServer();
  box.on('upgrade', (req, sock, head) => { if (!dictations.attach(req, sock as net.Socket, head)) sock.destroy(); });
  await new Promise<void>(r => box.listen(0, '127.0.0.1', r));
  boxPort = (box.address() as net.AddressInfo).port;
});
after(() => { deepgram.close(); engine.close(); box.close(); deepgram.closeAllConnections?.(); engine.closeAllConnections?.(); box.closeAllConnections?.(); });

const dial = (id: string) => new Promise<WebSocket>((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${boxPort}/dictate/${id}`);
  ws.once('open', () => resolve(ws));
  ws.once('error', reject);
  ws.once('unexpected-response', (_r, res) => reject(new Error(`HTTP ${res.statusCode}`)));
});

test('the phone is asked, streams audio, the words come as they are heard, and stop brings the last ones in', async () => {
  const d = dictations.create();
  assert.equal(d.state, 'waiting');
  assert.deepEqual(asked, [d.id]);
  const phone = await dial(d.id);
  let told = '';
  phone.on('message', m => { told += String(m); });
  assert.equal(dictations.get(d.id)!.state, 'listening');
  phone.send(Buffer.alloc(9600));
  await until(() => dictations.get(d.id)!.draft === 'hello');
  const v = dictations.get(d.id)!.version;
  phone.send(Buffer.alloc(9600));
  await until(() => dictations.get(d.id)!.text === 'Hello there.');
  assert.ok(dictations.get(d.id)!.version > v);
  assert.equal(dictations.get(d.id)!.draft, '');
  assert.equal(heardKey, 'Token k-123');
  dictations.stop(d.id);
  await until(() => dictations.get(d.id)!.state === 'done');
  assert.equal(dictations.get(d.id)!.text, 'Hello there. Over.');
  assert.match(told, /"stop"/); // the phone was told to stop listening
  assert.equal(audio, 19200);
  await assert.rejects(dial(d.id), /404/); // an id is good once
});

test("a phone that isn't there, or doesn't dial in, fails the request with why", async () => {
  phoneAnswers = false;
  const a = dictations.create();
  await until(() => dictations.get(a.id)!.state === 'failed');
  assert.match(dictations.get(a.id)!.why!, /isn't connected/);
  phoneAnswers = true;
  const b = dictations.create();
  await until(() => dictations.get(b.id)!.state === 'failed', 1500);
  assert.match(dictations.get(b.id)!.why!, /didn't pick up/);
});

test('a page that stops asking closes the dictation; so does a new one; the phone saying why it failed is kept', async () => {
  const a = dictations.create();
  const phone = await dial(a.id);
  const closed = new Promise(r => phone.once('close', r));
  await closed; // nobody polled for idleMs
  const b = dictations.create(), c = dictations.create();
  assert.equal(dictations.get(b.id)!.state, 'done');
  const p = await dial(c.id);
  p.send(JSON.stringify({ type: 'error', message: 'Android gave Otto no microphone' }));
  await until(() => dictations.get(c.id)!.state === 'failed');
  assert.equal(dictations.get(c.id)!.why, 'Android gave Otto no microphone');
  assert.equal(dictations.get('nope-nope'), null);
});

test('no key on the machine says so', async () => {
  fs.renameSync(keyFile, keyFile + '.gone');
  const d = dictations.create();
  const phone = await dial(d.id);
  phone.send(Buffer.alloc(100));
  await until(() => dictations.get(d.id)!.state === 'failed');
  assert.match(dictations.get(d.id)!.why!, /no Deepgram key/);
  fs.renameSync(keyFile + '.gone', keyFile);
});
