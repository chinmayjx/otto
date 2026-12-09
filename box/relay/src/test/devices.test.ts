// Devices end to end: a real relay process, and fake devices that speak the tunnel's device lines and serve HTTP on
// the pipes the relay opens.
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

const base = 20000 + Math.floor(Math.random() * 600);
const ports = { tunnel: base, pipe: base + 1, local: base + 3, voice: base + 4, web: base + 5 };
const api = `http://127.0.0.1:${ports.local}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-devices-test-'));
let relay: ChildProcess;

before(async () => {
  fs.writeFileSync(path.join(dir, 'token'), 'phone-secret\n');
  // A device from before keys: a token (its hash) and no key.
  const old = 'sha256:' + crypto.createHash('sha256').update('old-token').digest('hex');
  fs.writeFileSync(path.join(dir, 'devices.json'), JSON.stringify({ devices: { old: { token: old, added: new Date().toISOString() } } }));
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

type Keys = crypto.KeyPairKeyObjectResult;
const newKeys = (): Keys => crypto.generateKeyPairSync('ed25519');
const pub = (k: Keys) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const sign = (k: Keys, name: string, nonce: string) => crypto.sign(null, Buffer.from(`otto-link ${name} ${nonce}`), k.privateKey).toString('base64');

/** A fake device: its link, its pings (unless quiet), and an HTTP handler for its sessions pipes. */
class FakeDevice {
  sock!: net.Socket;
  lines: string[] = [];
  server: http.Server;
  private timer: NodeJS.Timeout | null = null;

  constructor(handler: http.RequestListener) { this.server = http.createServer(handler); }

  /** Links with a key (signing the challenge), or a first line of its own. */
  link(name: string, k: Keys | string, quiet = false, signAs: Keys | null = null): Promise<string> {
    return new Promise(resolve => {
      const first = typeof k === 'string' ? k : `device ${name} - 2 ${pub(k)}`;
      this.sock = net.connect(ports.tunnel, '127.0.0.1', () => this.sock.write(first + '\n'));
      const linking = true;
      let buf = '', waiting = linking;
      this.sock.on('data', d => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          this.lines.push(line);
          if (waiting && line.startsWith('challenge ')) {
            const signer = signAs ?? (typeof k === 'string' ? null : k);
            if (signer) this.sock.write(`sig ${sign(signer, name, line.split(' ')[1])}\n`);
            continue;
          }
          if (waiting) {
            waiting = false;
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
      this.sock.on('close', () => { if (waiting) resolve('closed'); });
    });
  }

  close() { if (this.timer) clearInterval(this.timer); this.sock?.destroy(); }
}

const devices = async () => (await (await fetch(api + '/devices')).json()).devices as any[];
const device = async (name: string) => (await devices()).find(d => d.name === name);
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

const alpha = newKeys();

/** An invite code from the hub's local API. */
const invite = async () => (await (await fetch(api + '/invites', { method: 'POST' })).json()).code as string;

test('a machine joins with an invite code; the code works once; the registry keeps its public key', async () => {
  const code = await invite();
  assert.match(code, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  assert.equal(await ask(`join alpha ${pub(alpha)} ${code} 2`), 'joined');
  assert.match(await ask(`join alpha2 ${pub(newKeys())} ${code} 2`), /^no that invite code is not valid/);
  const file = path.join(dir, 'devices.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const reg = JSON.parse(fs.readFileSync(file, 'utf8')).devices;
  assert.equal(reg.alpha.key, pub(alpha));
  assert.equal(reg.alpha.how, 'invite');
  assert.equal((await device('alpha')).state, 'offline');
});

test('the old way in is closed: register, a bad key, an unknown name, a wrong signature', async () => {
  assert.match(await ask('register mallory 1'), /^no this hub takes machines by key now/);
  assert.equal(await ask('join mallory nonsense - 2'), 'no bad key');
  const d = new FakeDevice((_q, r) => r.end());
  assert.equal(await d.link('beta', alpha), 'no unknown device');
  assert.equal(await d.link('alpha', alpha, false, newKeys()), 'no bad signature');
  assert.equal(await d.link('alpha', 'device alpha - 1'), 'no this device has a key: update Otto on it');
  d.close();
  assert.equal((await device('alpha')).state, 'offline');
});

test('without a code the owner approves: the hub lists the ask with its six digits, and lets it in', async () => {
  const k = newKeys();
  const s = net.connect(ports.tunnel, '127.0.0.1', () => s.write(`join delta ${pub(k)} - 2\n`));
  const lines: string[] = [];
  s.on('data', d => lines.push(...String(d).trim().split('\n')));
  await wait(200);
  assert.match(lines[0], /^wait \d{3} \d{3}$/);
  const joins = (await (await fetch(api + '/joins')).json()).joins;
  const ask1 = joins.find((j: any) => j.name === 'delta');
  assert.equal(ask1.check, lines[0].slice(5));
  assert.equal(ask1.replaces, false);
  assert.equal((await fetch(api + `/joins/${ask1.id}/approve`, { method: 'POST' })).status, 200);
  await wait(200);
  assert.equal(lines[1], 'joined');
  const d = new FakeDevice((_q, r) => r.end());
  assert.equal(await d.link('delta', k), 'ok');
  d.close();
});

test('the phone is told who asks, and its approval lets the machine in; a denial keeps it out', async () => {
  const phone = net.connect(ports.tunnel, '127.0.0.1', () => phone.write('hello io.example phone-secret 2\n'));
  const told: string[] = [];
  phone.on('data', d => told.push(...String(d).trim().split('\n')));
  await wait(200);
  const k = newKeys(), m = newKeys();
  const ask2 = ask(`join epsilon ${pub(k)} - 2`); // "wait …" first
  assert.match(await ask2, /^wait /);
  const j = net.connect(ports.tunnel, '127.0.0.1', () => j.write(`join epsilon ${pub(k)} - 2\n`));
  const jl: string[] = [];
  j.on('data', d => jl.push(...String(d).trim().split('\n')));
  const z = net.connect(ports.tunnel, '127.0.0.1', () => z.write(`join zeta ${pub(m)} - 2\n`));
  const zl: string[] = [];
  z.on('data', d => zl.push(...String(d).trim().split('\n')));
  await wait(300);
  const asks = told.filter(l => l.startsWith('join? ')).map(l => l.split(' '));
  const e = asks.filter(a => a[2] === 'epsilon').pop()!, zz = asks.find(a => a[2] === 'zeta')!;
  assert.match(e[3], /^\d{6}$/);
  phone.write(`join approve ${e[1]}\njoin deny ${zz[1]}\n`);
  await wait(300);
  assert.deepEqual(jl, [jl[0], 'joined']);
  assert.equal(zl[1], 'no denied on the phone');
  assert.ok(told.includes(`join- ${e[1]}`));
  // the ask that gave up (its connection closed) is gone too
  assert.equal((await (await fetch(api + '/joins')).json()).joins.length, 0);
  phone.destroy();
});

test('a device from before keys links with its token once, gives its key, and from then on only the key works', async () => {
  const k = newKeys();
  const d = new FakeDevice((_q, r) => r.end());
  assert.equal(await d.link('old', `device old old-token 2 ${pub(k)}`), 'ok');
  d.close();
  const reg = JSON.parse(fs.readFileSync(path.join(dir, 'devices.json'), 'utf8')).devices;
  assert.equal(reg.old.key, pub(k));
  assert.equal(reg.old.token, undefined);
  const again = new FakeDevice((_q, r) => r.end());
  assert.equal(await again.link('old', 'device old old-token 1'), 'no this device has a key: update Otto on it');
  assert.equal(await again.link('old', k), 'ok');
  again.close();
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
  assert.equal(await d.link('alpha', alpha), 'ok');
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
  assert.equal(await d.link('alpha', alpha), 'ok');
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
  assert.equal(await d.link('alpha', alpha), 'ok');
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
  assert.equal(await d.link('alpha', alpha), 'ok');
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

/** A box API pipe for a peer whose link is sock (its lines collected in lines): dial, then connect with the id. */
function boxPipe(sock: net.Socket, lines: string[], req: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    sock.write(`dial ${req} box\n`);
    const check = setInterval(() => {
      const l = lines.find(x => x.startsWith(`dialed ${req} `));
      if (!l) return;
      clearInterval(check);
      const id = l.split(' ')[2];
      if (id === '-') return reject(new Error('no pipe'));
      const s = net.connect(ports.pipe, '127.0.0.1', () => { s.write(id + '\n'); resolve(s); });
    }, 20);
  });
}

test("the app reaches a machine's files, status, terminal and desktop on its own pipes; a machine doesn't", async () => {
  const { WebSocketServer, WebSocket } = await import('ws');
  const wss = new WebSocketServer({ noServer: true });
  const d = new FakeDevice((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, range: req.headers.range ?? null }));
  });
  d.server.on('upgrade', (req: http.IncomingMessage, sock: net.Socket, head: Buffer) =>
    wss.handleUpgrade(req, sock, head, ws => ws.on('message', (m: Buffer) => ws.send(`${req.url} ${m}`))));
  assert.equal(await d.link('alpha', alpha), 'ok');
  const phone = net.connect(ports.tunnel, '127.0.0.1', () => phone.write('hello io.example phone-secret 2\n'));
  const told: string[] = [];
  phone.on('data', b => told.push(...String(b).trim().split('\n')));
  await wait(200);
  // HTTP on a pipe: what the app's OkHttp does with its socket factory.
  const get = (pipe: net.Socket, p: string, headers: Record<string, string> = {}) => new Promise<{ status: number, body: string }>(resolve => {
    const agent = new http.Agent({ keepAlive: false });
    (agent as any).createConnection = (_o: unknown, cb: any) => { cb(null, pipe); };
    const q = http.request({ agent, host: 'otto-relay', path: p, headers }, r => {
      let body = '';
      r.on('data', c => body += c);
      r.on('end', () => resolve({ status: r.statusCode!, body }));
    });
    q.end();
  });
  assert.equal((await (await fetch(api + '/devices')).json()).pipes, true);
  let r = await get(await boxPipe(phone, told, 'p1'), '/devices/alpha/files/raw?path=~/v.mp4', { range: 'bytes=2-5' });
  assert.deepEqual(JSON.parse(r.body), { url: '/files/raw?path=~/v.mp4', range: 'bytes=2-5' });
  r = await get(await boxPipe(phone, told, 'p2'), '/devices/alpha/status');
  assert.deepEqual(JSON.parse(r.body), { url: '/status', range: null });
  r = await get(await boxPipe(phone, told, 'p3'), '/devices/alpha/files/nope');
  assert.equal(r.status, 404);
  // A WebSocket on a pipe: what the app's OkHttp WebSocket does for a terminal or a desktop page.
  const echo = async (peer: net.Socket, lines: string[], req: string, what: string) => {
    const pipe = await boxPipe(peer, lines, req);
    return new Promise<string>(resolve => {
      const ws = new WebSocket(`ws://otto-relay/devices/alpha/${what}`, { createConnection: () => pipe } as any);
      ws.on('open', () => ws.send('hi'));
      ws.on('message', m => { resolve(String(m)); ws.close(); });
      ws.on('error', () => resolve('error'));
      ws.on('close', () => resolve('closed'));
    });
  };
  assert.equal(await echo(phone, told, 'p4', 'terminal'), '/terminal hi');
  assert.equal(await echo(phone, told, 'p5', 'desktop'), '/desktop hi');
  // A machine's box pipes don't reach the components (its own included): those are the app's.
  const p = await boxPipe(d.sock, d.lines, 'd1');
  assert.notEqual((await get(p, '/devices/alpha/status')).status, 200);
  assert.notEqual(await echo(d.sock, d.lines, 'd2', 'terminal'), '/terminal hi');
  phone.destroy();
  d.close();
});

test('a device that goes silent is dropped', async () => {
  const d = new FakeDevice((_q, r) => r.end());
  assert.equal(await d.link('alpha', alpha, true), 'ok');
  await wait(200);
  assert.equal((await device('alpha')).state, 'online');
  await wait(3000);
  assert.equal((await device('alpha')).state, 'offline');
  d.close();
});

test('a second link with the same name replaces the first', async () => {
  const one = new FakeDevice((_q, r) => r.end()), two = new FakeDevice((_q, r) => r.end());
  await one.link('alpha', alpha);
  await two.link('alpha', alpha);
  await wait(200);
  assert.ok(one.lines.includes('bye replaced'));
  assert.equal((await device('alpha')).state, 'online');
  one.close();
  two.close();
});

test('a device dials the box API: the local routes, but never the DevTools endpoints or making devices', async () => {
  const d = new FakeDevice((_q, r) => r.end());
  await d.link('alpha', alpha);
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

test('removing a device drops its link, and its key stops working', async () => {
  const d = new FakeDevice((_q, r) => r.end());
  await d.link('alpha', alpha);
  await wait(100);
  const r = await fetch(api + '/devices/alpha', { method: 'DELETE' });
  assert.equal(r.status, 200);
  await wait(200);
  assert.ok(d.lines.includes('bye removed'));
  const again = new FakeDevice((_q, r) => r.end());
  assert.equal(await again.link('alpha', alpha), 'no unknown device');
  again.close();
  assert.equal(await device('alpha'), undefined);
  d.close();
});

test('joining again with a name that is taken replaces its key: the old key is refused, its link dropped', async () => {
  const first = newKeys(), second = newKeys();
  assert.equal(await ask(`join gamma ${pub(first)} ${await invite()} 2`), 'joined');
  const d = new FakeDevice((_q, r) => r.end());
  assert.equal(await d.link('gamma', first), 'ok');
  assert.equal(await ask(`join gamma ${pub(second)} ${await invite()} 2`), 'joined');
  await wait(200);
  assert.ok(d.lines.includes('bye replaced'));
  const again = new FakeDevice((_q, r) => r.end());
  assert.equal(await again.link('gamma', first), 'no bad signature');
  assert.equal(await again.link('gamma', second), 'ok');
  again.close();
  d.close();
});
