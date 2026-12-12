// Exposed ports: a port on a machine at a web address of its own (`otto expose`, cli/src/expose.ts).
//
// The registry: name → {device, port, added}, in [expose] file (exposed.json beside the devices' registry). A name
// is one DNS label: <name>.<domain> is its address. The first machine to ask for a name gets it; another machine is
// refused (told which one holds it); the same machine asking again moves it to its new port. Names the hub's own
// hostnames use, and [expose] reserved, are refused.
//
//   GET    /expose            every name: {exposed: [{name, device, port, added, url, online}]}
//   POST   /expose            {port, name?} from a machine (its pipes say which): the name, granted ("<device>-<port>"
//                             without one); from the hub's own CLI, {device} too
//   DELETE /expose/<name>     a machine only its own names; the hub's CLI any
//
// The web side, [expose] port: the edge (Caddy, behind Cloudflare Access and the gateway's check, which sets
// X-Otto-User) sends every <name>.<domain> here. A request is passed, as it came, down a "port:<n>" pipe of that
// machine's link; the machine connects it to 127.0.0.1:<n> if it exposed that port (box/device/src/main.ts), so the
// hub reaches nothing else. HTTP (streamed both ways: SSE, uploads) and WebSockets. On the way: Host becomes
// localhost:<port> (dev servers refuse other hosts; X-Forwarded-Host keeps the real one), Access's own token and
// cookie are dropped (a credential for the hub, not the app), and X-Otto-User says who is signed in. Without
// X-Otto-User (the edge's check missing) nothing is served: [expose] require_user = false only for a dev hub.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type net from 'node:net';
import { PipeAgent } from './device.js';
import type { Caller } from './devices.js';
import type { DevicePeer, Tunnel } from './tunnel.js';

export const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** The hub's own hostnames and the usual ones: never a machine's. */
const RESERVED = ['hub', 'otto', 'api', 'www', 'door', 'artifacts', 'investing', 'garden', 'mail', 'admin', 'login', 'auth', 'status'];

export interface ExposeConfig {
  file: string;
  /** The domain names live under (example.com): null, no addresses (the registry still works). */
  domain: string | null;
  /** Other domains the same names answer under: a hub that moved keeps its old addresses working. */
  aliases: string[];
  port: number | null;
  host: string;
  reserved: string[];
  requireUser: boolean;
}

interface Entry { device: string; port: number; added: string }

// Hop-by-hop headers, and what the edge and Access add that the app has no use for.
const DROP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'host',
  'cf-access-jwt-assertion', 'cf-access-client-id', 'cf-access-client-secret', 'x-otto-user', 'x-otto-from']);

/** One of the hub's own sites: its pages, and its WebSockets if it takes any. */
interface Site {
  handle(req: http.IncomingMessage, res: http.ServerResponse): void;
  upgrade?(req: http.IncomingMessage, sock: net.Socket, head: Buffer): void;
}

export class Exposures {
  private names: Record<string, Entry> = {};
  private agents = new Map<string, PipeAgent>();
  private tunnel: Tunnel | null = null;
  /** The hub's own sites: names it answers itself (the Kindle pages), behind the same login. */
  private sites = new Map<string, Site>();

  constructor(private config: ExposeConfig, private log = console.log) {
    try { this.names = JSON.parse(fs.readFileSync(config.file, 'utf8')).names ?? {}; } catch {}
  }

  attach(tunnel: Tunnel) {
    this.tunnel = tunnel;
    tunnel.on('device-gone', (d: DevicePeer) => {
      for (const [k, a] of this.agents) if (a.peer === d) { a.close(); this.agents.delete(k); }
    });
  }

  /** A name the hub answers itself: <name>.<domain> goes to handle (and its WebSockets to upgrade, if given), for
   *  whoever is signed in; no machine can take it. */
  site(name: string, handle: Site['handle'], upgrade?: Site['upgrade']) {
    this.sites.set(name, { handle, upgrade });
    this.log(`expose: ${this.url(name) ?? name} is the hub's own`);
  }

  url(name: string): string | null { return this.config.domain ? `https://${name}.${this.config.domain}` : null; }

  list() {
    return Object.entries(this.names).sort(([a], [b]) => a.localeCompare(b)).map(([name, e]) =>
      ({ name, ...e, url: this.url(name), online: !!this.tunnel?.devices.has(e.device) }));
  }

  /** Grants a name to a machine's port; an error's text when it can't. */
  grant(device: string, port: number, asked?: string): { name: string } | { error: string; code: number } {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'a port, 1 to 65535', code: 400 };
    const name = asked ?? `${device.toLowerCase().replace(/[^a-z0-9-]/g, '-')}-${port}`;
    if (!NAME.test(name)) return { error: `"${name}": a name is lowercase letters, digits and dashes`, code: 400 };
    if (RESERVED.includes(name) || this.config.reserved.includes(name) || this.sites.has(name)) return { error: `"${name}" is the hub's own: pick another name`, code: 403 };
    const held = this.names[name];
    if (held && held.device !== device) return { error: `"${name}" is taken: ${held.device} exposes its port ${held.port} there`, code: 409 };
    this.names[name] = { device, port, added: held?.added ?? new Date().toISOString() };
    this.save();
    this.drop();
    this.log(`expose: ${name} → ${device}:${port}${held ? ` (was port ${held.port})` : ''}`);
    return { name };
  }

  remove(name: string, by: string | null): { ok: true } | { error: string; code: number } {
    const held = this.names[name];
    if (!held) return { error: `nothing is exposed as "${name}"`, code: 404 };
    if (by && held.device !== by) return { error: `"${name}" is ${held.device}'s: only it can take it back`, code: 403 };
    delete this.names[name];
    this.save();
    this.drop();
    this.log(`expose: ${name} removed (was ${held.device}:${held.port})`);
    return { ok: true };
  }

  /** The /expose routes of the API; false for any other path. */
  async serve(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller): Promise<boolean> {
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname !== '/expose' && !u.pathname.startsWith('/expose/')) return false;
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
      res.end(typeof body === 'string' ? body + '\n' : JSON.stringify(body, null, 1) + '\n');
    };
    if (u.pathname === '/expose' && req.method === 'GET') return send(200, { exposed: this.list() }), true;
    if (caller.kind === 'phone') return send(403, 'machines expose their own ports'), true;
    if (u.pathname === '/expose' && req.method === 'POST') {
      let body: any;
      try { body = JSON.parse((await read(req)).toString() || '{}'); } catch { return send(400, 'a JSON body: {port, name?}'), true; }
      const device = caller.kind === 'device' ? caller.name : typeof body.device === 'string' ? body.device : null;
      if (!device) return send(400, 'from the hub: say which machine ({device})'), true;
      const r = this.grant(device, Number(body.port), typeof body.name === 'string' ? body.name.toLowerCase() : undefined);
      if ('error' in r) return send(r.code, r.error), true;
      const e = this.names[r.name];
      return send(200, { name: r.name, ...e, url: this.url(r.name) }), true;
    }
    const m = u.pathname.match(/^\/expose\/([^/]+)$/);
    if (m && req.method === 'DELETE') {
      const r = this.remove(decodeURIComponent(m[1]), caller.kind === 'device' ? caller.name : null);
      return send('error' in r ? r.code : 200, 'error' in r ? r.error : 'ok'), true;
    }
    return send(404, 'not found'), true;
  }

  /** The web side: <name>.<domain> → that machine's port. */
  listen(): http.Server | null {
    const { port, host } = this.config;
    if (!port) return null;
    const server = http.createServer((req, res) => this.web(req, res));
    server.on('upgrade', (req, sock, head) => this.upgrade(req, sock as net.Socket, head));
    server.listen(port, host, () => this.log(`expose: web on ${host}:${port}${this.config.domain ? ` (*.${this.config.domain})` : ''}`));
    return server;
  }

  /** The machine, port and who is asking for a web request; or the page saying why not. */
  private route(req: http.IncomingMessage): { d: DevicePeer; e: Entry; name: string; user: string } | { code: number; page: string } | { site: Site } {
    const host = String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
    const domain = [this.config.domain, ...this.config.aliases].find(d => d && host.endsWith(`.${d}`));
    const name = domain ? host.slice(0, -domain.length - 1) : null;
    const user = String(req.headers['x-otto-user'] ?? '');
    if (this.config.requireUser && !user) return { code: 403, page: page('Not signed in', 'This address needs the hub\'s login.') };
    if (!name || !NAME.test(name)) return { code: 404, page: page('Not found', `Nothing is exposed at ${esc(host || 'this address')}.`) };
    const site = this.sites.get(name);
    if (site) return { site };
    const e = this.names[name];
    if (!e) return { code: 404, page: page('Not found', `Nothing is exposed at ${esc(host)}. On a machine: <code>otto expose &lt;port&gt; --name ${esc(name)}</code>`) };
    const d = this.tunnel?.devices.get(e.device);
    if (!d) return { code: 502, page: page(`${esc(e.device)} is offline`, `${esc(host)} is port ${e.port} on ${esc(e.device)}, which isn't linked to the hub right now.`) };
    return { d, e, name, user };
  }

  private agent(d: DevicePeer, port: number): PipeAgent {
    const k = `${d.name}:${port}`;
    let a = this.agents.get(k);
    if (a && a.peer !== d) { a.close(); a = undefined; }
    if (!a) { a = new PipeAgent(this.tunnel!, d, `port:${port}`, 0); this.agents.set(k, a); }
    return a;
  }

  /** Closes the pipes kept for a machine's port no name stands for any more. */
  private drop() {
    for (const [k, a] of this.agents) {
      const [dev, port] = [k.slice(0, k.lastIndexOf(':')), Number(k.slice(k.lastIndexOf(':') + 1))];
      if (!Object.values(this.names).some(e => e.device === dev && e.port === port)) { a.close(); this.agents.delete(k); }
    }
  }

  private headers(req: http.IncomingMessage, port: number, user: string): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !DROP.has(k)) out[k] = v;
    const cookie = withoutAccess(req.headers.cookie);
    if (cookie) out.cookie = cookie; else delete out.cookie;
    out.host = `localhost:${port}`;
    out['x-forwarded-host'] = String(req.headers.host ?? '');
    out['x-forwarded-proto'] = String(req.headers['x-forwarded-proto'] ?? 'https');
    if (user) out['x-otto-user'] = user;
    return out;
  }

  private web(req: http.IncomingMessage, res: http.ServerResponse) {
    const r = this.route(req);
    if ('site' in r) return r.site.handle(req, res);
    if ('page' in r) {
      res.writeHead(r.code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return void res.end(r.page);
    }
    const up = http.request({ agent: this.agent(r.d, r.e.port), host: 'localhost', method: req.method, path: req.url, headers: this.headers(req, r.e.port, r.user) }, a => {
      res.writeHead(a.statusCode ?? 502, a.headers);
      res.flushHeaders(); // an event stream starts now, not with its first event
      a.pipe(res);
    });
    up.on('error', e => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(page('No answer', `${esc(r.e.device)}'s port ${r.e.port} didn't answer: ${esc(e.message)}. Is the server running there?`));
    });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    req.pipe(up);
  }

  private upgrade(req: http.IncomingMessage, sock: net.Socket, head: Buffer) {
    sock.on('error', () => {});
    const r = this.route(req);
    if ('site' in r) return r.site.upgrade ? r.site.upgrade(req, sock, head) : void sock.destroy();
    if ('page' in r) {
      const body = Buffer.from(r.page);
      return void sock.end(`HTTP/1.1 ${r.code} ${http.STATUS_CODES[r.code]}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
    }
    this.tunnel!.openPipe(r.d, `port:${r.e.port}`).then(up => {
      const h = this.headers(req, r.e.port, r.user);
      const lines = [`${req.method} ${req.url} HTTP/1.1`, 'connection: Upgrade', `upgrade: ${req.headers.upgrade}`];
      for (const [k, v] of Object.entries(h)) for (const x of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${x}`);
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) up.write(head);
      up.setNoDelay(true);
      sock.setNoDelay(true);
      up.pipe(sock);
      sock.pipe(up);
      up.on('error', () => sock.destroy());
      sock.on('close', () => up.destroy());
      up.on('close', () => sock.destroy());
    }, (e: Error) => {
      const body = Buffer.from(page('No answer', esc(e.message)));
      sock.end(`HTTP/1.1 502 Bad Gateway\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
    });
  }

  private save() {
    fs.mkdirSync(path.dirname(this.config.file), { recursive: true });
    const tmp = `${this.config.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ names: this.names }, null, 1) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.config.file);
  }
}

/** The cookie header without Access's own (CF_Authorization and friends). */
function withoutAccess(c: string | undefined): string {
  if (!c) return '';
  return c.split(';').map(x => x.trim()).filter(x => x && !/^CF_(Authorization|AppSession|Binding)=/i.test(x)).join('; ');
}

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

function page(title: string, text: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:Canvas;color:CanvasText}
main{max-width:30rem;padding:1.5rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;opacity:.8}code{font-size:.9em}</style>
<main><h1>${title}</h1><p>${text}</p></main>\n`;
}

function read(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
