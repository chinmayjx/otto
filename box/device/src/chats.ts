// This machine's chats, for the hub: an HTTP server that never listens. Each "sessions" pipe the relay opens is
// handed to it, as one more connection. The answers come from the otto CLI's own sessions code (cli/src/sessions.ts),
// the one implementation of listing, sending and starting.
//
//   GET  /sessions?since=MS&limit=N   {sessions, more}: running ones and those active since MS, newest first; at most
//                                     N of each agent's, so one agent's many chats don't push another's out (more: some
//                                     agent has older ones; ask again with a bigger N for them)
//   POST /sessions                    {text, cwd?, name?, model?, agent?}: a new chat, in the background (claude --bg;
//                                     agent: another one, built in or a provider's)
//   POST /sessions/send               {chat, text}: a message into one (the sender's header is in the text already)
//   POST /sessions/open               {chat, agent?}: a claude.ai chat brought back (its server started or asked), so it
//                                     answers; with a provider's agent, that chat (id) made ready by its provider
//   GET  /servers                     {servers}: its Remote Control servers (adapters/claude/servers.mjs)
//   POST /servers/start|stop          {cwd}: starts or stops one; the server's row
//   POST /exec                        {command, cwd?, timeout?}: a command run here (exec.ts); x-otto-from says who (exec_from: who may)
//   GET  /files/…                     this machine's files (files.ts)
//   GET  /status                      how it's doing (status.ts)
//   WebSocket /terminal, /desktop     a terminal (terminal.ts), its desktop (desktop.ts)
//   POST /rtc                         {sdp, what: "desktop"}: the desktop on a direct WebRTC path instead (rtc.ts)
//   GET  /desktop/lock                whether the Mac's screen is locked, with a nonce to sign (unlock.ts); the phone's only
//   POST /desktop/unlock              {nonce, key, sig}: the phone's fingerprint-signed unlock, typed in (unlock.ts)
//   any  /fwd/<name>/…                a service on this machine, passed through ([device.forward.<name>], forward.ts)
// Errors: 404 when no chat matches, 409 when several do, 502 for what the agent refuses.
import http from 'node:http';
import { deliver, listServers, listSessions, openChat, openProvided, startServer, startSession, stopServer } from '@otto/cli/sessions';
import { WebSocketServer } from 'ws';
import { attachDesktop } from './desktop.js';
import { answer } from './rtc.js';
import { lockState, unlock, verify } from './unlock.js';
import { run } from './exec.js';
import { serveFiles } from './files.js';
import { serveForward } from './forward.js';
import { status } from './status.js';
import { attachTerminal } from './terminal.js';
import { configPath, type DeviceConfig } from './config.js';

const CACHE_MS = 5000;

export function chatsServer(config: DeviceConfig, log = console.log): http.Server {
  // Who may run commands here (otto exec): itself, the hub's CLI when this is the hub, and those in exec_from.
  const takesFrom = (from: string) => !!from && (from === config.name.toLowerCase() || config.execFrom.includes(from)
    || (from === 'hub' && config.localPort === null));
  let cached: { since: number; at: number; list: any[] } | null = null;
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
      res.end(typeof body === 'string' ? body + '\n' : JSON.stringify(body) + '\n');
    };
    try {
      if (serveForward(req, res, config.forward, log)) return;
      if (config.files && serveFiles(req, res)) return;
      if (u.pathname === '/status' && config.status) {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return void res.end(JSON.stringify(await status()));
      }
      if (u.pathname === '/desktop/lock' || u.pathname === '/desktop/unlock') {
        if (!config.desktopVnc || !config.desktopDisplay) return send(404, `${config.name} has no Mac desktop to unlock`);
        const from = String(req.headers['x-otto-from'] ?? '').toLowerCase();
        if (from !== 'phone') return send(403, 'only the phone unlocks a desktop');
        if (u.pathname === '/desktop/lock') {
          if (req.method !== 'GET') return send(405, 'GET only');
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return void res.end(JSON.stringify(await lockState()));
        }
        if (req.method !== 'POST') return send(405, 'POST only');
        const body = JSON.parse((await read(req)).toString('utf8') || '{}');
        try { verify(config.name.toLowerCase(), body); } catch (e: any) {
          log(`desktop: unlock refused: ${e.message}`);
          return send(e.status ?? 403, e.message);
        }
        const desk = { vnc: config.desktopVnc, passwordFile: config.desktopPasswordFile, user: config.desktopUser, display: config.desktopDisplay };
        const ok = await unlock(desk, log);
        log(`desktop: unlocked from the phone: ${ok ? 'unlocked' : 'still locked'}`);
        return ok ? send(200, { unlocked: true }) : send(502, "the password went in, but the Mac is still locked (is it the Mac's login password?)");
      }
      if ((u.pathname.startsWith('/sessions') || u.pathname.startsWith('/servers')) && !config.chats) return send(404, `${config.name} has no chats`);
      if (u.pathname === '/servers' && req.method === 'GET') return send(200, { servers: await listServers() });
      if (u.pathname === '/servers/start' || u.pathname === '/servers/stop') {
        if (req.method !== 'POST') return send(405, 'POST only');
        const body = JSON.parse((await read(req)).toString('utf8') || '{}');
        if (typeof body.cwd !== 'string' || !body.cwd) return send(400, "cwd, please: the server's folder");
        const start = u.pathname.endsWith('/start');
        const s = await (start ? startServer : stopServer)(body.cwd);
        cached = null;
        log(`servers: ${start ? 'started' : 'stopped'} ${s.cwd}`);
        return send(200, s);
      }
      if (u.pathname === '/sessions' && req.method === 'GET') {
        const since = Number(u.searchParams.get('since') ?? 0) || 0;
        const limit = Number(u.searchParams.get('limit')) || 0;
        // Phones polling the grid shouldn't each rescan every transcript.
        if (!cached || cached.since !== since || Date.now() - cached.at > CACHE_MS) cached = { since, at: Date.now(), list: await listSessions(since) };
        const taken = new Map<string, number>();
        let more = false;
        const sessions = !limit ? cached.list : cached.list.filter(s => {
          const n = taken.get(s.agent) ?? 0;
          taken.set(s.agent, n + 1);
          if (n >= limit) more = true;
          return n < limit;
        });
        return send(200, { sessions, more });
      }
      if (req.method !== 'POST') return send(404, 'not found');
      const body = JSON.parse((await read(req)).toString('utf8') || '{}');
      if (u.pathname === '/rtc') {
        if (body.what !== 'desktop' || !config.desktopVnc) return send(404, `${config.name} has no desktop`);
        if (typeof body.sdp !== 'string' || !body.sdp.startsWith('v=')) return send(400, 'sdp, please');
        const sdp = await answer(body.sdp, ch => {
          log('desktop: attached (direct)');
          ch.on('close', () => log('desktop: detached (direct)'));
          attachDesktop(ch as any, config.desktopVnc!, config.desktopPasswordFile, config.desktopUser, config.desktopDisplay, log);
        }, log);
        return sdp ? send(200, { sdp }) : send(501, `${config.name} can't make direct connections (node-datachannel isn't installed)`);
      }
      if (u.pathname === '/exec') {
        if (!config.exec) return send(403, `${config.name} doesn't take commands from the hub ([device] exec = false)`);
        if (typeof body.command !== 'string' || !body.command.trim()) return send(400, 'command, please');
        const from = String(req.headers['x-otto-from'] ?? '').toLowerCase();
        if (!takesFrom(from)) {
          log(`exec: refused ${from || 'someone unnamed'}`);
          return send(403, `${config.name} doesn't take commands from ${from || 'an unnamed caller'}: on ${config.name}, add "${from}" to exec_from in [device] of ${configPath()}, then restart otto-device`);
        }
        const r = await run(body.command, body.cwd, Number(body.timeout) || 60, from);
        log(`exec: from ${from}: ${body.command.slice(0, 80)} → ${r.timedOut ? 'timed out' : r.code ?? r.signal} in ${r.ms} ms`);
        return send(200, r);
      }
      if (u.pathname === '/sessions/open') {
        const agent = body.agent && body.agent !== 'claude' ? String(body.agent) : null;
        const r = agent ? await openProvided(agent, String(body.chat ?? '')) : await openChat(String(body.chat ?? ''));
        cached = null;
        log(`chats: opened ${r.chat} (${r.how})`);
        return send(200, r);
      }
      if (u.pathname === '/sessions/send') {
        if (!body.chat || !body.text) return send(400, 'chat and text, please');
        const r = await deliver(String(body.chat), String(body.text));
        cached = null;
        log(`chats: sent to ${r.session.id.slice(0, 8)} (${r.how})`);
        return send(200, { id: r.session.id, name: r.session.name, title: r.session.title, cwd: r.session.cwd, how: r.how, detail: r.detail });
      }
      if (u.pathname === '/sessions') {
        if (!body.text) return send(400, 'text, please: what the new chat should do');
        const r = await startSession({ text: String(body.text), cwd: body.cwd ?? config.cwd, name: body.name, model: body.model, agent: body.agent || undefined });
        cached = null;
        log(`chats: started ${r.id.slice(0, 8)} in ${r.cwd}`);
        return send(200, r);
      }
      send(404, 'not found');
    } catch (e: any) {
      const m = String(e.message ?? e);
      send(/^no session matches|^no agent "|^no Remote Control server has run|isn't on a Remote Control server/.test(m) ? 404 : /^a claude.ai chat id/.test(m) ? 400 : /could be any of these/.test(m) ? 409 : 502, m);
    }
  });
  // The terminal and the desktop: WebSockets, on pipes the relay opened for them.
  const wss = new WebSocketServer({ noServer: true, handleProtocols: p => (p.has('binary') ? 'binary' : false) });
  server.on('upgrade', (req, sock, head) => {
    const what = new URL(req.url ?? '/', 'http://x').pathname;
    const refuse = (why: string) => sock.end(`HTTP/1.1 404 Not Found\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(why) + 1}\r\n\r\n${why}\n`);
    if (what === '/terminal' && !config.terminal) return refuse(`${config.name} has no terminal`);
    if (what === '/desktop' && !config.desktopVnc) return refuse(`${config.name} has no desktop`);
    if (what !== '/terminal' && what !== '/desktop') return refuse('not found');
    wss.handleUpgrade(req, sock, head, ws => {
      log(`${what.slice(1)}: attached`);
      ws.on('close', () => log(`${what.slice(1)}: detached`));
      if (what === '/terminal') attachTerminal(ws, config.terminalSession, log);
      else attachDesktop(ws, config.desktopVnc!, config.desktopPasswordFile, config.desktopUser, config.desktopDisplay, log);
    });
  });
  return server;
}

function read(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
