// Apps on the hub (docs/hub-apps.md): a way in for apps that aren't the Otto app, the first being dictation for
// Transcribe. An app reaches a hub service by the hub's name and proves it's the user by what already gates the hub:
//
//   on the tailnet   wss://<hub>.<tailnet>.ts.net:8447/dictation/transcribe: `tailscale serve` on the hub's host
//                    sends it to this listener ([apps] port) with the caller's Tailscale-User-Login, which must be
//                    [apps] tailnet_owner; and only from [apps] from (the host's address), so nothing else that can
//                    reach the port can claim a login
//   off the tailnet  wss://dictation.<domain>/transcribe: a hub site (expose.ts), behind the edge's Access login
//
// Dictation's contract is the engine's (otto-bots' WebSocket /transcribe, box/bots transcribe.ts), passed through:
// binary 16-bit mono PCM at 24 kHz and a {"type":"stop"} in; ready, draft, final, error, then done (always last) out.
// Streams run side by side, each its own engine session, a few at most (one more is refused with an error, never
// ended silently); ten minutes each at most; the app holds no engine key.
import http from 'node:http';
import type net from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';

/** The most audio held for an engine that isn't up yet: 10 minutes of 24 kHz 16-bit mono, and a little over. */
const EARLY_MAX_BYTES = 30 * 1024 * 1024;

export interface AppsConfig {
  /** The tailnet listener's port (`tailscale serve` sends here); null: none. */
  port: number | null;
  host: string;
  /** The Tailscale login that may use the apps; none: nobody can. */
  tailnetOwner: string | null;
  /** Peer addresses the tailnet listener takes requests from (the hub's host, where `tailscale serve` runs); empty: any. */
  from: string[];
  /** The dictation site's name among the exposed names (off the tailnet); null: none. */
  dictationSite: string | null;
}

export interface AppsDeps {
  /** A pipe to the machine that does the hub's dictation, or a rejection saying why there's none. */
  enginePipe(): Promise<net.Socket>;
  log?(m: string): void;
  /** For tests: how long one stream may run, and how long the engine has to answer. */
  maxMs?: number; openMs?: number;
  /** How many streams may run at once (default 3). */
  maxStreams?: number;
}

const PLAIN = (code: number, text: string) =>
  `HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`;

/** The peer's address without the IPv4-mapped prefix. */
const peer = (sock: net.Socket) => String(sock.remoteAddress ?? '').replace(/^::ffff:/, '');

export class Apps {
  private wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  private open = 0; // streams under way
  private log: (m: string) => void;

  constructor(private config: AppsConfig, private deps: AppsDeps) {
    this.log = deps.log ?? console.log;
  }

  /** The tailnet listener: only WebSockets to the apps' paths, from the host, for the owner. */
  listen(): http.Server | null {
    const { port, host } = this.config;
    if (port === null) return null;
    const server = http.createServer((req, res) => {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Apps on the hub take WebSockets: /dictation/transcribe\n');
    });
    server.on('upgrade', (req, sock: net.Socket, head) => this.tailnet(req, sock, head));
    server.listen(port, host, () => this.log(`apps: on ${host}:${port}${this.config.tailnetOwner ? ` for ${this.config.tailnetOwner}` : ' (nobody: no [apps] tailnet_owner)'}`));
    return server;
  }

  private tailnet(req: http.IncomingMessage, sock: net.Socket, head: Buffer) {
    sock.on('error', () => {});
    const from = peer(sock);
    if (this.config.from.length && !this.config.from.includes(from)) return void sock.end(PLAIN(403, 'not from the hub\'s host\n'));
    const login = String(req.headers['tailscale-user-login'] ?? '');
    if (!this.config.tailnetOwner || login !== this.config.tailnetOwner) {
      this.log(`apps: refused ${login || 'a caller with no Tailscale login'} from ${from}`);
      return void sock.end(PLAIN(403, 'not the hub\'s owner on the tailnet\n'));
    }
    const path = (req.url ?? '').split('?')[0];
    if (path === '/dictation/transcribe') return this.dictation(req, sock, head);
    sock.end(PLAIN(404, 'no such app path\n'));
  }

  /** The dictation site's WebSockets (off the tailnet, the edge's login already checked by expose.ts). */
  site = (req: http.IncomingMessage, sock: net.Socket, head: Buffer) => {
    sock.on('error', () => {});
    if ((req.url ?? '').split('?')[0] !== '/transcribe') return void sock.end(PLAIN(404, 'dictation is WebSocket /transcribe\n'));
    this.dictation(req, sock, head);
  };

  /** A dictation stream: the app's socket joined to the engine's, messages passed both ways. */
  dictation(req: http.IncomingMessage, sock: net.Socket, head: Buffer) {
    // ?mic=near|far says where the mic is (the engine's hearing for it); near by default, the phone in hand.
    // ?whole=1: the app sends a finished recording, written down in one go rather than as it's spoken.
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    const mic = q.get('mic') === 'far' ? 'far' : 'near';
    this.wss.handleUpgrade(req, sock, head, app => this.join(app, mic, q.get('whole') === '1'));
  }

  private join(app: WebSocket, mic: 'near' | 'far', whole = false) {
    const most = this.deps.maxStreams ?? 3;
    if (this.open >= most) {
      app.send(JSON.stringify({ type: 'error', message: `Dictation is busy: ${most} dictations are already going on the hub. Stop one and try again.` }));
      app.send(JSON.stringify({ type: 'done' }));
      app.close();
      this.log(`apps: dictation refused (${this.open} going)`);
      return;
    }
    this.open++;
    const started = Date.now();
    let engine: WebSocket | null = null;
    let over = false, said = false, bytes = 0;
    // What came before the engine was up. Capped by size, not count: an app sending a finished recording sends it
    // all at once, and a cap of 600 frames dropped everything after its first 2 minutes.
    const early: [WebSocket.RawData, boolean][] = [];
    let earlyBytes = 0;
    const timers: NodeJS.Timeout[] = [];
    const out = (m: unknown) => { if (app.readyState === WebSocket.OPEN) app.send(JSON.stringify(m)); };
    // The end, once: a reason if it failed, then done (unless the engine already said it), and both closed
    const end = (why?: string) => {
      if (over) return;
      over = true;
      for (const t of timers) clearTimeout(t);
      this.open--;
      if (why) out({ type: 'error', message: why });
      if (!said) out({ type: 'done' });
      app.close();
      engine?.close();
      this.log(`apps: dictation over after ${Math.round((Date.now() - started) / 1000)} s, ${Math.round(bytes / 48_000)} s of audio${why ? ` (${why})` : ''}`);
    };
    // Ended from here (the time limit): what's being written down still comes in, then done
    const stop = () => {
      if (engine?.readyState === WebSocket.OPEN) {
        engine.send(JSON.stringify({ type: 'stop' }));
        timers.push(setTimeout(() => end(), 8000));
      } else end();
    };
    timers.push(setTimeout(stop, this.deps.maxMs ?? 10 * 60_000));
    app.on('message', (d, binary) => {
      if (binary) bytes += (d as Buffer).length;
      if (engine?.readyState === WebSocket.OPEN) engine.send(d, { binary });
      else if (earlyBytes + (d as Buffer).length <= EARLY_MAX_BYTES) { early.push([d, binary]); earlyBytes += (d as Buffer).length; }
      else end('The recording is longer than dictation takes (10 minutes)');
    });
    // The app went away: nobody reads what's heard
    app.on('close', () => { if (!over) { said = true; end(); } });
    app.on('error', () => {});
    this.log('apps: dictation started');
    this.deps.enginePipe().then(pipe => {
      if (over) return void pipe.destroy();
      // The tunnel hands a pipe over paused (tunnel.ts): resumed, or nothing the engine says is read
      const e = engine = new WebSocket(`ws://dictation/transcribe?mic=${mic}${whole ? '&whole=1' : ''}`, { createConnection: () => pipe.resume() });
      timers.push(setTimeout(() => { if (e.readyState !== WebSocket.OPEN) end("The hub's dictation didn't answer"); }, this.deps.openMs ?? 15_000));
      e.on('open', () => { for (const [d, binary] of early.splice(0)) e.send(d, { binary }); });
      e.on('message', (d, binary) => {
        if (binary || app.readyState !== WebSocket.OPEN) return;
        const text = String(d);
        app.send(text);
        try { if (JSON.parse(text).type === 'done') { said = true; end(); } } catch { /* not JSON: passed on as it is */ }
      });
      e.on('close', () => end());
      e.on('error', err => end(`The hub's dictation failed: ${err.message.slice(0, 200)}`));
    }, (err: Error) => end(err.message));
  }
}
