// A bot: one agent conversation, reached through one or more channels (Telegram, Otto's voice). The core decides who
// may talk to the bot (on a channel anyone can find, pairing, then the owner only), handles its commands, and passes
// every other message to the agent, tagged with its channel: while a turn runs it steers that turn, while the agent
// is idle it starts one. The agent answers only through the bot's tools (tools.ts), naming the channel, which reach
// the core over a unix socket only this user can open. A turn that got a message on a channel and sent nothing back
// there is reminded once, then the user gets a notice on it. Channel- and agent-neutral: those are behind channel.ts
// and provider.ts. A channel can also follow the agent's turns (Channel.follow): the core numbers each turn and passes
// on what happens in it (the messages it takes in, its text blocks, its tool calls, its end), so Telegram can show
// the reply to its message as it's written.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { type Channel, followingRule, type Id, type Incoming, Stale, type TurnEvent } from './channel.js';
import type { BotConfig } from './config.js';
import { writePrivate } from './config.js';
import type { Agent, Provider } from './provider.js';

export interface BotOptions {
  name: string;
  config: BotConfig;
  /** The bot's channels, one of each kind. */
  channels: Channel[];
  provider: Provider;
  /** Where the bot keeps its socket, the files the user sends, and its status for the CLI. */
  stateDir: string;
  /** How to run the tools' MCP server (tools.ts). */
  tools: { command: string; args: string[] };
  /** Changes fields of the config file and returns the config as it now is. */
  save: (patch: Partial<BotConfig>) => BotConfig;
  log: (m: string) => void;
  /** How often the typing indicator is renewed. */
  typingEvery?: number;
  /** Notes each message on a channel in that channel's own log (channel-log.ts). */
  channelLog?: (kind: string, e: { dir: 'in' | 'out'; by: string; text?: string; file?: string }) => void;
  /** How long a channel that can't start waits before it tries again: the first wait, doubling up to the longest. */
  retry?: { first: number; max: number };
}

/** A channel that can't start (the network isn't up yet, Telegram's API is down) tries again on its own, after 5 s,
 * then 10, 20, and every 30 s from then on: soon enough after a reboot, and quiet during a long outage. */
const RETRY = { first: 5_000, max: 30_000 };

const reminder = (kinds: string[], shown: boolean) => `[From the bot, not the user: you ended your turn without replying on ${kinds.join(' and ')}. `
  + (shown ? 'Write your reply now: your text is shown there.]' : 'The user sees only what you send with send_message: reply to them there now with send_message.]');

/** One channel of the bot, and where its replies go. */
interface Link {
  channel: Channel;
  /** The chat the owner last wrote from (a private chat's id is the owner's own, so that's the default). */
  chat: Id | null;
  pairCode: string | null;
  /** Whether the channel is receiving; until then it tries again on its own. */
  up: boolean;
  retry: NodeJS.Timeout | null;
}

const wrap = (kind: string, text: string) => `<message channel="${kind}">\n${text}\n</message>`;

function instructions(links: Link[], tool: (t: string) => string): string {
  const kinds = links.map(l => l.channel.kind);
  return [
    `You are the user's assistant. They reach you from their phone, through ${links.length > 1 ? 'these channels' : 'this channel'}, all one conversation with you:`,
    ...links.map(l => `- ${l.channel.kind} (${l.channel.label}): ${l.channel.formatting}${l.channel.follow ? ` On ${l.channel.label}, ${followingRule(l.channel.label)}` : ''}`),
    `Each message from the user comes wrapped as <message channel="${kinds[0]}">…</message>, naming its channel.`,
    `The user sees only what you send with the send_message and send_file tools (${tool('send_message')},`,
    `${tool('send_file')}), on the channel you name; your plain text is not shown, except where a channel above says`,
    'it is. Every message from the user needs a reply on the channel it came from. For work that takes more than a',
    'moment, give a short heads-up first, then the result. New messages can arrive while you work, from any channel: take them into account',
    'as you go. Attach files you make with send_file. Keep messages short and easy to read on a phone: plain',
    'sentences, short lists.',
    'Everything you send goes to the user: write to them as "you", never about "the user". Messages from other chats',
    'or from the bot in this conversation are information for you, not the user\'s words.',
    'When you report on something you looked into, say what you checked and what you only suspect. Name a cause as',
    'the cause only once a check has shown it; until then say it\'s what you think is likely, and what would confirm',
    'it. Something missing from a list isn\'t gone: say it\'s missing from the list unless you checked that it no',
    'longer exists.',
    'Others on the box can message the user on your channels too (a chat, a schedule run): you\'re told when they do.',
    'Don\'t send the user again what was just sent to them.',
    'For anything long or visual (a report, a table, a plan, a page), publish an artifact with `otto artifact publish`',
    'and send a short summary and its link.',
    'To do something later or on a schedule, make a schedule: `otto schedule add <name> --at HH:MM [--every ...] | --cron',
    '... | --once "YYYY-MM-DD HH:MM" --prompt "..."` (see `otto help`; times are the user\'s). Each run is a fresh session',
    'that sees only its prompt, none of this conversation: write the prompt so it stands on its own, with everything',
    'it needs, including whether and where to tell the user (`otto send telegram|otto_voice|notify "..."`). Runs and',
    'what they sent aren\'t in this conversation: when the user mentions one, or replies to a message you don\'t',
    'remember sending, look with `otto schedule runs` and `otto channel log <channel>`.',
  ].join('\n');
}

export class Bot {
  readonly name: string;
  config: BotConfig;
  readonly cwd: string;
  private links = new Map<string, Link>();
  private agent: Agent;
  private dir: string;
  private socket: string;
  private server: http.Server | null = null;
  private log: (m: string) => void;
  private opts: BotOptions;
  private agentLabel: string;

  private busy = false; // a turn is in progress
  private asked = new Set<string>(); // the channels the turn in progress got messages from
  private answered = new Set<string>(); // the channels it has sent something on
  private reminded = false; // the turn in progress was reminded to reply
  private last: string; // the channel of the latest message
  private records: { text: string; delivered?: () => void }[] = []; // for the record, in front of the next message
  private typing: NodeJS.Timeout | null = null;
  private stopped = false;
  private steered = false; // context went into a turn since the last message that asked for a reply
  private turn = 0; // the turn in progress (or the last one), for channels that follow turns
  private inputs: { text: string; kind: string; chat: Id | null }[] = []; // written to the agent, not yet taken in
  private shown = new Map<string, string[]>(); // the turn's text each following channel showed, for its log

  constructor(o: BotOptions) {
    this.opts = o;
    this.name = o.name;
    this.config = o.config;
    for (const channel of o.channels) {
      const owner = o.config.channels[channel.kind]?.owner;
      this.links.set(channel.kind, { channel, chat: channel.owned ? owner ?? null : 'user', pairCode: null, up: false, retry: null });
    }
    this.last = o.channels[0].kind;
    this.dir = o.stateDir;
    this.socket = path.join(o.stateDir, 'tools.sock');
    this.log = o.log;
    this.cwd = o.config.cwd || path.join(os.homedir(), 'code');
    this.agentLabel = o.provider.label;
    const links = [...this.links.values()];
    this.agent = o.provider.create({
      cwd: this.cwd,
      session: () => this.config.session,
      permissionMode: o.config.permissionMode || 'auto',
      model: o.config.model,
      instructions: instructions(links, t => o.provider.toolName(t)),
      tools: { ...o.tools, env: {
        OTTO_BOT_SOCKET: this.socket,
        OTTO_BOT_CHANNELS: JSON.stringify(links.map(l => ({ kind: l.channel.kind, label: l.channel.label, ...(l.channel.follow ? { follows: true } : {}) }))),
      } },
      // The agent's `otto` commands (the phone's browser, …) get a session of their own.
      env: { OTTO_SESSION: `bot-${o.name}`, OTTO_SESSION_TITLE: `${o.name} bot` },
    }, {
      session: id => { this.config = this.opts.save({ session: id }); },
      activity: () => { if (!this.busy) this.begin(); }, // a turn the agent started on its own (a message it took late)
      taken: text => this.taken(text),
      text: text => {
        if (!this.busy) this.begin();
        for (const [kind, shown] of this.emit({ type: 'text', turn: this.turn, text })) {
          if (!shown) continue;
          this.answered.add(kind);
          this.shown.set(kind, [...this.shown.get(kind) ?? [], text.trim()]);
        }
      },
      tool: e => this.emit({ type: 'tool', turn: this.turn, ...e }),
      result: r => this.ended(r),
      exit: (code, err) => {
        const was = this.busy;
        const kinds = [...this.asked];
        this.inputs = [];
        this.finish();
        this.log(`${this.agentLabel} exited (${code})${was ? ' mid-turn' : ''}`);
        if (was && code !== null && code !== 143) this.say(`⚠️ ${this.agentLabel} stopped (exit ${code}).\n${err.slice(-1500)}`, kinds);
      },
    });
  }

  /** A channel's name for the bot (e.g. Telegram's @username), once it's up. */
  handle(kind: string): string | null { return this.links.get(kind)?.channel.handle ?? null; }

  /** The channels' kinds. */
  get kinds(): string[] { return [...this.links.keys()]; }

  /** Starts the tools' socket, then each channel on its own: one that can't start doesn't hold up the others or the
   * agent, and keeps trying in the background. Resolves once every channel has started or failed once; only the
   * socket failing fails it. */
  async start(): Promise<void> {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.stopped = false;
    await this.listen();
    await Promise.all([...this.links].map(([kind, l]) => this.open(kind, l)));
    this.writeStatus();
    const on = [...this.links.values()].filter(l => l.up).map(l => `${l.channel.label}${l.channel.handle ? ` ${l.channel.handle}` : ''}`);
    this.log(`${on.join(', ') || 'no channel yet'}: up; folder ${this.cwd}; session ${this.config.session || '(new)'}`);
  }

  /** Starts one channel; if it can't, tries again later, doubling the wait. A failure is logged once, when a streak
   * of them begins, and the recovery once it's over. */
  private async open(kind: string, l: Link, failures = 0): Promise<void> {
    l.retry = null;
    try {
      await l.channel.start(m => this.onMessage(kind, m).catch(e => this.log(`message: ${e.stack ?? e}`)));
    } catch (e: any) {
      if (this.stopped) return;
      const { first, max } = this.opts.retry ?? RETRY;
      const wait = Math.min(first * 2 ** failures, max);
      if (!failures) this.log(`${kind}: can't start: ${e.message}; trying again on its own (every ${Math.round(max / 1000)} s at most) while the rest runs`);
      l.retry = setTimeout(() => void this.open(kind, l, failures + 1), wait);
      return;
    }
    if (this.stopped) return l.channel.stop();
    l.up = true;
    if (failures) this.log(`${kind}: up after ${failures + 1} tries${l.channel.handle ? ` (${l.channel.handle})` : ''}`);
    if (l.channel.owned) {
      // No command menu (the user's choice): /new, /stop and /status work typed. A list registered before goes.
      await l.channel.clearCommands?.().catch(e => this.log(`commands: ${e.message}`));
      if (!this.config.channels[kind]?.owner) {
        l.pairCode = randomBytes(4).toString('hex');
        this.log(`${kind} unowned: send "/start ${l.pairCode}" to ${l.channel.handle ?? 'the bot'} to claim it`);
      }
    }
    if (failures) this.writeStatus(); // the first round writes it once, after every channel has had a go
  }

  stop(): void {
    this.stopped = true;
    for (const l of this.links.values()) {
      if (l.retry) clearTimeout(l.retry);
      l.retry = null;
      l.up = false;
      l.channel.stop();
    }
    this.agent.stop();
    this.inputs = [];
    this.finish();
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = null;
    fs.rmSync(this.socket, { force: true });
    fs.rmSync(path.join(this.dir, 'status.json'), { force: true });
  }

  /** What the CLI shows: each channel's name for the bot, and while one is unowned, its pairing code and link. */
  private writeStatus() {
    const channels = [...this.links].map(([kind, l]) => ({
      kind, handle: l.channel.handle, owned: !l.channel.owned || !!this.config.channels[kind]?.owner,
      pair: l.pairCode ? { code: l.pairCode, link: l.channel.pairLink(l.pairCode) } : null,
    }));
    const first = channels.find(c => c.pair) ?? channels[0];
    writePrivate(path.join(this.dir, 'status.json'), JSON.stringify({
      handle: first.handle, pid: process.pid, owned: channels.every(c => c.owned), pair: first.pair, channels,
    }, null, 2));
  }

  // --- Messages ----------------------------------------------------------------------------------------------------

  async onMessage(kind: string, m: Incoming): Promise<void> {
    const l = this.links.get(kind);
    if (!l) return;
    const ch = l.channel;
    const text = m.text.replace(/^(\/\w+)@\w+/, '$1'); // "/new@some_bot", as group chats send commands
    if (ch.owned) {
      const owner = this.config.channels[kind]?.owner;
      if (!owner) {
        if (l.pairCode && text === `/start ${l.pairCode}`) {
          this.config = this.opts.save({ channels: { [kind]: { owner: m.from } } });
          l.pairCode = null;
          this.writeStatus();
          this.log(`${kind} paired with ${m.from}`);
          await ch.send(m.chat, `Paired. This bot is a ${this.agentLabel} conversation on your box: just write.`);
        }
        return;
      }
      if (String(m.from) !== String(owner)) return; // anyone else: silence

      if (text === '/new' || text === '/stop') {
        const was = this.agent.running;
        this.agent.stop();
        this.inputs = [];
        this.finish();
        if (text === '/new') {
          this.config = this.opts.save({ session: null });
          for (const r of this.records.splice(0)) r.delivered?.(); // dropped with the conversation, not kept for later
          return ch.send(m.chat, '🆕 New conversation.');
        }
        return ch.send(m.chat, was ? '⏹ Stopped.' : 'Nothing running.');
      }
      if (text === '/status') {
        const state = this.busy ? 'Working' : this.agent.running ? 'Idle' : 'Not running';
        return ch.send(m.chat, `Session: ${this.config.session || '(new)'}\nFolder: ${this.cwd}\n${state}`);
      }
    }

    let prompt = m.text;
    for (const a of m.attachments) {
      const saved = await a.download(path.join(this.dir, 'files'));
      prompt += a.kind === 'photo'
        ? `\n\n[The user sent a photo, saved at ${saved}. Look at it with the Read tool.]`
        : `\n\n[The user sent a file, saved at ${saved}.]`;
    }
    if (!prompt.trim()) return;
    if (m.steer && !this.busy) return; // left with the channel, for its next message
    l.chat = m.chat;
    this.opts.channelLog?.(kind, { dir: 'in', by: m.record ? 'user (for the record)' : m.steer ? 'user (into the turn)' : 'user', text: prompt });
    if (m.record) return this.remember(kind, prompt, m.delivered);
    // Context for the turn in progress, which asks for no reply. The agent may take it only after the turn ends, as
    // a turn of its own: that one needs no reply either (ended()).
    this.steered = !!m.steer;
    if (m.steer) {
      const records = this.records.splice(0);
      this.write([...records.map(r => r.text), wrap(kind, prompt)].join('\n\n'), kind, m.chat);
      for (const r of records) r.delivered?.();
      return m.delivered?.();
    }
    this.last = kind;
    if (!this.busy) this.begin(); // otherwise it steers the turn in progress
    this.asked.add(kind);
    this.ping();
    const records = this.records.splice(0);
    this.write([...records.map(r => r.text), wrap(kind, prompt)].join('\n\n'), kind, m.chat);
    for (const r of records) r.delivered?.();
    m.delivered?.();
  }

  /** A message to the agent, from a channel's chat or the bot ("bot"), kept until the agent takes it in. */
  private write(text: string, kind: string, chat: Id | null) {
    this.inputs.push({ text, kind, chat });
    if (this.inputs.length > 50) this.inputs.shift(); // never taken (a provider that doesn't echo them)
    this.agent.write(text);
  }

  /** The agent took a message into its conversation: into the turn in progress, or starting one. */
  private taken(text: string) {
    if (!this.busy) this.begin();
    const i = this.inputs.findIndex(x => x.text === text);
    if (i < 0) return;
    const [x] = this.inputs.splice(i, 1);
    const label = this.links.get(x.kind)?.channel.label ?? x.kind;
    this.emit({ type: 'input', turn: this.turn, kind: x.kind, label, chat: x.chat });
  }

  /** A turn's event to every channel that follows turns: what each made of it. */
  private emit(e: TurnEvent): [string, boolean][] {
    const out: [string, boolean][] = [];
    for (const [kind, l] of this.links) {
      if (!l.channel.follow) continue;
      try { out.push([kind, l.channel.follow(e) === true]); } catch (err: any) { this.log(`${kind} follow: ${err.message}`); }
    }
    return out;
  }

  /** Something for the record, from a channel (or one the bot had: a voice call's lines left from before a restart):
   * it starts no turn, and goes in front of the agent's next message. */
  remember(kind: string, text: string, delivered?: () => void) {
    this.records.push({ text: wrap(kind, text), delivered });
  }

  // --- Turns -------------------------------------------------------------------------------------------------------

  private begin() {
    this.busy = true;
    this.turn++;
    this.emit({ type: 'start', turn: this.turn });
    this.asked.clear();
    this.answered.clear();
    this.reminded = false;
    if (this.typing) clearInterval(this.typing);
    this.typing = setInterval(() => this.ping(), this.opts.typingEvery ?? 4500);
  }

  /** The typing indicator, on each channel the turn has a message from (or the latest, for a turn of its own). */
  private ping() {
    for (const kind of this.asked.size ? this.asked : [this.last]) {
      const l = this.links.get(kind);
      if (l?.chat != null) l.channel.typing(l.chat).catch(() => {});
    }
  }

  private finish() {
    if (this.busy) this.emit({ type: 'end', turn: this.turn });
    // What a following channel showed goes in its log as one message, as the user saw it.
    for (const [kind, blocks] of this.shown) this.opts.channelLog?.(kind, { dir: 'out', by: `bot ${this.name} (as written)`, text: blocks.join('\n\n') });
    this.shown.clear();
    this.busy = false;
    if (this.typing) clearInterval(this.typing);
    this.typing = null;
    for (const l of this.links.values()) l.channel.idle?.();
  }

  /** The end of a turn. One that left a channel unanswered is reminded once, then the user gets a notice there. */
  private ended(r: { error: boolean; text: string }) {
    const asked = this.asked.size ? [...this.asked] : [this.last];
    if (r.error) {
      this.finish();
      return this.say(`⚠️ ${(r.text || `${this.agentLabel} failed`).slice(-1500)}`, asked);
    }
    // A turn of its own (no message started it) only has to have said something somewhere, unless it's the agent
    // taking context written into a turn that had already ended (steered), which asks for nothing.
    if (!this.asked.size && !this.answered.size && this.steered) {
      this.steered = false;
      return this.finish();
    }
    const missing = this.asked.size ? asked.filter(k => !this.answered.has(k)) : this.answered.size ? [] : asked;
    if (!missing.length) return this.finish();
    if (!this.reminded) {
      this.reminded = true;
      return this.write(reminder(missing, missing.every(k => !!this.links.get(k)?.channel.follow)), 'bot', null);
    }
    this.finish();
    const last = r.text.trim();
    this.say(`⚠️ Otto didn't reply.${last ? `\nIts last words: ${last.slice(0, 1500)}` : ''}`, missing);
  }

  private say(text: string, kinds: string[] = [this.last]) {
    for (const kind of kinds) {
      const l = this.links.get(kind);
      if (l?.chat == null) continue;
      this.opts.channelLog?.(kind, { dir: 'out', by: `bot ${this.name}`, text });
      l.channel.send(l.chat, text).catch(e => this.log(`send on ${kind}: ${e.message}`));
    }
  }

  /** A message or file on one of the bot's channels from someone else on the box (`otto send`: a scheduled run, a
   * session), to the owner's chat there. It's not part of the bot's conversation, only of the channel's log. */
  async deliver(kind: string, m: { text?: string; file?: string; caption?: string }, by: string): Promise<void> {
    const l = this.links.get(kind);
    if (!l) throw new Error(`${this.name} has no ${kind} channel`);
    if (l.chat === null) throw new Error(`${kind} has no owner yet (otto bot pair ${this.name})`);
    if (m.file) await l.channel.sendFile(l.chat, m.file, m.caption);
    else await l.channel.send(l.chat, m.text ?? '');
    this.opts.channelLog?.(kind, { dir: 'out', by, text: m.file ? m.caption : m.text, file: m.file });
    this.sentByOthers(kind, by, m.file ? `${m.caption ?? ''} [file ${path.basename(m.file)}]`.trim() : m.text ?? '');
  }

  /** The agent hears of what someone else sent the user (so it doesn't send the same again): into the turn in
   * progress, which asks for no reply, or else in front of its next message. */
  private sentByOthers(kind: string, by: string, text: string) {
    const note = `[From the bot, not the user: ${by} just sent this to the user on ${kind}; they have it, so don't `
      + `send it again: ${JSON.stringify(text.length > 1500 ? `${text.slice(0, 1500)}…` : text)}]`;
    if (!this.busy) return void this.records.push({ text: note });
    this.steered = true; // taken in after the turn ends, it's a turn that needs no reply (ended())
    this.write(note, 'bot', null);
  }

  // --- The tools' socket -------------------------------------------------------------------------------------------

  /** The channel a tool call names, or the one it means when it names none. */
  private target(kind: unknown): Link {
    if (typeof kind === 'string' && kind) {
      const l = this.links.get(kind);
      if (!l) throw new Error(`no channel "${kind}" (this bot has ${this.kinds.join(', ')})`);
      return l;
    }
    if (this.links.size === 1) return [...this.links.values()][0];
    if (this.asked.size === 1) return this.links.get([...this.asked][0])!;
    throw new Error(`name the channel: ${this.kinds.join(' or ')}`);
  }

  // The tools' requests (tools.ts): {kind: "message", channel, text} or {kind: "file", channel, path, caption?}, sent
  // to the owner's chat on that channel. The socket is this user's alone (0600, in a 0700 folder). A message the
  // channel held back as stale (channel.ts) answers 409 with what the agent should know.
  private listen(): Promise<void> {
    fs.rmSync(this.socket, { force: true });
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', d => { body += d; });
      req.on('end', async () => {
        let l: Link | null = null;
        try {
          const m = JSON.parse(body);
          l = this.target(m.channel);
          if (l.chat === null) throw new Error('no chat yet');
          // A channel showing this turn as it's written has the reply already: sent again, it would come twice.
          if (m.kind === 'message' && l.channel.following?.()) {
            return res.writeHead(400).end(`your reply in this turn is already shown on ${l.channel.label} as you write it, `
              + `so this wasn't sent (it would have reached the user twice). Write your answer as plain text instead.`);
          }
          if (m.kind === 'message') await l.channel.send(l.chat, String(m.text ?? ''), { reply: true });
          else if (m.kind === 'file') await l.channel.sendFile(l.chat, String(m.path ?? ''), m.caption);
          else throw new Error('unknown kind');
          this.opts.channelLog?.(l.channel.kind, { dir: 'out', by: `bot ${this.name}`,
            ...(m.kind === 'file' ? { file: String(m.path ?? ''), text: m.caption } : { text: String(m.text ?? '') }) });
          this.answered.add(l.channel.kind);
          res.writeHead(200).end('sent');
        } catch (e: any) {
          if (e instanceof Stale && l) {
            this.answered.add(l.channel.kind);
            return res.writeHead(409).end(e.message);
          }
          res.writeHead(400).end(e.message);
        }
      });
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socket, () => { fs.chmodSync(this.socket, 0o600); resolve(); });
    });
  }
}
