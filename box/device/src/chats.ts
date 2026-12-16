// This machine's chats, for the hub: an HTTP server that never listens. Each "sessions" pipe the relay opens is
// handed to it, as one more connection. The answers come from the otto CLI's own sessions code (cli/src/sessions.ts),
// the one implementation of listing, sending and starting.
//
//   GET  /sessions?since=MS&limit=N[&fresh=1]  {sessions, more}: running ones and those active since MS, newest
//                                     first; at most N of each agent's, so one agent's many chats don't push another's
//                                     out (more: some agent has older ones; ask again with a bigger N for them). From
//                                     the last list at once (it's refreshed behind it, when older than a few seconds;
//                                     while the hub watches, it's the watched one, live.ts): a phone opening Chats
//                                     shouldn't wait for every transcript. claude.ai only with fresh (the app's pull to
//                                     refresh), and its answer waited for; else what it said last
//   GET  /sessions/search?q=…&limit=N {sessions}: the chats whose name, folder or conversation mentions q, newest first,
//                                     each with match (title | text) and a snippet (cli/src/sessions.ts searchSessions)
//   GET  /sessions/messages?chat=…[&agent=A][&limit=N][&before=C|&after=C][&full=1]
//                                     a page of a chat's history (docs/messages.md): {state, model?, effort?, context?,
//                                     items, cursor, older, more?, reset?, chat?}. The last N items (20), those before
//                                     a cursor, or what came after one: a poll with after reads only what was written
//                                     since. With agent, chat is the id it's listed under and nothing is listed for it
//                                     (what a poll should send); without, chat is an id, a name or a title
//   GET  /memory[?agent=]               {memories}: this machine's agents' memories (envelopes); /memory/show?ref=
//                                     {ref, text}; /memory/search?q=[&agent=] {memories}; /memory/changes?since=
//                                     {changes}: its log of changes to them, after since
//   GET  /sessions/folders?agent=&dir=  {dir, folders}: the folders a new chat in agent can start in, in dir (default:
//                                     home, or the provider's own start folder)
//   POST /sessions/start              {agent, cwd, text, empty?, trust?}: a new chat in that agent (built in, or a
//                                     provider's), in cwd (it must exist; ~ is home), text its first message (empty:
//                                     none, Claude's only), trust: the folder trusted for it if the agent asks (the
//                                     hub sets it for the app's New chat). The agent's own chat, made
//                                     as its app makes one and named by it: {agent, id, cwd, url?, how, detail?}, url
//                                     opening it in the agent's app. Up to a minute or so (a server or daemon started
//                                     for it). 400 for bad input or no such folder, 404 an agent not here, 502 the
//                                     agent's refusal (cli/src/sessions.ts startSession; the agents that can: the
//                                     device's info, starts)
//   POST /sessions                    {text, cwd?, name?, model?, agent?}: the same, for older CLIs (cwd: this
//                                     machine's own folder when not given; agent: claude)
//   POST /sessions/send               {chat, text}: a message into one (the sender's header is in the text already);
//                                     {reply, text, by}: the answer to a request a chat here was asked;
//                                     {chat, agent, text, user: "Kindle"}: the user's own words, typed on that in the
//                                     hub's pages, delivered as theirs (cli/src/sessions.ts deliverAsUser)
//   POST /sessions/stop               {chat, agent?}: its running turn stopped, the chat kept: {id, name, title,
//                                     agent, stopped, detail}; nothing running is stopped: false (cli/src/sessions.ts
//                                     stopSession). The user (the app, the hub's pages) and chats alike
//   POST /sessions/open               {chat, agent?}: a claude.ai chat brought back (its server started or asked), so it
//                                     answers; with a provider's agent, that chat (id) made ready by its provider
//   GET  /servers                     {servers}: its Remote Control servers (adapters/claude/servers.mjs)
//   POST /servers/start|stop          {cwd}: starts or stops one; the server's row
//   POST /runs, GET /runs/<id>, POST /runs/<id>/stop   a headless agent run here, for the hub's scheduler (runs.ts)
//   POST /exec                        {command, cwd?, timeout?}: a command run here (exec.ts); x-otto-from says who
//   POST /mac                         {cmd, …}: this Mac's windows read and used (mac.ts); x-otto-from says who
//   GET  /desktop/screenshot          this machine's desktop as a PNG (mac.ts), for machines
//   GET  /files/…                     this machine's files (files.ts)
//   GET  /status                      how it's doing (status.ts)
//   WebSocket /terminal, /desktop     a terminal (terminal.ts), its desktop (desktop.ts)
//   POST /rtc                         {sdp, what: "desktop"}: the desktop on a direct WebRTC path instead (rtc.ts)
//   GET  /desktop/windows             its desktop's apps and windows, which is in front (windows.ts)
//   POST /desktop/windows             {op: focus | open | maximize | close | quit | launch, id}: one brought to the
//                                     front, maximized, closed; its app quit; an installed app started
//   GET  /desktop/apps                the apps installed to start (windows.ts)
//   GET  /desktop/lock                whether the Mac's screen is locked, with a nonce to sign (unlock.ts); the phone's only
//   POST /desktop/unlock              {nonce, key, sig}: the phone's signed unlock, typed in (unlock.ts)
//   any  /fwd/<name>/…                a service on this machine, passed through ([device.forward.<name>], forward.ts)
// Errors: 404 when no chat matches, 409 when several do, 502 for what the agent refuses.
import http from 'node:http';
import { listMemories, readLog, searchMemories, showMemory } from '@otto/cli/memory';
import { desktopShot, loadConfig } from '@otto/cli';
import { answer as answerRequest, check as checkRequests, openRequests } from '@otto/cli/requests';
import { chatMessages, deliver, deliverAsUser, deliverAsking, listServers, listSessions, openChat, readMessages, openProvided, searchSessions, startFolders, startServer, startSession, stopServer, stopSession } from '@otto/cli/sessions';
import { WebSocketServer } from 'ws';
import { attachDesktop, refreshSession } from './desktop.js';
import { answer } from './rtc.js';
import { lockState, unlock, verify } from './unlock.js';
import { run } from './exec.js';
import { mac } from './mac.js';
import { Runs } from './runs.js';
import { serveFiles } from './files.js';
import { serveForward } from './forward.js';
import { servePages } from './pages.js';
import { status } from './status.js';
import { listApps, listWindows, windowAction } from './windows.js';
import { attachTerminal } from './terminal.js';
import type { DeviceConfig } from './config.js';
import { LiveChats, limited } from './live.js';

const CACHE_MS = 5000;

export function chatsServer(config: DeviceConfig, log = console.log, live = new LiveChats(log)): http.Server {
  // Who may run commands here (otto exec): any of the owner's machines, as the relay names it. No per-machine list:
  // the assistant on the hub needs every machine anyway, and it can already start a chat on any of them, so a list
  // only made the machines ask each other's leave. A machine is cut off by revoking its key; exec = false turns it off here.
  const runs = new Runs(log);
  const takesFrom = (from: string) => !!from;
  // Every chat (since 0), kept: a list is answered from it, filtered, and it's refreshed behind the answer when older
  // than CACHE_MS. Starting, sending to or opening a chat drops it (stale()), so the next list is the new state.
  let cached: { at: number; list: any[] } | null = null;
  let refreshing: Promise<any[]> | null = null;
  let generation = 0;
  const refresh = (maxAge = Infinity) => {
    if (refreshing && maxAge) return refreshing;
    const g = generation;
    const p = listSessions(0, { maxAge }).then(list => { if (g === generation) cached = { at: Date.now(), list }; return list; });
    refreshing = p;
    void p.catch(() => {}).finally(() => { if (refreshing === p) refreshing = null; });
    return p;
  };
  const allChats = async () => {
    const watched = live.current();
    if (watched) return watched;
    if (!cached) return refresh();
    if (Date.now() - cached.at > CACHE_MS) void refresh().catch(e => log(`chats: listing failed: ${e.message ?? e}`));
    return cached.list;
  };
  const stale = () => { generation++; cached = null; refreshing = null; live.touch(); };
  // Requests chats owe answers to (cli/src/requests.ts): while any is open here, the chats asked are looked at every
  // REQUESTS_MS, and one that finished a turn without answering is reminded.
  let checking = false;
  const requestTimer = setInterval(async () => {
    if (checking || !openRequests().length) return;
    checking = true;
    try {
      stale();
      await checkRequests(loadConfig(), await refresh(), (q, t) => deliver(q, t), log);
    } catch (e: any) { log(`requests: ${e.message ?? e}`); } finally { checking = false; }
  }, Number(process.env.OTTO_REQUESTS_MS) || 15_000);
  requestTimer.unref();
  let wasLocked = false;
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const send = (code: number, body: unknown) => {
      // An answer already begun (a stream that failed part way) can't be begun again: it's ended as it is
      if (res.headersSent) { res.end(); return; }
      res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
      res.end(typeof body === 'string' ? body + '\n' : JSON.stringify(body) + '\n');
    };
    try {
      if (serveForward(req, res, config.forward, log)) return;
      if (servePages(req, res, config.forward.artifacts, log)) return; // for the hub's Kindle pages (pages.ts)
      if (config.files && serveFiles(req, res)) return;
      if (u.pathname === '/status' && config.status) {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return void res.end(JSON.stringify(await status()));
      }
      if (u.pathname === '/mac' || u.pathname === '/desktop/screenshot') {
        const from = String(req.headers['x-otto-from'] ?? '').toLowerCase();
        if (!config.exec) return send(403, `${config.name} doesn't take commands from the hub ([device] exec = false)`);
        if (!takesFrom(from) || from === 'phone') return send(403, `${config.name}'s screen is used only by a machine the relay names`);
        const shot = u.pathname !== '/mac', onMac = process.platform === 'darwin';
        if (req.method !== (shot ? 'GET' : 'POST')) return send(405, shot ? 'GET only' : 'POST only');
        if (!shot && !onMac) return send(404, `${config.name} is not a Mac`);
        const max = Number(u.searchParams.get('max')) || 0;
        try {
          if (shot) {
            const png = onMac ? Buffer.from((await mac({ cmd: 'screenshot', max, full: !max }, null, from, log)).png!, 'base64') : desktopShot(loadConfig(), max);
            res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
            return void res.end(png);
          }
          const desk = config.desktopVnc ? { vnc: config.desktopVnc, passwordFile: config.desktopPasswordFile, user: config.desktopUser, display: config.desktopDisplay } : null;
          return send(200, await mac(JSON.parse((await read(req)).toString('utf8') || '{}'), desk, from, log));
        } catch (e: any) { return send(e instanceof SyntaxError ? 400 : e.status ?? 502, e.message); }
      }
      if (u.pathname === '/desktop/windows') {
        if (!config.desktopVnc) return send(404, `${config.name} has no desktop`);
        const desk = { vnc: config.desktopVnc };
        if (req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return void res.end(JSON.stringify(await listWindows(desk)));
        }
        if (req.method !== 'POST') return send(405, 'GET or POST');
        const body = JSON.parse((await read(req)).toString('utf8') || '{}');
        try {
          await windowAction(desk, String(body.op ?? ''), String(body.id ?? ''));
        } catch (e: any) { return send(e.status ?? 502, e.message); }
        log(`desktop: ${body.op} ${String(body.id).slice(0, 40)}`);
        return send(200, { ok: true });
      }
      if (u.pathname === '/desktop/apps') {
        if (!config.desktopVnc) return send(404, `${config.name} has no desktop`);
        if (req.method !== 'GET') return send(405, 'GET only');
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return void res.end(JSON.stringify(listApps()));
      }
      if (u.pathname === '/desktop/lock' || u.pathname === '/desktop/unlock') {
        if (!config.desktopVnc || !config.desktopDisplay) return send(404, `${config.name} has no Mac desktop to unlock`);
        const from = String(req.headers['x-otto-from'] ?? '').toLowerCase();
        if (from !== 'phone') return send(403, 'only the phone unlocks a desktop');
        if (u.pathname === '/desktop/lock') {
          if (req.method !== 'GET') return send(405, 'GET only');
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          const l = await lockState();
          // Unlocked since the last look (at the Mac itself, its own fingerprint): the viewer still shows the lock screen
          if (wasLocked && l.locked === false) refreshSession();
          wasLocked = l.locked === true;
          return void res.end(JSON.stringify(l));
        }
        if (req.method !== 'POST') return send(405, 'POST only');
        const body = JSON.parse((await read(req)).toString('utf8') || '{}');
        try { verify(config.name.toLowerCase(), body); } catch (e: any) {
          log(`desktop: unlock refused: ${e.message}`);
          return send(e.status ?? 403, e.message);
        }
        const desk = { vnc: config.desktopVnc, passwordFile: config.desktopPasswordFile, user: config.desktopUser, display: config.desktopDisplay };
        const ok = await unlock(desk, log);
        if (ok) { wasLocked = false; refreshSession(); }
        log(`desktop: unlocked from the phone: ${ok ? 'unlocked' : 'still locked'}`);
        return ok ? send(200, { unlocked: true }) : send(502, "the password went in, but the Mac is still locked (is it the Mac's login password?)");
      }
      if ((u.pathname.startsWith('/sessions') || u.pathname.startsWith('/servers') || u.pathname.startsWith('/memory')) && !config.chats) return send(404, `${config.name} has no chats`);
      // Headless runs, for the hub's scheduler (runs.ts): a machine's to ask, as the relay names it, as a new chat is
      if (u.pathname === '/runs' || u.pathname.startsWith('/runs/')) {
        if (!config.chats) return send(404, `${config.name} has no agents to run`);
        const from = String(req.headers['x-otto-from'] ?? '').toLowerCase();
        if (!takesFrom(from) || from === 'phone') return send(403, `${config.name} takes runs only from a machine the relay names`);
        const m = u.pathname.match(/^\/runs(?:\/([\w-]{1,40})(\/stop)?)?$/);
        if (!m) return send(404, 'not found');
        const [, id, stop] = m;
        if (!id) {
          if (req.method !== 'POST') return send(405, 'POST only');
          try { return send(200, runs.start(JSON.parse((await read(req)).toString('utf8') || '{}'))); } catch (e: any) { return send(e.status ?? 400, e.message); }
        }
        if (stop) return req.method === 'POST' ? send(200, { id, stopped: runs.stop(id) }) : send(405, 'POST only');
        const r = runs.get(id);
        return req.method !== 'GET' ? send(405, 'GET only') : r ? send(200, r) : send(404, `no run ${id} here`);
      }
      if (u.pathname === '/servers' && req.method === 'GET') return send(200, { servers: await listServers() });
      if (u.pathname === '/servers/start' || u.pathname === '/servers/stop') {
        if (req.method !== 'POST') return send(405, 'POST only');
        const body = JSON.parse((await read(req)).toString('utf8') || '{}');
        if (typeof body.cwd !== 'string' || !body.cwd) return send(400, "cwd, please: the server's folder");
        const start = u.pathname.endsWith('/start');
        const s = await (start ? startServer : stopServer)(body.cwd);
        stale();
        log(`servers: ${start ? 'started' : 'stopped'} ${s.cwd}`);
        return send(200, s);
      }
      // Memory: this machine's agents' memories, and its log of changes (cli/src/memory.ts)
      if (u.pathname.startsWith('/memory') && req.method === 'GET') {
        const agent = u.searchParams.get('agent') || undefined;
        if (u.pathname === '/memory') return send(200, { memories: await listMemories(agent) });
        if (u.pathname === '/memory/show') return send(200, { ref: u.searchParams.get('ref'), text: await showMemory(u.searchParams.get('ref') ?? '') });
        if (u.pathname === '/memory/search') return send(200, { memories: await searchMemories(u.searchParams.get('q') ?? '', agent) });
        if (u.pathname === '/memory/changes') return send(200, { changes: readLog(Number(u.searchParams.get('since')) || 0) });
      }
      if (u.pathname === '/sessions/folders' && req.method === 'GET') {
        const agent = u.searchParams.get('agent') ?? '';
        return send(200, await startFolders(agent, u.searchParams.get('dir') || undefined));
      }
      if (u.pathname === '/sessions/search' && req.method === 'GET') {
        const q = (u.searchParams.get('q') ?? '').trim();
        if (!q) return send(400, 'q, please: the words to look for');
        const limit = Math.min(Number(u.searchParams.get('limit')) || 50, 200);
        return send(200, { sessions: await searchSessions(q, await allChats(), limit) });
      }
      if (u.pathname === '/sessions/messages' && req.method === 'GET') {
        const chat = (u.searchParams.get('chat') ?? '').trim(), agent = u.searchParams.get('agent');
        if (!chat) return send(400, 'chat, please: its id (with agent), or a name');
        const o = {
          before: u.searchParams.get('before') || undefined, after: u.searchParams.get('after') || undefined,
          limit: Math.min(Number(u.searchParams.get('limit')) || 20, 500), full: !!u.searchParams.get('full'),
        };
        res.setHeader('cache-control', 'no-store');
        return send(200, agent ? await readMessages(agent, chat, o) : await chatMessages(chat, o, await allChats()));
      }
      if (u.pathname === '/sessions' && req.method === 'GET') {
        const since = Number(u.searchParams.get('since') ?? 0) || 0;
        const limit = Number(u.searchParams.get('limit')) || 0;
        let all: any[];
        if (u.searchParams.get('fresh')) {
          // Pulled to refresh: claude.ai asked now, and the watchers told what that changed too
          stale();
          all = await refresh(0);
        } else all = await allChats();
        return send(200, limited(all.filter(s => s.state !== 'not running' || s.lastActive >= since), limit));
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
          return send(403, `${config.name} takes commands only from a machine the relay names`);
        }
        const r = await run(body.command, body.cwd, Number(body.timeout) || 60, from);
        log(`exec: from ${from}: ${body.command.slice(0, 80)} → ${r.timedOut ? 'timed out' : r.code ?? r.signal} in ${r.ms} ms`);
        return send(200, r);
      }
      if (u.pathname === '/sessions/stop') {
        if (!body.chat) return send(400, 'chat, please');
        const r = await stopSession(String(body.chat), typeof body.agent === 'string' && body.agent ? body.agent : undefined);
        stale();
        log(`chats: ${r.stopped ? 'stopped' : 'nothing to stop in'} ${r.session.id.slice(0, 16)} (${r.detail})`);
        return send(200, { id: r.session.id, name: r.session.name, title: r.session.title, agent: r.session.agent, stopped: r.stopped, detail: r.detail });
      }
      if (u.pathname === '/sessions/open') {
        const agent = body.agent && body.agent !== 'claude' ? String(body.agent) : null;
        const r = agent ? await openProvided(agent, String(body.chat ?? '')) : await openChat(String(body.chat ?? ''));
        stale();
        log(`chats: opened ${r.chat} (${r.how})`);
        return send(200, r);
      }
      if (u.pathname === '/sessions/send' && body.reply !== undefined) {
        // reply: the answer to a request a chat here was asked (cli/src/requests.ts), back to the chat that asked
        if (typeof body.reply !== 'string' || !body.text || typeof body.by !== 'string') return send(400, 'reply, text and by, please');
        const r = await answerRequest(loadConfig(), body.reply, String(body.text), body.by, (q, t) => deliver(q, t));
        stale();
        log(`chats: answered ${body.reply} (to ${r.from.label})`);
        return send(200, { token: body.reply, to: r.from, state: 'answered' });
      }
      if (u.pathname === '/sessions/send') {
        if (!body.chat || !body.text) return send(400, 'chat and text, please');
        // user: the user's own words, typed on that (a Kindle) in the hub's pages; the relay lets only those say so
        if (typeof body.user === 'string' && body.user) {
          if (typeof body.agent !== 'string' || !body.agent) return send(400, 'agent, please, with user');
          const r = await deliverAsUser(body.agent, String(body.chat), String(body.text), body.user.slice(0, 40));
          stale();
          log(`chats: the user's message (${body.user}) to ${String(body.chat).slice(0, 16)} (${r.how})`);
          return send(200, { id: body.chat, how: r.how, detail: r.detail });
        }
        // require: the asking chat ({device, id, label}), for an answer it's owed (cli/src/requests.ts); the header is
        // made here then, with the request's token. Without it the text comes headed already.
        const q = body.require;
        if (q && (typeof q.id !== 'string' || !q.id || typeof q.label !== 'string' || typeof body.by !== 'string')) return send(400, 'require: {device, id, label}, and by, please');
        const r = q
          ? await deliverAsking(String(body.chat), String(body.text), body.by, { device: typeof q.device === 'string' ? q.device : null, id: q.id, label: q.label }, config.name)
          : { ...(await deliver(String(body.chat), String(body.text))), token: undefined };
        stale();
        log(`chats: sent to ${r.session.id.slice(0, 8)} (${r.how})${r.token ? `, request ${r.token}` : ''}`);
        return send(200, { id: r.session.id, name: r.session.name, title: r.session.title, cwd: r.session.cwd, how: r.how, detail: r.detail, ...(r.token ? { token: r.token } : {}) });
      }
      if (u.pathname === '/sessions/start' || u.pathname === '/sessions') {
        const old = u.pathname === '/sessions';
        if (!old && (typeof body.agent !== 'string' || !body.agent)) return send(400, 'agent, please: which agent starts the chat');
        const empty = body.empty === true; // an empty chat, typed into later (otto sessions start --empty)
        if (!empty && (typeof body.text !== 'string' || !body.text.trim())) return send(400, 'text, please: what the new chat should do');
        if (!old && (typeof body.cwd !== 'string' || !body.cwd)) return send(400, 'cwd, please: the folder the chat works in');
        const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
        const r = await startSession({
          agent: str(body.agent) ?? 'claude', cwd: str(body.cwd) ?? config.cwd, text: empty ? '' : body.text, empty,
          name: str(body.name), model: str(body.model), permissionMode: str(body.permissionMode), trust: body.trust === true,
        });
        stale();
        log(`chats: started ${r.agent} ${r.id} in ${r.cwd} (${r.how})`);
        return send(200, r);
      }
      send(404, 'not found');
    } catch (e: any) {
      const m = String(e.message ?? e);
      if (e.status === 400 || e.status === 404) return send(e.status, m);
      if (e instanceof SyntaxError) return send(400, `the body is not JSON: ${m}`);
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
