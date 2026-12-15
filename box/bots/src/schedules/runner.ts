// The scheduler, inside otto-bots: every few seconds it reads the schedules (store.ts) and starts a run for each one
// that has come due, a fresh headless agent session with the schedule's prompt (agents.ts). A run reaches the user, if
// it wants to, by `otto send`; nothing goes into any bot's conversation. Guards: a schedule whose last run is still
// going skips (recorded as skipped); a run past its time is stopped; a time missed by more than a few minutes (the
// box was off) is recorded as missed, not run late; three failed runs in a row bring one phone notification.
import { expand } from '../config.js';
import { AGENTS, type Launcher, type Running } from './agents.js';
import * as store from './store.js';
import type { Run, Schedule } from './store.js';
import { describe, next } from './when.js';

/** How late a run may still start (otto-bots restarting at the time it was due). */
const GRACE_MS = 5 * 60_000;
const DEFAULT_TIMEOUT_MIN = 30;

export interface SchedulerDeps {
  /** The user's time zone, for every schedule. */
  timezone: string;
  log(m: string): void;
  /** A phone notification, for a schedule that keeps failing. */
  notify(text: string): Promise<void>;
  agents?: Record<string, Launcher>;
  now?: () => number;
  /** How often to look (ms). */
  every?: number;
  /** The relay's API (http://127.0.0.1:<port>), for schedules aimed at a device. */
  relay?: string;
  /** Tells the user something (a schedule that couldn't run), on the channel the config says. */
  tell?(text: string): Promise<void>;
  /** Wakes a device that's down; what happened. Throws when it can't. */
  wake?(device: string): Promise<string>;
  /** How long to wait for a woken device to link (ms). */
  wakeWaitMs?: number;
  /** How often a device is asked how its run is going (ms). */
  pollMs?: number;
}

export interface ScheduleView extends Schedule {
  name: string;
  /** In words: "weekdays at 08:00". */
  description: string;
  next: string | null;
  running: boolean;
  last: Run | null;
}

export class Scheduler {
  private going = new Map<string, { run: Run; handle: Running }>();
  private timer: NodeJS.Timeout | null = null;
  private now: () => number;

  constructor(private d: SchedulerDeps) {
    this.now = d.now ?? Date.now;
  }

  get timezone() { return this.d.timezone; }

  start() {
    // Runs left going on a device when this last stopped: asked again how they went
    for (const name of store.names()) {
      try {
        const s = store.load(name);
        const last = store.runs(name).at(-1);
        if (s?.device && !s.chat && !s.chatName && last?.status === 'running' && !this.going.has(name)) this.dispatch(name, s, last, true);
      } catch (e: any) { this.log(name, `couldn't pick its run up again: ${e.message}`); }
    }
    this.tick();
    this.timer = setInterval(() => this.tick(), this.d.every ?? 15_000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const g of this.going.values()) g.handle.stop();
  }

  /** Starts what has come due. */
  tick() {
    const now = this.now();
    for (const name of store.names()) {
      let s: Schedule | null;
      try { s = store.load(name); } catch { continue; }
      if (!s || s.paused) continue;
      let due: number | null;
      try { due = next(s, Math.max(s.since, store.fired(name) ?? 0), this.d.timezone); } catch (e: any) {
        this.log(name, `can't work out when: ${e.message}`);
        continue;
      }
      if (due === null || due > now) continue;
      // The latest time it came due (a schedule that missed several, the box being off, runs once at most).
      for (let t = next(s, due, this.d.timezone); t !== null && t <= now; t = next(s, t, this.d.timezone)) due = t;
      store.setFired(name, due);
      if (now - due > GRACE_MS) {
        const at = new Date(due).toISOString();
        this.log(name, `missed the run due at ${at}`);
        store.record({ id: runId(due), schedule: name, trigger: 'time', started: at, ended: at, status: 'missed', result: 'the box was off, or otto-bots wasn\'t running, at that time' });
        continue;
      }
      this.fire(name, s, 'time');
    }
  }

  /** Runs a schedule now (otto schedule run, the app's Run now). */
  runNow(name: string): Run {
    const s = store.load(name);
    if (!s) throw new Error(`no schedule "${name}"`);
    return this.fire(name, s, 'now');
  }

  private fire(name: string, s: Schedule, trigger: Run['trigger']): Run {
    const started = this.now();
    const run: Run = { id: runId(started), schedule: name, trigger, started: new Date(started).toISOString(), status: 'running' };
    if (this.going.has(name)) {
      this.log(name, 'skipped: the last run is still going');
      const skipped: Run = { ...run, status: 'skipped', ended: run.started, result: `run ${this.going.get(name)!.run.id} was still going` };
      store.record(skipped);
      return skipped;
    }
    if (s.device) return this.dispatch(name, s, run);
    const launch = (this.d.agents ?? AGENTS)[s.agent ?? 'claude'];
    if (!launch) {
      const failed: Run = { ...run, status: 'failed', ended: run.started, result: `unknown agent "${s.agent}" (known: ${Object.keys(this.d.agents ?? AGENTS).join(', ')})` };
      store.record(failed);
      return failed;
    }
    store.record(run);
    const minutes = s.timeout ?? DEFAULT_TIMEOUT_MIN;
    const handle = launch({
      prompt: `${this.preamble(name, run.id, started)}\n\n${s.prompt}`,
      cwd: expand(s.cwd || '~/code'),
      model: s.model,
      log: store.logOf(name, run.id),
      timeoutMs: minutes * 60_000,
      env: {
        OTTO_SESSION: `schedule-${name}`, OTTO_SESSION_TITLE: `schedule ${name}`,
        OTTO_SCHEDULE: name, OTTO_SCHEDULE_RUN: run.id, OTTO_SENDER: `schedule ${name} (run ${run.id})`,
      },
    });
    this.going.set(name, { run, handle });
    this.log(name, `run ${run.id} started (${trigger}, ${s.agent ?? 'claude'})`);
    handle.done.then(o => {
      this.going.delete(name);
      const done: Run = { ...run, ended: new Date(this.now()).toISOString(), status: o.status, session: o.session, transcript: o.transcript,
        result: o.result?.slice(0, 2000) };
      store.record(done);
      this.log(name, `run ${run.id} ${o.status} after ${Math.round((this.now() - started) / 1000)} s`);
      if (o.status !== 'ok') this.warn(name);
    });
    return run;
  }

  /**
   * A schedule aimed at a device, through the relay. A device that's down is woken when it can be, and waited for;
   * otherwise the run fails and the user is told. Then one of:
   * - no chat named (the usual): the device runs the prompt itself, headless, with no chat in the user's list; this
   *   side waits for how it went, and the run is what the agent made of it (ok, failed, timeout).
   * - `chat`: a message to that chat; `chatName`: a new chat of that name. The run is "ok" once the device has the
   *   work: what the chat does after is its own (it reaches the user with otto send).
   */
  private dispatch(name: string, s: Schedule, run: Run, resumed = false): Run {
    if (!resumed) store.record(run);
    let stopped = false;
    this.going.set(name, { run, handle: { stop: () => { stopped = true; }, done: new Promise(() => {}) } as unknown as Running });
    const device = s.device!;
    const finish = (status: Run['status'], result: string, session?: string, transcript?: string) => {
      this.going.delete(name);
      store.record({ ...run, ended: new Date(this.now()).toISOString(), status, result: result.slice(0, 2000), session, transcript });
      this.log(name, `run ${run.id} ${status}: ${result.split('\n')[0].slice(0, 160)}`);
    };
    const api = async (method: string, p: string, body?: unknown) => {
      const r = await fetch(`${this.d.relay ?? 'http://127.0.0.1:9334'}${p}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await r.text();
      if (!r.ok) throw new Error(text.trim() || `${p}: HTTP ${r.status}`);
      try { return JSON.parse(text); } catch { return text; }
    };
    const at = `/devices/${encodeURIComponent(device)}`;
    const timeoutMs = (s.timeout ?? DEFAULT_TIMEOUT_MIN) * 60_000;
    // The device is asked how its run went until it ends or its time is up. When this scheduler is stopping (the
    // assistant updating), the run is left going there and its record left "running": the next start picks it up.
    const watch = async (note: string) => {
      const poll = this.d.pollMs ?? 10_000;
      const until = Date.parse(run.started) + timeoutMs + Math.max(60_000, 3 * poll);
      let misses = 0;
      for (;;) {
        await new Promise(r => setTimeout(r, poll));
        if (stopped) return;
        if (this.now() > until) {
          await api('POST', `${at}/runs/${run.id}/stop`).catch(() => {});
          finish('timeout', `${note}no end within ${Math.round(timeoutMs / 60_000)} min on ${device}: stopped`);
          return this.warn(name);
        }
        let r: any;
        try { r = await api('GET', `${at}/runs/${run.id}`); misses = 0; } catch (e: any) {
          // The device, or the way to it, gone for a moment (the relay restarting): asked again, for a few minutes
          if (++misses * poll < 5 * 60_000) continue;
          throw new Error(`${device} stopped answering about the run: ${e.message}`);
        }
        if (r.status === 'running') continue;
        finish(r.status, `${note}${r.result ?? ''}`, r.session, r.transcript ? `${device}:${r.transcript}` : undefined);
        if (r.status !== 'ok') this.warn(name);
        return;
      }
    };
    const failed = (e: any) => {
      finish('failed', String(e.message ?? e));
      const why = `Schedule "${name}" couldn't run on ${device}: ${e.message}`;
      (this.d.tell ?? this.d.notify)(why).catch(err => this.log(name, `couldn't tell the user: ${err.message}`));
    };
    if (resumed) {
      this.log(name, `run ${run.id} was going on ${device} when this stopped: asking how it went`);
      watch('').catch(failed);
      return run;
    }
    (async () => {
      let d = await api('GET', `/devices/${encodeURIComponent(device)}`);
      let woke = '';
      if (d.state !== 'online') {
        if (s.wake === false || !this.d.wake) throw new Error(`${device} is offline (last seen ${d.lastSeen ?? 'never'})`);
        woke = await this.d.wake(device);
        this.log(name, `${device} was down: ${woke}; waiting for it to link`);
        const until = this.now() + (this.d.wakeWaitMs ?? 5 * 60_000);
        while (d.state !== 'online' && this.now() < until && !stopped) {
          await new Promise(r => setTimeout(r, 10_000));
          d = await api('GET', `/devices/${encodeURIComponent(device)}`);
        }
        if (d.state !== 'online') throw new Error(`${device} was down; ${woke}, but it didn't come online within ${Math.round((this.d.wakeWaitMs ?? 300_000) / 60_000)} min`);
      }
      const text = `${this.preamble(name, run.id, Date.parse(run.started))}\n\n${s.prompt}`;
      const note = woke ? `woke ${device} (${woke}); ` : '';
      if (s.chat || s.chatName) {
        const r = s.chat
          ? await api('POST', `${at}/sessions/send`, { chat: s.chat, text })
          : await api('POST', `${at}/sessions`, { text, cwd: s.cwd, name: s.chatName, model: s.model });
        return finish('ok', `${note}${s.chat ? 'sent to' : 'started'} ${r.name ?? r.id} on ${device}: ${r.detail ?? ''}`, r.id);
      }
      // No chat asked for: the device runs it itself, headless (box/device/src/runs.ts). This side keeps the clock;
      // the device stops the agent at the same limit.
      try {
        await api('POST', `${at}/runs`, {
          id: run.id, schedule: name, prompt: text, cwd: s.cwd, agent: s.agent, model: s.model, timeoutMs,
          env: { OTTO_SESSION: `schedule-${name}`, OTTO_SESSION_TITLE: `schedule ${name}`, OTTO_SCHEDULE: name, OTTO_SCHEDULE_RUN: run.id, OTTO_SENDER: `schedule ${name} (run ${run.id})` },
        });
      } catch (e: any) {
        if (!/HTTP 404|not found|GET or POST/i.test(String(e.message))) throw e;
        // An Otto there from before it took runs: a new chat, as it always was
        const r = await api('POST', `${at}/sessions`, { text, cwd: s.cwd, name: `schedule ${name}`, model: s.model });
        return finish('ok', `${note}started ${r.name ?? r.id} on ${device} (its Otto is too old to run without a chat): ${r.detail ?? ''}`, r.id);
      }
      this.log(name, `run ${run.id} started on ${device}`);
      await watch(note);
    })().catch(failed);
    return run;
  }

  /** What the run is told before the schedule's prompt. */
  private preamble(name: string, id: string, at: number): string {
    const when = new Intl.DateTimeFormat('en-GB', { timeZone: this.d.timezone, dateStyle: 'full', timeStyle: 'short' }).format(at);
    return `[Scheduled run of "${name}" (run ${id}), ${when} (${this.d.timezone}). Nobody is watching this session. `
      + 'To reach the user, use `otto send` (otto send telegram|otto_voice|notify "…", see `otto help`), on whichever '
      + 'channel the task calls for. If nothing is worth telling them, say nothing and end.]';
  }

  /** One notification when a schedule has just failed three times in a row. */
  private warn(name: string) {
    const done = store.runs(name).filter(r => r.status !== 'running' && r.status !== 'skipped' && r.status !== 'missed');
    const bad = (r?: Run) => !!r && (r.status === 'failed' || r.status === 'timeout');
    const n = done.length;
    if (!(bad(done[n - 1]) && bad(done[n - 2]) && bad(done[n - 3]) && !bad(done[n - 4]))) return;
    const last = (done[n - 1].result ?? '').split('\n')[0].slice(0, 200);
    this.d.notify(`Schedule "${name}" failed 3 times in a row${last ? `: ${last}` : ''}. See otto schedule runs ${name}.`)
      .catch(e => this.log(name, `couldn't notify: ${e.message}`));
  }

  view(name: string): ScheduleView | null {
    const s = store.load(name);
    if (!s) return null;
    let nextAt: number | null = null, description = '';
    try {
      description = describe(s);
      nextAt = s.paused ? null : next(s, Math.max(s.since, store.fired(name) ?? 0, this.now() - GRACE_MS), this.d.timezone);
    } catch (e: any) { description = `invalid: ${e.message}`; }
    const runs = store.runs(name);
    return { name, ...s, description, next: nextAt === null ? null : new Date(nextAt).toISOString(), running: this.going.has(name), last: runs[runs.length - 1] ?? null };
  }

  views(): ScheduleView[] {
    return store.names().map(n => this.view(n)).filter((v): v is ScheduleView => v !== null);
  }

  private log(name: string, m: string) { this.d.log(`schedule ${name}: ${m}`); }
}

/** A run's id: when it started, short, and two random letters (a skipped run starts at the same moment). */
const runId = (t: number) => `r${t.toString(36)}${Math.random().toString(36).slice(2, 4)}`;
