// The relay's local API, on 127.0.0.1 only: what the otto CLI, the eyes MCP server and Playwright use.
//
//   GET  /status                          the phone's links, live tabs, sessions
//   POST /show?url=<url>                  open a page in the second screen
//   POST /sessions/<id>?title=<title>     name a session's tab group (before its first tab)
//   POST /close?session=<id>              close a session's tabs and forget its group
//   GET  /s/<id>/json/version|list        a session's DevTools endpoint (Playwright: connectOverCDP(".../s/<id>"))
//   WS   /s/<id>/browser
//   POST /browser/<id>/<cmd>?title=<t>    a browser command for a session (driver.ts); JSON args in the body;
//                                         replies text, or a PNG
//   POST /phone/<cmd>                     a device command; JSON args in the body (install: the APK, ?name=)
//                                         replies JSON {result}, or the bytes with the result in X-Otto-Result
//                                         (device.ts forwards it to the phone's device HTTP API)
//   GET  /clips[?limit=N], /clips/<id>, /clips/<id>/<n>.png; DELETE /clips/<id>
//                                         clips from the phone (clips.ts)
//
//   /devices…                             the user's machines and their chats (devices.ts)
//   /expose…                              machines' ports at addresses of their own (expose.ts)
//
// The box API, served to the app on the pipes it dials itself (tunnel.ts "dial ... box"), never on a port: the
// clip routes, with POST /clips for uploads (clips.ts), and /voice/… and /schedules…, passed on as they are to
// otto-bots' server (box/bots: channels/voice, and local.ts for the schedules) on 127.0.0.1, which answers 503 here
// when it isn't running; its WebSockets (/voice/transcribe) too. The app also reads /devices… there, and reaches its
// machines' files and status (GET /devices/<name>/files/…, /status) and their terminals and desktops (WebSockets on
// /devices/<name>/terminal|desktop): through its own pipes, so none of it is on a port anyone else reaches.
//
// A device (box/device) dials box pipes too, for the otto CLI on that machine: it gets the local API's routes (its
// browser sessions named "<device>:<id>", so two machines' "default" don't share a tab group), the /devices…
// routes, otto-bots' (/send, /channels/, /schedules, /voice/), and reading clips; never the DevTools endpoints.
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { Browser, NO_PHONE } from './browser.js';
import { Device, NO_DEVICE } from './device.js';
import { Driver } from './driver.js';
import type { Sessions } from './sessions.js';
import type { Clips } from './clips.js';
import type { Peer, Tunnel } from './tunnel.js';
import type { Caller, Devices } from './devices.js';
import type { Exposures } from './expose.js';
import net from 'node:net';
import { ownerOnly } from '@otto/cli/peer';

const SESSION = '[\\w.:@-]{1,200}';

export type Handler = (req: http.IncomingMessage, res: http.ServerResponse, caller?: Caller) => Promise<unknown>;

/** Where otto-bots is: on this machine at a port, or on a device (the assistant's container), over its link. */
export interface BotsAt { port: number; device: string | null; devices: Devices }

export function serve(port: number, browser: Browser, device: Device, sessions: Sessions, clips: Clips, devices: Devices, bots: BotsAt, exposures: Exposures | null = null, log = console.log) {
  const titles = new Map<string, string>(); // titles named before a session's first tab
  // Session names are path-safe as they are (SESSION): encoded, a device's "<device>:<id>" (%3A) wouldn't match.
  const driver = new Driver(id => `http://127.0.0.1:${port}/s/${id}`, browser);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 30 });

  const handle: Handler = async (req, res, caller = { kind: 'local' }) => {
    const u = new URL(req.url ?? '/', 'http://x');
    // A device's browser sessions are its own: "<device>:<id>".
    const sid = (id: string) => (caller.kind === 'device' ? `${caller.name}:${id}` : id);
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
      res.end(typeof body === 'string' ? body + '\n' : JSON.stringify(body, null, 1) + '\n');
    };
    try {
      if (await devices.serve(req, res, caller)) return;
      if (exposures && await exposures.serve(req, res, caller)) return; // machines' ports at addresses of their own (expose.ts)
      if (devices.serveForward(req, res, caller)) return; // a service a machine passes through: it decides
      // With otto-bots on another machine, the CLI here reaches it through this API.
      if (caller.kind === 'local' && bots.device && BOTS.test(req.url ?? '')) return voice(req, res, bots);
      if (caller.kind === 'device' && /^\/s\//.test(u.pathname)) return send(404, 'not found');
      if (u.pathname === '/status' || u.pathname === '/') {
        return send(200, { browser: browser.status(), device: device.status(), sessions: sessions.list() });
      }
      if (u.pathname === '/show' && req.method === 'POST') {
        const url = u.searchParams.get('url');
        if (!url) return send(400, 'show: no url');
        return browser.show(url) ? send(200, 'ok') : send(503, NO_PHONE);
      }
      let m = u.pathname.match(new RegExp(`^/sessions/(${SESSION})$`));
      if (m && req.method === 'POST') {
        const id = sid(decodeURIComponent(m[1])), title = u.searchParams.get('title') ?? '';
        titles.set(id, title);
        return send(200, 'ok');
      }
      if (u.pathname === '/close' && req.method === 'POST') {
        const g = browser.close(sid(u.searchParams.get('session') ?? ''));
        return send(200, g ? `closed group ${g}` : 'no tabs');
      }
      m = u.pathname.match(new RegExp(`^/s/(${SESSION})/json(/version|/list)?/?$`));
      if (m) {
        if (!browser.phone()) return send(503, NO_PHONE);
        if (m[2] === '/version') {
          return send(200, { Browser: 'Chrome (phone)', 'Protocol-Version': '1.3', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/s/${m[1]}/browser` });
        }
        return send(200, browser.targets().map(id => ({ id, type: 'page' })));
      }
      m = u.pathname.match(new RegExp(`^/browser/(${SESSION})/(\\w+)$`));
      if (m && req.method === 'POST') {
        if (!browser.phone()) return send(503, NO_PHONE);
        const id = sid(decodeURIComponent(m[1]));
        const raw = await body(req);
        const args = raw.length ? JSON.parse(raw.toString('utf8')) : {};
        // A name given before the session has a group is the new group's title.
        const name = args.name || u.searchParams.get('title');
        if (name && !sessions.get(id)) titles.set(id, name);
        try {
          const r = await driver.run(id, m[2], args);
          if (r.image) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(r.image); }
          return send(200, r.text ?? 'ok');
        } catch (e: any) {
          return send(502, e.message.split('\n')[0]);
        }
      }
      m = u.pathname.match(/^\/phone\/(\w+)$/);
      if (m && req.method === 'POST') return await phone(m[1], u, req, res, device);
      if (await clips.serve(req, res, false)) return;
      send(404, 'not found');
    } catch (e: any) {
      if (!res.headersSent) send(500, e.message);
    }
  };
  const server = http.createServer((req, res) => void handle(req, res));

  server.on('upgrade', (req, sock, head) => {
    const m = new URL(req.url ?? '/', 'http://x').pathname.match(new RegExp(`^/s/(${SESSION})/browser$`));
    if (!m) return void sock.destroy();
    const id = decodeURIComponent(m[1]);
    wss.handleUpgrade(req, sock, head, ws => browser.session(id, titles.get(id) ?? '', ws).catch(e => {
      log(`session ${id}: ${e.message}`);
      ws.close(1011, e.message.slice(0, 120));
    }));
  });

  ownerOnly(server, 'local API', log);
  server.listen(port, '127.0.0.1', () => log(`local API on 127.0.0.1:${port}`));
  return { server, handle };
}

/** otto-bots' routes: the voice, the schedules, and (for a device's CLI) messages and channels. */
const BOTS = /^\/(voice\/|schedules(\/|\?|$)|send(\?|$)|channels\/)/;

/** The box API, for the app and the devices: HTTP on each pipe they dial (kept alive, as many requests as they like). */
export function serveBox(tunnel: Tunnel, clips: Clips, bots: BotsAt, devices: Devices, local: Handler, log = console.log,
  /** The phone's WebSockets of the hub's own (a dictation's audio: dictation.ts attach); true when it took one. */
  phoneSocket: (req: http.IncomingMessage, sock: net.Socket, head: Buffer) => boolean = () => false) {
  const server = http.createServer(async (req, res) => {
    try {
      const peer: Peer | undefined = (req.socket as any).ottoPeer;
      if (peer?.kind === 'device') {
        const caller: Caller = { kind: 'device', name: peer.name };
        if (BOTS.test(req.url ?? '')) return voice(req, res, bots);
        if (req.method === 'POST' && /^\/clips/.test(req.url ?? '')) { res.writeHead(404); return void res.end('not found\n'); }
        return await local(req, res, caller);
      }
      if (req.url?.startsWith('/voice/') || /^\/schedules(\/|\?|$)/.test(req.url ?? '')) return voice(req, res, bots);
      if (devices.serveComponent(req, res)) return; // a machine's files and status: the app's only
      if (await devices.serve(req, res, { kind: 'phone' })) return;
      if (await clips.serve(req, res, true)) return;
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found\n');
    } catch (e: any) {
      log(`box API: ${e.message}`);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(e.message + '\n');
    }
  });
  server.on('upgrade', (req, sock, head) => {
    if (req.url?.startsWith('/voice/')) return voiceSocket(req, sock as net.Socket, head, bots);
    // A machine's terminal or desktop: the app's only, never another machine's.
    const peer: Peer | undefined = (req.socket as any).ottoPeer;
    if (peer?.kind !== 'device' && phoneSocket(req, sock as net.Socket, head)) return;
    if (peer?.kind !== 'device' && devices.upgradeComponent(req, sock as net.Socket, head)) return;
    sock.destroy();
  });
  tunnel.on('dial', (p: Peer, service: string, s: net.Socket) => {
    if (service !== 'box') return void s.destroy();
    (s as any).ottoPeer = p;
    server.emit('connection', s);
    s.resume();
  });
  return server;
}

/** A box API request for otto-bots (the voice, the schedules), passed on and its answer streamed back. */
function voice(req: http.IncomingMessage, res: http.ServerResponse, bots: BotsAt) {
  let where: http.RequestOptions = { host: '127.0.0.1', port: bots.port };
  if (bots.device) {
    const agent = bots.devices.botsAgent(bots.device);
    if (!agent) { res.writeHead(503, { 'content-type': 'text/plain' }); return void res.end(`the assistant's hub (${bots.device}) is offline\n`); }
    where = { agent, host: bots.device };
  }
  const up = http.request({ ...where, method: req.method, path: req.url, headers: { 'content-type': req.headers['content-type'] ?? 'application/json' } }, r => {
    res.writeHead(r.statusCode ?? 502, { 'content-type': r.headers['content-type'] ?? 'text/plain', 'cache-control': 'no-store' });
    r.pipe(res);
  });
  up.on('error', (e: any) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(503, { 'content-type': 'text/plain' });
    res.end(e.code === 'ECONNREFUSED' ? 'the bots service (otto-bots) is not running\n' : `otto-bots: ${e.message}\n`);
  });
  // The phone giving up on a long poll ends ours too.
  res.on('close', () => { if (!res.writableFinished) up.destroy() });
  req.pipe(up);
}

/** A WebSocket for the voice server: the upgrade request passed on as it came, then the bytes both ways. */
function voiceSocket(req: http.IncomingMessage, sock: net.Socket, head: Buffer, bots: BotsAt) {
  const joined = (up: net.Socket) => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    up.write(lines.join('\r\n') + '\r\n\r\n');
    if (head.length) up.write(head);
    up.pipe(sock);
    sock.pipe(up);
  };
  if (bots.device) {
    bots.devices.botsPipe(bots.device).then(up => {
      up.on('error', () => sock.destroy());
      sock.on('error', () => up.destroy());
      sock.on('close', () => up.destroy());
      up.on('close', () => sock.destroy());
      joined(up.resume());
    }, (e: Error) => {
      const text = `voice: ${e.message}\n`;
      sock.end(`HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
    });
    return;
  }
  const up = net.connect(bots.port, '127.0.0.1', () => joined(up));
  up.on('error', (e: any) => {
    if (!sock.writable) return void sock.destroy();
    const text = e.code === 'ECONNREFUSED' ? 'voice: the bots service (otto-bots) is not running\n' : `voice: ${e.message}\n`;
    sock.end(`HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
  });
  sock.on('error', () => up.destroy());
  sock.on('close', () => up.destroy());
  up.on('close', () => sock.destroy());
}

async function phone(cmd: string, u: URL, req: http.IncomingMessage, res: http.ServerResponse, device: Device) {
  const raw = await body(req);
  let args: Record<string, unknown> = {}, apk: Buffer | undefined;
  if (cmd === 'install') apk = raw;
  else if (raw.length) args = JSON.parse(raw.toString('utf8'));
  const timeoutMs = Number(u.searchParams.get('timeout')) || (cmd === 'install' ? 300_000 : cmd === 'uninstall' ? 200_000 : 60_000);
  try {
    const r = await device.run(cmd, args, { body: apk, name: u.searchParams.get('name') ?? 'app.apk', timeoutMs });
    if (r.body) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-otto-result': JSON.stringify(r.result ?? null) });
      return res.end(r.body);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ result: r.result ?? null }) + '\n');
  } catch (e: any) {
    res.writeHead(e.message === NO_DEVICE ? 503 : 502, { 'content-type': 'text/plain' });
    res.end(e.message + '\n');
  }
}

function body(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
