// Live speech to text on the box: audio streams in as it's recorded, and the words come back a phrase at a time, a
// draft while a phrase is being written down, then its final text. For the collector's mic in the Otto app (the voice
// server's /voice/transcribe), and anything else on the box that dictates.
//
// The engine is an OpenAI realtime transcription session (gpt-4o-transcribe): its key is minted per session, from
// the Codex ChatGPT sign-in or an API key, as the assistant's voice is set up (OpenAI's plain transcription endpoint
// doesn't take the Codex sign-in; a realtime session does). When that can't start (the sign-in has expired, OpenAI
// is down) and there's a Deepgram key, Deepgram's live Nova-3 does it instead.
//
// Audio in is 16-bit mono PCM at 24 kHz. Transcripts never go to the log: sizes and timings only.
import fs from 'node:fs';
import WebSocket from 'ws';
import { codexAccessToken, mintRealtimeKey } from './channels/voice/codex-auth.js';

export const RATE = 24_000;
const OPENAI = 'wss://api.openai.com/v1/realtime?intent=transcription';
const DEEPGRAM = `wss://api.deepgram.com/v1/listen?model=nova-3&encoding=linear16&sample_rate=${RATE}&channels=1`
  + '&interim_results=true&smart_format=true&endpointing=400';
/** How long finishing waits for the last phrase's text with nothing coming: each word that arrives starts it again. */
const FLUSH_MS = 6000;
/** The longest finishing waits in all, however the text keeps coming (a long recording sent whole takes a while). */
const FLUSH_MAX_MS = 90_000;

/**
 * A wait that ends after `quiet` ms with no touch(), and after `max` ms whatever happens. For finishing a dictation:
 * a recording sent whole and then stopped is committed at once, and its text takes longer to come than a flat wait
 * (84 s of audio: 6 to 8 s), so the wait goes on while words are still arriving.
 */
export function quietWait(quiet: number, max: number, over: () => void): { touch(): void; stop(): void } {
  const until = Date.now() + max;
  let t: NodeJS.Timeout | null = null, ended = false;
  const end = () => { if (ended) return; ended = true; if (t) clearTimeout(t); over(); };
  const touch = () => {
    if (ended) return;
    if (t) clearTimeout(t);
    t = setTimeout(end, Math.max(0, Math.min(quiet, until - Date.now())));
  };
  touch();
  return { touch, stop: () => { ended = true; if (t) clearTimeout(t); } };
}
/** How long finishing waits for OpenAI's speech detection to end a phrase it's in (on the silence added at the end)
 * before committing the buffer itself. */
const END_PHRASE_MS = 2500;

export interface TranscribeOptions {
  /** "codex" mints the session's key from the Codex sign-in; anything else uses apiKey. */
  auth?: string;
  apiKey?: string;
  model?: string;
  /** The language spoken, as an ISO 639-1 code ("en": English, any Hindi in it written in Latin letters); "auto" lets
   * the engine guess, which can write English in Devanagari. */
  language?: string;
  /** The assistant's transcription settings, as its voice sends them to OpenAI (model, language or languages,
   * keywords, prompt): dictation hears the user as the calls do. They win over model and language. */
  transcription?: Record<string, unknown>;
  /** How OpenAI hears it (Settings › Voice, settings.ts dictation()): the speech bar (server VAD threshold, 0 to 1),
   *  the pause that ends a phrase, and noise reduction ('off', 'near_field', 'far_field'). */
  hearing?: { threshold: number; silenceMs: number; noise: string };
  /** A file holding a Deepgram key (DEEPGRAM_API_KEY=…, or the key alone), for when OpenAI can't start. */
  deepgramKeyFile?: string;
  log(m: string): void;
}

export interface Heard {
  /** The phrase being written down, as far as it goes (replaces the draft before it). */
  draft(text: string): void;
  /** A phrase's final text. */
  final(text: string): void;
  /** The engine failed mid-way. */
  error(message: string): void;
}

export interface Transcriber {
  readonly engine: string;
  append(pcm: Buffer): void;
  /** The audio is over: resolves once the last phrase's text is in (or after a while). */
  finish(): Promise<void>;
  close(): void;
}

/** A live transcriber, started: OpenAI, else Deepgram. When neither can, the error says why in plain words. */
export async function transcriber(o: TranscribeOptions, on: Heard): Promise<Transcriber> {
  try {
    return await openai(o, on);
  } catch (e: any) {
    const why = plain(e.message);
    const key = deepgramKey(o.deepgramKeyFile);
    if (!key) {
      throw new Error(`${why}, and there's no Deepgram key to fall back on${o.deepgramKeyFile ? ` (${o.deepgramKeyFile} is missing or empty)` : ''}`);
    }
    o.log(`transcribe: OpenAI didn't start (${why}); using Deepgram`);
    try {
      return await deepgram(key, on, o.log);
    } catch (d: any) {
      throw new Error(`${why}, and Deepgram didn't start either (${/401|403/.test(d.message) ? 'it refused the key' : redact(d.message).slice(0, 100)})`);
    }
  }
}

/** Why OpenAI didn't start, for the person dictating: what's wrong and what fixes it, with no keys in it. */
export function plain(m: string): string {
  m = redact(m).replace(/\s+/g, ' ');
  if (/not signed in|no auth file|not a ChatGPT sign-in|no access token|no account id/i.test(m)) return `Codex isn't signed in on the assistant's machine (run codex login there)`;
  if (/expired/i.test(m)) return `The Codex sign-in on the assistant's machine has expired (run codex login there)`;
  if (/no OpenAI API key/i.test(m)) return 'The assistant has no OpenAI key or Codex sign-in for dictation';
  if (/refused a realtime key \((401|403)\)/.test(m)) return 'OpenAI refused the sign-in (run codex login on the assistant\'s machine)';
  if (/refused a realtime key/.test(m)) return `OpenAI wouldn't start dictation (${m.replace(/^.*refused a realtime key /, '').slice(0, 120)})`;
  if (/timed out|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|fetch failed/i.test(m)) return `OpenAI can't be reached from the assistant's machine (${m.slice(0, 80)})`;
  return `OpenAI didn't start dictation (${m.slice(0, 160)})`;
}

function deepgramKey(file?: string): string | null {
  if (!file) return null;
  try {
    const text = fs.readFileSync(file, 'utf8');
    const m = text.match(/^\s*DEEPGRAM_API_KEY\s*=\s*(\S+)/m);
    return m ? m[1].replace(/^["']|["']$/g, '') : text.trim() || null;
  } catch {
    return null;
  }
}

function connect(url: string, headers: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const t = setTimeout(() => { ws.terminate(); reject(new Error('timed out connecting')); }, 10_000);
    ws.once('open', () => { clearTimeout(t); resolve(ws); });
    ws.once('error', e => { clearTimeout(t); reject(e); });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(t);
      reject(new Error(`HTTP ${res.statusCode}`));
      ws.terminate();
    });
  });
}

/** The language part of the transcription settings: English by default, with Hindi words kept in Latin letters. */
function language(o: TranscribeOptions): Record<string, string> {
  const l = o.language ?? 'en';
  if (l === 'auto') return {};
  return l === 'en' ? { language: 'en', prompt: 'English, sometimes with Hindi words; write everything in Latin letters.' } : { language: l };
}

/** The session's transcription settings: the assistant's when it has them, else the model and language given. */
export function settings(o: TranscribeOptions): Record<string, unknown> {
  const t = o.transcription ?? {};
  const lang = t.language !== undefined || t.languages !== undefined ? {} : language(o);
  return { ...lang, ...t, model: (t.model as string) || o.model || 'gpt-4o-transcribe' };
}

async function openai(o: TranscribeOptions, on: Heard): Promise<Transcriber> {
  const h = o.hearing ?? { threshold: 0.3, silenceMs: 800, noise: 'off' };
  const session = {
    type: 'transcription',
    audio: {
      input: {
        format: { type: 'audio/pcm', rate: RATE },
        transcription: settings(o),
        // Unlike a call (where a high bar keeps noise from interrupting the agent), dictation has nothing to
        // interrupt, and the mic may be a phone lying across the room (the Kindle's): by default a low bar, and no
        // noise reduction, which took a distant voice for noise and dropped whole phrases.
        turn_detection: { type: 'server_vad', threshold: h.threshold, silence_duration_ms: h.silenceMs },
        noise_reduction: h.noise === 'off' ? null : { type: h.noise },
      },
    },
  };
  const bearer = o.auth === 'codex' ? await codexAccessToken() : o.apiKey;
  if (!bearer) throw new Error('no OpenAI API key');
  const key = await mintRealtimeKey(bearer, session);
  const ws = await connect(OPENAI, { authorization: `Bearer ${key}` });
  o.log('transcribe: OpenAI session up');

  // Phrases in the order they were committed; each one's text so far, and whether it's final.
  const order: string[] = [];
  const text = new Map<string, string>();
  const done = new Set<string>();
  let settle: (() => void) | null = null;
  // While finishing: told of each sign that text is still coming, so the wait for it goes on (quietWait)
  let coming: (() => void) | null = null;
  // OpenAI's speech detection: in a phrase (speech started, not yet stopped), and a phrase it has stopped but not yet
  // committed. Committing the buffer by hand in the middle of a phrase transcribes only part of it, often wrongly: the
  // end goes on the silence added at the end instead (finish()).
  let speaking = false;
  let stopping = false;
  const idle = () => !order.length && !speaking && !stopping;
  const draft = () => on.draft(order.filter(id => !done.has(id)).map(id => text.get(id) ?? '').join(' ').trim());
  const flush = () => {
    while (order.length && done.has(order[0])) {
      const id = order.shift()!;
      const t = (text.get(id) ?? '').trim();
      text.delete(id);
      done.delete(id);
      if (t) on.final(t);
    }
    draft();
    if (idle()) settle?.();
  };
  const track = (id: string) => { if (id && !text.has(id)) { order.push(id); text.set(id, ''); } };

  ws.on('message', d => {
    let e: any;
    try { e = JSON.parse(String(d)); } catch { return; }
    switch (e.type) {
      case 'input_audio_buffer.speech_started':
        speaking = true;
        break;
      case 'input_audio_buffer.speech_stopped':
        speaking = false;
        stopping = true;
        break;
      case 'input_audio_buffer.committed':
        stopping = false;
        track(e.item_id);
        coming?.();
        break;
      case 'conversation.item.input_audio_transcription.delta':
        track(e.item_id);
        text.set(e.item_id, (text.get(e.item_id) ?? '') + (e.delta ?? ''));
        draft();
        coming?.();
        break;
      case 'conversation.item.input_audio_transcription.completed':
        track(e.item_id);
        text.set(e.item_id, String(e.transcript ?? ''));
        done.add(e.item_id);
        coming?.();
        flush();
        break;
      case 'conversation.item.input_audio_transcription.failed':
        track(e.item_id);
        text.set(e.item_id, '');
        done.add(e.item_id);
        flush();
        break;
      case 'error':
        // Committing an empty buffer (the user stopped in a silence) is no error of theirs.
        if (/empty|too small/i.test(String(e.error?.message ?? '')) || e.error?.code === 'input_audio_buffer_commit_empty') {
          stopping = false;
          if (idle()) settle?.();
          break;
        }
        o.log(`transcribe: OpenAI: ${e.error?.code ?? ''} ${redact(String(e.error?.message ?? '')).slice(0, 200)}`);
        on.error(String(e.error?.message ?? 'OpenAI failed'));
        break;
    }
  });
  ws.on('close', () => settle?.());
  ws.on('error', e => o.log(`transcribe: ${redact(e.message)}`));

  return {
    engine: 'openai',
    append(pcm) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: pcm.toString('base64') }));
    },
    // The audio may end mid-phrase (stop the moment the last word is said). Then silence is added, as long as the
    // pause that ends a phrase and a little more, so the speech detection ends the phrase itself and it's
    // transcribed whole; the buffer is committed by hand only if that hasn't happened in a while, or when no phrase
    // is under way (whatever the detection didn't take as speech).
    finish() {
      return new Promise<void>(resolve => {
        const wait = quietWait(FLUSH_MS, FLUSH_MAX_MS, () => { coming = null; resolve(); });
        coming = wait.touch;
        let ended: NodeJS.Timeout | null = null;
        settle = () => { wait.stop(); coming = null; if (ended) clearTimeout(ended); resolve(); };
        if (ws.readyState !== WebSocket.OPEN) return settle();
        const commit = () => ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
        if (!speaking && !stopping) return commit();
        if (speaking) {
          const pad = Buffer.alloc(Math.round((h.silenceMs + 400) * RATE / 1000) * 2);
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: pad.toString('base64') }));
        }
        ended = setTimeout(() => { if (speaking) commit(); }, END_PHRASE_MS);
      });
    },
    close() { ws.close(); },
  };
}

async function deepgram(key: string, on: Heard, log: (m: string) => void): Promise<Transcriber> {
  const ws = await connect(DEEPGRAM, { authorization: `Token ${key}` });
  log('transcribe: Deepgram session up');
  let closed: (() => void) | null = null;
  ws.on('message', d => {
    let e: any;
    try { e = JSON.parse(String(d)); } catch { return; }
    if (e.type !== 'Results') return;
    const t = String(e.channel?.alternatives?.[0]?.transcript ?? '').trim();
    if (e.is_final) {
      if (t) on.final(t);
      on.draft('');
    } else on.draft(t);
  });
  ws.on('close', () => closed?.());
  ws.on('error', e => log(`transcribe: Deepgram: ${redact(e.message)}`));
  // Deepgram closes a stream that's quiet for ten seconds: keep it open between phrases.
  const alive = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' })); }, 5000);
  ws.on('close', () => clearInterval(alive));
  return {
    engine: 'deepgram',
    append(pcm) { if (ws.readyState === WebSocket.OPEN) ws.send(pcm); },
    finish() {
      return new Promise<void>(resolve => {
        const t = setTimeout(() => resolve(), FLUSH_MS);
        closed = () => { clearTimeout(t); resolve(); };
        if (ws.readyState !== WebSocket.OPEN) return closed();
        ws.send(JSON.stringify({ type: 'CloseStream' })); // Deepgram sends the last results, then closes
      });
    },
    close() { clearInterval(alive); ws.close(); },
  };
}

function redact(s: string): string {
  return s.replace(/(sk-[\w-]{6,}|ek_[\w-]{6,}|eyJ[\w-]{20,})/g, '[key]');
}

const FILE_URL = 'https://api.openai.com/v1/audio/transcriptions';
/** How long one file transcription may take: 10 minutes of audio is written down in well under this. */
const FILE_TIMEOUT_MS = 180_000;

/** 16-bit mono PCM at RATE as a WAV file. */
export function wav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** OpenAI said no to the sign-in for this call (not to the audio): worth trying the realtime way instead. */
export class FileRefused extends Error {}

/**
 * A finished recording written down in one request (OpenAI's file transcription), with the whole of it in view: no
 * speech detection cutting it into phrases at each pause, each written down without the rest. Same model and
 * language as the realtime way.
 */
export async function transcribeFile(o: TranscribeOptions, pcm: Buffer, post: typeof fetch = fetch): Promise<string> {
  const bearer = o.auth === 'codex' ? await codexAccessToken() : o.apiKey;
  if (!bearer) throw new Error('no OpenAI API key');
  const s = settings(o);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(wav(pcm))], { type: 'audio/wav' }), 'dictation.wav');
  form.append('model', String(s.model));
  if (typeof s.language === 'string' && s.language) form.append('language', s.language);
  if (typeof s.prompt === 'string' && s.prompt) form.append('prompt', s.prompt);
  form.append('response_format', 'json');
  const r = await post(FILE_URL, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}` }, body: form, signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
  });
  const text = await r.text();
  if (r.status === 401 || r.status === 403) throw new FileRefused(`OpenAI refused the transcription (${r.status}): ${redact(text).slice(0, 200)}`);
  if (!r.ok) throw new Error(`OpenAI couldn't write it down (${r.status}): ${redact(text).slice(0, 200)}`);
  try { return String(JSON.parse(text).text ?? '').trim(); } catch { throw new Error('OpenAI answered with something other than text'); }
}
