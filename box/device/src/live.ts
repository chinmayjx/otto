// This machine's chats, live: while the hub watches them (a phone has Chats open), it looks for changes every 2 s and
// says what changed over its link, so the phone doesn't ask every few seconds. Nobody watching: nothing runs.
//
//   from the relay: chats watch <limit>   watch the newest <limit> chats of each agent; a full list comes first
//                   chats unwatch         stop
//   to the relay:   chats <json>          {epoch, version, full: true, sessions, more}: the list (sessions as GET
//                                         /sessions gives them, more: some agent has older ones), or
//                                         {epoch, version, base, changed, removed, more}: what changed since version
//                                         base: the rows that are new or changed, whole, and the keys ("<agent>/<id>")
//                                         of those gone. epoch is this run's: a version means nothing in another.
//
// A check is each agent's stamp() (a few dozen file times: cli/src/sessions.ts stampAgent): an agent's chats are read
// again only when its stamp changed, when a chat was started, sent to or opened here (touch()), and every 30 s for
// what file times can't show (a provider's chats; a Remote Control server started outside Otto). claude.ai (a Claude
// app chat's title there, its archiving) is asked once per watch, after the full list went from what's on disk, and
// when the list is asked for fresh (GET /sessions?fresh=1: the app's pull to refresh); never every few seconds.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { listAgent, listedAgents, stampAgent } from '@otto/cli/sessions';

const TICK_MS = Number(process.env.OTTO_LIVE_MS) || 2000;
const FULL_MS = 30_000;

type Row = { agent: string; id: string; state: string; lastActive: number };
interface Listed { stamp: string | null; at: number; rows: Row[] }

export const keyOf = (s: { agent: string; id: string }) => `${s.agent}/${s.id}`;

/** The newest `limit` of each agent's chats, of a list newest first (0: all), and whether some agent has more. */
export function limited<T extends { agent: string }>(list: T[], limit: number): { sessions: T[]; more: boolean } {
  if (!limit) return { sessions: list, more: false };
  const taken = new Map<string, number>();
  let more = false;
  const sessions = list.filter(s => {
    const n = taken.get(s.agent) ?? 0;
    taken.set(s.agent, n + 1);
    if (n >= limit) more = true;
    return n < limit;
  });
  return { sessions, more };
}

/**
 * The chats as last read, and what watchers were told. Events: "say" (json) for each message to the relay.
 * list(agent) and stamp(agent) are cli/src/sessions.ts's, replaceable for tests.
 */
export class LiveChats extends EventEmitter {
  readonly epoch = crypto.randomBytes(4).toString('hex');
  private version = 0;
  private limit = 0;
  private lists = new Map<string, Listed>();
  private sent = new Map<string, string>();
  private sentMore = false;
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private again = false;
  private touched = false;
  private needFull = false;

  constructor(
    private log = console.log,
    private agents: () => string[] = listedAgents,
    private list: (agent: string) => Promise<Row[]> = a => listAgent(a, 0, { maxAge: Infinity }) as Promise<Row[]>,
    private stamp: (agent: string) => Promise<string | null> = stampAgent,
    private fresh: () => Promise<unknown> = () => listAgent('claude', 0, { maxAge: 0 }),
  ) { super(); }

  get watching() { return this.limit > 0; }

  /** Watch the newest `limit` of each agent's chats: the full list at once, then what changes. */
  watch(limit: number) {
    const was = this.limit;
    this.limit = Math.max(1, Math.min(limit || 50, 1000));
    if (!was) this.log(`chats: watched (${this.limit} per agent)`);
    this.needFull = true;
    if (!this.timer) {
      this.timer = setInterval(() => void this.check(), TICK_MS);
      this.timer.unref();
    }
    // The list from disk at once; then claude.ai asked, and what that changes said after
    void this.check().then(() => this.fresh()).then(() => this.touch(), e => this.log(`chats: claude.ai: ${e?.message ?? e}`));
  }

  unwatch() {
    if (!this.limit) return;
    this.limit = 0;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.log('chats: no longer watched');
  }

  /** Something changed here (a chat started, sent to, opened): every agent read again at the next check, soon. */
  touch() {
    this.touched = true;
    if (this.watching) setTimeout(() => void this.check(), 300).unref();
  }

  /** Every chat as last read (all of them, newest first), while watched and read once; else null. */
  current(): Row[] | null {
    return !this.watching || this.touched ? null : this.rows();
  }

  /** Every chat as last read, if every agent's was. */
  private rows(): Row[] | null {
    const agents = this.agents();
    if (!agents.every(a => this.lists.has(a))) return null;
    return agents.flatMap(a => this.lists.get(a)!.rows).sort((a, b) => b.lastActive - a.lastActive);
  }

  /** One check: the agents whose stamps changed read again, and what changed said. One at a time. */
  check(): Promise<void> {
    if (this.ticking) { this.again = true; return this.ticking; }
    this.ticking = (async () => {
      try {
        do {
          this.again = false;
          await this.read();
          if (this.watching) this.tell();
        } while (this.again && this.watching);
      } catch (e: any) {
        this.log(`chats: checking failed: ${e.message ?? e}`);
      } finally { this.ticking = null; }
    })();
    return this.ticking;
  }

  private async read() {
    const all = this.touched;
    this.touched = false;
    const now = Date.now(), agents = this.agents();
    for (const a of [...this.lists.keys()]) if (!agents.includes(a)) this.lists.delete(a);
    await Promise.all(agents.map(async a => {
      // The stamp before the list: a change while it's read shows at the next check
      const stamp = await this.stamp(a);
      const had = this.lists.get(a);
      if (had && !all && stamp !== null && stamp === had.stamp && now - had.at < FULL_MS) return;
      if (had && !all && stamp === null && now - had.at < FULL_MS) return;
      this.lists.set(a, { stamp, at: now, rows: await this.list(a) });
    }));
  }

  /** What changed since the watchers were told (all of it, the first time). */
  private tell() {
    const rows = this.rows();
    if (!rows) return;
    const { sessions, more } = limited(rows, this.limit);
    const now = new Map(sessions.map(s => [keyOf(s), JSON.stringify(s)]));
    if (this.needFull) {
      this.needFull = false;
      this.say({ full: true, sessions, more });
    } else {
      const changed = sessions.filter(s => this.sent.get(keyOf(s)) !== now.get(keyOf(s)));
      const removed = [...this.sent.keys()].filter(k => !now.has(k));
      if (!changed.length && !removed.length && more === this.sentMore) return;
      this.say({ base: this.version, changed, removed, more });
    }
    this.sent = now;
    this.sentMore = more;
  }

  private say(m: Record<string, unknown>) {
    this.version++;
    this.emit('say', JSON.stringify({ epoch: this.epoch, version: this.version, ...m }));
  }
}
