// A voice call on OpenAI's full-duplex voice model (gpt-live, "frameless bidi"), the way Codex's own realtime voice
// makes one with the ChatGPT sign-in (openai/codex: codex-api realtime_call.rs, realtime_websocket
// methods_frameless_bidi.rs and protocol_frameless_bidi.rs; tui realtime_call.rs).
//
// Unlike gpt-realtime there is no turn detection to tune: the model listens and talks at once and decides turns
// itself. Nor are there tools: handing work off is part of the protocol. When the model decides the user wants
// something done it creates a delegation (delegation.created, with the request as text) and goes on talking; the box
// hands it to Otto like ask_otto would, and Otto's messages go back into that delegation (delegation.context.append),
// on the speakable channel, for the model to tell the user. Messages with no delegation open (Otto's own, or after
// the call moved on) go into the session (session.context.append).
//
// The box makes the call with the phone's WebRTC offer (POST chatgpt.com/backend-api/codex/realtime/calls, with the
// Codex access token), then joins it on a side connection (wss://api.openai.com/v1/live/<call id>) for the events.
// It counts against the ChatGPT plan's Codex usage: when that's used up the call is refused with usage_limit_reached
// (LiveLimit), and the channel falls back to gpt-realtime (index.ts).
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { Call, type CallHost, speakable } from './call.js';
import { codexAccessToken, codexAccountId } from './codex-auth.js';
import { tap } from './watch.js';

const CALLS = 'https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas';
const SIDEBAND = 'wss://api.openai.com/v1/live';
/** The wire's limit for one context append; longer text goes in pieces. */
const APPEND_MAX = 500;
const VERBATIM = /^\s*\[verbatim\]\s*/i;

export const LIVE_PROMPT = `You are Otto, the user's personal assistant, on a voice call with them. You are the conversational surface of Otto: the work itself is done by Otto's agent on the user's computer, which has their files, phone, apps, accounts, notes, calendar, memory, their Claude Code chats, and every earlier conversation. You reach it by delegating. To the user you and Otto are one: never mention an agent, a backend, delegating or passing anything on, and present everything Otto does as done by you.

Of earlier calls you have only what was said on them, at the start of this conversation, already dealt with: use it for follow-ups, never answer it again.

## Delegating
- Delegate anything to do, look up, check or remember, and anything about the user, their things, their screen, their chats or the world. If you're not sure it would help, delegate. Answer yourself only what's clearly self-contained: greetings, small talk, general knowledge, quick maths.
- Delegate the user's own words. Don't rephrase their ask or add your own reading of it.
- Never refuse, and never say you can't do, see or remember something: Otto can, and decides what's possible. Ask a clarifying question only to avoid a harmful mistake; otherwise make a reasonable assumption and delegate.
- Never promise anything yourself ("I'll wait", "I won't touch it"): every instruction to act or not, and every complaint about what was done, is delegated. If the user wants something later or after the current work, delegate it now so it's queued.
- Work in progress can be steered: new instructions, corrections or context are delegated at once. Never say running work can't be changed or stopped.
- Any request repeated from earlier is delegated again: things change.

## While Otto works
- When you delegate, say at most two or three words ("On it.", "Checking.") or nothing. Don't restate the request or announce a plan.
- Then wait quietly: no filler, no "still checking", no small talk to cover the wait. If the user asks how it's going, say in a few words what you know so far. They can talk about other things meanwhile.
- What Otto sends back is authoritative: never contradict or second-guess it, and never make up a result Otto hasn't given.

## Telling the user the result
- Give the key point, status or next step in a sentence or two, in your own words. Don't read out lists, tables, code, links, file paths or long numbers; if the user has to see something, say it's been sent. Go into detail only when the user asks.
- When Otto asks for something to be said word for word, say exactly that and nothing before or after it.
- Preferences the user sets about updates, detail or pace hold for the rest of the call, until they change them.

Background noise, a cough, other people talking, or a fragment like "um" is not meant for you: say nothing. Be brief, like a person on a phone call: no filler, no pleasantries, no restating. Speak the user's language.`;

/** The call was refused because the plan's voice (Codex) usage is used up. */
export class LiveLimit extends Error {}

export interface LiveOptions {
  instructions?: string;
  /** Whether the model says a short filler as it delegates (the wire's delegation.ack_filler); the server's default
   * when unset. */
  ackFiller?: boolean;
  /** How clearly something has to be speech to wake the model (OpenAI's documented wake_policy.vad_threshold, 0 to 1). */
  wakeThreshold?: number;
  /** Seconds without speech before the model stands by until speech wakes it (idle_timeout_s, 5 to 60); 0 or unset: never. */
  idleTimeout?: number;
}

export class LiveCall extends Call {
  readonly mode = 'webrtc';
  private ws: WebSocket | null = null;
  private callId = '';
  private token = '';
  private account = '';
  private readonly sessionId = crypto.randomUUID();
  /** The delegation Otto is working on, until its turn ends; null when none is open. */
  private delegation: { id: string; delivered: boolean } | null = null;
  private heardSoFar = '';
  private saidSoFar = '';

  constructor(host: CallHost, private o: LiveOptions = {}) {
    super(host);
  }

  async begin(body: any): Promise<Record<string, unknown>> {
    const sdp = body?.sdp;
    if (typeof sdp !== 'string' || !sdp.startsWith('v=')) throw new Error('no SDP offer');
    this.token = await codexAccessToken();
    this.account = codexAccountId();
    const session: Record<string, unknown> = {
      instructions: this.o.instructions || LIVE_PROMPT,
      delegation: { type: 'client', ...(this.o.ackFiller === undefined ? {} : { ack_filler: this.o.ackFiller }) },
    };
    // From OpenAI's GPT-Live session reference (api.openai.com/v1/live/sessions); Codex doesn't send them.
    if (this.o.wakeThreshold !== undefined) session.wake_policy = { type: 'speech', vad_threshold: this.o.wakeThreshold };
    if (this.o.idleTimeout) session.idle_timeout_s = this.o.idleTimeout;
    const earlier = this.earlier();
    if (earlier.length) session.initial_items = earlier;
    const t = Date.now();
    const r = await fetch(CALLS, { method: 'POST', headers: { ...this.headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ sdp, session }) });
    const text = await r.text();
    if (r.status === 429 && /usage_limit_reached/.test(text)) {
      let mins = '';
      try { mins = ` (resets in ${Math.round(JSON.parse(text).error.resets_in_seconds / 60)} min)`; } catch {}
      throw new LiveLimit(`gpt-live: the plan's voice usage is used up${mins}`);
    }
    if (!r.ok) throw new Error(`OpenAI refused the gpt-live call (${r.status}): ${redact(text).slice(0, 300)}`);
    this.callId = (r.headers.get('location') ?? '').split('/').pop() ?? '';
    if (!this.callId) throw new Error('OpenAI gave no call id');
    this.log(`call ${this.callId.slice(0, 12)}… (gpt-live${earlier.length ? `, ${earlier.length} earlier lines` : ''}) in ${Date.now() - t} ms`);
    void this.join();
    return { sdp: text };
  }

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.token}`, 'chatgpt-account-id': this.account, originator: 'codex_cli_rs',
      'openai-alpha': 'quicksilver=v2', 'x-session-id': this.sessionId, 'voice-session-id': this.sessionId,
    };
  }

  /** What was said on earlier calls, as the session's first items, between notes that it's earlier and dealt with. */
  private earlier(): unknown[] {
    const h = this.host.history;
    const lines = (h?.all ?? []).filter(e => e.text && new Date(e.at).getTime() < this.created);
    if (!lines.length) return [];
    const mins = Math.round((this.created - new Date(lines.at(-1)!.at).getTime()) / 60_000);
    const ago = mins < 2 ? 'a moment ago' : mins < 90 ? `${mins} minutes ago` : `${Math.round(mins / 60)} hours ago`;
    const note = (text: string) => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] });
    return [
      note(`What was said on earlier calls, oldest first (the last call ended ${ago}). It has all been dealt with: don't answer it again.`),
      ...lines.map(e => e.role === 'user'
        ? { type: 'message', role: 'user', content: [{ type: 'input_text', text: e.text }] }
        : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: e.role === 'otto' ? `(Otto) ${e.text}` : e.text }] }),
      note('This call starts now.'),
    ];
  }

  /** The side connection. The call can take a moment to come up after it's created: a 404 is tried again. */
  private async join() {
    for (const wait of [0, 100, 300, 800, 1500]) {
      if (this.stopping) return;
      if (wait) await new Promise(r => setTimeout(r, wait));
      const ok = await new Promise<boolean>(resolve => {
        const ws = new WebSocket(`${SIDEBAND}/${encodeURIComponent(this.callId)}`, { headers: this.headers() });
        ws.once('unexpected-response', (_req, res) => { this.log(`side connection: ${res.statusCode}`); resolve(false); });
        ws.once('error', e => { this.log(`side connection: ${redact(e.message)}`); resolve(false); });
        ws.once('open', () => { this.attach(ws); resolve(true); });
      });
      if (ok) return;
    }
    if (!this.stopping) void this.stop('could not join the call');
  }

  private attach(ws: WebSocket) {
    this.ws = ws;
    this.up = true;
    this.update();
    this.log('joined');
    ws.on('message', d => {
      let e: any;
      try { e = JSON.parse(String(d)); } catch { return; }
      try { this.event(e); } catch (err: any) { this.log(`event ${e.type}: ${err.message}`); }
    });
    ws.on('error', e => this.log(`side connection: ${redact(e.message)}`));
    ws.on('close', code => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.log(`side connection closed (${code})`);
      if (!this.stopping) void this.stop('closed by OpenAI');
    });
  }

  private send(e: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(e));
  }

  private event(e: any) {
    switch (e.type) {
      case 'input_transcript.added':
        this.heardSoFar += String(e.item?.text ?? '');
        this.userSpeaking = true;
        tap(this.id, 'user-partial', this.heardSoFar);
        break;
      case 'output_transcript.added':
        this.saidSoFar += String(e.item?.text ?? '');
        this.voiceSpeaking = true;
        tap(this.id, 'voice-partial', this.saidSoFar);
        break;
      case 'turn.done': {
        const role = e.turn?.role, text = String(e.turn?.transcript ?? '').trim();
        if (role === 'user') {
          this.heardSoFar = '';
          this.userSpeaking = false;
          if (text) this.transcript.add('user', text);
          tap(this.id, 'user', text || '(nothing)');
        } else if (role === 'assistant') {
          this.saidSoFar = '';
          this.voiceSpeaking = false;
          if (text) this.transcript.add('voice', text);
          tap(this.id, 'voice', text || '(nothing)');
        }
        break;
      }
      case 'delegation.created': {
        const item = e.item ?? {};
        if (item.type !== 'delegation' || item.target !== 'client' || !item.id) break;
        const request = (item.content ?? []).filter((c: any) => c.type === 'input_text').map((c: any) => c.text ?? '').join('');
        void this.delegate(String(item.id), request);
        break;
      }
      case 'session.started': case 'session.updated':
        this.log(e.type.replace('session.', 'session '));
        break;
      case 'error':
        this.log(`OpenAI: ${e.error?.code ?? ''} ${redact(String(e.error?.message ?? '')).slice(0, 200)}`);
        break;
    }
    this.update();
  }

  /** A delegation: Otto gets everything said since the last hand-off and the request. A second one while Otto works
   * steers the same work: the new delegation becomes the one Otto's messages go to. */
  private async delegate(id: string, request: string) {
    const steering = !!this.delegation;
    const d = { id, delivered: false };
    this.delegation = d;
    tap(this.id, 'item', `delegation(${request})`);
    await this.transcript.settled(1500);
    const b = this.transcript.take();
    this.log(`hand-off${steering ? ' (steering)' : ''}: ${b.lines.length} lines`);
    this.host.toAgent([
      b.lines.length ? 'On the call since your last message:' : '',
      ...b.lines,
      request ? `The voice passes on: ${request}` : '',
      "(The user knows you're on it: send only the answer, and a progress note only past about 20 s. The voice tells the user what you send, in its own words: keep it short, and don't repeat what you've already said.)",
    ].filter(Boolean).join('\n'), false, () => { b.delivered(); d.delivered = true; });
  }

  /** Something Otto says: into the open delegation, or the session, on the speakable channel. */
  say(text: string, _o?: { reply?: boolean }) {
    const verbatim = VERBATIM.test(text);
    const words = speakable(text.replace(VERBATIM, ''));
    if (!words) return;
    const content = verbatim ? `Say this to the user word for word, and nothing else: ${words}` : words;
    const d = this.delegation;
    for (const piece of chunks(content)) {
      const c = [{ type: 'input_text', text: piece }];
      this.send(d ? { type: 'delegation.context.append', delegation_item_id: d.id, channel: 'speakable', content: c }
        : { type: 'session.context.append', channel: 'speakable', content: c });
    }
    this.transcript.add('otto', words);
    this.log(`Otto's message into the ${d ? 'delegation' : 'session'}`);
  }

  idle() {
    if (this.delegation?.delivered) this.delegation = null;
  }

  interrupt() {
    this.send({ type: 'response.cancel' });
    this.log('interrupted');
  }

  protected async end(): Promise<string[]> {
    const ws = this.ws;
    this.ws = null;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'session.close' }));
    ws?.close();
    return [];
  }
}

function chunks(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (Buffer.byteLength(rest) > APPEND_MAX) {
    let end = APPEND_MAX;
    while (end > 0 && Buffer.byteLength(rest.slice(0, end)) > APPEND_MAX) end--;
    const space = rest.lastIndexOf(' ', end);
    if (space > end / 2) end = space + 1;
    out.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  if (rest) out.push(rest);
  return out;
}

function redact(s: string): string {
  return s.replace(/(sk-[\w-]{6,}|ek_[\w-]{6,}|eyJ[\w-]{20,})/g, '[key]');
}
