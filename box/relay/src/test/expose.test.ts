// Exposed ports end to end: a real relay process, a fake machine that bridges "port:<n>" pipes to a local server, and
// requests to the relay's web side as the edge sends them (Host: <name>.<domain>, X-Otto-User). The names' rules are
// tested on the registry itself.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { Exposures } from '../expose.js';

const base = 21000 + Math.floor(Math.random() * 600);
const ports = { tunnel: base, pipe: base + 1, local: base + 3, voice: base + 4, web: base + 5 };
const api = `http://127.0.0.1:${ports.local}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-expose-test-'));
let relay: ChildProcess;

// The app on the machine: echoes what it got (headers included), an event stream, a WebSocket echo.
let seen: http.IncomingHttpHeaders = {};
const app = http.createServer((req, res) => {
  seen = req.headers;
  if (req.url === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
    return; // kept open: the first event must arrive anyway
  }
  if (req.method === 'POST') {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    return void req.on('end', () => res.end(`got ${Buffer.concat(chunks).length} bytes`));
  }
  res.setHeader('set-cookie', 'app=1; Path=/');
  res.end(`hello from ${req.url}`);
});
const wss = new WebSocketServer({ server: app });
wss.on('connection', ws => ws.on('message', m => ws.send(`echo ${m}`)));
let appPort = 0;

before(async () => {
  await new Promise<void>(r => app.listen(0, '127.0.0.1', r));
  appPort = (app.address() as net.AddressInfo).port;
  fs.writeFileSync(path.join(dir, 'token'), 'phone-secret\n');
  fs.writeFileSync(path.join(dir, 'config.toml'), `
[relay]
tailnet_host = "127.0.0.1"
tunnel_port = ${ports.tunnel}
pipe_port = ${ports.pipe}
local_port = ${ports.local}
state_file = "${dir}/state.json"
clips_dir = "${dir}/clips"
[phone]
token_file = "${dir}/token"
[voice]
port = ${ports.voice}
[devices]
registry = "${dir}/devices.json"
state_file = "${dir}/devices-state.json"
[expose]
domain = "example.test"
aliases = ["old.test"]
port = ${ports.web}
`);
  const main = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'main.js');
  relay = spawn(process.execPath, [main], { env: { ...process.env, OTTO_CONFIG: path.join(dir, 'config.toml') }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>(resolve => relay.stdout!.on('data', d => { if (String(d).includes('expose: web')) resolve(); }));
});

after(() => { relay?.kill(); app.close(); });

type Keys = crypto.KeyPairKeyObjectResult;
const pub = (k: Keys) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const sign = (k: Keys, name: string, nonce: string) => crypto.sign(null, Buffer.from(`otto-link ${name} ${nonce}`), k.privateKey).toString('base64');

/** One line back for a first line on a fresh tunnel connection. */
function ask(first: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(ports.tunnel, '127.0.0.1', () => s.write(first + '\n'));
    let buf = '';
    s.on('data', d => { buf += d; const nl = buf.indexOf('\n'); if (nl >= 0) { s.destroy(); resolve(buf.slice(0, nl)); } });
    s.on('error', reject);
  });
}

/** A machine on the hub: its link, and its "port:<n>" pipes bridged to that port here (the ones it lists). */
async function machine(name: string, exposed: number[]) {
  const k = crypto.generateKeyPairSync('ed25519');
  const code = (await (await fetch(api + '/invites', { method: 'POST' })).json()).code;
  assert.equal(await ask(`join ${name} ${pub(k)} ${code} 2`), 'joined');
  const sock = net.connect(ports.tunnel, '127.0.0.1', () => sock.write(`device ${name} - 2 ${pub(k)}\n`));
  let buf = '';
  await new Promise<void>(resolve => sock.on('data', d => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const w = buf.slice(0, nl).trim().split(' ');
      buf = buf.slice(nl + 1);
      if (w[0] === 'challenge') sock.write(`sig ${sign(k, name, w[1])}\n`);
      if (w[0] === 'ok') { sock.write(`info {"host":"${name}"}\n`); resolve(); }
      if (w[0] === 'open') {
        const p = net.connect(ports.pipe, '127.0.0.1', () => {
          p.write(w[1] + '\n');
          const port = /^port:(\d+)$/.exec(w[2] ?? '');
          if (!port || !exposed.includes(Number(port[1]))) return void p.destroy();
          const up = net.connect(Number(port[1]), '127.0.0.1', () => { up.pipe(p); p.pipe(up); });
          up.on('error', () => p.destroy());
          p.on('close', () => up.destroy());
        });
      }
    }
  }));
  const ping = setInterval(() => sock.write('ping\n'), 1000);
  return { close: () => { clearInterval(ping); sock.destroy(); } };
}

/** A request to the web side as the edge sends it. */
function web(host: string, p = '/', o: { user?: string | null; method?: string; body?: Buffer; headers?: Record<string, string> } = {}): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host, ...o.headers };
    if (o.user !== null) headers['x-otto-user'] = o.user ?? 'owner@example.test';
    const r = http.request({ host: '127.0.0.1', port: ports.web, path: p, method: o.method ?? 'GET', headers }, res => {
      let text = '';
      res.on('data', d => text += d);
      res.on('end', () => resolve({ status: res.statusCode!, text, headers: res.headers }));
    });
    r.on('error', reject);
    r.end(o.body);
  });
}

const post = (body: unknown) => fetch(api + '/expose', { method: 'POST', body: JSON.stringify(body) });

test('names: the default is <machine>-<port>; a name is the first machine\'s; the same machine moves it; reserved ones are refused', () => {
  const x = new Exposures({ file: path.join(dir, 'unit.json'), domain: 'example.test', aliases: [], port: null, host: '127.0.0.1', reserved: ['ink2'], requireUser: true }, () => {});
  assert.deepEqual(x.grant('devbox', 5173), { name: 'devbox-5173' });
  assert.deepEqual(x.grant('devbox', 8787, 'ink'), { name: 'ink' });
  assert.match((x.grant('lenovo', 4096, 'ink') as any).error, /taken: devbox exposes its port 8787/);
  assert.deepEqual(x.grant('devbox', 8788, 'ink'), { name: 'ink' });
  assert.equal(x.list().find(e => e.name === 'ink')!.port, 8788);
  assert.equal((x.grant('devbox', 1, 'artifacts') as any).code, 403);
  assert.equal((x.grant('devbox', 1, 'ink2') as any).code, 403);
  assert.equal((x.grant('devbox', 1, 'Bad_Name') as any).code, 400);
  assert.equal((x.grant('devbox', 70000) as any).code, 400);
  assert.equal(x.url('ink'), 'https://ink.example.test');
  assert.equal((x.remove('ink', 'lenovo') as any).code, 403);
  assert.deepEqual(x.remove('ink', 'devbox'), { ok: true });
  assert.equal((x.remove('ink', null) as any).code, 404);
  // Kept across a restart.
  const y = new Exposures({ file: path.join(dir, 'unit.json'), domain: null, aliases: [], port: null, host: '127.0.0.1', reserved: [], requireUser: true }, () => {});
  assert.deepEqual(y.list().map(e => [e.name, e.url]), [['devbox-5173', null]]);
});

test('a name reaches its machine\'s port: HTTP both ways, headers fixed on the way, an event stream, a WebSocket', async () => {
  const m = await machine('alpha', [appPort]);
  try {
    const g = await (await post({ device: 'alpha', port: appPort, name: 'app' })).json();
    assert.equal(g.url, 'https://app.example.test');

    assert.equal((await web('app.old.test', '/x')).status, 200, 'an old domain (aliases) still reaches it');
    const r = await web('app.example.test', '/x?y=1', { headers: { cookie: 'CF_Authorization=secret; app=1', 'cf-access-jwt-assertion': 'jwt' } });
    assert.equal(r.status, 200);
    assert.equal(r.text, 'hello from /x?y=1');
    assert.equal(r.headers['set-cookie']?.[0], 'app=1; Path=/');
    assert.equal(seen.host, `localhost:${appPort}`);
    assert.equal(seen['x-forwarded-host'], 'app.example.test');
    assert.equal(seen['x-otto-user'], 'owner@example.test');
    assert.equal(seen['cf-access-jwt-assertion'], undefined);
    assert.equal(seen.cookie, 'app=1');

    const big = Buffer.alloc(3 << 20, 7);
    assert.equal((await web('app.example.test', '/up', { method: 'POST', body: big })).text, `got ${big.length} bytes`);

    // The event stream's first event arrives while the stream stays open.
    const first = await new Promise<string>((resolve, reject) => {
      const q = http.get({ host: '127.0.0.1', port: ports.web, path: '/events', headers: { host: 'app.example.test', 'x-otto-user': 'o' } }, res => {
        res.once('data', d => { resolve(String(d)); q.destroy(); });
      });
      q.on('error', reject);
    });
    assert.equal(first, 'data: first\n\n');

    const ws = new WebSocket(`ws://127.0.0.1:${ports.web}/ws`, { headers: { host: 'app.example.test', 'x-otto-user': 'o' } });
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    ws.send('hi');
    assert.equal(String(await new Promise(r => ws.once('message', r))), 'echo hi');
    ws.close();
  } finally { m.close(); }
});

test('not served: without the login\'s user, an unknown name, another domain; a machine offline; a port the machine refuses', async () => {
  assert.equal((await web('app.example.test', '/', { user: null })).status, 403);
  assert.equal((await web('nope.example.test')).status, 404);
  assert.equal((await web('app.other.test')).status, 404);
  assert.equal((await web('a.b.example.test')).status, 404);

  // alpha's link is gone (the last test closed it): the page says so.
  await new Promise(r => setTimeout(r, 300));
  const off = await web('app.example.test');
  assert.equal(off.status, 502);
  assert.match(off.text, /alpha is offline/);

  // A machine that didn't expose the port: its pipe closes, the page says the port didn't answer.
  const m = await machine('beta', []);
  try {
    await post({ device: 'beta', port: appPort, name: 'sneaky' });
    const r = await web('sneaky.example.test');
    assert.equal(r.status, 502);
    assert.match(r.text, /didn't answer/);
  } finally { m.close(); }
});

test('the API: listed with who is online; taken back; reserved names refused', async () => {
  const all = (await (await fetch(api + '/expose')).json()).exposed;
  assert.deepEqual(all.map((e: any) => [e.name, e.device]), [['app', 'alpha'], ['sneaky', 'beta']]);
  assert.equal((await post({ device: 'beta', port: 1, name: 'door' })).status, 403);
  assert.equal((await post({ device: 'beta', port: 1, name: 'app' })).status, 409);
  assert.equal((await fetch(api + '/expose/sneaky', { method: 'DELETE' })).status, 200);
  assert.equal((await web('sneaky.example.test')).status, 404);
});
