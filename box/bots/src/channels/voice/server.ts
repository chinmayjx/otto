// The voice server: the phone's way to the assistant's voice channel, on 127.0.0.1 only. The phone reaches it through
// the relay's box API, which passes /voice/… on to here, so it's behind the tunnel's pairing like everything else
// the app sends to the box.
//
//   GET  /voice/assistant                      {bot, agent, provider, mode, bots, telegram}: the assistant (bot
//                                              null when none), every bot, for the app's picker, and the
//                                              assistant's Telegram username (no @; null when it has none)
//   POST /voice/assistant                      body {bot}: makes that bot the assistant (moves its voice channel)
//   POST /voice/sessions                       starts a call, ending the one before. webrtc: body {sdp}, the phone's
//                                              offer; replies {id, mode, sdp}. android: replies {id, mode}
//   GET  /voice/sessions/<id>/events?after=N   long poll (up to 25 s): {state, events: [{n, type, …}]} (call.ts)
//   POST /voice/sessions/<id>/heard            android: body {text}, a sentence the phone heard
//   POST /voice/sessions/<id>/report           android: body {speaking?, hearing?}
//   POST /voice/sessions/<id>/interrupt        the voice stops talking (a tap on the pill)
//   POST /voice/sessions/<id>/mute             body {on}: the phone muted or unmuted its microphone
//   POST /voice/sessions/<id>/stop             ends it
//   WS   /voice/transcribe                     live dictation (transcribe.ts), for the collector's mic: the phone
//                                              sends 16-bit mono PCM at 24 kHz as binary messages, then {"type":
//                                              "stop"}; the box sends {type: "ready", engine}, {type: "draft",
//                                              text} (the phrase so far), {type: "final", text}, {type: "error",
//                                              message}, and {type: "done"} once the last phrase is in, then closes
//
// A call whose phone stops asking for events (gone, or out of signal) for a while is ended, so a lost phone never
// leaves a call running; so is one left muted for 10 minutes (the next call picks up where it left off).
//
// The same server answers otto-bots' other local routes (local.ts: otto send, channel logs, schedules).
import http from 'node:http';
import { ownerOnly } from '@otto/cli/peer';
import { WebSocketServer, type WebSocket } from 'ws';
import { FileRefused, RATE, transcribeFile, transcriber, type TranscribeOptions, type Transcriber } from '../../transcribe.js';
import { dictation, type Mic } from './settings.js';
import { AndroidCall } from './android.js';
import type { Voice } from './index.js';
import { serveWatch } from './watch.js';

const POLL_MS = 25_000;
const UNWATCHED_MS = 45_000;
const MUTED_MS = 10 * 60_000;

/** The assistant bot, its agent, its voice, and its Telegram username (no @) when it's on Telegram. */
export interface Assistant { bot: string; agent: string; voice: Voice; telegram?: string | null }

export interface ServerDeps {
  /** The assistant now, if any bot is. */
  assistant(): Assistant | null;
  /** Every bot's name. */
  bots(): string[];
  /** Makes a bot the assistant; throws with a reason it can't. */
  assign(bot: string): Promise<void>;
  log(m: string): void;
  /** A Deepgram key's file, for dictation when OpenAI can't start. */
  deepgramKeyFile?: string;
  /** Dictation's language ([voice] dictation_language): "en" unless set, "auto" to let the engine guess. */
  dictationLanguage?: string;
  /** otto-bots' other routes (local.ts): true when it answered. */
  route?(req: http.IncomingMessage, res: http.ServerResponse, u: URL): Promise<boolean>;
}

function send(res: http.ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json', 'cache-control': 'no-store' });
  res.end(typeof body === 'string' ? body + '\n' : JSON.stringify(body) + '\n');
}

function body(req: http.IncomingMessage, max = 1 << 20): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > max) { reject(new Error('too big')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error('not JSON')); }
    });
    req.on('error', reject);
  });
}

export function serveVoice(port: number, d: ServerDeps): http.Server {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    if (serveWatch(req, res, u.pathname)) return;
    try {
      const a = d.assistant();
      if (u.pathname === '/voice/assistant') {
        if (req.method === 'POST') {
          const b = await body(req);
          await d.assign(String(b.bot ?? ''));
          return send(res, 200, 'ok');
        }
        return send(res, 200, {
          bot: a?.bot ?? null, agent: a?.agent ?? null, provider: a?.voice.provider ?? null,
          mode: a ? (a.voice.provider === 'android' ? 'android' : 'webrtc') : null, bots: d.bots(),
          telegram: a?.telegram ?? null,
        });
      }
      if (u.pathname === '/voice/settings') {
        if (!a) return send(res, 404, 'voice: no assistant yet: give a bot the otto_voice channel (otto bot voice <name>)');
        if (req.method === 'POST') return send(res, 200, { settings: a.voice.configure(await body(req)) });
        return send(res, 200, { settings: a.voice.settings() });
      }
      if (u.pathname === '/voice/sessions' && req.method === 'POST') {
        if (!a) return send(res, 404, 'voice: no assistant yet: give a bot the otto_voice channel (otto bot voice <name>)');
        const b = await body(req);
        try {
          return send(res, 200, await a.voice.open(b));
        } catch (e: any) {
          return send(res, 502, `voice: ${e.message}`);
        }
      }
      const m = u.pathname.match(/^\/voice\/sessions\/([\w-]+)\/(events|heard|report|interrupt|mute|stop)$/);
      if (m) {
        const call = a?.voice.call;
        if (!call || call.id !== m[1]) {
          // An ended call reads as ended, so the phone lets go of it.
          if (m[2] === 'events') return send(res, 200, { state: 'ended', events: [{ n: Number(u.searchParams.get('after') || 0) + 1, type: 'state', state: 'ended' }] });
          return send(res, m[2] === 'stop' ? 200 : 404, m[2] === 'stop' ? 'ok' : 'voice: no such call');
        }
        if (m[2] === 'events' && req.method === 'GET') return send(res, 200, await call.poll(Number(u.searchParams.get('after')) || 0, POLL_MS));
        if (m[2] === 'stop' && req.method === 'POST') {
          await a!.voice.hangUp('phone');
          return send(res, 200, 'ok');
        }
        if (m[2] === 'interrupt' && req.method === 'POST') {
          call.interrupt();
          return send(res, 200, 'ok');
        }
        if (m[2] === 'mute' && req.method === 'POST') {
          call.mute(!!(await body(req)).on);
          return send(res, 200, 'ok');
        }
        if (req.method === 'POST' && call instanceof AndroidCall) {
          const b = await body(req);
          if (m[2] === 'heard') call.heard(String(b.text ?? ''));
          else call.report(b);
          return send(res, 200, 'ok');
        }
      }
      if (d.route && await d.route(req, res, u)) return;
      send(res, 404, 'not found');
    } catch (e: any) {
      if (!res.headersSent) send(res, 400, `${u.pathname.startsWith('/voice/') ? 'voice: ' : ''}${e.message}`);
    }
  });

  // The watchdog: a call nobody has asked about for a while is ended.
  setInterval(() => {
    const a = d.assistant(), call = a?.voice.call;
    if (call && call.state !== 'ended' && Date.now() - call.seen > UNWATCHED_MS) {
      d.log(`voice [${call.id}] the phone stopped asking`);
      void a!.voice.hangUp('unwatched');
    } else if (call && call.state !== 'ended' && call.mutedSince && Date.now() - call.mutedSince > MUTED_MS) {
      void a!.voice.hangUp('muted', 'Hung up after 10 minutes on mute. Call again to carry on where you left off.');
    }
  }, 5000).unref();

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  server.on('upgrade', (req, sock, head) => {
    // /voice/transcribe: the collector's mic, through the bots pipe; /transcribe: the hub's dictation (the Kindle
    // pages), through the dictation pipe ([device.dictation] engine = "bots"). The same contract and engine.
    // ?mic=far: the phone is across the room (the Kindle's dictation); else it's in hand (settings.ts dictation()).
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname !== '/voice/transcribe' && u.pathname !== '/transcribe') return void sock.destroy();
    const mic: Mic = u.searchParams.get('mic') === 'far' ? 'far' : 'near';
    // ?whole=1: a finished recording, written down in one request once it's all in (Transcribe's apps)
    const whole = u.searchParams.get('whole') === '1';
    wss.handleUpgrade(req, sock, head, ws => whole ? dictateWhole(ws, d, mic) : dictate(ws, d, mic));
  });

  ownerOnly(server, 'voice server', d.log);
  server.on('error', e => d.log(`voice server: ${e.message}`));
  server.listen(port, '127.0.0.1', () => d.log(`voice on 127.0.0.1:${port}`));
  return server;
}

/** One dictation: the phone's audio to a transcriber (the assistant's OpenAI sign-in, or the Codex one when there's no
 * assistant), its text back as it comes. Audio that arrives while the transcriber starts waits for it. */
/** The transcriber's options for a dictation: the assistant's OpenAI sign-in, or the Codex one when there's none. */
function dictationOptions(d: ServerDeps, mic: Mic): TranscribeOptions {
  const voice = d.assistant()?.voice.config;
  return {
    auth: voice ? String(voice.auth ?? 'api-key') : 'codex',
    apiKey: typeof voice?.apiKey === 'string' ? voice.apiKey : undefined,
    transcription: voice?.transcription && typeof voice.transcription === 'object' ? voice.transcription as Record<string, unknown> : undefined,
    hearing: dictation(voice ?? {}, mic),
    deepgramKeyFile: d.deepgramKeyFile,
    language: d.dictationLanguage,
    log: d.log,
  };
}

/** The most audio a whole recording may be: 10 minutes, and a little over. */
const WHOLE_MAX_BYTES = 30 * 1024 * 1024;

/**
 * A finished recording: its audio is gathered, and on stop written down in one request (transcribeFile), then one
 * final and done. Same contract as dictate() for the app. If OpenAI won't take the sign-in for that request, the
 * same audio goes the realtime way instead.
 */
function dictateWhole(ws: WebSocket, d: ServerDeps, mic: Mic) {
  const o = dictationOptions(d, mic);
  const started = Date.now();
  const parts: Buffer[] = [];
  let bytes = 0, over = false;
  const out = (m: unknown) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); };
  const end = (how: string) => {
    if (over) return;
    over = true;
    out({ type: 'done' });
    ws.close();
    d.log(`transcribe whole (${mic} mic): ${Math.round(bytes / 2 / RATE)} s of audio, ${how}, ${Math.round((Date.now() - started) / 1000)} s`);
  };
  const writeDown = async () => {
    const pcm = Buffer.concat(parts);
    parts.length = 0;
    if (!pcm.length) return end('no audio');
    try {
      const text = await transcribeFile(o, pcm);
      if (text) out({ type: 'final', text });
      end(`one request, ${text.length} chars`);
    } catch (e: any) {
      if (!(e instanceof FileRefused)) {
        d.log(`transcribe whole: ${e.message}`);
        out({ type: 'error', message: e.message });
        return end('failed');
      }
      d.log(`transcribe whole: ${e.message}; the realtime way instead`);
      await realtime(pcm);
    }
  };
  // The fallback: the whole recording through the realtime transcriber, its finals passed on as they come.
  const realtime = async (pcm: Buffer) => {
    let n = 0;
    try {
      const t = await transcriber(o, {
        draft: () => {},
        final: text => { n++; out({ type: 'final', text }); },
        error: message => out({ type: 'error', message }),
      });
      const frame = RATE * 2 / 5;
      for (let i = 0; i < pcm.length; i += frame) t.append(pcm.subarray(i, i + frame));
      t.append(Buffer.alloc(RATE)); // half a second of silence, so the last phrase is closed
      await t.finish();
      t.close();
      end(`realtime, ${n} phrases`);
    } catch (e: any) {
      out({ type: 'error', message: e.message });
      end('failed');
    }
  };
  out({ type: 'ready', engine: 'openai-file' });
  ws.on('message', (data, binary) => {
    if (over) return;
    if (binary) {
      const b = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
      if (bytes + b.length > WHOLE_MAX_BYTES) { out({ type: 'error', message: 'The recording is longer than dictation takes (10 minutes)' }); return end('too long'); }
      bytes += b.length;
      parts.push(b);
      return;
    }
    let m: any;
    try { m = JSON.parse(String(data)); } catch { return; }
    if (m.type === 'stop') void writeDown();
  });
  ws.on('close', () => { if (!over) { over = true; d.log(`transcribe whole (${mic} mic): the app went away`); } });
}

function dictate(ws: WebSocket, d: ServerDeps, mic: Mic) {
  const voice = d.assistant()?.voice.config;
  const started = Date.now();
  let t: Transcriber | null = null;
  let waiting: Buffer[] = [];
  let bytes = 0, finals = 0, stopping = false;
  const out = (m: unknown) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); };
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    if (t) await t.finish();
    out({ type: 'done' });
    ws.close();
  };
  transcriber({
    auth: voice ? String(voice.auth ?? 'api-key') : 'codex',
    apiKey: typeof voice?.apiKey === 'string' ? voice.apiKey : undefined,
    transcription: voice?.transcription && typeof voice.transcription === 'object' ? voice.transcription as Record<string, unknown> : undefined,
    hearing: dictation(voice ?? {}, mic),
    deepgramKeyFile: d.deepgramKeyFile,
    language: d.dictationLanguage,
    log: d.log,
  }, {
    draft: text => out({ type: 'draft', text }),
    final: text => { finals++; out({ type: 'final', text }); },
    error: message => out({ type: 'error', message }),
  }).then(tr => {
    if (ws.readyState !== ws.OPEN) return tr.close();
    t = tr;
    for (const b of waiting) tr.append(b);
    waiting = [];
    out({ type: 'ready', engine: tr.engine });
    if (stopping) { stopping = false; void stop(); }
  }, e => {
    d.log(`transcribe: can't start: ${e.message}`);
    out({ type: 'error', message: e.message });
    out({ type: 'done' });
    ws.close();
  });
  ws.on('message', (data, binary) => {
    if (binary) {
      const b = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
      bytes += b.length;
      if (t) t.append(b); else waiting.push(b);
      return;
    }
    let m: any;
    try { m = JSON.parse(String(data)); } catch { return; }
    if (m.type === 'stop') {
      if (t) void stop(); else stopping = true; // stopped before it was up: finished once it is
    }
  });
  ws.on('close', () => {
    t?.close();
    d.log(`transcribe (${mic} mic): ${Math.round(bytes / 2 / 24_000)} s of audio, ${finals} phrases, ${Math.round((Date.now() - started) / 1000)} s`);
  });
}

/** What a notification may carry besides its text: a title (else "Otto"), a link a tap opens, a tag (a new one
 * replaces the last with that tag), and `telegram` (a bot's username: a tap opens that bot's chat in Telegram). */
export interface NotifyOptions { title?: string; link?: string; tag?: string; telegram?: string }

/** A phone notification, through the relay's local API (the app's device command "notify"). */
export async function notify(relayPort: number, text: string, o: NotifyOptions = {}): Promise<void> {
  const r = await fetch(`http://127.0.0.1:${relayPort}/phone/notify`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: o.title || 'Otto', text, link: o.link || undefined, tag: o.tag || undefined, telegram: o.telegram || undefined }),
    signal: AbortSignal.timeout(15_000),
  }).catch(e => { throw new Error(`the relay isn't running (${e.cause?.code ?? e.message})`); });
  if (!r.ok) throw new Error((await r.text()).trim() || `relay: HTTP ${r.status}`);
}
