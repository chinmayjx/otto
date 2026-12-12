// Chats, live, for the phone: while a phone has Chats open it says so on its control connection, and the relay has
// every machine watch its chats (box/device/src/live.ts) and passes on what changes. Nobody watching: the machines
// are told to stop, and nothing runs anywhere.
//
//   phone to relay:  chats watch <limit> [<known>]   Chats is open: the newest <limit> chats of each agent, on every
//                                                    machine. known: {"<machine>": "<epoch>:<version>"}, the lists
//                                                    the phone has (kept from before): those aren't sent again
//                    chats unwatch                   Chats closed, or the app went to the background
//   relay to phone:  chats-on                        the watch is taken (an older relay says nothing: the app polls)
//                    chats <machine> <json>          {epoch, version, full: true, sessions, more}: a machine's list;
//                                                    {epoch, version, base, changed, removed, more}: what changed
//                                                    since version base (rows whole; removed: "<agent>/<id>" keys).
//                                                    A phone whose version isn't base asks again (chats watch).
//                                                    {gone: true}: the machine went offline
//   relay to device: chats watch <limit> | chats unwatch, and from it chats <json> (its own epoch and versions)
//
// The relay keeps each machine's list as last said and numbers it for the phones itself: a machine's full list (each
// watch makes one, after a claude.ai check) goes to the phones as only what changed in it.
import crypto from 'node:crypto';
import type { DevicePeer, Phone, Tunnel } from './tunnel.js';

type Row = { agent: string; id: string; [k: string]: unknown };
interface Kept { version: number; rows: Map<string, string>; more: boolean; from: { epoch: string; version: number } | null }

const keyOf = (s: Row) => `${s.agent}/${s.id}`;

export class LiveChats {
  /** This relay's run: a phone's versions from another run mean nothing. */
  readonly epoch = crypto.randomBytes(4).toString('hex');
  private watchers = new Map<Phone, number>();
  private kept = new Map<string, Kept>();
  private versions = new Map<string, number>(); // the last version given out for each machine, never reused this run
  private limit = 0;
  private tunnel: Tunnel | null = null;
  /** The hub's own readers of the lists (its Kindle pages): what each wants, and until when. */
  private holds = new Map<string, { limit: number; until: number }>();
  private holdTimer: NodeJS.Timeout | null = null;

  constructor(private log = console.log) {}

  attach(tunnel: Tunnel) {
    this.tunnel = tunnel;
    tunnel.on('line', (p: Phone, w: string[]) => {
      if (w[0] !== 'chats') return;
      if (w[1] === 'watch') {
        let known: Record<string, string> = {};
        try { known = w[3] ? JSON.parse(w.slice(3).join(' ')) : {}; } catch {}
        this.watch(p, Number(w[2]) || 50, known);
      } else if (w[1] === 'unwatch') this.unwatch(p);
    });
    tunnel.on('gone', (p: Phone) => this.unwatch(p));
    tunnel.on('device', (d: DevicePeer) => { if (this.limit) tunnel.send(d, `chats watch ${this.limit}`); });
    tunnel.on('device-gone', (d: DevicePeer) => {
      if (tunnel.devices.has(d.name) || !this.kept.delete(d.name)) return;
      this.toPhones(d.name, { gone: true });
    });
    tunnel.on('device-chats', (d: DevicePeer, json: string) => this.fromDevice(d, json));
  }

  private watch(p: Phone, limit: number, known: Record<string, string>) {
    const t = this.tunnel!;
    const first = !this.watchers.size;
    this.watchers.set(p, Math.max(1, Math.min(limit, 1000)));
    t.send(p, 'chats-on');
    if (first) this.log(`chats: watched by ${p.info.device ?? p.app}`);
    // What the relay has, at once, unless the phone has it already
    for (const [name, k] of this.kept) {
      if (known[name] !== `${this.epoch}:${k.version}`) t.send(p, `chats ${name} ${JSON.stringify(this.full(name, k))}`);
    }
    // Every machine asked afresh (its claude.ai titles too): what that changes comes as changes
    this.limit = this.wanted();
    for (const d of t.devices.values()) t.send(d, `chats watch ${this.limit}`);
  }

  /** The most chats per agent anyone watching wants: a phone, or a reader on the hub whose hold hasn't run out. */
  private wanted() {
    const now = Date.now();
    for (const [who, h] of this.holds) if (h.until <= now) this.holds.delete(who);
    return Math.max(0, ...this.watchers.values(), ...[...this.holds.values()].map(h => h.limit));
  }

  private unwatch(p: Phone) {
    if (!this.watchers.delete(p)) return;
    this.settle();
  }

  /** After a watcher left or a hold ran out: the machines told to stop, when nobody is left. */
  private settle() {
    const limit = this.wanted();
    if (limit) { this.limit = limit; return; }
    if (!this.limit) return;
    this.limit = 0;
    this.kept.clear(); // unwatched machines say nothing: what's kept would go stale
    for (const d of this.tunnel!.devices.values()) this.tunnel!.send(d, 'chats unwatch');
    this.log('chats: no longer watched');
  }

  /**
   * A reader on the hub itself (the Kindle pages, each time one asks for the list) wants the machines' lists kept for
   * ms more: the machines watch their chats as they do for a phone, and stop when the hold runs out with nobody else
   * watching. True when the watch had to start: the lists are on their way (lists() fills as they come).
   */
  hold(who: string, limit: number, ms: number): boolean {
    const t = this.tunnel;
    if (!t) return false;
    const was = this.limit;
    this.holds.set(who, { limit: Math.max(1, Math.min(limit, 1000)), until: Date.now() + ms });
    this.limit = this.wanted();
    if (this.limit > was) {
      if (!was) this.log(`chats: watched by ${who}`);
      for (const d of t.devices.values()) t.send(d, `chats watch ${this.limit}`);
    }
    this.arm();
    return !was;
  }

  /** A timer for when the next hold runs out. */
  private arm() {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    if (!this.holds.size) return;
    const next = Math.min(...[...this.holds.values()].map(h => h.until)) - Date.now();
    this.holdTimer = setTimeout(() => { this.settle(); this.arm(); }, Math.max(next, 0) + 50);
    this.holdTimer.unref();
  }

  /**
   * The lists as kept now: a stamp that changes when any of them does (so a reader can be told "nothing changed" in a
   * few bytes), and each machine's chats, newest first.
   */
  lists(): { stamp: string; machines: { name: string; sessions: Row[]; more: boolean }[] } {
    const names = [...this.kept.keys()].sort();
    return {
      stamp: `${this.epoch}:${names.map(n => `${n}.${this.kept.get(n)!.version}`).join(',')}`,
      machines: names.map(n => { const f = this.full(n, this.kept.get(n)!); return { name: n, sessions: f.sessions, more: f.more }; }),
    };
  }

  /** Which machines' lists are kept now. */
  has(name: string) { return this.kept.has(name); }

  private fromDevice(d: DevicePeer, json: string) {
    if (!this.limit) return;
    let m: any;
    try { m = JSON.parse(json); } catch { return; }
    if (typeof m?.epoch !== 'string' || typeof m.version !== 'number') return;
    let k = this.kept.get(d.name);
    let rows: Map<string, string>;
    if (m.full) {
      if (!Array.isArray(m.sessions)) return;
      rows = new Map(m.sessions.map((s: Row) => [keyOf(s), JSON.stringify(s)]));
    } else {
      // A change to a list the relay doesn't have (missed, or from before a restart): the machine's full list, please
      if (!k || !k.from || k.from.epoch !== m.epoch || k.from.version !== m.base || !Array.isArray(m.changed) || !Array.isArray(m.removed)) {
        this.tunnel!.send(d, `chats watch ${this.limit}`);
        return;
      }
      rows = new Map(k.rows);
      for (const s of m.changed as Row[]) rows.set(keyOf(s), JSON.stringify(s));
      for (const key of m.removed as string[]) rows.delete(key);
    }
    const more = !!m.more;
    const from = { epoch: m.epoch, version: m.version };
    if (!k) {
      k = { version: this.next(d.name), rows, more, from };
      this.kept.set(d.name, k);
      return this.toPhones(d.name, this.full(d.name, k));
    }
    const changed = [...rows].filter(([key, s]) => k!.rows.get(key) !== s).map(([, s]) => JSON.parse(s));
    const removed = [...k.rows.keys()].filter(key => !rows.has(key));
    k.from = from;
    if (!changed.length && !removed.length && more === k.more) return;
    const base = k.version;
    k.version = this.next(d.name);
    k.rows = rows;
    k.more = more;
    this.toPhones(d.name, { epoch: this.epoch, version: k.version, base, changed, removed, more });
  }

  private next(name: string) {
    const v = (this.versions.get(name) ?? 0) + 1;
    this.versions.set(name, v);
    return v;
  }

  private full(name: string, k: Kept) {
    const sessions = [...k.rows.values()].map(s => JSON.parse(s)).sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0));
    return { epoch: this.epoch, version: k.version, full: true, sessions, more: k.more };
  }

  private toPhones(name: string, m: unknown) {
    const line = `chats ${name} ${JSON.stringify(m)}`;
    for (const p of this.watchers.keys()) this.tunnel!.send(p, line);
  }
}
