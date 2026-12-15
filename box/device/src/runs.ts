// Headless runs on this machine, for the hub's scheduler (box/bots/src/schedules/runner.ts): a schedule aimed at a
// device is run here as a fresh agent session with no chat (cli/src/headless.ts: `claude -p`, `codex exec`), not as
// a new chat in the user's list. The hub keeps the clock (when a run is due, how long it may take); this machine
// does the work and answers how it went.
//
//   POST /runs               {id, schedule, prompt, cwd?, agent?, model?, timeoutMs, env?}: starts it; {id, status}
//   GET  /runs/<id>          {id, schedule, status: running|ok|failed|timeout, started, ended?, session?, transcript?,
//                            result?}: the agent's last words, or what went wrong
//   POST /runs/<id>/stop     stops it (its time is up at the hub, or the hub is stopping)
//
// Each run is kept in ~/.local/state/otto/runs/: <id>.json (the answer above) and <id>.log (the agent's output). A
// run that was going when this process stopped is answered as failed: nothing here picks a run up again.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS, type Launcher, type Running } from '@otto/cli/headless';
import { expand } from './config.js';

export interface RunState {
  id: string;
  schedule: string;
  status: 'running' | 'ok' | 'failed' | 'timeout';
  started: string;
  ended?: string;
  session?: string;
  transcript?: string;
  result?: string;
}

const ID = /^[\w-]{1,40}$/;
const MAX_MS = 6 * 3600_000;
/** Runs kept on disk: older ones go when a new one starts. */
const KEEP = 200;

export class Runs {
  private going = new Map<string, Running>();

  constructor(private log: (m: string) => void, private dir = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'otto', 'runs'),
    private agents: Record<string, Launcher> = AGENTS) {}

  private file(id: string) { return path.join(this.dir, `${id}.json`); }

  private save(s: RunState) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file(s.id), JSON.stringify(s) + '\n', { mode: 0o600 });
  }

  /** Starts a run. Throws with a status (400, 409) when it can't. */
  start(b: any): RunState {
    if (typeof b?.id !== 'string' || !ID.test(b.id)) throw status(400, 'id, please (letters, digits, - and _)');
    if (typeof b.prompt !== 'string' || !b.prompt.trim()) throw status(400, 'prompt, please');
    if (this.get(b.id)) throw status(409, `run ${b.id} was started already`);
    const launch = this.agents[b.agent ?? 'claude'];
    if (!launch) throw status(400, `no agent "${b.agent}" here (known: ${Object.keys(this.agents).join(', ')})`);
    const cwd = expand(typeof b.cwd === 'string' && b.cwd ? b.cwd : '~');
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw status(400, `no folder ${cwd} here`);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(b.env ?? {})) if (/^OTTO_[A-Z_]+$/.test(k) && typeof v === 'string') env[k] = v;
    const s: RunState = { id: b.id, schedule: String(b.schedule ?? ''), status: 'running', started: new Date().toISOString() };
    this.prune();
    this.save(s);
    const handle = launch({
      prompt: b.prompt, cwd, model: typeof b.model === 'string' && b.model ? b.model : undefined,
      log: path.join(this.dir, `${b.id}.log`), timeoutMs: Math.min(Math.max(10_000, Number(b.timeoutMs) || 30 * 60_000), MAX_MS), env,
    });
    this.going.set(b.id, handle);
    this.log(`runs: ${s.schedule || 'a run'} ${b.id} started (${b.agent ?? 'claude'}, in ${cwd})`);
    handle.done.then(o => {
      this.going.delete(b.id);
      this.save({ ...s, status: o.status, ended: new Date().toISOString(), session: o.session, transcript: o.transcript, result: o.result?.slice(0, 2000) });
      this.log(`runs: ${s.schedule || 'a run'} ${b.id} ${o.status} after ${Math.round((Date.now() - Date.parse(s.started)) / 1000)} s`);
    });
    return s;
  }

  get(id: string): RunState | null {
    if (!ID.test(id)) return null;
    let s: RunState;
    try { s = JSON.parse(fs.readFileSync(this.file(id), 'utf8')); } catch { return null; }
    if (s.status === 'running' && !this.going.has(id)) {
      return { ...s, status: 'failed', result: "this machine's Otto restarted while the run was going; it was not picked up again" };
    }
    return s;
  }

  /** Stops a run that's going; whether there was one. */
  stop(id: string): boolean {
    const h = this.going.get(id);
    if (h) h.stop();
    return !!h;
  }

  stopAll() { for (const h of this.going.values()) h.stop(); }

  private prune() {
    let files: string[];
    try { files = fs.readdirSync(this.dir).filter(f => f.endsWith('.json')); } catch { return; }
    if (files.length < KEEP) return;
    const byAge = files.map(f => ({ f, t: fs.statSync(path.join(this.dir, f)).mtimeMs })).sort((a, b) => a.t - b.t);
    for (const { f } of byAge.slice(0, files.length - KEEP + 1)) {
      const id = f.slice(0, -5);
      if (this.going.has(id)) continue;
      for (const x of [f, `${id}.log`]) try { fs.rmSync(path.join(this.dir, x)); } catch {}
    }
  }
}

function status(code: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status: code });
}
