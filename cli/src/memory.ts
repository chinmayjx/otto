// `otto memory`: every agent's memory, on every machine, read where it is: Claude Code's, Codex's and Antigravity's,
// each kept its own way (adapters/<agent>/memory.mjs lists it as envelopes and shows a memory as written). Otto keeps
// no memory of its own, only a log of changes, so each agent can keep its memory in step with the others':
//
// - An agent that saves, changes or forgets something worth sharing (about the user, their setup, how they work, a
//   project) logs it: `otto memory log --as <agent> --ref <ref> "what changed"`, here, on its own machine. It logs
//   only what it learned itself, never what it took from another agent's memory, so nothing goes round in circles.
// - To catch up, an agent reads the log since it last did (`otto memory changes --as <agent>`: every machine's, but
//   its own entries), pulls the memories those entries point at (`otto memory show <ref>`), puts what matters in its
//   own memory, and says it's done (`otto memory synced --as <agent>`).
//
// The log: ~/.config/otto/memory/log.jsonl on each machine (its own agents' entries); how far each agent here has read
// every machine's log: synced.json beside it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type Config, OttoError, configFile, relay } from './lib.js';
import { listDevices } from './devices.js';

export interface Memory {
  ref: string; title: string; kind?: string; scope: 'global' | 'project'; project?: string; updated: number; path?: string;
  agent: string; device?: string;
}

export interface Change {
  id: string; at: number; agent: string; machine: string; op: 'saved' | 'removed'; ref: string; note: string;
  title?: string; scope?: string; project?: string;
}

const ADAPTERS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../adapters');
export const MEMORY_AGENTS = ['claude', 'codex', 'antigravity'];

interface Reader { list(): Omit<Memory, 'agent'>[]; show(id: string): string }
const reader = (agent: string): Promise<Reader> => {
  if (!MEMORY_AGENTS.includes(agent)) throw new OttoError(`no memory reader for "${agent}" (there are: ${MEMORY_AGENTS.join(', ')})`);
  return import(pathToFileURL(path.join(ADAPTERS, agent, 'memory.mjs')).href);
};

const dir = () => path.join(path.dirname(configFile()), 'memory');
const logFile = () => path.join(dir(), 'log.jsonl');
const syncFile = () => path.join(dir(), 'synced.json');
const here = (config: Config) => config.machine ?? os.hostname();

/** This machine's memories: every agent's, or one's. */
export async function listMemories(agent?: string): Promise<Memory[]> {
  const out: Memory[] = [];
  for (const a of agent ? [agent] : MEMORY_AGENTS) {
    try { out.push(...(await reader(a)).list().map(m => ({ ...m, agent: a }))); } catch (e) { if (agent) throw e; }
  }
  return out.sort((x, y) => y.updated - x.updated);
}

/** One memory here, as its agent wrote it. ref: <agent>:<its id>. */
export async function showMemory(ref: string): Promise<string> {
  const i = ref.indexOf(':');
  if (i < 1) throw new OttoError(`a ref looks like claude:<folder>/<file>.md (otto memory list): not ${ref}`);
  return (await reader(ref.slice(0, i))).show(ref.slice(i + 1));
}

/** This machine's memories whose title or text has every word of q. */
export async function searchMemories(q: string, agent?: string): Promise<(Memory & { snippet?: string })[]> {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const out: (Memory & { snippet?: string })[] = [];
  for (const m of await listMemories(agent)) {
    let text = '';
    try { text = await showMemory(m.ref); } catch {}
    const hay = `${m.title}\n${text}`.toLowerCase();
    if (!words.every(w => hay.includes(w))) continue;
    const at = hay.indexOf(words[0]);
    out.push({ ...m, snippet: hay.slice(Math.max(0, at - 60), at + 120).replace(/\s+/g, ' ').trim() });
  }
  return out;
}

/** This machine's log, oldest first; since: after that time. */
export function readLog(since = 0): Change[] {
  let t = '';
  try { t = fs.readFileSync(logFile(), 'utf8'); } catch { return []; }
  return t.split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l) as Change]; } catch { return []; } })
    .filter(c => c.at > since);
}

/** A change to an agent's memory here, in the log (only what it learned itself: never what it took from another's). */
export async function logChange(config: Config, o: { agent: string; ref: string; note: string; op?: string }): Promise<Change> {
  if (!MEMORY_AGENTS.includes(o.agent)) throw new OttoError(`--as: one of ${MEMORY_AGENTS.join(', ')}`);
  if (!o.ref.startsWith(`${o.agent}:`)) throw new OttoError(`log changes to your own memory only (a ${o.agent}:… ref); what you took from another agent's isn't logged again`);
  if (!o.note.trim()) throw new OttoError('what changed, please: otto memory log --as A --ref R "what changed"');
  const op = o.op === 'removed' ? 'removed' : 'saved';
  const m = op === 'saved' ? (await listMemories(o.agent)).find(x => x.ref === o.ref) : undefined;
  if (op === 'saved' && !m) throw new OttoError(`no memory ${o.ref} here (otto memory list --agent ${o.agent}); --op removed for one that's gone`);
  const c: Change = {
    id: `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`, at: Date.now(), agent: o.agent, machine: here(config),
    op, ref: o.ref, note: o.note.trim(), ...(m ? { title: m.title, scope: m.scope, ...(m.project ? { project: m.project } : {}) } : {}),
  };
  fs.mkdirSync(dir(), { recursive: true });
  fs.appendFileSync(logFile(), JSON.stringify(c) + '\n');
  return c;
}

type Cursors = Record<string, Record<string, number>>; // agent here → machine → the last entry it has read there
interface SyncState { read: Cursors; at: Record<string, number> } // at: when each agent here last synced
const state = (): SyncState => {
  try { const j = JSON.parse(fs.readFileSync(syncFile(), 'utf8')); return { read: j.read ?? {}, at: j.at ?? {} }; } catch { return { read: {}, at: {} }; }
};
const cursors = (): Cursors => state().read;

/** The machines whose logs to read: this one, and (with a hub) the others that are online. */
async function machines(config: Config, device?: string): Promise<string[]> {
  const me = here(config);
  if (device && device !== 'all') return [device];
  let others: string[] = [];
  if (device === 'all') {
    // Machines with agents (they serve sessions): not the hub's own, nor a machine that only passes services through
    try {
      others = (await listDevices(config)).filter((d: any) => d.state === 'online' && d.name !== me
        && (!d.info?.serves || d.info.serves.includes('sessions'))).map((d: any) => d.name);
    } catch {}
  }
  return [me, ...others];
}

async function logOf(config: Config, machine: string, since: number): Promise<Change[]> {
  if (machine === here(config)) return readLog(since);
  const r = await relay(config, 'GET', `/devices/${encodeURIComponent(machine)}/memory/changes?since=${since}`);
  return (await r.json()).changes;
}

/**
 * What changed in the other agents' memories since agent last synced here: every machine's log (this one's, or with
 * device all, every machine online's), but agent's own entries here. Machines it couldn't reach: unreached.
 */
export async function changesFor(config: Config, agent: string, o: { device?: string; all?: boolean } = {}) {
  if (!MEMORY_AGENTS.includes(agent)) throw new OttoError(`--as: one of ${MEMORY_AGENTS.join(', ')}`);
  const me = here(config), cur = cursors()[agent] ?? {};
  const changes: Change[] = [], unreached: string[] = [];
  for (const m of await machines(config, o.device)) {
    try {
      changes.push(...(await logOf(config, m, o.all ? 0 : cur[m] ?? 0)).filter(c => !(c.agent === agent && c.machine === me)));
    } catch { unreached.push(m); }
  }
  return { changes: changes.sort((a, b) => a.at - b.at), unreached, last: cursors()[agent] ?? {} };
}

/** agent here has caught up with the logs it read: up to their newest entries now. */
export async function markSynced(config: Config, agent: string, device?: string): Promise<Record<string, number>> {
  if (!MEMORY_AGENTS.includes(agent)) throw new OttoError(`--as: one of ${MEMORY_AGENTS.join(', ')}`);
  const st = state();
  const cur = st.read[agent] ?? {};
  for (const m of await machines(config, device)) {
    // Up to the newest entry there (its clock's time, as the entries are stamped)
    try { const log = await logOf(config, m, cur[m] ?? 0); if (log.length) cur[m] = Math.max(cur[m] ?? 0, log[log.length - 1].at); } catch {}
  }
  st.read[agent] = cur;
  st.at[agent] = Date.now();
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(syncFile(), JSON.stringify(st, null, 2) + '\n');
  return cur;
}

const ago = (t: number) => {
  if (!t) return 'never';
  const s = Math.round((Date.now() - t) / 1000);
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : s < 129600 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
};

const HELP_MEMORY = `otto memory list [--agent A] [--device D|all] [--scope global|project] [--project P] [--json]
otto memory show [--device D] <ref>
otto memory search [--agent A] [--device D|all] [--json] <words>
otto memory log --as <you> --ref <your memory's ref> [--op removed] "what changed"
otto memory changes --as <you> [--device D|all] [--all] [--json]
otto memory synced --as <you> [--device D|all]
otto memory status [--device D|all]`;

/** `otto memory …` */
export async function memory(config: Config, cmd: string | undefined, a: Record<string, any>, out: (s: string) => void) {
  const json = !!a.json;
  const device = a.device as string | undefined;
  const remote = (d?: string) => d && d !== 'all' && d !== here(config);
  switch (cmd) {
    case 'list': case undefined: {
      let list: Memory[] = [];
      const ds = device === 'all' ? await machines(config, 'all') : [device ?? here(config)];
      for (const d of ds) {
        try {
          const l: Memory[] = remote(d)
            ? (await (await relay(config, 'GET', `/devices/${encodeURIComponent(d)}/memory${a.agent ? `?agent=${encodeURIComponent(a.agent)}` : ''}`)).json()).memories
            : await listMemories(a.agent);
          list.push(...l.map(m => ({ ...m, device: d })));
        } catch (e: any) { if (device !== 'all') throw e; }
      }
      if (a.scope) list = list.filter(m => m.scope === a.scope);
      if (a.project) list = list.filter(m => (m.project ?? '').toLowerCase().includes(String(a.project).toLowerCase()));
      if (json) return out(JSON.stringify({ memories: list }, null, 2));
      const rows = list.map(m => `${m.device}  ${m.ref}\n    ${m.title}  [${[m.kind, m.scope === 'global' ? 'global' : m.project].filter(Boolean).join(', ')}; ${ago(m.updated)}]`);
      return out(rows.length ? rows.join('\n') : 'no memories');
    }
    case 'show': {
      const ref = a._[0];
      if (!ref) throw new OttoError('otto memory show [--device D] <ref> (refs: otto memory list)');
      if (remote(device)) return out((await (await relay(config, 'GET', `/devices/${encodeURIComponent(device!)}/memory/show?ref=${encodeURIComponent(ref)}`)).json()).text);
      return out(await showMemory(ref));
    }
    case 'search': {
      const q = a._.join(' ').trim();
      if (!q) throw new OttoError('otto memory search <words>');
      const found: any[] = [];
      for (const d of device === 'all' ? await machines(config, 'all') : [device ?? here(config)]) {
        try {
          const l = remote(d)
            ? (await (await relay(config, 'GET', `/devices/${encodeURIComponent(d)}/memory/search?q=${encodeURIComponent(q)}${a.agent ? `&agent=${encodeURIComponent(a.agent)}` : ''}`)).json()).memories
            : await searchMemories(q, a.agent);
          found.push(...l.map((m: any) => ({ ...m, device: d })));
        } catch (e: any) { if (device !== 'all') throw e; }
      }
      if (json) return out(JSON.stringify({ memories: found }, null, 2));
      return out(found.length ? found.map(m => `${m.device}  ${m.ref}\n    ${m.title}\n    …${m.snippet}…`).join('\n') : `no memory mentions "${q}"`);
    }
    case 'log': {
      const c = await logChange(config, { agent: a.as, ref: a.ref ?? '', note: a._.join(' '), op: a.op });
      return out(`logged ${c.op} ${c.ref} on ${c.machine} (${c.id})`);
    }
    case 'changes': {
      if (!a.as) throw new OttoError('--as <you>: which agent you are (claude, codex, antigravity)');
      const r = await changesFor(config, a.as, { device, all: !!a.all });
      if (json) return out(JSON.stringify(r, null, 2));
      const lines = r.changes.map(c => `${new Date(c.at).toISOString().slice(0, 16).replace('T', ' ')}  ${c.agent} on ${c.machine}  ${c.op} ${c.ref}${c.scope ? `  [${c.scope === 'global' ? 'global' : c.project}]` : ''}\n    ${c.note}`);
      if (r.unreached.length) lines.push(`(couldn't read the log on: ${r.unreached.join(', ')})`);
      return out(lines.length ? lines.join('\n') : `nothing new since ${a.as} last synced`);
    }
    case 'synced': {
      if (!a.as) throw new OttoError('--as <you>');
      await markSynced(config, a.as, device);
      return out(`${a.as} on ${here(config)}: synced`);
    }
    case 'status': {
      const at = state().at;
      const lines: string[] = [];
      for (const ag of MEMORY_AGENTS) {
        let pending = 0;
        try { pending = (await changesFor(config, ag, { device })).changes.length; } catch {}
        const last = at[ag] ?? 0;
        lines.push(`${ag}: last synced ${ago(last)}, ${pending} change${pending === 1 ? '' : 's'} to catch up on`);
      }
      lines.push(`this machine's log: ${readLog().length} entries`);
      return out(lines.join('\n'));
    }
  }
  throw new OttoError(HELP_MEMORY);
}

export { HELP_MEMORY };
