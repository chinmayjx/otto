// `otto sessions list|messages|send|start`: the user's agent sessions on this box, what was said in one, a message
// into one of them, and a new one.
// Each agent's adapter (adapters/<agent>/sessions.mjs) knows its own sessions and has list(), send(id, text) and
// start(): Claude Code's, Codex's and Antigravity's (those two take no messages: their chats open from their link).
// Another agent comes in as a provider (providers.ts). Otto's own bots' sessions are left out: they're Otto, not the
// user's chats.
//
// A new chat (startSession) is the agent's own, made the way its app makes one, so it shows there at once and the
// user carries on in that app: { agent, id, cwd, url (its link in the agent's app), how, detail }. The agent names
// it. startAgents() says which agents can start one on this machine, for the device's info.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { configDir } from './bots.js';
import { type Config, OttoError, relay, session } from './lib.js';
import { ago as since, listDevices } from './devices.js';
import { readStdin, sender } from './schedules.js';
import { call, provider, providers, type Provider } from './providers.js';
import { answer, askHeader, dropRequest, openRequest, pauseRequests, type Party } from './requests.js';

type Out = (s: string) => void;
interface Args { _: string[]; [k: string]: any }

export interface AgentSession {
  agent: string;
  id: string;
  name: string | null;
  title: string | null;
  cwd: string | null;
  lastActive: number;
  state: 'busy' | 'idle' | 'not running';
  remote: boolean;
  chat?: string; // a Claude app chat's own id (session_…)
  server?: 'running' | 'stopped'; // a Remote Control chat's server
  url?: string; // where it opens (a Codex or Antigravity chat; a Claude one's is its claude.ai link)
  urls?: string[]; // other links that open it just the same, for an app to take in turn (see adapters/codex)
  pid?: number;
  agentLabel?: string; // what to call its agent, when that's a provider's ([providers.<name>] label)
  wake?: boolean; // opening it first needs its agent to bring it back (open): a provider's chat with its server down
}

/** A new chat: its agent, its id (as listed), its folder, its link in the agent's app, how it started, and more on that. */
export interface Started { agent: string; id: string; cwd: string; url?: string; how: string; detail?: string }

/** What the caller got wrong (a missing folder, say): a 400, not the agent's failure. */
export class BadStart extends Error { status = 400; }
/** A chat whose agent keeps no history Otto can read: a 404. */
export class NoHistory extends Error { status = 404; }

interface Adapter {
  /** maxAge: how old an answer from the agent's servers may be (Claude's claude.ai; Infinity: the one it has). */
  list(o: { since: number; maxAge?: number }): AgentSession[] | Promise<AgentSession[]>;
  /** A cheap fingerprint of what list() reads, that changes when the list may have (file times); none: list() it is. */
  stamp?(): string;
  /** user: the user's own words, typed on that ("Kindle"), outside the agent's app: delivered as theirs, not a chat's. */
  send(id: string, text: string, o?: { user?: string }): Promise<{ how: 'live' | 'resumed'; detail: string }>;
  start(o: { text: string; cwd: string; name?: string; model?: string; permissionMode?: string; trust?: boolean }): Promise<Omit<Started, 'agent'> & { agent?: string }>;
  /** Whether this machine can start its chats (the agent installed, signed in or paired as it needs). */
  canStart?(): boolean;
  /** The chats whose conversation mentions text: by the id they're listed under, or (a Claude app chat) its chat. */
  search?(text: string): Promise<{ id: string; chat?: string; snippet: string; at: number }[]>;
  /** A chat made ready to answer (its server started, say): its link. */
  open?(id: string): Promise<{ chat: string; cwd: string; url: string; how: string }>;
  /** A page of a chat's history (docs/messages.md), by the id it's listed under. */
  messages?(id: string, o: PageOptions): Messages | Promise<Messages>;
  /** Stops a chat's running turn and keeps the chat; nothing running is stopped: false, not an error. */
  stop?(id: string): Promise<Stopped>;
}

/** What stopping a chat's turn did: stopped, or nothing was running (detail says which, and how). */
export interface Stopped { stopped: boolean; detail: string }

/** Which page of a chat's history: the last `limit` items, those before a cursor, or what came after one. */
export interface PageOptions { before?: string; after?: string; limit?: number; full?: boolean }

/** One thing in a chat's history (docs/messages.md). */
export interface Item {
  id: string; at: number; type: 'user' | 'assistant' | 'thinking' | 'tool_call' | 'tool_result' | 'note' | string;
  text?: string; from?: 'user' | 'chat' | 'otto'; by?: string; final?: boolean;
  call?: string; name?: string; summary?: string; input?: unknown; output?: string; error?: boolean; cut?: number; kind?: string;
}

/** A page of a chat's history, with how the chat is doing. */
export interface Messages {
  state: 'working' | 'idle' | 'waiting' | 'not running';
  model?: string; effort?: string; context?: { used: number; window?: number };
  items: Item[]; cursor?: string; older?: string | null; more?: boolean; reset?: boolean;
  chat?: { agent: string; id: string; name: string | null; title: string | null; cwd: string | null; device?: string };
}

/** A chat a search found: where it matched (its name or folder, else what was said), and around the words. */
export type Found = AgentSession & { match: 'title' | 'text'; snippet?: string };

const ADAPTERS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../adapters');
const AGENTS = ['claude', 'codex', 'antigravity'];
const LABELS: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
const builtin = (agent: string): Promise<Adapter> => import(pathToFileURL(path.join(ADAPTERS, agent, 'sessions.mjs')).href);

/** A provider's chats ([providers.<name>]: a command, see providers.ts), as an adapter. */
function fromProvider(p: Provider): Adapter {
  return {
    async list({ since }) {
      const r = await call(p, ['list', '--since', String(since)]);
      return (Array.isArray(r.sessions) ? r.sessions : []).map((s: any): AgentSession => ({
        agent: p.name, agentLabel: p.label, id: String(s.id), name: s.name ?? null, title: s.title ?? null, cwd: s.cwd ?? null,
        lastActive: Number(s.lastActive) || 0, state: s.state === 'busy' || s.state === 'idle' ? s.state : 'not running',
        remote: false, ...(s.url ? { url: String(s.url) } : {}), ...(s.wake ? { wake: true } : {}),
      }));
    },
    async send(id, text) {
      const r = await call(p, ['send', id], text, 90_000);
      return { how: r.how === 'resumed' ? 'resumed' : 'live', detail: String(r.detail ?? `sent to ${p.label}`) };
    },
    async messages(id, o) {
      const r = await call(p, ['messages', id, ...(o.before ? ['--before', o.before] : []), ...(o.after ? ['--after', o.after] : []),
        ...(o.limit ? ['--limit', String(o.limit)] : []), ...(o.full ? ['--full'] : [])])
        .catch((e: any) => { throw new NoHistory(`${p.label} chats have no history in Otto (its provider has no messages verb): ${e.message}`); });
      if (!Array.isArray(r.items)) throw new NoHistory(`${p.label} gave no history for ${id}`);
      return { ...r, state: ['working', 'idle', 'waiting'].includes(r.state) ? r.state : 'not running' };
    },
    async stop(id) {
      const r = await call(p, ['stop', id], '', 30_000)
        .catch((e: any) => { throw new OttoError(`${p.label} chats can't be stopped from Otto (its provider has no stop verb): ${e.message}`); });
      return { stopped: r.stopped === true, detail: String(r.detail ?? (r.stopped ? `stopped in ${p.label}` : 'nothing was running')) };
    },
    async start(o) {
      const r = await call(p, ['start', '--cwd', o.cwd, ...(o.name ? ['--name', o.name] : [])], o.text, 90_000);
      if (r.id == null || r.id === '') throw new Error(`${p.label} gave no id for the new chat`);
      const id = String(r.id);
      // Its link: the answer's, else its row's in the provider's list.
      let url = r.url ? String(r.url) : undefined;
      if (!url) { try { url = (await this.list({ since: 0 })).find(s => s.id === id)?.url; } catch {} }
      return { agent: p.name, id, cwd: String(r.cwd ?? o.cwd), ...(url ? { url } : {}), how: 'started', detail: String(r.detail ?? `a new ${p.label} chat`) };
    },
  };
}

const adapter = async (agent: string): Promise<Adapter> => {
  if (AGENTS.includes(agent)) return builtin(agent);
  const p = provider(agent);
  if (!p) throw new OttoError(`no agent "${agent}" here (built in: ${AGENTS.join(', ')}; or a [providers.${agent}] in the config)`);
  return fromProvider(p);
};

/** What the default list covers: running sessions, and those active in the last few days. */
const RECENT = 3 * 86400_000;

/** The session ids Otto's bots run as. */
function botSessions(): Set<string> {
  const ids = new Set<string>();
  let files: string[] = [];
  try { files = fs.readdirSync(configDir()).filter(f => f.endsWith('.json')); } catch {}
  for (const f of files) {
    try { const s = JSON.parse(fs.readFileSync(path.join(configDir(), f), 'utf8')).session; if (s) ids.add(String(s)); } catch {}
  }
  return ids;
}

/** Every agent's sessions (running, or active since `since`), newest activity first. */
export async function listSessions(since: number, o: { maxAge?: number } = {}): Promise<AgentSession[]> {
  const all = (await Promise.all(listedAgents().map(a => listAgent(a, since, o)))).flat();
  return all.sort((a, b) => b.lastActive - a.lastActive);
}

/** The agents whose chats are listed here: the built-in ones, and the providers'. */
export function listedAgents(): string[] {
  return [...AGENTS, ...providers().map(p => p.name).filter(n => !AGENTS.includes(n))];
}

/** One agent's chats (see listSessions); none when it isn't on this machine, or its adapter fails. */
export async function listAgent(agent: string, since: number, o: { maxAge?: number } = {}): Promise<AgentSession[]> {
  const bots = botSessions();
  try { return (await (await adapter(agent)).list({ since, ...o })).filter(s => !bots.has(s.id)); } catch { return []; }
}

/** An agent's fingerprint of its chats (Adapter.stamp): null when it has none (a provider), or it fails. */
export async function stampAgent(agent: string): Promise<string | null> {
  try { const a = await adapter(agent); return a.stamp ? a.stamp() : null; } catch { return null; }
}

/**
 * The chats (of `list`, else all of this machine's) that match text, any case: in their name, title or folder's name,
 * or in what was said in them (the agents that can search their transcripts: Claude Code, Codex). Newest first; at
 * most limit.
 */
export async function searchSessions(text: string, list?: AgentSession[], limit = 50): Promise<Found[]> {
  const q = text.trim().toLowerCase();
  if (!q) return [];
  const [rows, found] = await Promise.all([
    list ?? listSessions(0),
    Promise.all(AGENTS.map(async a => {
      try { const ad = await builtin(a); return ad.search ? (await ad.search(text.trim())).map(h => ({ ...h, agent: a })) : []; } catch { return []; }
    })),
  ]);
  const hits = new Map<string, { snippet: string }>();
  for (const h of found.flat()) {
    hits.set(`${h.agent}/${h.id}`, h);
    if (h.chat) hits.set(`${h.agent}/${h.chat}`, h);
  }
  const out: Found[] = [];
  for (const s of rows) {
    const named = [s.name, s.title, s.cwd ? path.basename(s.cwd) : null].some(t => t?.toLowerCase().includes(q));
    const hit = hits.get(`${s.agent}/${s.id}`) ?? (s.chat ? hits.get(`${s.agent}/${s.chat}`) : undefined);
    if (named || hit) out.push({ ...s, match: named ? 'title' : 'text', ...(hit ? { snippet: hit.snippet } : {}) });
  }
  return out.sort((a, b) => b.lastActive - a.lastActive).slice(0, limit);
}

const label = (s: AgentSession) => [s.name, s.title].filter(Boolean).join(': ') || '(untitled)';
const folder = (cwd: string | null) => cwd ? cwd.replace(os.homedir(), '~').replace(/^\/home\/[^/]+(?=\/|$)/, '~') : '-';

function ago(ms: number): string {
  const m = Math.round((Date.now() - ms) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}

function table(list: (AgentSession & { device?: string })[]): string {
  const withDevice = list.some(s => s.device);
  const rows = list.map(s => [...(withDevice ? [s.device ?? ''] : []), (s.id.startsWith('session_') ? s.id : s.id.slice(0, 8)), s.agent, label(s).slice(0, 60), folder(s.cwd), ago(s.lastActive), s.state, s.remote ? 'remote' : '']);
  const width = rows.reduce((w, r) => w.map((n, i) => Math.max(n, r[i].length)), rows[0]?.map(() => 0) ?? []);
  return rows.map(r => r.map((c, i) => i < r.length - 1 ? c.padEnd(width[i]) : c).join('  ').trimEnd()).join('\n');
}

/**
 * The session `query` means: an id or its prefix (or a Claude app chat's id or link), else an exact name, else a
 * title or name containing it. Of several, the one running wins when it's the only one running.
 */
export function resolve(list: AgentSession[], query: string): AgentSession {
  const q = query.trim().toLowerCase();
  const tries = [
    (s: AgentSession) => s.id.toLowerCase() === q || (!!s.chat && q.includes(s.chat.toLowerCase())),
    (s: AgentSession) => q.length >= 4 && s.id.toLowerCase().startsWith(q),
    (s: AgentSession) => s.name?.toLowerCase() === q,
    (s: AgentSession) => s.title?.toLowerCase() === q,
    (s: AgentSession) => !!(s.name?.toLowerCase().includes(q) || s.title?.toLowerCase().includes(q)),
  ];
  for (const t of tries) {
    const found = list.filter(t);
    if (found.length === 1) return found[0];
    const up = found.filter(s => s.state !== 'not running');
    if (up.length === 1) return up[0];
    if (found.length > 1) {
      const more = found.length > 10 ? `\n(and ${found.length - 10} more)` : '';
      throw new OttoError(`"${query}" could be any of these; use the id:\n${table(found.slice(0, 10))}${more}`);
    }
  }
  throw new OttoError(`no session matches "${query}" (otto sessions list --all)`);
}

/**
 * A page of an agent's chat's history, by the id it's listed under (no listing: this is what a poll costs). Refused
 * for an agent that keeps none Otto can read.
 */
export async function readMessages(agent: string, id: string, o: PageOptions = {}): Promise<Messages> {
  const a = await adapter(agent);
  if (!a.messages) throw new NoHistory(`${LABELS[agent] ?? agent} chats have no history in Otto yet`);
  return a.messages(id, o);
}

/** A page of the history of the chat `query` means (of `list`, else this machine's), with which chat that is. */
export async function chatMessages(query: string, o: PageOptions = {}, list?: AgentSession[]): Promise<Messages> {
  const s = resolve(list ?? await listSessions(0), query);
  return { ...(await readMessages(s.agent, s.id, o)), chat: { agent: s.agent, id: s.id, name: s.name, title: s.title, cwd: s.cwd } };
}

const clock = (ms: number) => (ms ? new Date(ms).toTimeString().slice(0, 5) : '--:--');
const oneLine = (v: unknown, n = 160) => { const t = (typeof v === 'string' ? v : JSON.stringify(v) ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };

/** A page of history as text, for reading in a terminal (an agent reading another's chat): one item a paragraph. */
function showMessages(m: Messages, query: string, device?: string): string {
  const c = m.chat;
  const ctx = m.context ? `, context ${Math.round(m.context.used / 1000)}k${m.context.window ? ` of ${Math.round(m.context.window / 1000)}k` : ''}` : '';
  const head = `${c ? `${label(c as AgentSession)} (${c.agent}, ${folder(c.cwd)})` : query}: ${m.state}${m.model ? `, ${m.model}` : ''}${m.effort ? ` ${m.effort}` : ''}${ctx}`;
  const names = new Map(m.items.filter(i => i.type === 'tool_call').map(i => [i.call, i.name]));
  const lines = m.items.map(i => {
    const t = `[${clock(i.at)}]`;
    switch (i.type) {
      case 'user': return `${t} ${i.from === 'user' ? 'user' : i.from === 'otto' ? 'Otto' : `chat${i.by ? ` "${i.by}"` : ''}`}:\n${i.text}`;
      case 'assistant': return `${t} assistant:\n${i.text}`;
      case 'thinking': return `${t} thinking: ${oneLine(i.text, 300)}`;
      case 'tool_call': return `${t} tool ${i.name}: ${i.summary ?? oneLine(i.input)}`;
      case 'tool_result': return `${t} result${names.get(i.call) ? ` of ${names.get(i.call)}` : ''}${i.error ? ' (error)' : ''}: ${oneLine(i.output)}${i.cut ? ` (${i.cut} characters; --full for all)` : ''}`;
      default: return `${t} (${i.text ?? i.kind ?? i.type})`;
    }
  });
  const dev = device ? ` --device ${device}` : '';
  const id = c?.id ?? query;
  return [head, m.reset ? "(that cursor wasn't this chat's transcript: this is its last page)" : null,
    m.older ? `(older: otto sessions messages${dev} ${id} --before ${m.older})` : null, ...lines,
    m.cursor ? `(${m.more ? 'more' : 'what comes next'}: otto sessions messages${dev} ${id} --after ${m.cursor})` : null].filter(Boolean).join('\n\n');
}

/**
 * The line a message starts with: who it's from. How to answer, if it's wanted, is the sender's to say in the message
 * (the voice writes "answer me with otto send otto_voice …" into its own), or --require-response's (askHeader).
 */
export const header = (from: string) => `[From ${from} via Otto]`;

/** Text, as given, into the session `query` means (on this machine): where it went, and how. */
export async function deliver(query: string, text: string) {
  const s = resolve(await listSessions(0), query);
  const r = await (await adapter(s.agent)).send(s.id, text);
  return { session: s, ...r };
}

/** The first line of the user's own words, where an agent has no way in for them but a message (adapters/transcript.mjs). */
const userHeader = (client: string) => `[From the user (typed on their ${client}) via Otto]`;

/**
 * The user's own words into a chat, typed on `client` (a Kindle) through Otto: delivered as theirs, the way the agent
 * takes its user's typing, where it has one (adapters' send, user). Not for agents: the hub's own pages only.
 */
export async function deliverAsUser(agent: string, id: string, text: string, client: string) {
  const a = await adapter(agent);
  // Claude Code and Codex know what to do with the user's words; any other agent gets them headed as the user's
  if (agent === 'claude' || agent === 'codex') return a.send(id, text, { user: client });
  return a.send(id, `${userHeader(client)}\n\n${text}`);
}

/**
 * Stops the running turn of the chat `query` means (on this machine; agent: only that agent's chats) and keeps the
 * chat. Requests it owes stay open, but aren't reminded of until it works again (requests.ts pauseRequests): a
 * reminder straight after a stop would only start it again.
 */
export async function stopSession(query: string, agent?: string): Promise<Stopped & { session: AgentSession }> {
  const list = (await listSessions(0)).filter(s => !agent || s.agent === agent);
  const s = resolve(list, query);
  const a = await adapter(s.agent);
  if (!a.stop) throw new OttoError(`${LABELS[s.agent] ?? s.agent} chats can't be stopped from Otto`);
  const r = await a.stop(s.id);
  if (r.stopped) pauseRequests([s.id, s.chat].filter((x): x is string => !!x));
  return { session: s, stopped: r.stopped, detail: r.detail };
}

/**
 * Why this caller may not stop chats, or null when it may: only the user's own surfaces stop turns (the app, the
 * Kindle, their terminal). A command run by an agent, in a chat, has that chat's id (the same that heads its
 * messages, session()); a terminal the user typed into has none.
 */
export function stopRefusal(config: Config): string | null {
  const me = session(config);
  const inAgent = me.id !== 'default' || !!(process.env.CLAUDECODE || process.env.CODEX_THREAD_ID || process.env.ANTIGRAVITY_CONVERSATION_ID);
  return inAgent ? "only the user stops a chat's turn (the app, the Kindle, their terminal); a chat can't stop another's. Ask the user, or send it a message instead" : null;
}

/** Sends text to the session `query` means, headed with who sent it; where it went, and how. */
export async function sendToSession(config: Config, query: string, text: string) {
  return deliver(query, `${header(sender(config))}\n\n${text}`);
}

/**
 * Text into the session `query` means (on this machine), asking `from` for a response (requests.ts): a request opened,
 * the message headed with how to answer it. here: this machine's name on the hub. Where it went, how, and the token.
 */
export async function deliverAsking(query: string, text: string, by: string, from: Party, here: string | null) {
  const s = resolve(await listSessions(0), query);
  if (s.id === from.id && (from.device ?? null) === here) throw new OttoError("a chat can't ask itself for a response");
  const r = openRequest(from, { device: here, id: s.id, agent: s.agent, label: label(s) });
  try {
    const d = await (await adapter(s.agent)).send(s.id, `${askHeader(by, r.token)}\n\n${text}`);
    return { session: s, ...d, token: r.token };
  } catch (e) { dropRequest(r.token); throw e; }
}

/**
 * A message, ask or answer on this machine, done by its otto-device (POST /devices/<this>/sessions/send) rather than
 * here: the daemon runs outside any agent's sandbox, and delivering writes where a sandboxed chat can't (the request
 * list, the asked agent's own files). Without a daemon (the hub's machine, or otto-device down or unlinked) it's done
 * here instead.
 */
async function viaDaemon(config: Config, body: Record<string, unknown>, here: () => Promise<any>): Promise<any> {
  if (!config.device) return here();
  let r: Response;
  try {
    r = await fetch(`${config.relay}/devices/${encodeURIComponent(config.device)}/sessions/send`, { method: 'POST', body: JSON.stringify(body) });
  } catch { return here(); }
  if (r.ok) return r.json();
  const why = (await r.text()).trim();
  if (r.status === 502 && /^not linked to the hub|^the hub \(/.test(why)) return here();
  throw new OttoError(why || `sessions/send: HTTP ${r.status}`);
}

/** Who's sending, with the machine: for headers another machine's chat reads. */
const by = (config: Config) => `${sender(config)}${config.device ? ` on ${config.device}` : ''}`;

/** The chat running this command, as a request names it; refused when it isn't a chat that can take the answer. */
function asker(config: Config): Party {
  const me = session(config);
  if (me.id === 'default' || /^(bot|schedule)-/.test(me.id)) {
    throw new OttoError('--require-response needs a chat to send the answer back into: run it from an agent\'s chat (Claude Code, Codex)');
  }
  return { device: config.device, id: me.id, label: `${me.title || me.id}${config.device ? ` (${config.device})` : ''}` };
}

/**
 * A new chat on this machine: agent's (built in, or a provider's), in cwd (it must exist; ~ is home), with text as its
 * first message. name: what to call it, where the agent takes one (else the agent names it). trust: the agent may
 * trust the folder for it, if it asks first (Claude Code): the user chose this folder (the app's New chat, or an
 * agent passing on the user's say-so with --trust); else an untrusted folder is refused.
 */
export async function startSession(o: { agent?: string; cwd: string; text: string; name?: string; model?: string; permissionMode?: string; empty?: boolean; trust?: boolean }): Promise<Started> {
  const text = String(o.text ?? '').trim();
  // An empty chat (someone will type into it): Claude Code's only, where the app makes them too
  if (o.empty && (o.agent ?? 'claude') !== 'claude') throw new BadStart('an empty chat is Claude Code\'s only');
  if (!text && !o.empty) throw new BadStart('text, please: what the new chat should do');
  if (!o.cwd) throw new BadStart('cwd, please: the folder the chat works in');
  const agent = o.agent || 'claude';
  // A provider with folders of its own (a sandbox's) takes the folder as it gave it; else it's this machine's, and must exist
  const own = !AGENTS.includes(agent) && await providerFolders(agent, String(o.cwd));
  const cwd = own ? String(o.cwd) : path.resolve(home(String(o.cwd)));
  if (!own) {
    let dir = false;
    try { dir = fs.statSync(cwd).isDirectory(); } catch {}
    if (!dir) throw new BadStart(`no such folder: ${o.cwd}`);
  }
  const r = await (await adapter(agent)).start({ text, cwd, name: o.name || undefined, model: o.model || undefined, permissionMode: o.permissionMode || undefined, trust: o.trust === true });
  return { ...r, agent };
}

/** Whether a provider has folders of its own (answers `folders`): asked once a command, then kept for 5 min. */
const owning = new Map<string, { at: number; yes: boolean }>();
async function ownsFolders(p: Provider): Promise<boolean> {
  const k = owning.get(p.command);
  if (k && Date.now() - k.at < 5 * 60_000) return k.yes;
  const yes = await call(p, ['folders'], '', 10_000).then(r => Array.isArray(r?.folders), () => false);
  owning.set(p.command, { at: Date.now(), yes });
  return yes;
}

/** A provider's own folders in dir (its `folders` verb); null when it has none (its folders are this machine's). */
async function providerFolders(agent: string, dir?: string): Promise<{ dir: string; folders: string[] } | null> {
  const p = provider(agent);
  if (!p || !(await ownsFolders(p))) return null;
  const r = await call(p, ['folders', ...(dir ? [dir] : [])], '', 10_000)
    .catch((e: any) => { throw new BadStart(String(e.message).replace(/^[^:]+: /, '')); });
  return { dir: String(r.dir ?? dir ?? ''), folders: (Array.isArray(r.folders) ? r.folders : []).map(String) };
}

/**
 * The folders a new chat in agent can start in, in dir (default: where it starts, home): {dir, folders} (names, in
 * order). A provider with folders of its own (a sandbox's) lists them; every other agent, this machine's.
 */
export async function startFolders(agent: string, dir?: string): Promise<{ dir: string; folders: string[] }> {
  if (agent && !AGENTS.includes(agent)) {
    const own = await providerFolders(agent, dir || undefined);
    if (own) return own;
  }
  const shown = dir || '~';
  const at = path.resolve(home(shown));
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(at, { withFileTypes: true }); } catch { throw new BadStart(`no such folder: ${shown}`); }
  const folders = entries.filter(e => e.isDirectory() || (e.isSymbolicLink() && (() => { try { return fs.statSync(path.join(at, e.name)).isDirectory(); } catch { return false; } })()))
    .map(e => e.name).sort((a, b) => a.localeCompare(b));
  return { dir: shown, folders };
}

/** The agents that can start a chat on this machine, with what the app calls them: [{ agent, label }]. */
export async function startAgents(): Promise<{ agent: string; label: string }[]> {
  const out: { agent: string; label: string }[] = [];
  for (const a of AGENTS) {
    try { if ((await builtin(a)).canStart?.()) out.push({ agent: a, label: LABELS[a] }); } catch {}
  }
  for (const p of providers()) if (!AGENTS.includes(p.name) && p.start) out.push({ agent: p.name, label: p.label });
  return out;
}

/** A Remote Control server (adapters/claude/servers.mjs): a folder that is a device on claude.ai, for its chats. */
export interface Server {
  cwd: string; env?: string; running: boolean; pid?: number; chats: number; live: string[]; active: number; last?: string; folders: string[];
}

interface ServerAdapter {
  list(): Server[];
  start(cwd: string): Promise<Server>;
  stop(cwd: string): Promise<Server>;
}

const servers = (): Promise<ServerAdapter> => import(pathToFileURL(path.join(ADAPTERS, 'claude', 'servers.mjs')).href);
const home = (cwd: string) => cwd.replace(/^~(?=\/|$)/, os.homedir());

/** This machine's Remote Control servers, running first, then most recently active. */
export async function listServers(): Promise<Server[]> { return (await servers()).list(); }
/** Starts one (its folder, or a folder one of its chats ran in), bringing back its last chat. */
export async function startServer(cwd: string): Promise<Server> { return (await servers()).start(home(cwd)); }
/** Brings a claude.ai chat back (its server started, or asked to take it back) and waits until it answers. */
export async function openChat(chat: string): Promise<{ chat: string; cwd: string; url: string; how: string }> {
  return (await (servers() as Promise<any>)).open(chat);
}

/** Another agent's chat (a built-in one's, or a provider's) made ready to answer (its server started, say): its link. */
export async function openProvided(agent: string, id: string): Promise<{ chat: string; cwd: string; url: string; how: string }> {
  if (AGENTS.includes(agent)) { // a built-in agent's (Codex: its daemon started)
    const ad = await builtin(agent);
    if (!ad.open) throw new OttoError(`${agent} chats open from their link`);
    return ad.open(id);
  }
  const p = provider(agent);
  if (!p) throw new OttoError(`no agent "${agent}" here`);
  const r = await call(p, ['open', id], '', 90_000);
  if (!r.url) throw new OttoError(`${p.label} gave no link for ${id}`);
  return { chat: id, cwd: r.cwd ?? '', url: String(r.url), how: String(r.how ?? 'opened') };
}

/**
 * Restarts the servers Claude gave up on (its server quits after ~10 minutes offline, deleting its pointer) once
 * claude.ai answers again, each as its own device with the chats it served: for the device daemon, every minute.
 */
export async function reviveServers(): Promise<{ env: string; cwd: string; how: string }[]> {
  return (await (servers() as Promise<any>)).revive();
}

/** Stops one, and its chats' Claudes with it. */
export async function stopServer(cwd: string): Promise<Server> { return (await servers()).stop(home(cwd)); }

/** A device's chats, through the hub. */
async function remoteList(config: Config, device: string, a: Args): Promise<AgentSession[]> {
  const q = new URLSearchParams();
  if (a.all) q.set('all', '1');
  if (a.limit) q.set('limit', String(a.limit));
  return (await (await relay(config, 'GET', `/devices/${encodeURIComponent(device)}/sessions?${q}`)).json()).sessions;
}

/** A device's chats that match text, through the hub. */
async function remoteSearch(config: Config, device: string, text: string, limit?: number): Promise<Found[]> {
  const q = new URLSearchParams({ q: text });
  if (limit) q.set('limit', String(limit));
  return (await (await relay(config, 'GET', `/devices/${encodeURIComponent(device)}/sessions/search?${q}`)).json()).sessions;
}

const asJson = (list: (AgentSession & { device?: string })[]) => JSON.stringify(list.map(s => ({ ...s, lastActive: new Date(s.lastActive).toISOString() })), null, 2);

export async function sessions(config: Config, cmd: string | undefined, a: Args, out: Out) {
  const device: string | undefined = a.device;
  // A machine with no chats of its own (the hub's assistant container): "here" would mean nothing, so a device is named.
  if (!config.chats && (!device || device === config.device) && a.reply === undefined) {
    throw new OttoError(`${config.device ?? 'this machine'} has no chats of its own: name a device (--device <name>, or --device all; otto devices lists them)`);
  }
  switch (cmd) {
    case undefined: case 'list': case 'ls': {
      if (device === 'all') {
        const devices = await listDevices(config);
        const up = devices.filter(d => d.state === 'online');
        const lists = await Promise.all(up.map(async d => {
          try { return (await remoteList(config, d.name, a)).map(s => ({ ...s, device: d.name })); } catch (e: any) { return [{ error: `${d.name}: ${e.message}` }] as any[]; }
        }));
        const all = lists.flat().filter(s => !s.error).sort((x, y) => y.lastActive - x.lastActive);
        const notes = [...lists.flat().filter(s => s.error).map(s => s.error), ...devices.filter(d => d.state !== 'online').map(d => `${d.name}: offline, last seen ${since(d.lastSeen)}`)];
        const shown = a.limit ? all.slice(0, Number(a.limit)) : all;
        if (a.json) return out(asJson(shown));
        return out([shown.length ? table(shown) : 'no sessions on any device', ...notes].join('\n'));
      }
      if (device && device !== config.device) {
        const list = await remoteList(config, device, a);
        if (a.json) return out(asJson(list));
        return out(list.length ? table(list) : `no sessions on ${device}${a.all ? '' : ' in the last 3 days (--all for older ones)'}`);
      }
      let list = await listSessions(a.all ? 0 : Date.now() - RECENT);
      if (a.limit) list = list.slice(0, Number(a.limit));
      if (a.json) return out(JSON.stringify(list.map(s => ({ ...s, lastActive: new Date(s.lastActive).toISOString() })), null, 2));
      return out(list.length ? table(list) : `no sessions${a.all ? '' : ' in the last 3 days (--all for older ones)'}`);
    }
    case 'search': case 'find': {
      const text = a._.join(' ').trim();
      if (!text) throw new OttoError('search for what? otto sessions search [--device D|all] <words>');
      const limit = a.limit ? Number(a.limit) : undefined;
      let found: (Found & { device?: string })[];
      const notes: string[] = [];
      if (device === 'all') {
        const up = (await listDevices(config)).filter(d => d.state === 'online');
        const lists = await Promise.all(up.map(async d => {
          try { return (await remoteSearch(config, d.name, text, limit)).map(s => ({ ...s, device: d.name })); } catch (e: any) { notes.push(`${d.name}: ${e.message}`); return []; }
        }));
        found = lists.flat().sort((x, y) => y.lastActive - x.lastActive);
      } else if (device && device !== config.device) found = await remoteSearch(config, device, text, limit);
      else found = await searchSessions(text, undefined, limit);
      if (limit) found = found.slice(0, limit);
      if (a.json) return out(asJson(found));
      const lines = found.length ? [table(found), ...found.filter(s => s.snippet).map(s => `${s.id.startsWith('session_') ? s.id : s.id.slice(0, 8)}: ${s.snippet}`)] : [`no chats mention "${text}"`];
      return out([...lines, ...notes].join('\n'));
    }
    case 'send': {
      if (a.reply !== undefined) { // an answer to a request (requests.ts): back to the chat that asked, wherever it is
        if (a['require-response']) throw new OttoError("an answer can't itself require a response: to ask something back, send a new message with --require-response");
        const token = String(a.reply);
        const text = a._.length ? a._.join(' ') : readStdin().trim();
        if (!text) throw new OttoError(`nothing to answer with: otto sessions send --reply ${token} "text"`);
        const r = await viaDaemon(config, { reply: token, text, by: by(config) },
          async () => ({ to: (await answer(config, token, text, by(config), (q, t) => deliver(q, t))).from }));
        if (a.json) return out(JSON.stringify({ token, to: r.to, state: 'answered' }));
        return out(`answered ${token}: sent to ${r.to.label}`);
      }
      const [query, ...words] = a._;
      if (!query) throw new OttoError('missing a session: otto sessions send <id|name> "text" (text from stdin when not given)');
      const text = words.length ? words.join(' ') : readStdin().trim();
      if (!text) throw new OttoError('nothing to send: give the text, or pipe it in');
      if (a['require-response']) {
        const from = asker(config);
        const r = device && device !== config.device
          ? await (await relay(config, 'POST', `/devices/${encodeURIComponent(device)}/sessions/send`, { chat: query, text, by: by(config), require: from })).json()
          : await viaDaemon(config, { chat: query, text, by: by(config), require: from }, () =>
            deliverAsking(query, text, by(config), from, config.device).then(d => ({ id: d.session.id, name: d.session.name, title: d.session.title, cwd: d.session.cwd, how: d.how, detail: d.detail, token: d.token }))
              .catch((e: any) => { throw e instanceof OttoError ? e : new OttoError(e.message); }));
        if (a.json) return out(JSON.stringify(r));
        return out(`asked ${[r.name, r.title].filter(Boolean).join(': ') || '(untitled)'} (${String(r.id).startsWith('session_') ? r.id : String(r.id).slice(0, 8)}${device ? ` on ${device}` : ''}), request ${r.token}: its answer will arrive here as a message; it's reminded if it finishes a turn without one`);
      }
      if (device && device !== config.device) {
        const r = await (await relay(config, 'POST', `/devices/${encodeURIComponent(device)}/sessions/send`, { chat: query, text: `${header(sender(config))}\n\n${text}` })).json();
        if (a.json) return out(JSON.stringify(r));
        return out(`sent to ${[r.name, r.title].filter(Boolean).join(': ') || '(untitled)'} (${String(r.id).slice(0, 8)}, ${folder(r.cwd)}) on ${device}, ${r.how}: ${r.detail}`);
      }
      const r = await viaDaemon(config, { chat: query, text: `${header(sender(config))}\n\n${text}` }, async () => {
        try {
          const d = await sendToSession(config, query, text);
          return { id: d.session.id, name: d.session.name, title: d.session.title, cwd: d.session.cwd, how: d.how, detail: d.detail };
        } catch (e: any) { throw e instanceof OttoError ? e : new OttoError(e.message); }
      });
      if (a.json) return out(JSON.stringify({ id: r.id, name: r.name, title: r.title, how: r.how, detail: r.detail }));
      const where = `${[r.name, r.title].filter(Boolean).join(': ') || '(untitled)'} (${String(r.id).slice(0, 8)}, ${folder(r.cwd)})`;
      return out(`sent to ${where}, ${r.how === 'live' ? 'live' : 'resumed'}: ${r.detail}`);
    }
    case 'messages': case 'read': {
      const query = a._.join(' ').trim();
      if (!query) throw new OttoError('which chat? otto sessions messages [--device D] <id|name> [--limit N] [--before C | --after C] [--full] [--json]');
      const o: PageOptions = { before: a.before ? String(a.before) : undefined, after: a.after ? String(a.after) : undefined, limit: a.limit ? Number(a.limit) : undefined, full: Boolean(a.full) };
      let m: Messages;
      if (device && device !== config.device) {
        const q = new URLSearchParams({ chat: query });
        for (const k of ['before', 'after'] as const) if (o[k]) q.set(k, o[k]!);
        if (o.limit) q.set('limit', String(o.limit));
        if (o.full) q.set('full', '1');
        if (a.agent) q.set('agent', String(a.agent));
        m = await (await relay(config, 'GET', `/devices/${encodeURIComponent(device)}/sessions/messages?${q}`)).json();
      } else m = await (a.agent ? readMessages(String(a.agent), query, o) : chatMessages(query, o)).catch((e: any) => { throw e instanceof OttoError ? e : new OttoError(e.message); });
      return out(a.json ? JSON.stringify(m, null, 2) : showMessages(m, query, device && device !== config.device ? device : undefined));
    }
    case 'stop': {
      const chat = a._.join(' ').trim();
      if (!chat) throw new OttoError('which chat? otto sessions stop [--device D] [--agent A] <id|name>');
      const refused = stopRefusal(config);
      if (refused) throw new OttoError(refused);
      const agent = a.agent ? String(a.agent) : undefined;
      const r = device && device !== config.device
        ? await (await relay(config, 'POST', `/devices/${encodeURIComponent(device)}/sessions/stop`, { chat, agent })).json()
        : await stopSession(chat, agent).then(d => ({ id: d.session.id, name: d.session.name, title: d.session.title, agent: d.session.agent, stopped: d.stopped, detail: d.detail }))
          .catch((e: any) => { throw e instanceof OttoError ? e : new OttoError(e.message); });
      if (a.json) return out(JSON.stringify(r));
      const what = `${[r.name, r.title].filter(Boolean).join(': ') || '(untitled)'} (${String(r.id).startsWith('session_') ? r.id : String(r.id).slice(0, 8)}${device ? ` on ${device}` : ''})`;
      return out(r.stopped ? `stopped ${what}: ${r.detail}` : `${what}: ${r.detail}`);
    }
    case 'open': {
      const [chat] = a._;
      if (!chat) throw new OttoError('which chat? otto sessions open [--device D] [--agent A] <session_…|id>');
      const agent = a.agent && a.agent !== 'claude' ? String(a.agent) : undefined;
      const r = device && device !== config.device
        ? await (await relay(config, 'POST', `/devices/${encodeURIComponent(device)}/sessions/open`, { chat, agent })).json()
        : await (agent ? openProvided(agent, chat) : openChat(chat)).catch((e: any) => { throw new OttoError(e.message); });
      if (a.json) return out(JSON.stringify(r));
      return out(`${r.url} (${r.how}${r.cwd ? `, ${folder(r.cwd)}` : ''})`);
    }
    case 'start': case 'new': {
      const empty = Boolean(a.empty);
      const text = empty ? '' : a._.length ? a._.join(' ') : readStdin().trim();
      if (!text && !empty) throw new OttoError('what should the new chat do? otto sessions start [--device D] [--agent A] [--cwd DIR] [--name N] [--trust] "text" (or --empty)');
      const body = {
        agent: a.agent ? String(a.agent) : 'claude', text: empty ? '' : `${header(sender(config))}\n\n${text}`, empty, cwd: a.cwd ? String(a.cwd) : undefined,
        name: a.name ? String(a.name) : undefined, model: a.model ? String(a.model) : undefined,
        permissionMode: String(a['permission-mode'] ?? 'auto'), trust: Boolean(a.trust),
      };
      const r: Started = device && device !== config.device
        ? await (await relay(config, 'POST', `/devices/${encodeURIComponent(device)}/sessions/start`, body)).json()
        : await startSession({ ...body, cwd: body.cwd ?? process.cwd() }).catch((e: any) => { throw new OttoError(e.message); });
      if (a.json) return out(JSON.stringify(r));
      return out(`started ${r.agent} chat ${r.id} in ${folder(r.cwd)}${device ? ` on ${device}` : ''} (${r.how})${r.url ? `: ${r.url}` : ''}`);
    }
  }
  throw new OttoError('otto sessions list [--device D|all] [--all] [--json] | otto sessions search [--device D|all] <words> | otto sessions messages [--device D] <id|name> [--limit N] [--before C|--after C] [--full] [--json] | otto sessions send [--device D] [--require-response] <id|name> [text] | otto sessions send --reply <token> [text] | otto sessions start [--device D] [--agent A] [--cwd DIR] [--name N] [--trust] [text] | otto sessions open [--device D] <session_…> | otto sessions stop [--device D] [--agent A] <id|name>');
}

/** A device's servers, through the hub. */
async function remoteServers(config: Config, device: string): Promise<Server[]> {
  return (await (await relay(config, 'GET', `/devices/${encodeURIComponent(device)}/servers`)).json()).servers;
}

function serverTable(list: (Server & { device?: string })[]): string {
  return list.map(s => [
    s.running ? 'running' : 'stopped',
    s.running ? `${s.chats} chat${s.chats === 1 ? '' : 's'}` : '',
    ...(list.some(x => x.device) ? [s.device ?? ''] : []),
    folder(s.cwd),
    s.active ? ago(s.active) : '',
  ]).map((r, _, all) => r.map((c, i) => c.padEnd(Math.max(...all.map(x => x[i].length)))).join('  ').trimEnd()).join('\n');
}

/** `otto servers [list] [--device D|all] [--json]`, `otto servers start|stop [--device D] <folder>`. */
export async function serversCommand(config: Config, cmd: string | undefined, a: Args, out: Out) {
  const device: string | undefined = a.device;
  const remote = device && device !== config.device && device !== 'all';
  switch (cmd) {
    case undefined: case 'list': case 'ls': {
      if (device === 'all') {
        const up = (await listDevices(config)).filter(d => d.state === 'online');
        const lists = await Promise.all(up.map(async d => {
          try { return (await remoteServers(config, d.name)).map(s => ({ ...s, device: d.name })); } catch { return []; }
        }));
        const all = lists.flat();
        if (a.json) return out(JSON.stringify(all, null, 2));
        return out(all.length ? serverTable(all) : 'no Remote Control servers on any device');
      }
      const list = remote ? await remoteServers(config, device) : await listServers();
      if (a.json) return out(JSON.stringify(list, null, 2));
      return out(list.length ? serverTable(list) : `no Remote Control servers${device ? ` on ${device}` : ''}`);
    }
    case 'start': case 'stop': {
      const [dir] = a._;
      if (!dir) throw new OttoError(`which folder's server? otto servers ${cmd} [--device D] <folder>`);
      const s: Server = remote
        ? await (await relay(config, 'POST', `/devices/${encodeURIComponent(device)}/servers/${cmd}`, { cwd: dir })).json()
        : await (cmd === 'start' ? startServer : stopServer)(path.resolve(home(dir))).catch((e: any) => { throw new OttoError(e.message); });
      if (a.json) return out(JSON.stringify(s));
      return out(`${folder(s.cwd)}${device ? ` on ${device}` : ''}: ${s.running ? `running${s.chats ? `, ${s.chats} chat${s.chats === 1 ? '' : 's'}` : ''}` : 'stopped'}`);
    }
  }
  throw new OttoError('otto servers [list] [--device D|all] [--json] | otto servers start|stop [--device D] <folder>');
}
