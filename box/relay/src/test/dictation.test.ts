// A dictation end to end, with stand-ins: a fake phone that dials in with audio, and a fake engine that speaks the
// dictation pipe's contract (otto-bots' /transcribe): ready first, a draft at the first audio, a final at the second,
// one more final and done at stop; audio of 3 bytes is an error, then done.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { after, before, test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { Dictations } from '../dictation.js';

let engine: http.Server, box: http.Server, boxPort = 0, audio = 0;
let dictations: Dictations, asked: string[] = [], phoneAnswers = true;
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('timed out'); await wait(15); } };

before(async () => {
  engine = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  engine.on('upgrade', (req, sock, head) => {
    if (req.url !== '/transcribe?mic=far') return void sock.destroy(); // the Kindle's phone is far away
    wss.handleUpgrade(req, sock, head, ws => {
      const say = (o: object) => ws.send(JSON.stringify(o));
      say({ type: 'ready', engine: 'fake' });
      let n = 0;
      ws.on('message', (d, binary) => {
        if (binary) {
          if ((d as Buffer).length === 3) { say({ type: 'error', message: 'Codex is not signed in' }); say({ type: 'done' }); return void ws.close(); }
          audio += (d as Buffer).length;
          if (++n === 1) say({ type: 'draft', text: 'hello' });
          if (n === 2) say({ type: 'final', text: 'Hello there.' });
          return;
        }
        if (JSON.parse(String(d)).type === 'stop') { say({ type: 'final', text: 'Over.' }); say({ type: 'done' }); ws.close(); }
      });
    });
  });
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
after(() => { engine.close(); box.close(); engine.closeAllConnections?.(); box.closeAllConnections?.(); });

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

test("the engine's error fails the request with its reason", async () => {
  const d = dictations.create();
  const phone = await dial(d.id);
  phone.send(Buffer.alloc(3));
  await until(() => dictations.get(d.id)!.state === 'failed');
  assert.equal(dictations.get(d.id)!.why, 'Codex is not signed in');
});
