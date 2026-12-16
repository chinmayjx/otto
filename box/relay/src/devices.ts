// The user's machines (devices), as the hub sees them: the registry of names and their keys, which are linked now,
// and HTTP to a linked device's chats over its "sessions" pipes (tunnel.ts). A machine joins with `otto setup --hub
// <hub>` (a "join" first line on the tunnel, with the public half of a key it made), then keeps one link open
// (box/device), each time signing the relay's challenge with that key.
//
// Joining: with an invite code (`otto devices invite` on the hub: one use, 30 minutes) the machine is in at once.
// Without one, the owner says: the phone shows "<name> wants to join" with six digits the machine shows too (from its
// key), to approve or deny; or `otto devices joins` and `otto devices approve <id>` on the hub. An ask nobody answers
// lapses in 10 minutes. A name that's taken can join again the same way: its old key goes.
//
// The registry ([devices] registry, 0600): {"devices": {"<name>": {"key": "<SPKI DER, base64>", "added": "<iso>"}}}.
// A device from before keys has "token": "sha256:<hex>" (only the hash) instead, until its next link gives its key.
// The state ([devices] state_file): each device's last link, address and info, so an offline device still shows
// what it is.
//
// Routes (serve()): on the local API and to the app and devices on the box API, except DELETE (local only).
//   GET    /devices                           {devices: [device]}
//   GET    /devices/<name>                    one device; 404 for an unknown name
//   DELETE /devices/<name>                    removes it and drops its link (local API only)
//   GET    /joins                             machines asking to join: {joins: [{id, name, check, address, replaces,
//                                             at}]} (local API only, as the next two)
//   POST   /joins/<id>/approve|deny           settles one
//   POST   /invites                           an invite code: {code, expires}
//   GET    /devices/<name>/sessions[?all=1][&limit=N][&fresh=1]   its chats, newest first: {sessions} (fresh: its
//                                             Claude app chats' titles asked of claude.ai now)
//   GET    /devices/<name>/sessions/search?q=…[&limit=N]  its chats that mention q (name, folder, conversation):
//                                             {sessions}, each with match and snippet
//   GET    /devices/<name>/memory[/show|/search|/changes]?…  its agents' memories, and its log of changes to them
//   GET    /devices/<name>/sessions/folders?agent=…[&dir=…]  the folders a new chat in agent can start in: {dir, folders}
//   POST   /devices/<name>/sessions/start     {agent, cwd, text}: a new chat there, in that agent (one of its info's
//                                             starts), in cwd, text its first message: {agent, id, cwd, url?, how}, url
//                                             opening it in the agent's app (box/device/src/chats.ts). Up to ~90 s
//   POST   /devices/<name>/sessions           {text, cwd?, name?, model?}: the same, for older CLIs
//   GET    /devices/<name>/sessions/messages?chat=…[&agent=][&limit=][&before=|&after=][&full=1]  a page of a chat's
//                                             history (docs/messages.md), as the device gives it
//   POST   /devices/<name>/sessions/send      {chat, text}: a message into one of its chats
//   POST   /devices/<name>/sessions/stop      {chat, agent?}: stops its running turn, keeping the chat: {stopped, detail, …}
//   POST   /devices/<name>/sessions/open      {chat, agent?}: brings a chat back so it answers (a provider's, with agent): {chat, cwd, url, how}
//   GET    /devices/<name>/servers            its Remote Control servers: {servers: [{cwd, running, chats, live,
//                                             active, last, folders}]}
//   POST   /devices/<name>/servers/start|stop {cwd}: starts or stops one; its row
//   GET    /devices/<name>/files/<list|info|raw>?path=…   its files (box/device/src/files.ts), streamed; the app only
//   GET    /devices/<name>/status             how it's doing (box/device/src/status.ts); the app only
//   GET    /devices/<name>/desktop/windows    its desktop's apps and windows; POST {op: focus | maximize | close, id}
//                                             acts on one (box/device/src/windows.ts); the app only
//   GET    /devices/<name>/desktop/apps       the apps installed there to start (POST .../windows {op: launch}); the app only
//   GET    /devices/<name>/desktop/lock       whether its (Mac's) screen is locked; POST .../desktop/unlock with the
//                                             phone's signed answer (box/device/src/unlock.ts); the app only
//   any    /devices/<name>/fwd/<service>/…    a service on it, passed through (box/device/src/forward.ts); the app only
//   WS     /devices/<name>/terminal|desktop   its terminal and its desktop (box/device/src/terminal.ts, desktop.ts): each
//                                             WebSocket rides a pipe of its own, passed through as it is; web only
//   POST   /devices/<name>/runs, GET …/runs/<id>, POST …/runs/<id>/stop   a headless agent run there, for the
//                                             scheduler (box/device/src/runs.ts); not the app's to ask
//   POST   /devices/<name>/exec               {command, cwd?, timeout?}: a command run there (box/device/src/exec.ts):
//                                             {code, signal, timedOut, stdout, stderr, truncated, ms, cwd}. Not from
//                                             the app: from this machine's CLI (local) and the devices' only
//   POST   /devices/<name>/mac                {cmd, …}: a Mac's windows read and used (box/device/src/mac.ts), and
//   GET    /devices/<name>/desktop/screenshot[?max=]   a machine's desktop, a PNG: as exec, not from the app
// A device: {name, state: online | offline, since, lastSeen, address, info}. info is what the device says it is
// (box/device/src/main.ts), as it says it: host, os, version, label, serves, starts ([{agent, label}]: the agents that
// can start a chat there), and so on.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import { checkDigits } from '@otto/cli/key';
import { PipeAgent } from './device.js';
import type { DeviceCheck, DevicePeer, Join, Phone, Tunnel } from './tunnel.js';

interface Entry { key?: string; token?: string; added: string; how?: string }
interface Asking { id: string; name: string; key: string; address: string; check: string; at: number; settle: (r: string) => void }

const ASK_MS = 10 * 60_000;
const INVITE_MS = 30 * 60_000;
const MAX_ASKING = 5;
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
  private asking = new Map<string, Asking>();
  private invites = new Map<string, number>(); // the code's hash → when it lapses


  constructor(private registryFile: string, private stateFile: string, private log = console.log) {
    try { this.registry = JSON.parse(fs.readFileSync(registryFile, 'utf8')).devices ?? {}; } catch {}
    try { this.seen = JSON.parse(fs.readFileSync(stateFile, 'utf8')).devices ?? {}; } catch {}
  }

  /** Follows the tunnel's device links. */
  attach(tunnel: Tunnel) {
    this.tunnel = tunnel;
    // The phone approves or denies; a phone that comes along is told who is still asking.
    tunnel.on('line', (p: Phone, w: string[]) => {
      if (w[0] !== 'join' || !w[2]) return;
      if (w[1] === 'approve') this.settle(w[2], 'ok', `the phone (${p.info.device ?? p.app})`);
      else if (w[1] === 'deny') this.settle(w[2], 'denied on the phone', 'the phone');
    });
    tunnel.on('phone', (p: Phone) => { for (const a of this.asking.values()) this.tell(a, p); });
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

  entry(name: string) {
    const e = this.registry[name];
    return e ? { key: e.key, token: !!e.token } : null;
  }

  verifyToken(name: string, token: string): boolean {
    const t = this.registry[name]?.token;
    if (!t) return false;
    const a = Buffer.from(hash(token)), b = Buffer.from(t);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  setKey(name: string, key: string) {
    const e = this.registry[name];
    if (!e) return;
    e.key = key;
    delete e.token;
    this.saveRegistry();
  }

  join(name: string, key: string, address: string, code: string | null): Join {
    if (code) {
      const h = hash(code.toUpperCase().replace(/[^A-Z0-9]/g, '')), until = this.invites.get(h);
      if (!until || until < Date.now()) return { now: 'that invite code is not valid (they last 30 minutes, for one machine)' };
      this.invites.delete(h);
      this.admit(name, key, address, 'invite');
      return { now: 'ok' };
    }
    for (const a of this.asking.values()) if (a.name === name) this.settle(a.id, 'asked again', 'a newer ask');
    if (this.asking.size >= MAX_ASKING) return { now: 'too many machines are asking to join: try again later' };
    const id = crypto.randomBytes(6).toString('hex');
    let settle!: (r: string) => void;
    const settled = new Promise<string>(r => { settle = r; });
    const a: Asking = { id, name, key, address, check: checkDigits(key), at: Date.now(), settle };
    this.asking.set(id, a);
    this.log(`devices: ${name} asks to join from ${address} (${a.check}): approve on the phone, or otto devices approve ${id}`);
    setTimeout(() => this.settle(id, 'nobody approved it in 10 minutes', 'time'), ASK_MS).unref();
    for (const p of this.tunnel?.phones ?? []) this.tell(a, p);
    return { check: a.check, settled, cancel: () => this.settle(id, 'gave up', 'the machine') };
  }

  /** Settles an ask: ok lets the machine in. False when there's no such ask. */
  settle(id: string, result: 'ok' | string, by: string): boolean {
    const a = this.asking.get(id);
    if (!a) return false;
    this.asking.delete(id);
    if (result === 'ok') this.admit(a.name, a.key, a.address, `approved by ${by}`);
    else this.log(`devices: ${a.name}'s ask to join: ${result} (${by})`);
    for (const p of this.tunnel?.phones ?? []) if (p.version >= 2) this.tunnel!.send(p, `join- ${id}`);
    a.settle(result);
    return true;
  }

  /** The machines asking to join now. */
  joins() {
    return [...this.asking.values()].map(a => ({
      id: a.id, name: a.name, check: a.check, address: a.address, replaces: !!this.registry[a.name], at: new Date(a.at).toISOString(),
    }));
  }

  /** A one-use invite code, good for 30 minutes. */
  invite() {
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const raw = [...crypto.randomBytes(10)].map(b => abc[b % abc.length]).join('');
    const expires = Date.now() + INVITE_MS;
    for (const [h, t] of this.invites) if (t < Date.now()) this.invites.delete(h);
    this.invites.set(hash(raw), expires);
    return { code: `${raw.slice(0, 5)}-${raw.slice(5)}`, expires: new Date(expires).toISOString() };
  }

  private admit(name: string, key: string, address: string, how: string) {
    const again = !!this.registry[name];
    this.registry[name] = { key, added: new Date().toISOString(), how };
    this.seen[name] = { ...this.seen[name], address };
    this.saveRegistry();
    this.saveState();
    this.log(`devices: ${name} ${again ? 'joined again (its old key is gone)' : 'joined'} from ${address}, ${how}`);
  }

  private tell(a: Asking, p: Phone) {
    if (p.version >= 2) this.tunnel!.send(p, `join? ${a.id} ${a.name} ${a.check.replace(' ', '')} ${a.address}${this.registry[a.name] ? ' replaces' : ''}`);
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
    if (/^\/(joins|invites)(\/|$)/.test(u.pathname)) return this.serveJoins(req, res, caller, u.pathname);
    const screen = u.pathname.match(/^\/devices\/([\w.-]{1,64})(\/mac|\/desktop\/screenshot)$/);
    if (screen) {
      const no = (code: number, text: string) => { res.writeHead(code, { 'content-type': 'text/plain' }); res.end(text + '\n'); return true; };
      if (caller.kind === 'phone') return no(403, "a machine's screen is used from your machines here; the app has its desktop");
      const want = screen[2] === '/mac' ? 'POST' : 'GET';
      if (req.method !== want) return no(405, `${want} only`);
      this.proxy(screen[1], req, res, screen[2] + u.search, { 'x-otto-from': caller.kind === 'device' ? caller.name : 'hub' }, 75_000);
      return true;
    }
    const m = u.pathname.match(/^\/devices(?:\/([\w.-]{1,64})(\/sessions(\/send|\/open|\/stop|\/search|\/start|\/folders|\/messages)?|\/exec|\/memory(?:\/(?:show|search|changes))?|\/servers(?:\/(?:start|stop))?|\/runs(?:\/[\w-]{1,40}(?:\/stop)?)?)?)?\/?$/);
    if (!m) return false;
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json', 'cache-control': 'no-store' });
      res.end(typeof body === 'string' ? body + '\n' : JSON.stringify(body) + '\n');
    };
    const [, name, sessions, toChat] = m;
    if (!name) return req.method === 'GET' ? (send(200, { devices: this.list(), pipes: true }), true) : (send(405, 'GET only'), true);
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
    // Its agents' memories and its log of changes to them (box/device/src/chats.ts): read only
    if (sessions.startsWith('/memory')) {
      if (req.method !== 'GET') return send(405, 'GET only'), true;
      r = await this.request(name, 'GET', `${sessions}${u.search}`, undefined, 30_000);
      send(r.status, r.body);
      return true;
    }
    if (sessions.startsWith('/servers')) {
      // Its Remote Control servers: listed, started and stopped (box/device/src/chats.ts).
      if (sessions === '/servers') {
        if (req.method !== 'GET') return send(405, 'GET only'), true;
        r = await this.request(name, 'GET', '/servers', undefined, 15_000);
      } else {
        if (req.method !== 'POST') return send(405, 'POST only'), true;
        let body: any;
        try { body = JSON.parse((await read(req)).toString('utf8') || '{}'); } catch { return send(400, 'the body is not JSON'), true; }
        r = await this.request(name, 'POST', sessions, { cwd: body.cwd }, 45_000);
      }
      send(r.status, r.body);
      return true;
    }
    if (sessions.startsWith('/runs')) {
      // A headless run on that machine, for the scheduler (beside this relay, or in the assistant's container, itself a
      // device): a machine's to ask, as a new chat there is, never the app's. The device is told who asks.
      if (caller.kind === 'phone') return send(403, 'runs are started by the scheduler, not the app'), true;
      const one = sessions !== '/runs';
      if (req.method !== (one && !sessions.endsWith('/stop') ? 'GET' : 'POST')) return send(405, one && !sessions.endsWith('/stop') ? 'GET only' : 'POST only'), true;
      let body: unknown;
      if (req.method === 'POST') try { body = JSON.parse((await read(req)).toString('utf8') || '{}'); } catch { return send(400, 'the body is not JSON'), true; }
      r = await this.request(name, req.method, sessions, body, 30_000, { 'x-otto-from': caller.kind === 'device' ? caller.name : 'hub' });
      send(r.status, r.body);
      return true;
    }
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
    if (toChat === '/folders') {
      if (req.method !== 'GET') return send(405, 'GET only'), true;
      const q = new URLSearchParams({ agent: u.searchParams.get('agent') ?? '' });
      if (u.searchParams.get('dir')) q.set('dir', u.searchParams.get('dir')!);
      r = await this.request(name, 'GET', `/sessions/folders?${q}`, undefined, 15_000);
    } else if (toChat === '/messages') {
      if (req.method !== 'GET') return send(405, 'GET only'), true;
      const q = new URLSearchParams();
      for (const k of ['chat', 'agent', 'limit', 'before', 'after', 'full']) if (u.searchParams.get(k)) q.set(k, u.searchParams.get(k)!);
      r = await this.request(name, 'GET', `/sessions/messages?${q}`, undefined, 20_000);
    } else if (toChat === '/search') {
      if (req.method !== 'GET') return send(405, 'GET only'), true;
      const q = new URLSearchParams({ q: u.searchParams.get('q') ?? '' });
      if (u.searchParams.get('limit')) q.set('limit', u.searchParams.get('limit')!);
      r = await this.request(name, 'GET', `/sessions/search?${q}`, undefined, 30_000);
    } else if (!toChat && req.method === 'GET') {
      const since = u.searchParams.get('all') ? 0 : Date.now() - RECENT;
      const q = new URLSearchParams({ since: String(since) });
      if (u.searchParams.get('limit')) q.set('limit', u.searchParams.get('limit')!);
      if (u.searchParams.get('fresh')) q.set('fresh', '1'); // claude.ai asked now (pulled to refresh)
      r = await this.request(name, 'GET', `/sessions?${q}`, undefined, u.searchParams.get('fresh') ? 30_000 : 15_000);
    } else if (req.method === 'POST') {
      let body: unknown;
      try { body = JSON.parse((await read(req)).toString('utf8') || '{}'); } catch { return send(400, 'the body is not JSON'), true; }
      const b = (body ?? {}) as any;
      const pass = toChat === '/open' || toChat === '/stop' ? { chat: b.chat, agent: b.agent }
        // trust: a folder the user typed into the app's New chat is one they trust (adapters/claude/servers.mjs); a
        // machine's start (an agent's otto sessions start) trusts only when it says so (--trust)
        : toChat === '/start' ? { agent: b.agent, cwd: b.cwd, text: b.text, empty: b.empty === true, name: b.name, model: b.model, permissionMode: b.permissionMode, trust: caller.kind === 'phone' || b.trust === true }
          // user (the user's own words, typed in the hub's pages): never a caller's to say; ink.ts asks the device itself
          : toChat === '/send' ? { ...b, user: undefined } : body;
      // Starting a chat can start a server or a daemon first, and an agent's first answer: the longest wait here.
      r = await this.request(name, 'POST', toChat ? `/sessions${toChat}` : '/sessions', pass, toChat === '/start' || !toChat ? 120_000 : 70_000);
    } else return send(405, toChat ? 'POST only' : 'GET or POST'), true;
    send(r.status, r.body);
    return true;
  }

  private serveJoins(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, p: string): true {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json', 'cache-control': 'no-store' });
      res.end(typeof body === 'string' ? body + '\n' : JSON.stringify(body) + '\n');
    };
    if (caller.kind !== 'local') return send(403, 'joins are settled on the hub (or on the phone)'), true;
    if (p === '/joins' && req.method === 'GET') return send(200, { joins: this.joins() }), true;
    if (p === '/invites' && req.method === 'POST') return send(200, this.invite()), true;
    const m = p.match(/^\/joins\/([0-9a-f]{12})\/(approve|deny)$/);
    if (!m || req.method !== 'POST') return send(404, 'not found'), true;
    const ok = this.settle(m[1], m[2] === 'approve' ? 'ok' : 'denied on the hub', 'the hub');
    return ok ? send(200, `${m[2] === 'approve' ? 'approved' : 'denied'}`) : send(404, 'no such ask (it was settled, or lapsed)'), true;
  }

  /**
   * A machine's files and status, for the app: GET /devices/<name>/files/<list|info|raw>?path=… and /status,
   * POST /devices/<name>/rtc (the desktop page's WebRTC offer, answered by the machine), GET and POST
   * .../desktop/windows (its desktop's windows, switched, maximized, closed: box/device/src/windows.ts), GET .../desktop/lock and POST
   * .../desktop/unlock (a Mac's lock screen, unlocked from the phone's Unlock button: box/device/src/unlock.ts; the machine
   * is told the phone asks, x-otto-from: phone), and any request to
   * /devices/<name>/fwd/<service>/… (a service on that machine it passes through: on the hub's host, the artifact hub
   * and the devbox panel; box/device/src/forward.ts). Requests
   * go to the device as they are, and its answers come back streamed (a video, a big file), Range requests included.
   * On the box API, for the app only (the pipes it dials on its link: what authenticates it).
   */
  serveComponent(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const u = new URL(req.url ?? '/', 'http://x');
    if (this.serveForward(req, res, { kind: 'phone' })) return true;
    const m = u.pathname.match(/^\/devices\/([\w.-]{1,64})(\/files\/(?:list|info|raw)|\/status|\/rtc|\/desktop\/(?:lock|unlock|windows|apps))$/);
    if (!m) return false;
    if (m[2].startsWith('/desktop/')) {
      const want = m[2] === '/desktop/windows' ? (req.method === 'GET' ? 'GET' : 'POST') : m[2] === '/desktop/lock' || m[2] === '/desktop/apps' ? 'GET' : 'POST';
      if (req.method !== want) { res.writeHead(405, { 'content-type': 'text/plain' }); return res.end(`${want} only\n`), true; }
      this.proxy(m[1], req, res, m[2], { 'x-otto-from': 'phone' });
      return true;
    }
    if (m[2] === '/rtc') { // the page's WebRTC offer, for a direct path to the machine's desktop (box/device/src/rtc.ts)
      if (req.method !== 'POST') { res.writeHead(405, { 'content-type': 'text/plain' }); return res.end('POST only\n'), true; }
      this.proxy(m[1], req, res, m[2]);
      return true;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain' });
      return res.end('GET only\n'), true;
    }
    this.proxy(m[1], req, res, m[2] + u.search);
    return true;
  }

  /**
   * A service a machine passes through (/devices/<name>/fwd/<service>/…), for anyone on the hub: the device is told who
   * asks (x-otto-from: phone, a machine's name, or hub) and decides (box/device/src/forward.ts: a machine only for the
   * requests that service's machines list allows). False for any other path.
   */
  serveForward(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller): boolean {
    const u = new URL(req.url ?? '/', 'http://x');
    const f = u.pathname.match(/^\/devices\/([\w.-]{1,64})(\/fwd\/[a-z][a-z0-9-]{0,31}(?:\/.*)?)$/);
    if (!f) return false;
    const from = caller.kind === 'phone' ? 'phone' : caller.kind === 'device' ? caller.name : 'hub';
    this.proxy(f[1], req, res, f[2] + u.search, { 'x-otto-from': from });
    return true;
  }

  /**
   * A machine's terminal or desktop, for the app: the WebSocket upgrade for /devices/<name>/terminal|desktop, passed
   * on as it came through a pipe of its own to the device, then the bytes both ways. False for any other path.
   */
  upgradeComponent(req: http.IncomingMessage, sock: net.Socket, head: Buffer): boolean {
    const m = new URL(req.url ?? '/', 'http://x').pathname.match(/^\/devices\/([\w.-]{1,64})(\/terminal|\/desktop)$/);
    if (!m) return false;
    const fail = (code: number, text: string) =>
      sock.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(text) + 1}\r\nconnection: close\r\n\r\n${text}\n`);
    sock.on('error', () => {});
    const d = this.tunnel?.devices.get(m[1]);
    if (!d) return fail(this.registry[m[1]] ? 503 : 404, this.offline(m[1])), true;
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
    return true;
  }

  /** One request to a device's API, passed through, its answer streamed back. */
  /** A request passed to a machine as it came (path p), its answer streamed back. */
  proxy(name: string, req: http.IncomingMessage, res: http.ServerResponse, p: string, extra: Record<string, string> = {}, timeoutMs = 30_000) {
    const agent = this.agents.get(name);
    if (!agent) {
      res.writeHead(this.registry[name] ? 503 : 404, { 'content-type': 'text/plain' });
      return void res.end(this.offline(name) + '\n');
    }
    const headers: Record<string, string> = {};
    for (const h of ['range', 'if-range', 'accept', 'content-type', 'content-length', 'if-none-match', 'if-modified-since', 'x-panel'])
      if (req.headers[h]) headers[h] = String(req.headers[h]);
    Object.assign(headers, extra);
    const up = http.request({ agent, host: name, method: req.method, path: p, headers }, r => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.setTimeout(timeoutMs, () => up.destroy(new Error(`no answer from ${name} after ${timeoutMs / 1000} s`)));
    up.on('error', e => {
      if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain' }); res.end(`${name}: ${e.message}\n`); } else res.destroy();
    });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); }); // the app went away mid-answer
    if (req.method === 'GET' || req.method === 'HEAD') up.end(); else req.pipe(up);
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
