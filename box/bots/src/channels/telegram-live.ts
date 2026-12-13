// Telegram showing the agent's reply to a Telegram message as it's written: one message per turn, the first block
// sent as a new message (that's the notification that it started answering), every later block added by editing it
// (edits don't notify). Text past Telegram's limit goes on in a new message, sent without a notification. While a
// tool has run longer than a while, the message's last line says so ("working: Bash · 45 s"), until it ends. When a
// message from another channel cuts into the turn, a closing line says so and the message stops following. When the
// turn ends a while after it started answering, the phone gets a notification that it's finished (finished()).
import { html } from './telegram-html.js';
import type { Id } from '../channel.js';

const LIMIT = 4000; // Telegram's message limit is 4096 characters; leaves room for the last line
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export interface LiveOptions {
  /** A Bot API call. */
  call: (method: string, body: unknown) => Promise<any>;
  log: (m: string) => void;
  /** How long a tool runs before the message shows it (ms). */
  progressAfter: number;
  /** The least time between two edits of the chat's messages (ms): Telegram allows about one a second. */
  editEvery: number;
  /** How often the tool line's seconds are brought up to date (ms). */
  tick: number;
}

/** Text in pieces that fit a message, cut at paragraph breaks where possible. A cut inside a ``` code block closes it
 * at the end of one piece and opens it again at the start of the next, so each piece's HTML stays whole. Appending
 * text never moves a cut already made: only the last piece grows. */
export function pieces(text: string, limit = LIMIT): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n\n', limit);
    if (cut < limit / 2) cut = rest.lastIndexOf('\n', limit);
    if (cut < limit / 2) cut = limit;
    const piece = rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\n+/, '');
    // An odd number of fences: the last one opened a block that the cut leaves open.
    const fences = piece.match(/^```.*$/gm) ?? [];
    if (fences.length % 2) {
      out.push(`${piece}\n\`\`\``);
      rest = `${fences.at(-1)}\n${rest}`;
    } else out.push(piece);
  }
  out.push(rest);
  return out;
}

const toolName = (name: string) => name.replace(/^mcp__.+?__/, ''); // an MCP tool by its own name

/** One turn's reply in one chat. */
export class Live {
  private blocks: string[] = [];
  private msgs: { id: number | null; shown: string }[] = [];
  private tools = new Map<string, { name: string; detail?: string; since: number }>();
  private closing: string | null = null;
  private ticker: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;
  private dirty = false;
  private last = 0;
  private done = false;
  private settle: (() => void) | null = null;
  /** When the first message went out (ms), once it has. */
  firstAt: number | null = null;
  /** When the turn ended for it (ms). */
  endedAt = 0;

  constructor(readonly turn: number, readonly chat: Id, private o: LiveOptions) {}

  /** The last block of text so far. */
  get lastText(): string { return this.blocks.at(-1) ?? ''; }

  text(t: string) {
    if (this.done) return;
    this.blocks.push(t.trim());
    this.schedule();
  }

  tool(e: { id: string; name: string; phase: 'start' | 'end'; detail?: string }) {
    if (this.done) return;
    if (e.phase === 'start') this.tools.set(e.id, { name: toolName(e.name), detail: e.detail, since: Date.now() });
    else if (!this.tools.delete(e.id)) return;
    if (this.tools.size && !this.ticker) this.ticker = setInterval(() => this.schedule(), this.o.tick);
    if (!this.tools.size && this.ticker) { clearInterval(this.ticker); this.ticker = null; }
    this.schedule();
  }

  /** The turn is over for this message: it ended, or (with a closing line) another channel's message cut in.
   * Resolves once the chat shows all of it. */
  end(closing?: string): Promise<void> {
    if (this.done) return Promise.resolve();
    if (closing && this.msgs.length) this.closing = closing;
    this.done = true;
    this.endedAt = Date.now();
    this.tools.clear();
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    const settled = new Promise<void>(r => { this.settle = r; });
    this.schedule();
    return settled;
  }

  stop() {
    this.done = true;
    this.settle?.();
    this.settle = null;
    if (this.ticker) clearInterval(this.ticker);
    if (this.timer) clearTimeout(this.timer);
    this.ticker = this.timer = null;
  }

  /** The tool line: the longest-running tool, once it has run long enough. */
  private status(): string | null {
    if (this.closing) return this.closing;
    let oldest: { name: string; detail?: string; since: number } | null = null;
    for (const t of this.tools.values()) if (!oldest || t.since < oldest.since) oldest = t;
    if (!oldest) return null;
    const secs = Math.floor((Date.now() - oldest.since) / 1000);
    if (secs * 1000 < this.o.progressAfter) return null;
    const detail = oldest.detail ? ` (${oldest.detail.length > 60 ? `${oldest.detail.slice(0, 59)}…` : oldest.detail})` : '';
    return `working: ${oldest.name}${detail} · ${secs} s`;
  }

  private schedule() {
    if (this.flushing || this.timer) { this.dirty = true; return; }
    const wait = Math.max(0, this.last + this.o.editEvery - Date.now());
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, wait);
  }

  private async flush() {
    this.flushing = true;
    this.dirty = false;
    try { await this.sync(); } catch (e: any) { this.o.log(`live reply: ${e.message}`); }
    this.last = Date.now();
    this.flushing = false;
    if (this.dirty) this.schedule();
    else if (this.done && !this.timer) { this.settle?.(); this.settle = null; }
  }

  /** Brings the chat's messages up to what the reply is now: new ones sent, changed ones edited. */
  private async sync() {
    const status = this.status();
    const body = pieces(this.blocks.join('\n\n'));
    if (body.length === 1 && !body[0] && !status) return; // nothing to show yet
    for (let i = 0; i < body.length; i++) {
      const last = i === body.length - 1;
      const md = body[i];
      const line = last && status ? `<i>${esc(status)}</i>` : '';
      const text = [md ? html(md) : '', line].filter(Boolean).join('\n\n');
      const plain = [md, last && status ? status : ''].filter(Boolean).join('\n\n');
      const m = this.msgs[i] ??= { id: null, shown: '' };
      if (m.shown === text) continue;
      if (m.id === null) {
        const r = await this.call('sendMessage', { chat_id: this.chat, link_preview_options: { is_disabled: true },
          ...(i ? { disable_notification: true } : {}) }, text, plain);
        m.id = r.message_id;
        this.firstAt ??= Date.now();
      } else {
        await this.call('editMessageText', { chat_id: this.chat, message_id: m.id, link_preview_options: { is_disabled: true } }, text, plain);
      }
      m.shown = text;
    }
  }

  /** A send or edit as HTML, else (Telegram couldn't parse it) as plain text. "Not modified" is no error. Too many
   * requests waits as long as Telegram asks, once. */
  private async call(method: string, base: Record<string, unknown>, text: string, plain: string): Promise<any> {
    const go = (body: unknown) => this.o.call(method, body).catch(async (e: Error) => {
      const wait = e.message.match(/retry after (\d+)/i);
      if (!wait) throw e;
      await new Promise(r => setTimeout(r, Number(wait[1]) * 1000));
      return this.o.call(method, body);
    });
    try {
      return await go({ ...base, text, parse_mode: 'HTML' });
    } catch (e: any) {
      if (/not modified/i.test(e.message)) return {};
      if (!/parse entities|can't parse/i.test(e.message)) throw e;
      this.o.log(`html: ${e.message}`);
      return go({ ...base, text: plain }).catch((e2: Error) => { if (/not modified/i.test(e2.message)) return {}; throw e2; });
    }
  }
}
