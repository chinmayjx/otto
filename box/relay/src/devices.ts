// The user's machines (devices), as the hub sees them: the registry of names and their tokens, which are linked now,
// and HTTP to a linked device's chats over its "sessions" pipes (tunnel.ts). A device registers itself with
// `otto setup --hub <hub>` (a "register" first line on the tunnel), then keeps one link open (box/device).
//
// The registry ([devices] registry, 0600): {"devices": {"<name>": {"token": "sha256:<hex>", "added": "<iso>"}}}. Only
// the token's hash is kept. The state ([devices] state_file): each device's last link, address and info, so an
// offline device still shows what it is.
//
// Routes (serve()): on the local API and to the app and devices on the box API, except DELETE (local only).
//   GET    /devices                           {devices: [device]}
//   GET    /devices/<name>                    one device; 404 for an unknown name
//   DELETE /devices/<name>                    removes it and drops its link (local API only)
//   GET    /devices/<name>/sessions[?all=1][&limit=N]   its chats, newest first: {sessions}
//   POST   /devices/<name>/sessions           {text, cwd?, name?, model?}: starts a chat there
//   POST   /devices/<name>/sessions/send      {chat, text}: a message into one of its chats
//   GET    /devices/<name>/files/<list|info|raw>?path=…   its files (box/device/src/files.ts), streamed; on the web
//                                             server only (serveWeb), for the app
//   GET    /devices/<name>/status             how it's doing (box/device/src/status.ts); web server only
//   WS     /devices/<name>/terminal|desktop   its terminal and its desktop (box/device/src/terminal.ts, desktop.ts): each
//                                             WebSocket rides a pipe of its own, passed through as it is; web only
//   POST   /devices/<name>/exec               {command, cwd?, timeout?}: a command run there (box/device/src/exec.ts):
//                                             {code, signal, timedOut, stdout, stderr, truncated, ms, cwd}. Not from
//                                             the app: from this machine's CLI (local) and the devices' only
// A device: {name, state: online | offline, since, lastSeen, address, info}.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import { ownerOnly } from '@otto/cli/peer';
import { PipeAgent } from './device.js';
import type { DeviceCheck, DevicePeer, Tunnel } from './tunnel.js';

interface Entry { token: string; added: string }
interface Seen { lastSeen?: number; since?: number; address?: string; info?: Record<string, any> }
export type Caller = { kind: 'local' } | { kind: 'phone' } | { kind: 'device'; name: string };

const RECENT = 3 * 86400_000;

export class Devices implements DeviceCheck {
  private registry: Record<string, Entry> = {};
  private seen: Record<string, Seen> = {};
  private tunnel: Tunnel | null = null;
  private agents = new Map<string, PipeAgent>();
  private bots = new Map<string, PipeAgent>();
  private saved = 0;

  /** Where the app reaches the devices' components (serveWeb), told to it in GET /devices. */
  webUrl: string | null = null;

  constructor(private registryFile: string, private stateFile: string, private log = console.log) {
    try { this.registry = JSON.parse(fs.readFileSync(registryFile, 'utf8')).devices ?? {}; } catch {}
    try { this.seen = JSON.parse(fs.readFileSync(stateFile, 'utf8')).devices ?? {}; } catch {}
  }

  /** Follows the tunnel's device links. */
  attach(tunnel: Tunnel) {
    this.tunnel = tunnel;
    tunnel.on('device', (d: DevicePeer) => {
      this.agents.get(d.name)?.close();
      this.agents.set(d.name, new PipeAgent(tunnel, d, 'sessions', 1));
      this.seen[d.name] = { ...this.seen[d.name], since: d.since, lastSeen: d.lastSeen, address: d.address };
      this.saveState();
    });
    tunnel.on('device-info', (d: DevicePeer) => {
      this.seen[d.name] = { ...this.seen[d.name], info: d.info };
      this.saveState();
    });
    tunnel.on('device-gone', (d: DevicePeer) => {
      const a = this.agents.get(d.name);
      if (a && a.peer === d) { a.close(); this.agents.delete(d.name); }
      if (tunnel.devices.has(d.name)) return; // a newer link took its place
      this.seen[d.name] = { ...this.seen[d.name], since: Date.now(), lastSeen: d.lastSeen };
      this.saveState();
    });
    setInterval(() => {
      for (const d of tunnel.devices.values()) this.seen[d.name] = { ...this.seen[d.name], lastSeen: d.lastSeen };
      if (tunnel.devices.size) this.saveState();
    }, 60_000).unref();
  }

  verify(name: string, token: string): 'ok' | 'unknown device' | 'wrong token' {
    const e = this.registry[name];
    if (!e) return 'unknown device';
    const a = Buffer.from(hash(token)), b = Buffer.from(e.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? 'ok' : 'wrong token';
  }

  /** Registers a device (again, if it was): a new token, given back this once. */
  register(name: string, address: string): string {
    const token = crypto.randomBytes(32).toString('hex');
    this.registry[name] = { token: hash(token), added: new Date().toISOString() };
    this.seen[name] = { ...this.seen[name], address };
    this.saveRegistry();
    this.saveState();
    return token;
  }

  remove(name: string): boolean {
    if (!this.registry[name]) return false;
    delete this.registry[name];
    delete this.seen[name];
    this.saveRegistry();
    this.saveState();
    this.tunnel?.drop(name, 'removed');
    return true;
  }

  get(name: string) {
    if (!this.registry[name]) return null;
    const live = this.tunnel?.devices.get(name), s = this.seen[name] ?? {};
    return {
      name,
      state: live ? 'online' : 'offline',
      since: iso(live ? live.since : s.since),
      lastSeen: iso(live ? live.lastSeen : s.lastSeen),
      address: live?.address ?? s.address ?? null,
      info: live && Object.keys(live.info).length ? live.info : s.info ?? {},
    };
  }

  list() {
    return Object.keys(this.registry).sort().map(n => this.get(n)!);
  }

  /** HTTP over a linked device's "bots" pipes (otto-bots on that device), kept alive; null while it's offline. */
  botsAgent(name: string): PipeAgent | null {
    const d = this.tunnel?.devices.get(name);
    if (!d) return null;
    let a = this.bots.get(name);
    if (!a || a.peer !== d) { a?.close(); a = new PipeAgent(this.tunnel!, d, 'bots', 0); this.bots.set(name, a); }
    return a;
  }

  /** A fresh "bots" pipe to a device (for a WebSocket). */
  botsPipe(name: string) {
    const d = this.tunnel?.devices.get(name);
    if (!d) return Promise.reject(new Error(`the assistant's hub (${name}) is offline`));
    return this.tunnel!.openPipe(d, 'bots');
  }

  /** HTTP to a linked device's chats API: its status and body (JSON parsed when it is). */
  request(name: string, method: string, p: string, body: unknown, timeoutMs: number, extra: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    const agent = this.agents.get(name);
    if (!agent) return Promise.resolve({ status: 503, body: this.offline(name) });
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise(resolve => {
      const req = http.request({ agent, host: name, method, path: p, headers: { ...extra, ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}) } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: any = text.trim();
          if (String(res.headers['content-type'] ?? '').startsWith('application/json')) { try { parsed = JSON.parse(text); } catch {} }
          resolve({ status: res.statusCode ?? 502, body: parsed });
        });
        res.on('error', e => resolve({ status: 502, body: `${name}: ${e.message}` }));
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer from ${name} after ${Math.round(timeoutMs / 1000)} s`)));
      req.on('error', e => resolve({ status: 502, body: `${name}: ${e.message}` }));
      req.end(payload);
    });
  }

  private offline(name: string): string {
    const d = this.get(name);
    if (!d) return `no device named "${name}" (otto devices)`;
    return `${name} is offline${d.lastSeen ? ` (last seen ${ago(Date.parse(d.lastSeen))})` : ''}`;
  }

  /** Answers the /devices… routes; false for any other path. */
  async serve(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller): Promise<boolean> {
    const u = new URL(req.url ?? '/', 'http://x');
    const m = u.pathname.match(/^\/devices(?:\/([\w.-]{1,64})(\/sessions(\/send)?|\/exec)?)?\/?$/);
    if (!m) return false;
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json', 'cache-control': 'no-store' });
      res.end(typeof body === 'string' ? body + '\n' : JSON.stringify(body) + '\n');
    };
    const [, name, sessions, toChat] = m;
    if (!name) return req.method === 'GET' ? (send(200, { devices: this.list(), web: this.webUrl }), true) : (send(405, 'GET only'), true);
    if (!this.registry[name]) return send(404, `no device named "${name}" (otto devices)`), true;
    if (!sessions) {
      if (req.method === 'GET') return send(200, this.get(name)), true;
      if (req.method === 'DELETE') {
        if (caller.kind !== 'local') return send(403, 'devices are removed on the hub only'), true;
        this.remove(name);
        return send(200, `removed ${name}`), true;
      }
      return send(405, 'GET or DELETE'), true;
    }
    let r;
    if (sessions === '/exec') {
      if (caller.kind === 'phone') return send(403, 'commands come from your machines, not the app'), true;
      if (req.method !== 'POST') return send(405, 'POST only'), true;
      let body: any;
      try { body = JSON.parse((await read(req)).toString('utf8') || '{}'); } catch { return send(400, 'the body is not JSON'), true; }
      const limit = Math.min(Math.max(1, Number(body.timeout) || 60), 600);
      r = await this.request(name, 'POST', '/exec', { ...body, timeout: limit }, (limit + 15) * 1000,
        { 'x-otto-from': caller.kind === 'device' ? caller.name : 'hub' });
      send(r.status, r.body);
      return true;
    }
    if (!toChat && req.method === 'GET') {
      const since = u.searchParams.get('all') ? 0 : Date.now() - RECENT;
      const q = new URLSearchParams({ since: String(since) });
      if (u.searchParams.get('limit')) q.set('limit', u.searchParams.get('limit')!);
      r = await this.request(name, 'GET', `/sessions?${q}`, undefined, 15_000);
    } else if (req.method === 'POST') {
      let body: unknown;
      try { body = JSON.parse((await read(req)).toString('utf8') || '{}'); } catch { return send(400, 'the body is not JSON'), true; }
      r = await this.request(name, 'POST', toChat ? '/sessions/send' : '/sessions', body, 70_000);
    } else return send(405, toChat ? 'POST only' : 'GET or POST'), true;
    send(r.status, r.body);
    return true;
  }

  /**
   * The web server for the app: the devices' components and nothing else. Requests go to the device as they are, and
   * its answers come back streamed (a video, a big file), Range requests included.
   */
  serveWeb(port: number) {
    const server = http.createServer((req, res) => {
      // The app's pages (its own origin) read these too: why a terminal can't connect, a machine's status.
      res.setHeader('access-control-allow-origin', '*');
      const u = new URL(req.url ?? '/', 'http://x');
      const m = u.pathname.match(/^\/devices\/([\w.-]{1,64})(\/files\/(?:list|info|raw)|\/status)$/);
      if (!m || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404, { 'content-type': 'text/plain' }); return void res.end('not found\n'); }
      this.proxy(m[1], req, res, m[2] + u.search);
    });
    server.on('upgrade', (req: http.IncomingMessage, sock: net.Socket, head: Buffer) => {
      const m = new URL(req.url ?? '/', 'http://x').pathname.match(/^\/devices\/([\w.-]{1,64})(\/terminal|\/desktop)$/);
      const fail = (code: number, text: string) =>
        sock.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(text) + 1}\r\nconnection: close\r\n\r\n${text}\n`);
      sock.on('error', () => {});
      if (!m) return fail(404, 'not found');
      const d = this.tunnel?.devices.get(m[1]);
      if (!d) return fail(this.registry[m[1]] ? 503 : 404, this.offline(m[1]));
      this.tunnel!.openPipe(d, 'sessions').then(up => {
        // The request as it came, with the device's own path; then the bytes both ways.
        const lines = [`GET ${m[2]} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        up.write(lines.join('\r\n') + '\r\n\r\n');
        if (head.length) up.write(head);
        up.setNoDelay(true);
        sock.setNoDelay(true);
        up.pipe(sock);
        sock.pipe(up);
        up.on('error', () => sock.destroy());
        sock.on('close', () => up.destroy());
        up.on('close', () => sock.destroy());
      }, (e: Error) => fail(502, `${m[1]}: ${e.message}`));
    });
    // Taken (another relay on this machine): the rest of the relay goes on without it, and says so.
    // tailscale serve (root) passes the tailnet's requests on; no other user on this machine gets in.
    ownerOnly(server, "devices' web", this.log);
    server.on('error', (e: any) => this.log(`devices' web: can't listen on 127.0.0.1:${port}: ${e.message}`));
    server.listen(port, '127.0.0.1', () => this.log(`devices' web on 127.0.0.1:${port}${this.webUrl ? ` (${this.webUrl})` : ''}`));
    return server;
  }

  /** One request to a device's API, passed through, its answer streamed back. */
  private proxy(name: string, req: http.IncomingMessage, res: http.ServerResponse, p: string) {
    const agent = this.agents.get(name);
    if (!agent) {
      res.writeHead(this.registry[name] ? 503 : 404, { 'content-type': 'text/plain' });
      return void res.end(this.offline(name) + '\n');
    }
    const headers: Record<string, string> = {};
    for (const h of ['range', 'if-range', 'accept']) if (req.headers[h]) headers[h] = String(req.headers[h]);
    const up = http.request({ agent, host: name, method: req.method, path: p, headers }, r => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.setTimeout(30_000, () => up.destroy(new Error(`no answer from ${name} after 30 s`)));
    up.on('error', e => {
      if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain' }); res.end(`${name}: ${e.message}\n`); } else res.destroy();
    });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); }); // the app went away mid-answer
    up.end();
  }

  private saveRegistry() { write(this.registryFile, { devices: this.registry }); }

  private saveState() {
    const now = Date.now();
    if (now - this.saved < 1000) return void setTimeout(() => this.saveState(), 1000).unref();
    this.saved = now;
    try { write(this.stateFile, { devices: this.seen }); } catch (e: any) { this.log(`devices: can't save ${this.stateFile}: ${e.message}`); }
  }
}

const hash = (t: string) => 'sha256:' + crypto.createHash('sha256').update(t).digest('hex');
const iso = (ms?: number) => (ms ? new Date(ms).toISOString() : null);

function ago(ms: number): string {
  const m = Math.round((Date.now() - ms) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}

/** Writes JSON through a temporary file and a rename, readable by the owner only. */
function write(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function read(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
