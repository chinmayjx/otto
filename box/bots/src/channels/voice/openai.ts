// A voice call through OpenAI's realtime API: a voice model on a WebRTC call with the phone, which handles small talk
// itself and hands everything else to Otto (the bot's agent) with its ask_otto tool.
//
// The phone makes a WebRTC offer and the box creates the call with it (POST /v1/realtime/calls, with a key and
// the session: prompt, voice, tool, transcription), so the key never leaves the box. The key is an OpenAI API key,
// or, with auth "codex", a short-lived realtime key minted from the Codex ChatGPT sign-in for this call. The audio
// then goes straight between the phone and OpenAI; the box joins the same call on a side connection
// (wss …/realtime?call_id=), where it sees what's said and done, and answers the tool.
//
// A call isn't a blank slate: as the box joins, the voice gets what was said on earlier calls (the bot's saved voice
// transcript, history.ts) as the conversation so far, between two notes that it's earlier and already dealt with.
//
// list_chats and message_chat (sessions.ts) let the voice find the chat the user names (one of their Claude Code
// sessions on the box) and pass their words to it directly; they answer when done, and the voice says what happened.
//
// ask_otto works like the background_agent tool of Codex's realtime voice (openai/codex, codex-rs core
// realtime_conversation.rs): the box hands Otto everything said since the last hand-off and leaves the tool call open.
// Otto's messages go into the voice's conversation silently, as [OTTO] lines; one sent while Otto keeps working is a
// progress note, said in a few words. When Otto's turn ends (idle) the call is answered, and the voice tells the user
// the result in its own words, at the next gap. A message Otto marks [verbatim], or one that comes with no hand-off
// open, is spoken at the next gap; the marked one word for word. remain_silent lets the voice choose to say nothing.
import WebSocket from 'ws';
import { Call, type CallHost, speakable } from './call.js';
import { codexAccessToken, mintRealtimeKey } from './codex-auth.js';
import { isSessionTool, SESSION_TOOLS, sessionTool } from './sessions.js';
import { tap, watching } from './watch.js';

const API = 'https://api.openai.com/v1/realtime';

export const PROMPT = `You are Otto, the user's personal assistant, on a voice call with them. You are the conversational surface of Otto: the work itself is done by Otto's agent on the user's computer, which has their files, phone, apps, accounts, notes, calendar, memory and every earlier conversation. You reach it with ask_otto. To the user you and Otto are one: never mention an agent, a backend, or passing anything on, and present everything Otto does as done by you.

Of earlier calls you have only what was said on them, at the start of this conversation, already dealt with: use it for follow-ups ("where were we?"), never answer it again.

## Using ask_otto
- For anything to do, look up, check or remember, and anything about the user, their things, their screen or the world, call ask_otto. If you're not sure it would help, use it. Answer yourself only what's clearly self-contained: greetings, small talk, general knowledge, quick maths.
- Pass the user's own words. Don't rephrase their ask or add your own reading of it.
- Never refuse, and never say you can't do, see or remember something: Otto can, and decides what's possible. Don't ask the user to make it easier for you. Ask a clarifying question only to avoid a harmful mistake; otherwise make a reasonable assumption and call ask_otto.
- Never promise anything yourself ("I'll wait", "I won't touch it"): every instruction to act or not to act, and every complaint about what was done, goes to ask_otto. If the user wants something later or after the current work, call ask_otto now so it's actually queued.
- Work in progress can be steered: new instructions, corrections or context go to ask_otto at once, and Otto folds them into what it's doing. Never say running work can't be changed or stopped.
- Any request repeated from earlier goes to ask_otto again: things change.

## While Otto works
- When you call ask_otto, say at most two or three words first ("On it.", "Checking.") or nothing. Don't restate the request or announce a plan.
- Then wait quietly. No filler, no "still checking", no small talk to cover the wait. If the user asks how it's going, say in a few words what you know so far. They can talk about other things meanwhile.
- Otto's messages appear as [OTTO] lines. They are authoritative: never contradict or second-guess them, and never make up a result Otto hasn't given.

## Telling the user the result
- Give the key point, status or next step in a sentence or two, in your own words. Don't read out lists, tables, code, links, file paths or long numbers; if the user has to see something, say it's been sent. Go into detail only when the user asks.
- When asked to say something word for word, say exactly that and nothing before or after it.
- Preferences the user sets about updates, detail or pace hold for the rest of the call, until they change them.

## Chats
The user's chats are their Claude Code sessions on their computers (devices, like "devbox" or "lenovo"), each with a name (like "cc-mobile"). When the user names a chat to tell it something ("tell the cc-mobile chat …"), find it with list_chats (it says which device each is on) and pass their words on with message_chat, with that device, as they said them, in the first person, with no greeting and no summary. If no chat's name clearly matches, or the user points at a chat rather than naming it ("the one open on my phone"), don't ask which: hand it to ask_otto with their words. The chat replies through Otto on its own.

## Silence
Background noise, a cough, other people talking, or a fragment like "so" or "um" is not meant for you: call remain_silent. Also call it whenever saying nothing is best.

Be brief, like a person on a phone call: no filler, no pleasantries, no restating, never two replies in a row. Speak the user's language.`;

const TOOL = {
  type: 'function', name: 'ask_otto',
  description: "Send the user's request to Otto's agent, which has their computer, files, phone, accounts and memory. Use this as "
    + "the default action. Pass the user's own words; don't rephrase them. If Otto is idle this starts the work, and the "
    + 'result comes when it finishes; if Otto is already working, this steers that work. If the user wants something done '
    + 'next, later or after the current work, call this so it is actually queued instead of promising it.',
  parameters: {
    type: 'object',
    properties: { request: { type: 'string', description: "The user's request, in their own words" } },
    required: ['request'],
  },
};

/** Lets the voice choose silence, rather than answering noise or a fragment (as Codex's own realtime voice does). */
const SILENT = {
  type: 'function', name: 'remain_silent',
  description: 'Call this when the best response is to say nothing: background noise, a cough, other people talking, a '
    + 'fragment like "um", or anything not meant for you. It has no effect the user can hear or see.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
};

/** How Otto's words reach the user: word for word (a message marked [verbatim]), in the voice's own words (relay),
 * a progress note while Otto keeps working, or the result once Otto's turn ends. */
type Speech = { text: string; reply: boolean; mode: 'verbatim' | 'relay' | 'progress' | 'done' };
/** Marks a message from Otto that has to be said exactly as written (a draft, a quote, something to read out). */
const VERBATIM = /^\s*\[verbatim\]\s*/i;
/** A message from Otto that isn't followed by the end of its turn in this time is a progress note. */
const PROGRESS_MS = 2500;
const INSTRUCT: Record<Speech['mode'], string> = {
  verbatim: "Say Otto's message to the user now, word for word, and nothing else.",
  relay: "Tell the user what Otto just said ([OTTO], above), in your own words: brief and conversational, the point first. Don't read out lists, tables, code or links.",
  progress: "Otto is still working. Give the user its latest update ([OTTO], above) in a few words, and nothing else.",
  done: "Otto finished. Tell the user the result from its [OTTO] messages above, in your own words: brief and conversational, the point first. Don't read out lists, tables, code or links; if they need to see something, say Otto has sent it.",
};

/** Dollars per million tokens: audio in, audio out, text in, text out. Only for the log. */
const PRICES: Record<string, number[]> = {
  'gpt-realtime-2.1-mini': [10, 20, 0.6, 2.4],
  'gpt-realtime-2.1': [32, 64, 4, 16],
};

export interface OpenAIOptions {
  /** An OpenAI API key. Unused when auth is "codex". */
  apiKey?: string;
  /** "codex" mints a realtime key from the Codex ChatGPT sign-in. Anything else uses apiKey. */
  auth?: string;
  model?: string;
  voice?: string;
  instructions?: string;
  turnDetection?: Record<string, unknown>;
  noiseReduction?: Record<string, unknown> | null;
  /** OpenAI's transcription settings as they are (model, language or languages, keywords, prompt, delay). */
  transcription?: Record<string, unknown>;
}

export class OpenAICall extends Call {
  readonly mode = 'webrtc';
  private ws: WebSocket | null = null;
  private callId = '';
  /** The key this call was opened with: the API key, or a realtime key minted for the call. */
  private key = '';
  private model: string;
  private queue: Speech[] = []; // what the voice is to say from Otto, waiting for a gap
  private responding = false; // the voice is making an answer
  private relaying = false; // the answer being made is one of Otto's messages, word for word
  private asked: Speech | null = null; // sent to be said, until the voice starts on it
  /** The ask_otto call left open while Otto works on it (as Codex's realtime voice keeps its background_agent call
   * open): closed when Otto's turn ends, and the voice then tells the user the result in its own words. */
  private handoff: { callId: string; delivered: boolean } | null = null;
  /** Otto's messages put into the voice's conversation silently, not yet covered by anything the voice said. */
  private unsaid: string[] = [];
  private progressTimer: NodeJS.Timeout | null = null;
  private gapTimer: NodeJS.Timeout | null = null;
  private usage = { audioIn: 0, audioOut: 0, textIn: 0, textOut: 0 };

  constructor(host: CallHost, private o: OpenAIOptions) {
    super(host);
    this.model = o.model || 'gpt-realtime-2.1';
  }

  async begin(body: any): Promise<Record<string, unknown>> {
    const sdp = body?.sdp;
    if (typeof sdp !== 'string' || !sdp.startsWith('v=')) throw new Error('no SDP offer');
    const session = {
      type: 'realtime', model: this.model, instructions: this.o.instructions || PROMPT,
      audio: {
        // Semantic turn detection waits for a finished thought rather than any pause; noise reduction for a phone
        // on its loudspeaker. These and the transcription can be changed in the channel's config (turnDetection,
        // noiseReduction, transcription), passed to OpenAI as they are.
        input: {
          transcription: this.o.transcription ?? { model: 'gpt-4o-transcribe' },
          turn_detection: this.o.turnDetection ?? { type: 'semantic_vad', eagerness: 'auto' },
          noise_reduction: this.o.noiseReduction === undefined ? { type: 'far_field' } : this.o.noiseReduction,
        },
        output: { voice: this.o.voice || 'marin' },
      },
      tools: [TOOL, SILENT, ...SESSION_TOOLS], tool_choice: 'auto',
    };
    const form = new FormData();
    form.set('sdp', sdp);
    form.set('session', JSON.stringify(session));
    this.key = await this.bearer(session);
    const t = Date.now();
    const r = await fetch(`${API}/calls`, { method: 'POST', headers: { authorization: `Bearer ${this.key}` }, body: form });
    const answer = await r.text();
    if (!r.ok) throw new Error(`OpenAI refused the call (${r.status}): ${redact(answer).slice(0, 300)}`);
    this.callId = (r.headers.get('location') ?? '').split('/').pop() ?? '';
    if (!this.callId) throw new Error('OpenAI gave no call id');
    this.log(`call ${this.callId.slice(0, 12)}… (${this.model}) in ${Date.now() - t} ms`);
    this.join();
    return { sdp: answer };
  }

  /** The API key, or a realtime key just minted from the Codex sign-in. */
  private async bearer(session: unknown): Promise<string> {
    if (this.o.auth === 'codex') {
      const key = await mintRealtimeKey(await codexAccessToken(), session);
      this.log('minted a realtime key from the Codex sign-in');
      return key;
    }
    if (!this.o.apiKey) throw new Error('no API key');
    return this.o.apiKey;
  }

  /** The side connection to the call. */
  private join() {
    const ws = new WebSocket(`${API}?call_id=${encodeURIComponent(this.callId)}`, { headers: { authorization: `Bearer ${this.key}` } });
    this.ws = ws;
    ws.on('open', () => {
      this.remember();
      this.up = true;
      this.update();
      this.log('joined');
      this.later(0); // Otto may have spoken already
    });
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

  /** What was said on earlier calls, as the conversation so far. */
  private remember() {
    const h = this.host.history;
    const earlier = (h?.all ?? []).filter(e => e.text && new Date(e.at).getTime() < this.created);
    if (!earlier.length) return;
    const mins = Math.round((this.created - new Date(earlier.at(-1)!.at).getTime()) / 60_000);
    const ago = mins < 2 ? 'a moment ago' : mins < 90 ? `${mins} minutes ago` : `${Math.round(mins / 60)} hours ago`;
    const note = (text: string) => this.send({ type: 'conversation.item.create', item: { type: 'message', role: 'system', content: [{ type: 'input_text', text }] } });
    note(`What was said on earlier calls, oldest first (the last call ended ${ago}). It has all been dealt with: don't answer it again.`);
    for (const e of earlier) {
      const text = e.role === 'otto' ? `(Otto) ${e.text}` : e.text!;
      this.send({ type: 'conversation.item.create', item: e.role === 'user'
        ? { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
        : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
    }
    note('This call starts now.');
    this.log(`remembered ${earlier.length} lines from earlier calls`);
  }

  private send(e: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(e));
  }

  /** What the call hears and says, word by word, and the voice model's conversation, for the watch page (watch.ts). */
  private heardSoFar = new Map<string, string>();
  private voiceSoFar = '';
  private watch(e: any) {
    if (!watching) return;
    switch (e.type) {
      case 'conversation.item.input_audio_transcription.delta': {
        const t = (this.heardSoFar.get(e.item_id) ?? '') + String(e.delta ?? '');
        this.heardSoFar.set(e.item_id, t);
        return tap(this.id, 'user-partial', t);
      }
      case 'conversation.item.input_audio_transcription.completed': {
        this.heardSoFar.delete(e.item_id);
        const lp: number[] = (e.logprobs ?? []).map((x: any) => Number(x.logprob)).filter((n: number) => Number.isFinite(n));
        const mean = lp.length ? lp.reduce((a, b) => a + b, 0) / lp.length : undefined;
        tap(this.id, 'item-text', String(e.transcript ?? '') || '(nothing)', mean, e.item_id);
        return tap(this.id, 'user', String(e.transcript ?? '') || '(nothing)', mean);
      }
      case 'conversation.item.added': {
        const i = e.item ?? {};
        const text = i.type === 'function_call' ? `${i.name ?? 'tool'}(${i.arguments ?? ''})`
          : i.type === 'function_call_output' ? `→ ${i.output ?? ''}`
          : (i.content ?? []).map((c: any) => c.text ?? c.transcript ?? '').join(' ').trim();
        return tap(this.id, 'item', text, undefined, i.id, i.type === 'message' ? i.role : i.type);
      }
      case 'conversation.item.deleted': return tap(this.id, 'item-gone', '', undefined, e.item_id);
      case 'response.output_audio_transcript.delta':
        this.voiceSoFar += String(e.delta ?? '');
        tap(this.id, 'item-text', this.voiceSoFar, undefined, e.item_id);
        return tap(this.id, 'voice-partial', this.voiceSoFar);
      case 'response.output_audio_transcript.done':
        this.voiceSoFar = '';
        tap(this.id, 'item-text', String(e.transcript ?? ''), undefined, e.item_id);
        return tap(this.id, 'voice', String(e.transcript ?? ''));
      case 'input_audio_buffer.speech_started': return tap(this.id, 'vad', 'OpenAI: speech start');
      case 'input_audio_buffer.speech_stopped': return tap(this.id, 'vad', 'OpenAI: speech stop');
      case 'input_audio_buffer.committed': return tap(this.id, 'vad', 'committed');
      case 'output_audio_buffer.cleared': return tap(this.id, 'vad', 'voice audio cleared');
    }
  }

  private event(e: any) {
    this.watch(e);
    switch (e.type) {
      case 'input_audio_buffer.speech_started':
        this.userSpeaking = true;
        break;
      case 'input_audio_buffer.speech_stopped':
        this.userSpeaking = false;
        this.later(900); // the voice's own answer usually starts in this time; Otto's words wait for it
        break;
      case 'conversation.item.added': case 'conversation.item.created':
        if (e.item?.type === 'message' && e.item.role === 'user' && e.item.content?.some((c: any) => c.type === 'input_audio')) {
          this.transcript.hold(e.item.id, 'user');
        }
        break;
      case 'conversation.item.input_audio_transcription.completed':
        this.transcript.fill(e.item_id, String(e.transcript ?? ''));
        break;
      case 'conversation.item.input_audio_transcription.failed':
        this.transcript.fill(e.item_id, '');
        break;
      case 'response.created':
        this.responding = true;
        if (this.asked && this.asked.mode !== 'verbatim') this.unsaid = [];
        this.asked = null;
        break;
      case 'response.output_audio_transcript.done':
        this.transcript.add(this.relaying ? 'otto' : 'voice', String(e.transcript ?? ''));
        break;
      case 'output_audio_buffer.started':
        this.voiceSpeaking = true;
        break;
      case 'output_audio_buffer.stopped': case 'output_audio_buffer.cleared':
        this.voiceSpeaking = false;
        this.later(300);
        break;
      case 'response.done':
        this.responding = false;
        this.relaying = false;
        this.count(e.response?.usage);
        void this.tools((e.response?.output ?? []).filter((i: any) => i.type === 'function_call'));
        this.later(300);
        break;
      case 'error':
        this.log(`OpenAI: ${e.error?.code ?? ''} ${redact(String(e.error?.message ?? '')).slice(0, 200)}`);
        if (this.asked !== null) {
          // Refused before it started. Most often the voice had just begun an answer of its own: Otto's message
          // goes back to the front, for the gap after that answer (its response.done). Otherwise there's no
          // answer under way, and it's tried once more in a moment.
          const busy = e.error?.code === 'conversation_already_has_active_response';
          this.queue.unshift(this.asked);
          this.asked = null;
          this.relaying = false;
          this.responding = busy;
          if (!busy) this.later(1000);
        }
        break;
    }
    this.update();
  }

  /** The voice's tool calls in one answer. ask_otto: hand Otto everything said since last time, with what the voice
   * asks, and answer the tool at once. That answer asks the voice for nothing and no response follows it: anything it
   * would say there, while Otto works, is filler; it said its word or two (or nothing) with the call. A tool that
   * doesn't exist gets a response, to try again. The session tools answer when they're done. */
  private async tools(calls: any[]) {
    if (!calls.length) return;
    const asks: string[] = [];
    let wrong = false;
    for (const c of calls) {
      let args: any = {};
      try { args = JSON.parse(c.arguments || '{}'); } catch {}
      if (isSessionTool(c.name)) { void this.sessionTool(c.call_id, c.name, args); continue; }
      if (c.name === 'remain_silent') {
        this.log('stayed silent');
        this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: c.call_id, output: '' } });
        continue;
      }
      const request = String(args.request ?? '');
      const ok = c.name === 'ask_otto';
      if (ok && request) asks.push(request);
      if (!ok) {
        wrong = true;
        this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: c.call_id, output: `There is no tool ${c.name}.` } });
      } else if (!this.handoff) {
        this.handoff = { callId: c.call_id, delivered: false }; // answered when Otto's turn ends (idle)
      } else {
        this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: c.call_id,
          output: 'Sent to Otto, to steer what it is already working on. Its result will come with the earlier request.' } });
      }
    }
    if (wrong) this.send({ type: 'response.create' });
    if (!asks.length) return;
    await this.transcript.settled(1500);
    const b = this.transcript.take();
    const handoff = this.handoff;
    this.log(`hand-off: ${b.lines.length} lines, ${asks.length} asked`);
    this.host.toAgent([
      b.lines.length ? 'On the call since your last message:' : '',
      ...b.lines,
      ...asks.map(a => `The voice passes on: ${a}`),
      ...waitingNote(this.waiting()),
      "(The user knows you're on it: send only the answer, and a progress note only past about 20 s. The voice tells the user what you send, in its own words: keep it short, and don't repeat what you've already said.)",
    ].filter(Boolean).join('\n'), false, () => { b.delivered(); if (handoff) handoff.delivered = true; });
  }

  /** list_chats or message_chat, run; its result goes to the voice when it's free to answer. */
  private async sessionTool(callId: string, name: string, args: any) {
    const t = Date.now();
    const output = await sessionTool(name, args);
    this.log(`${name} in ${Date.now() - t} ms${output.startsWith('Failed') ? `: ${output.slice(0, 200)}` : ''}`);
    while (!this.stopping && (this.responding || this.userSpeaking)) await new Promise(r => setTimeout(r, 300));
    if (this.stopping) return;
    this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output } });
    this.send({ type: 'response.create' });
  }

  /** Muting mid-sentence sends no more audio, so the voice would never hear the pause that ends the sentence: what
   * was said so far is taken as the user's turn now, and answered (or handed to Otto) like any other. */
  mute(on: boolean) {
    super.mute(on);
    if (!on || !this.userSpeaking) return;
    this.userSpeaking = false;
    this.send({ type: 'input_audio_buffer.commit' });
    if (!this.responding) this.send({ type: 'response.create' });
    this.log('muted mid-sentence: taken as said');
    this.update();
  }

  /** New turn detection and noise reduction for this call, from the app's settings. */
  retune(turnDetection?: Record<string, unknown>, noiseReduction?: Record<string, unknown> | null) {
    this.o.turnDetection = turnDetection;
    this.o.noiseReduction = noiseReduction;
    this.send({ type: 'session.update', session: { type: 'realtime', audio: { input: {
      turn_detection: turnDetection ?? { type: 'semantic_vad', eagerness: 'auto' },
      noise_reduction: noiseReduction === undefined ? { type: 'far_field' } : noiseReduction,
    } } } });
    this.log('retuned');
  }

  /** The user tapped the pill while the voice talks: stop it now. */
  interrupt() {
    if (!this.responding && !this.voiceSpeaking) return;
    this.send({ type: 'response.cancel' });
    this.send({ type: 'output_audio_buffer.clear' });
    this.log('interrupted');
  }

  /** A new answer from the agent replaces its answers still waiting to be spoken: it wrote it with the call in view
   * (hand-offs and steering say what's still waiting, waiting()), so the older ones are said again or outdated. */
  say(text: string, o?: { reply?: boolean }) {
    const verbatim = VERBATIM.test(text);
    const words = speakable(text.replace(VERBATIM, ''));
    if (!words) return;
    const reply = !!o?.reply;
    if (reply && !verbatim && this.handoff) {
      // Otto is on the voice's request: its message goes into the conversation silently, and the voice tells the user
      // when Otto's turn ends (idle). One that comes while Otto keeps working is a progress note, said in a few words.
      this.note(words);
      if (this.progressTimer) clearTimeout(this.progressTimer);
      this.progressTimer = setTimeout(() => {
        this.progressTimer = null;
        if (!this.handoff || !this.unsaid.length || this.stopping) return;
        this.queue = this.queue.filter(q => q.mode !== 'progress');
        this.queue.push({ text: '', reply: false, mode: 'progress' });
        this.later(0);
      }, PROGRESS_MS);
      return;
    }
    if (reply) {
      const before = this.queue.length;
      this.queue = this.queue.filter(q => !q.reply);
      if (this.queue.length < before) this.log(`dropped ${before - this.queue.length} unspoken answer(s) for a newer one`);
    }
    this.queue.push({ text: words, reply, mode: verbatim ? 'verbatim' : 'relay' });
    this.later(0);
  }

  /** One of Otto's messages, into the voice's conversation without a response. */
  private note(words: string) {
    this.unsaid.push(words);
    this.send({ type: 'conversation.item.create', item: { type: 'message', role: 'system',
      content: [{ type: 'input_text', text: `[OTTO] ${words}` }] } });
  }

  /** Otto's turn ended: the open hand-off is answered, and the voice tells the user what Otto said (Codex's "Background
   * agent finished. Use the preceding [BACKEND] messages as the result."). */
  idle() {
    const h = this.handoff;
    if (!h || !h.delivered || this.stopping) return; // a turn that ended before this hand-off reached Otto
    this.handoff = null;
    if (this.progressTimer) clearTimeout(this.progressTimer);
    this.progressTimer = null;
    this.queue = this.queue.filter(q => q.mode !== 'progress');
    const any = this.unsaid.length > 0;
    this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: h.callId,
      output: any ? 'Otto finished. Its [OTTO] messages above are the result.' : 'Otto finished, with nothing more to say on the call.' } });
    this.log(`hand-off done${any ? `: ${this.unsaid.length} message(s) to tell` : ', nothing to tell'}`);
    if (!any) return;
    this.queue.push({ text: '', reply: true, mode: 'done' });
    this.later(0);
  }

  waiting(): string[] { return [...this.unsaid, ...this.queue.filter(q => q.reply && q.text).map(q => q.text)]; }

  /** Looks for a gap to speak Otto's next message in, after a moment. */
  private later(ms: number) {
    if (this.gapTimer) clearTimeout(this.gapTimer);
    this.gapTimer = setTimeout(() => { this.gapTimer = null; this.speakNext(); }, ms);
  }

  private speakNext() {
    if (!this.queue.length || !this.up || this.stopping) return;
    if (this.userSpeaking || this.responding || this.voiceSpeaking) return; // the events that end these look again
    const next = this.queue.shift()!, text = next.text;
    if ((next.mode === 'progress' || next.mode === 'done') && !this.unsaid.length) return this.later(0);
    this.responding = true;
    this.relaying = next.mode === 'verbatim';
    this.asked = next;
    if (next.mode === 'verbatim') {
      this.send({ type: 'conversation.item.create', item: { type: 'message', role: 'system',
        content: [{ type: 'input_text', text: `Message from Otto for the user, to say word for word: ${text}` }] } });
    } else if (next.mode === 'relay') this.note(text);
    this.send({ type: 'response.create', response: { tool_choice: 'none', instructions: INSTRUCT[next.mode] } });
  }

  private count(u: any) {
    if (!u) return;
    this.usage.audioIn += u.input_token_details?.audio_tokens ?? 0;
    this.usage.textIn += u.input_token_details?.text_tokens ?? 0;
    this.usage.audioOut += u.output_token_details?.audio_tokens ?? 0;
    this.usage.textOut += u.output_token_details?.text_tokens ?? 0;
  }

  protected async end(): Promise<string[]> {
    if (this.gapTimer) clearTimeout(this.gapTimer);
    const ws = this.ws;
    this.ws = null;
    if (this.callId) await this.hangUp();
    ws?.close();
    const u = this.usage, p = PRICES[this.model];
    const cost = p ? (u.audioIn * p[0] + u.audioOut * p[1] + u.textIn * p[2] + u.textOut * p[3]) / 1e6 : null;
    const mins = (Date.now() - this.created) / 60_000;
    this.log(`tokens: audio ${u.audioIn} in, ${u.audioOut} out; text ${u.textIn} in, ${u.textOut} out`
      + (cost !== null ? `; about $${cost.toFixed(3)} (${(cost / Math.max(mins, 0.1)).toFixed(3)}/min)` : ''));
    if (this.progressTimer) clearTimeout(this.progressTimer);
    const left = [...this.unsaid, ...this.queue.filter(q => q.mode === 'verbatim' || (q.mode === 'relay' && !this.unsaid.includes(q.text))).map(q => q.text)];
    this.queue = [];
    return left;
  }

  /** Ends the call at OpenAI. A minted key lasts about ten minutes, so a longer call hangs up with the Codex
   * access token when the key has expired. */
  private async hangUp() {
    const url = `${API}/calls/${encodeURIComponent(this.callId)}/hangup`;
    const send = (key: string) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${key}` } });
    try {
      const r = await send(this.key);
      if (r.ok || this.o.auth !== 'codex' || r.status !== 401) return;
      await send(await codexAccessToken());
    } catch { /* the websocket close below ends our side either way */ }
  }
}

/** For the agent: its words still waiting their turn to be spoken, so it doesn't take the user's silence about them for
 * not having heard and send them again. Its next answer replaces them. Others' messages (`otto send` from elsewhere) aren't its. */
export function waitingNote(texts: string[]): string[] {
  if (!texts.length) return [];
  const cut = (t: string) => t.length > 90 ? `${t.slice(0, 90)}…` : t;
  return ['Your answer not spoken yet, waiting for a gap in the call (the user hasn\'t heard it: don\'t send it again; an answer you send now replaces it):',
    ...texts.map(t => `- "${cut(t)}"`)];
}

function redact(s: string): string {
  return s.replace(/(sk-[\w-]{6,}|ek_[\w-]{6,}|eyJ[\w-]{20,})/g, '[key]');
}
