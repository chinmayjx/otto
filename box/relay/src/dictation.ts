// Dictation: speaking into the phone to write somewhere with no microphone of its own (the Kindle pages, ink.ts).
//
// A dictation is a request kept here: the page creates one, the hub asks the phone to listen, the phone streams its
// microphone to the hub against the request's id, the hub has it written down and keeps the text on the request,
// and the page polls it. The phone doesn't transcribe and holds no key; nor does the page, nor this relay: the
// audio goes on to the machine that does the hub's dictation (a device that serves "dictation": the assistant's
// otto-bots, box/bots/src/transcribe.ts, [device.dictation] engine = "bots"), over its link, and the words come back.
// The pipe's contract: WebSocket GET /transcribe, binary PCM in and a {type:'stop'} frame; out draft, final, error,
// then done (always last); anything else (ready) is ignored.
//
//   page:   create() -> { id }; get(id) to poll (version: nothing new is said in a few bytes); stop(id)
//   phone:  told `dictate { id }` (the device API); it dials WebSocket /dictate/<id> on its box API (attach()),
//           sends 16-bit mono PCM at 24 kHz in binary frames, and hears { type: 'stop' } when the page stops it
//
// A request's states: waiting (for the phone), listening, done (text is final), failed (why says it). The phone not
// dialling in within a few seconds fails it ("the phone didn't pick up"); a page that stops asking for a minute, or a
// dictation that runs for ten, is closed, so a forgotten one never leaves the microphone on.
import crypto from 'node:crypto';
import type http from 'node:http';
import type net from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';

export type DictationState = 'waiting' | 'listening' | 'done' | 'failed';
export interface DictationView { id: string; state: DictationState; text: string; draft: string; why?: string; version: number }

interface Request extends DictationView {
  seen: number; // when the page last asked
  timers: NodeJS.Timeout[];
  phone?: WebSocket;
  engine?: WebSocket;
}

export interface DictationDeps {
  /** Asks the phone to listen for request `id` (rejects when no phone is there or it says no). */
  askPhone(id: string): Promise<unknown>;
  /** A pipe to the machine that does the dictation, or a rejection saying why there's none. */
  enginePipe(): Promise<net.Socket>;
  log?(m: string): void;
  /** Times, for tests: how long the phone has to dial in, a page may stay silent, a dictation may run, a finished one is kept. */
  pickupMs?: number; idleMs?: number; maxMs?: number; keepMs?: number;
}

export class Dictations {
  private requests = new Map<string, Request>();
  private wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  private pickupMs: number; private idleMs: number; private maxMs: number; private keepMs: number;
  private log: (m: string) => void;

  constructor(private deps: DictationDeps) {
    this.pickupMs = deps.pickupMs ?? 6000;
    this.idleMs = deps.idleMs ?? 60_000;
    this.maxMs = deps.maxMs ?? 10 * 60_000;
    this.keepMs = deps.keepMs ?? 5 * 60_000;
    this.log = deps.log ?? console.log;
  }

  private view = (r: Request): DictationView => ({ id: r.id, state: r.state, text: r.text, draft: r.draft, ...(r.why ? { why: r.why } : {}), version: r.version });

  /** A new request: the phone is asked to listen. One at a time: a new one closes any still open. */
  create(): DictationView {
    for (const o of this.requests.values()) if (o.state === 'waiting' || o.state === 'listening') this.end(o, 'done');
    const r: Request = { id: crypto.randomBytes(9).toString('base64url'), state: 'waiting', text: '', draft: '', version: 1, seen: Date.now(), timers: [] };
    this.requests.set(r.id, r);
    r.timers.push(setTimeout(() => { if (r.state === 'waiting') this.end(r, 'failed', "The phone didn't pick up: open Otto on it and try again"); }, this.pickupMs));
    r.timers.push(setTimeout(() => this.end(r, 'done'), this.maxMs));
    // The page stopped asking (closed, asleep, out of battery): nobody is reading what's heard
    const idle = setInterval(() => { if (Date.now() - r.seen > this.idleMs) this.end(r, 'done'); }, Math.max(250, Math.min(5000, this.idleMs / 4)));
    r.timers.push(idle);
    this.deps.askPhone(r.id).catch((e: Error) => this.end(r, 'failed', phoneSaid(e.message)));
    this.log(`dictation ${r.id}: asked the phone`);
    return this.view(r);
  }

  /** A request as the page sees it; null when there's none (never was, or long over). */
  get(id: string): DictationView | null {
    const r = this.requests.get(id);
    if (!r) return null;
    r.seen = Date.now();
    return this.view(r);
  }

  /** The page's stop: the phone is told, and what was being written down comes in before it's done. */
  stop(id: string): DictationView | null {
    const r = this.requests.get(id);
    if (!r) return null;
    r.seen = Date.now();
    if (r.state === 'waiting') this.end(r, 'done');
    else if (r.state === 'listening') this.finish(r);
    return this.view(r);
  }

  /** The phone's WebSocket for a request (GET /dictate/<id> on its box API); false when the path isn't one. */
  attach(req: http.IncomingMessage, sock: net.Socket, head: Buffer): boolean {
    const id = /^\/dictate\/([\w-]{6,40})$/.exec((req.url ?? '').split('?')[0])?.[1];
    if (!id) return false;
    const r = this.requests.get(id);
    if (!r || r.state !== 'waiting') {
      const text = 'no dictation is waiting under that id\n';
      sock.end(`HTTP/1.1 404 Not Found\r\ncontent-type: text/plain\r\ncontent-length: ${text.length}\r\n\r\n${text}`);
      return true;
    }
    this.wss.handleUpgrade(req, sock, head, ws => this.listen(r, ws));
    return true;
  }

  private listen(r: Request, phone: WebSocket) {
    if (r.state !== 'waiting') return void phone.close();
    r.phone = phone;
    this.set(r, { state: 'listening' });
    this.log(`dictation ${r.id}: the phone is listening`);
    const early: Buffer[] = []; // audio that came before the engine's pipe was up
    phone.on('message', (d, binary) => {
      if (binary) {
        if (r.engine?.readyState === WebSocket.OPEN) r.engine.send(d as Buffer); else if (early.length < 200) early.push(d as Buffer);
        return;
      }
      let e: any;
      try { e = JSON.parse(String(d)); } catch { return; }
      // The phone gave up (no microphone for it) or was stopped there
      if (e.type === 'error') this.end(r, 'failed', String(e.message ?? 'The phone could not listen').slice(0, 300));
      else if (e.type === 'stop') this.finish(r);
    });
    phone.on('close', () => { if (r.state === 'listening') this.finish(r); });
    phone.on('error', () => {});
    this.deps.enginePipe().then(pipe => {
      if (r.state !== 'listening') return void pipe.destroy();
      // The tunnel hands a pipe over paused (tunnel.ts): it must be resumed, or nothing the engine says is read
      // The phone listening for the Kindle is usually across the room: the engine's far-mic hearing
      const engine = new WebSocket('ws://dictation/transcribe?mic=far', { createConnection: () => pipe.resume() });
      r.engine = engine;
      const opening = setTimeout(() => this.end(r, 'failed', "The hub's dictation didn't answer"), 15_000);
      r.timers.push(opening);
      engine.on('open', () => { clearTimeout(opening); for (const b of early.splice(0)) engine.send(b); });
      engine.on('message', d => {
        let e: any;
        try { e = JSON.parse(String(d)); } catch { return; }
        if (e.type === 'draft') { if (e.text !== r.draft) this.set(r, { draft: String(e.text ?? '') }); }
        else if (e.type === 'final') this.set(r, { text: [r.text, String(e.text ?? '').trim()].filter(Boolean).join(' '), draft: '' });
        else if (e.type === 'error') this.end(r, 'failed', String(e.message ?? 'Dictation failed').slice(0, 300));
        else if (e.type === 'done') this.end(r, 'done');
      });
      engine.on('close', () => this.end(r, 'done'));
      engine.on('error', e => this.end(r, 'failed', `The hub's dictation failed: ${e.message.slice(0, 200)}`));
    }, (e: Error) => this.end(r, 'failed', e.message));
  }

  /** No more audio: the phone is told to stop, the engine to write down what it has; then it's done. */
  private finish(r: Request) {
    if (r.state !== 'listening') return;
    if (r.phone?.readyState === WebSocket.OPEN) r.phone.send(JSON.stringify({ type: 'stop' }));
    if (r.engine?.readyState === WebSocket.OPEN) {
      r.engine.send(JSON.stringify({ type: 'stop' }));
      r.timers.push(setTimeout(() => this.end(r, 'done'), 8000));
    } else this.end(r, 'done');
  }

  private set(r: Request, change: Partial<DictationView>) {
    Object.assign(r, change);
    r.version++;
  }

  private end(r: Request, state: 'done' | 'failed', why?: string) {
    if (r.state === 'done' || r.state === 'failed') return;
    for (const t of r.timers.splice(0)) { clearTimeout(t); clearInterval(t); }
    // A phrase still being written down when it ended is what was heard of it
    this.set(r, { state, text: [r.text, r.draft.trim()].filter(Boolean).join(' '), draft: '', ...(why ? { why } : {}) });
    this.log(`dictation ${r.id}: ${state}${why ? ` (${why})` : ''}, ${r.text.length} characters`);
    if (r.phone?.readyState === WebSocket.OPEN) { r.phone.send(JSON.stringify({ type: 'stop' })); r.phone.close(); }
    r.engine?.close();
    setTimeout(() => this.requests.delete(r.id), this.keepMs).unref();
  }
}

/** What the phone answered when it wouldn't listen, as the page says it. */
function phoneSaid(m: string): string {
  if (/no phone|not connected|isn't connected|no device/i.test(m)) return "The phone isn't connected to Otto: turn its handle on";
  if (/404|unknown command|not found/i.test(m)) return "The Otto app on the phone is too old to dictate: update it";
  return m.replace(/^dictate: /, '').slice(0, 300) || "The phone couldn't listen";
}
