// Devices end to end: a real relay process, and fake devices that speak the tunnel's device lines and serve HTTP on
// the pipes the relay opens.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const base = 20000 + Math.floor(Math.random() * 600);
const ports = { tunnel: base, pipe: base + 1, local: base + 3, voice: base + 4, web: base + 5 };
const api = `http://127.0.0.1:${ports.local}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-devices-test-'));
let relay: ChildProcess;

before(async () => {
  fs.writeFileSync(path.join(dir, 'token'), 'phone-secret\n');
  fs.writeFileSync(path.join(dir, 'config.toml'), `
[relay]
tailnet_host = "127.0.0.1"
tunnel_port = ${ports.tunnel}
pipe_port = ${ports.pipe}
local_port = ${ports.local}
web_port = ${ports.web}
web_url = "https://hub.example:8463"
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
  relay = spawn(process.execPath, [main], {
    env: { ...process.env, OTTO_CONFIG: path.join(dir, 'config.toml'), OTTO_DEVICE_SILENCE_MS: '1500' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>(resolve => relay.stdout!.on('data', d => { if (String(d).includes('local API')) resolve(); }));
});

after(() => relay?.kill());

/** One line from a fresh connection to the tunnel after sending `first`. */
function ask(first: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(ports.tunnel, '127.0.0.1', () => s.write(first + '\n'));
    let buf = '';
    s.on('data', d => { buf += d; const nl = buf.indexOf('\n'); if (nl >= 0) { s.destroy(); resolve(buf.slice(0, nl)); } });
    s.on('error', reject);
    s.on('close', () => resolve(buf.trim()));
  });
}

/** A fake device: its link, its pings (unless quiet), and an HTTP handler for its sessions pipes. */
class FakeDevice {
  sock!: net.Socket;
  lines: string[] = [];
  server: http.Server;
  private timer: NodeJS.Timeout | null = null;

  constructor(handler: http.RequestListener) { this.server = http.createServer(handler); }

  link(name: string, token: string, quiet = false): Promise<string> {
    return new Promise(resolve => {
      this.sock = net.connect(ports.tunnel, '127.0.0.1', () => this.sock.write(`device ${name} ${token} 1\n`));
      let buf = '', first = true;
      this.sock.on('data', d => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          this.lines.push(line);
          if (first) {
            first = false;
            if (line === 'ok') {
              this.sock.write(`info ${JSON.stringify({ host: `${name}-host`, agents: ['claude'] })}\n`);
              if (!quiet) this.timer = setInterval(() => this.sock.write('ping\n'), 300);
            }
            resolve(line);
          }
          const w = line.split(' ');
          if (w[0] === 'open') {
            const p = net.connect(ports.pipe, '127.0.0.1', () => { p.write(w[1] + '\n'); this.server.emit('connection', p); });
          }
        }
      });
      this.sock.on('error', () => {});
      this.sock.on('close', () => { if (first) resolve('closed'); });
    });
  }

  close() { if (this.timer) clearInterval(this.timer); this.sock?.destroy(); }
}

const devices = async () => (await (await fetch(api + '/devices')).json()).devices as any[];
const device = async (name: string) => (await devices()).find(d => d.name === name);
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

let token = '';

test('a machine registers and gets a token; the registry keeps only its hash', async () => {
  const line = await ask('register alpha 1');
  assert.match(line, /^token [0-9a-f]{64}$/);
  token = line.split(' ')[1];
  const file = path.join(dir, 'devices.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes('sha256:'));
  assert.ok(!text.includes(token));
  assert.equal((await device('alpha')).state, 'offline');
});

test('a wrong token and an unknown name are refused', async () => {
  assert.equal(await ask('device alpha nope 1'), 'no wrong token');
  assert.equal(await ask(`device beta ${token} 1`), 'no unknown device');
  assert.equal((await device('alpha')).state, 'offline');
});

test('linked: online with its info, and its chats pass through the hub', async () => {
  let got: any = null;
  const d = new FakeDevice((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      got = { method: req.method, url: req.url, body };
      res.writeHead(req.url === '/sessions/send' ? 404 : 200, { 'content-type': 'application/json' });
      res.end(req.url === '/sessions/send' ? '"no session matches \\"x\\""' : JSON.stringify({ sessions: [{ id: 's1', name: 'one' }] }));
    });
  });
  assert.equal(await d.link('alpha', token), 'ok');
  await wait(200);
  const a = await device('alpha');
  assert.equal(a.state, 'online');
  assert.equal(a.info.host, 'alpha-host');

  const list = await (await fetch(api + '/devices/alpha/sessions?limit=5')).json();
  assert.deepEqual(list.sessions, [{ id: 's1', name: 'one' }]);
  assert.match(got.url, /^\/sessions\?since=\d+&limit=5$/);

  const r = await fetch(api + '/devices/alpha/sessions/send', { method: 'POST', body: JSON.stringify({ chat: 'x', text: 'hi' }) });
  assert.equal(r.status, 404);
  assert.deepEqual(JSON.parse(got.body), { chat: 'x', text: 'hi' });

  d.close();
  await wait(300);
  assert.equal((await device('alpha')).state, 'offline');
  const off = await fetch(api + '/devices/alpha/sessions');
  assert.equal(off.status, 503);
  assert.match(await off.text(), /alpha is offline/);
});

test('exec: the command goes to the device, with who asked and a time limit', async () => {
  let got: any = null;
  const d = new FakeDevice((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      got = { url: req.url, from: req.headers['x-otto-from'], body: JSON.parse(body) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, signal: null, timedOut: false, stdout: 'hi\n', stderr: '', truncated: false, ms: 5, cwd: '~' }));
    });
  });
  assert.equal(await d.link('alpha', token), 'ok');
  await wait(200);
  const r = await fetch(api + '/devices/alpha/exec', { method: 'POST', body: JSON.stringify({ command: 'echo hi', timeout: 9999 }) });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).stdout, 'hi\n');
  assert.equal(got.url, '/exec');
  assert.equal(got.from, 'hub');
  assert.deepEqual(got.body, { command: 'echo hi', timeout: 600 });
  assert.equal((await fetch(api + '/devices/alpha/exec')).status, 405);
  d.close();
  await wait(300);
});

test("files: the app's web server passes a device's files through, Range and all, and serves nothing else", async () => {
  let got: any = null;
  const d = new FakeDevice((req, res) => {
    got = { url: req.url, range: req.headers.range };
    res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 2-5/10', 'content-length': '4' });
    res.end('2345');
  });
  assert.equal(await d.link('alpha', token), 'ok');
  await wait(200);
  const web = `http://127.0.0.1:${ports.web}`;
  const r = await fetch(web + '/devices/alpha/files/raw?path=~/v.mp4', { headers: { range: 'bytes=2-5' } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await r.text(), '2345');
  assert.deepEqual(got, { url: '/files/raw?path=~/v.mp4', range: 'bytes=2-5' });
  assert.equal((await fetch(web + '/devices/alpha/exec', { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await fetch(web + '/devices')).status, 404);
  assert.equal((await (await fetch(api + '/devices')).json()).web, 'https://hub.example:8463');
  d.close();
  await wait(300);
  assert.equal((await fetch(web + '/devices/alpha/files/list')).status, 503);
});

test("terminal and desktop: a WebSocket on the app's web server reaches the device on a pipe of its own; status passes through", async () => {
  const { WebSocketServer, WebSocket } = await import('ws');
  const wss = new WebSocketServer({ noServer: true });
  const d = new FakeDevice((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: req.url }));
  });
  d.server.on('upgrade', (req: http.IncomingMessage, sock: net.Socket, head: Buffer) =>
    wss.handleUpgrade(req, sock, head, ws => ws.on('message', (m: Buffer) => ws.send(`${req.url} ${m}`))));
  assert.equal(await d.link('alpha', token), 'ok');
  await wait(200);
  const web = `http://127.0.0.1:${ports.web}`;
  const st = await fetch(web + '/devices/alpha/status');
  assert.deepEqual(await st.json(), { url: '/status' });
  assert.equal(st.headers.get('access-control-allow-origin'), '*');
  const echo = (what: string) => new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${ports.web}/devices/alpha/${what}`);
    ws.on('open', () => ws.send('hi'));
    ws.on('message', m => { resolve(String(m)); ws.close(); });
    ws.on('error', reject);
  });
  assert.equal(await echo('terminal'), '/terminal hi');
  assert.equal(await echo('desktop'), '/desktop hi');
  const refused = (url: string) => new Promise<number>(resolve => {
    const ws = new WebSocket(url);
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('error', () => {});
  });
  assert.equal(await refused(`ws://127.0.0.1:${ports.web}/devices/alpha/files`), 404);
  assert.equal(await refused(`ws://127.0.0.1:${ports.web}/devices/nobody/terminal`), 404);
  d.close();
  await wait(300);
  assert.equal(await refused(`ws://127.0.0.1:${ports.web}/devices/alpha/terminal`), 503);
});

test('a device that goes silent is dropped', async () => {
  const d = new FakeDevice((_q, r) => r.end());
  assert.equal(await d.link('alpha', token, true), 'ok');
  await wait(200);
  assert.equal((await device('alpha')).state, 'online');
  await wait(3000);
  assert.equal((await device('alpha')).state, 'offline');
  d.close();
});

test('a second link with the same name replaces the first', async () => {
  const one = new FakeDevice((_q, r) => r.end()), two = new FakeDevice((_q, r) => r.end());
  await one.link('alpha', token);
  await two.link('alpha', token);
  await wait(200);
  assert.ok(one.lines.includes('bye replaced'));
  assert.equal((await device('alpha')).state, 'online');
  one.close();
  two.close();
});

test('a device dials the box API: the local routes, but never the DevTools endpoints or making devices', async () => {
  const d = new FakeDevice((_q, r) => r.end());
  await d.link('alpha', token);
  const pipe = await new Promise<net.Socket>((resolve, reject) => {
    d.sock.write('dial r1 box\n');
    const check = setInterval(() => {
      const l = d.lines.find(x => x.startsWith('dialed r1 '));
      if (!l) return;
      clearInterval(check);
      const id = l.split(' ')[2];
      if (id === '-') return reject(new Error('no pipe'));
      const s = net.connect(ports.pipe, '127.0.0.1', () => { s.write(id + '\n'); resolve(s); });
    }, 20);
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  (agent as any).createConnection = (_o: unknown, cb: any) => { cb(null, pipe); };
  const get = (p: string, method = 'GET') => new Promise<number>(resolve => {
    const q = http.request({ agent, host: 'hub', path: p, method }, r => { r.resume(); r.on('end', () => resolve(r.statusCode!)); });
    q.end();
  });
  assert.equal(await get('/status'), 200);
  assert.equal(await get('/devices'), 200);
  assert.equal(await get('/s/x/json/version'), 404);
  assert.equal(await get('/devices/alpha', 'DELETE'), 403);
  d.close();
});

test('removing a device drops its link, and its token stops working', async () => {
  const d = new FakeDevice((_q, r) => r.end());
  await d.link('alpha', token);
  await wait(100);
  const r = await fetch(api + '/devices/alpha', { method: 'DELETE' });
  assert.equal(r.status, 200);
  await wait(200);
  assert.ok(d.lines.includes('bye removed'));
  assert.equal(await ask(`device alpha ${token} 1`), 'no unknown device');
  assert.equal(await device('alpha'), undefined);
  d.close();
});

test('registering again gives a new token; the old one is refused', async () => {
  const first = (await ask('register gamma 1')).split(' ')[1];
  const second = (await ask('register gamma 1')).split(' ')[1];
  assert.notEqual(first, second);
  assert.equal(await ask(`device gamma ${first} 1`), 'no wrong token');
  const d = new FakeDevice((_q, r) => r.end());
  assert.equal(await d.link('gamma', second), 'ok');
  d.close();
});
