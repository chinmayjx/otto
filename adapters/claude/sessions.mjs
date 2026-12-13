// Claude Code's sessions on this box, for `otto sessions`: list(), send(id, text) and start(), from what Claude Code
// itself leaves on disk, and through its own ways in. Otto keeps and routes nothing of its own.
//
// - A running session has ~/.claude/sessions/<pid>.json: its session id, folder, name, busy/idle, and (for a Remote
//   Control chat) bridgeSessionId. Records outlive their process, so one counts only while its pid is alive and
//   started when the record says (procStart).
// - Every session has a transcript, ~/.claude/projects/<folder>/<id>.jsonl: the title is its first prompt (or the
//   name it was given with /rename), the last activity its mtime.
// - A running session takes a message through its peer inbox: a unix socket (messagingSocketPath) and a token in
//   ~/.claude/sessions/<pid>.<sha256 of the socket's real path>.key. It's framed as from another session; it wakes
//   the session at once, and a Remote Control chat shows it on claude.ai.
// - One that isn't running is continued in the background under the same id: `claude --bg --resume <id> <text>`, in
//   its own folder. (With the session running, that would start a copy instead, so it's only for stopped ones.)
//   Not a claude.ai chat, though (its prompts carry a clientPlatform): a background run of it doesn't show in the
//   chat, so the user would never see it. Those are refused until the chat has a process on the box again.
// - A new chat (start) is a Claude app chat, made on the folder's Remote Control server through claude.ai, as the app
//   makes one: it shows in the app at once, named, and the user carries on there.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { HOME, grepFiles, snippet, titleOf, unheaded } from '../lib.mjs';
import { archive, chats as claudeChats, createChat, interrupt, knownChats, nameFor, remember, sessionsOf } from './claudeai.mjs';
import { convert } from './messages.mjs';
import { lastLine, page, userHeader } from '../transcript.mjs';
import { adopt, alive, ensure as ensureServer, hasTmux, list as listServers, liveChat, open as openChat } from './servers.mjs';

const CLAUDE_DIR = process.env.OTTO_CLAUDE_DIR || path.join(HOME, '.claude');
const SESSIONS = path.join(CLAUDE_DIR, 'sessions');
const PROJECTS = path.join(CLAUDE_DIR, 'projects');
const CLAUDE = process.env.CLAUDE_BIN || path.join(HOME, '.local/bin/claude');

/** The running sessions' records whose process is still the one that wrote them, by session id. */
function running() {
  const live = new Map();
  let files = [];
  try { files = fs.readdirSync(SESSIONS).filter(f => /^\d+\.json$/.test(f)); } catch {}
  for (const f of files) {
    let r;
    try { r = JSON.parse(fs.readFileSync(path.join(SESSIONS, f), 'utf8')); } catch { continue; }
    if (!r.sessionId || !alive(r.pid, r.procStart)) continue;
    const had = live.get(r.sessionId);
    if (!had || (r.updatedAt ?? 0) > (had.updatedAt ?? 0)) live.set(r.sessionId, r);
  }
  return live;
}


/** Every transcript, by session id (the newest, when copies sit in more than one folder). */
let lastTranscripts = new Map();
function transcripts() {
  const all = new Map();
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS); } catch {}
  for (const d of dirs) {
    let files;
    try { files = fs.readdirSync(path.join(PROJECTS, d)); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const file = path.join(PROJECTS, d, f);
      let mtime, size;
      try { ({ mtimeMs: mtime, size } = fs.statSync(file)); } catch { continue; }
      const id = f.slice(0, -6), had = all.get(id);
      if (!had || mtime > had.mtime) all.set(id, { file, mtime, size });
    }
  }
  lastTranscripts = all;
  return all;
}

/**
 * A cheap fingerprint of what list() reads from disk, for watching it (box/device/src/live.ts): it changes when a
 * session starts, ends, goes busy or idle, is renamed, or a running one's transcript is written, and when a new
 * transcript appears. A few dozen stats, where list() stats every transcript there is. Not claude.ai: a chat's title
 * there, or its archiving, is seen only when list() asks claude.ai again.
 */
export function stamp() {
  const parts = [];
  for (const r of running().values()) {
    parts.push(`${r.sessionId}:${r.pid}:${r.updatedAt ?? 0}:${r.statusUpdatedAt ?? 0}:${r.status ?? ''}:${r.name ?? ''}`);
    const t = lastTranscripts.get(r.sessionId);
    if (t) { try { parts.push(String(fs.statSync(t.file).mtimeMs)); } catch {} }
  }
  // A new transcript (a session's first words) changes its folder; a new folder changes PROJECTS.
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS); parts.push(String(fs.statSync(PROJECTS).mtimeMs)); } catch {}
  for (const d of dirs) { try { parts.push(d + ':' + fs.statSync(path.join(PROJECTS, d)).mtimeMs); } catch {} }
  return parts.join('|');
}

/** A file's lines from the start, up to max bytes (a transcript can be tens of MB; what we need is near the top). */
function* head(file, max = 2 << 20) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 16), dec = new StringDecoder('utf8');
    let rest = '', pos = 0;
    while (pos < max) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (!n) break;
      pos += n;
      const parts = (rest + dec.write(buf.subarray(0, n))).split('\n');
      rest = parts.pop();
      yield* parts;
    }
    if (rest) yield rest;
  } finally { fs.closeSync(fd); }
}

/** The last bytes' whole lines. */
function tail(file, bytes = 1 << 16) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    return start ? lines.slice(1) : lines;
  } finally { fs.closeSync(fd); }
}

/**
 * What a transcript says about its session: the title (the first line of the first prompt; after a compaction, of
 * the first one after the summary), its folder, and whether it was started headless (`claude -p` or the SDK: a
 * schedule's run, a script; its first prompt's turnOrigin is "sdk").
 */
function readHead(file) {
  let title = null, cwd = null, headless = false, origin = false;
  try {
    for (const line of head(file)) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      cwd ??= typeof e.cwd === 'string' ? e.cwd : null;
      if (!origin && e.type === 'user' && e.promptSource) { origin = true; headless = e.turnOrigin === 'sdk'; }
      if (!title) {
        let text = null;
        if (e.type === 'queue-operation' && e.operation === 'enqueue') text = e.content;
        else if (e.type === 'user' && typeof e.message?.content === 'string') text = e.message.content;
        // A message Otto passed on starts with who sent it (otto sessions send): the title is what follows.
        if (typeof text === 'string') text = unheaded(text);
        if (typeof text === 'string' && !/^\s*</.test(text) && !/^This session is being continued/.test(text)) title = titleOf(text) || null;
      }
      if (title && cwd && origin) break;
    }
  } catch {}
  return { title, cwd, headless };
}

/** The name the session was given (/rename), if any: the last one near the end of the transcript. */
function customName(file) {
  let name = null;
  try {
    for (const line of tail(file)) {
      if (!line.includes('"custom-title"') && !line.includes('"agent-name"')) continue;
      try { const e = JSON.parse(line); name = e.customTitle ?? e.agentName ?? name; } catch {}
    }
  } catch {}
  return name;
}

/**
 * When something was last said in the chat (ms): its last prompt or reply, from the end of the transcript; 0 when
 * none is found there. This is what "last active" means: not the transcript's or the session file's time, which
 * move when a chat is only opened or woken (a resumed session writes both with nothing said).
 */
function lastSaid(file) {
  try {
    const lines = tail(file, 1 << 18);
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l.includes('"timestamp"') || !(l.includes('"type":"user"') || l.includes('"type":"assistant"'))) continue;
      let e;
      try { e = JSON.parse(l); } catch { continue; }
      if ((e.type !== 'user' && e.type !== 'assistant') || e.isMeta || e.isSidechain) continue;
      const at = Date.parse(e.timestamp ?? '');
      if (at) return at;
    }
  } catch {}
  return 0;
}

/** Whether the transcript's prompts came from a Claude app (claude.ai on the web or a phone): a chat the user sees there. */
function fromApp(file) {
  try { return tail(file, 1 << 20).some(l => l.includes('"clientPlatform"')); } catch { return false; }
}

/** The title of session id's transcript, for adapters/claude/session.mjs. */
export function title(id) {
  const t = transcripts().get(id);
  return (t && readHead(t.file).title) || 'Claude';
}

/**
 * Claude Code's sessions: the running ones, and those active since `since` (ms; 0 for all). Headless runs that aren't
 * running now are left out. The Remote Control servers' chats come from claude.ai (id: their session_…, title:
 * claude.ai's), the others from their transcripts. Each: { agent, id, name, title, cwd, lastActive (ms), state: busy |
 * idle | not running, remote (a chat in the Claude app), chat (its claude.ai session), server (a Remote Control chat's:
 * running | stopped), pid (while running) }. maxAge: how old claude.ai's last answer may be (claudeai.mjs chats();
 * Infinity: only the first answer, and one after a change made here).
 */
export async function list({ since = 0, maxAge } = {}) {
  const local = listLocal({ since });
  // The Remote Control servers' chats, from claude.ai: every one of them (not only those that ran lately on this
  // machine), with its title and link, and the state of its server; a running one's process adds its state.
  const servers = listServers(), byEnv = new Map(servers.map(sv => [sv.env, sv]));
  const serverOf = cwd => servers.find(sv => sv.folders.includes(cwd));
  const rows = byEnv.size ? await claudeChats(maxAge) : null;
  if (!rows) return local.map(x => (x.remote && serverOf(x.cwd) ? { ...x, server: serverOf(x.cwd).running ? 'running' : 'stopped' } : x));
  const byChat = new Map(local.filter(x => x.chat).map(x => [x.chat, x]));
  // A running chat's name as the user gave it (renamed in the app, on claude.ai or with /rename): its session file has
  // it at once, where claude.ai's list is only as new as it was last asked
  const live = running(), given = id => { const r = live.get(id); return r?.nameSource && r.nameSource !== 'derived' ? r.name ?? null : null; };
  const out = [];
  for (const c of rows) {
    const sv = byEnv.get(c.env), l = byChat.get(c.id);
    if (!sv || (!l && c.updated < since)) continue;
    out.push({
      agent: 'claude', id: c.id, name: (l && given(l.id)) || null, title: c.title ?? l?.title ?? null, cwd: sv.cwd,
      // this machine's transcript knows when something was last said; claude.ai's time also moves when a chat is woken
      lastActive: l?.lastActive || c.updated, state: l?.state ?? 'not running', remote: true, chat: c.id,
      server: sv.running ? 'running' : 'stopped', ...(l?.pid ? { pid: l.pid } : {}),
    });
  }
  const listed = new Set(out.map(x => x.chat));
  // Besides: the chats that run only here, and a running claude.ai chat older than the newest 100 claude.ai gives.
  for (const x of local) if (!x.remote || (x.chat && !listed.has(x.chat))) out.push(x);
  return out;
}

/**
 * What a transcript says about its session (readHead, customName, fromApp), kept while the file is unchanged: listing
 * reads only the transcripts that changed since, not a gigabyte of them each time.
 */
const facts = new Map();
function factsOf(t) {
  const had = facts.get(t.file);
  if (had && had.mtime === t.mtime) return had;
  const f = { mtime: t.mtime, head: readHead(t.file), name: customName(t.file), app: fromApp(t.file), said: lastSaid(t.file) };
  facts.set(t.file, f);
  return f;
}

/** The sessions from what's on disk alone (see list()). */
function listLocal({ since = 0 } = {}) {
  const live = running(), files = transcripts(), out = [];
  for (const r of live.values()) if (r.bridgeSessionId) remember(r.bridgeSessionId, r.sessionId);
  for (const id of new Set([...live.keys(), ...files.keys()])) {
    const r = live.get(id), t = files.get(id);
    if (!r && t.mtime < since) continue;
    if (!r && t.size === 0) continue; // nothing was ever said in it (a session that was opened and left)
    const f = t ? factsOf(t) : null;
    const h = f ? f.head : { title: null, cwd: null, headless: false };
    if (!r && h.headless) continue;
    const named = r?.nameSource && r.nameSource !== 'derived' ? r.name : null;
    out.push({
      agent: 'claude', id,
      name: f?.name || named || r?.name || null,
      title: h.title,
      cwd: r?.cwd ?? h.cwd,
      // when something was last said in it; a chat with nothing said yet (just started): when it started
      lastActive: f?.said || t?.mtime || r?.updatedAt || 0,
      state: r ? (r.status === 'busy' ? 'busy' : 'idle') : 'not running',
      remote: r ? !!r.bridgeSessionId : !!f?.app,
      ...(r?.bridgeSessionId ? { chat: r.bridgeSessionId } : {}),
      ...(r ? { pid: r.pid } : {}),
    });
  }
  return out;
}

/** The transcript of a chat, named by its session id or (a Claude app chat) its claude.ai id; null when it has none here. */
async function transcriptOf(id) {
  const find = sid => lastTranscripts.get(sid) ?? transcripts().get(sid) ?? null;
  if (!/^session_/.test(id)) return find(id);
  const r = [...running().values()].find(x => x.bridgeSessionId === id);
  if (r) { remember(id, r.sessionId); return find(r.sessionId); }
  const sid = Object.entries(knownChats()).find(([, chat]) => chat === id)?.[0] ?? (await sessionsOf([id]))[id];
  return sid ? find(sid) : null;
}

/**
 * A chat's history, from its transcript (adapters/transcript.mjs: page() and the items; messages.mjs: what a line
 * becomes): { state: working | idle | waiting | not running, model?, effort?,
 * context?: { used, window? } (tokens), items, cursor, older, more?, reset? }. o: { before, after
 * (cursors), limit, full }. Cheap enough to poll: with after, it reads what was written since and the session's record.
 */
export async function messages(id, o = {}) {
  const t = await transcriptOf(id);
  if (!t) throw Object.assign(new Error(`no transcript on this machine for Claude chat ${id}`), { status: 404 });
  const p = page(t.file, convert, o);
  const sid = path.basename(t.file, '.jsonl');
  const r = [...running().values()].find(x => x.sessionId === sid || x.bridgeSessionId === id);
  // The record's status is busy or idle; one waiting on the user (a permission, a question) says so, where Claude Code does
  const state = !r ? 'not running' : r.status === 'busy' ? 'working' : /wait|permission|input/i.test(`${r.status ?? ''} ${r.waitingFor ?? ''}`) ? 'waiting' : 'idle';
  // The model, the effort and how much of the context is used: as Claude's last answer was made
  const last = lastLine(t.file, ['"type":"assistant"', '"usage"'], e => {
    const u = e.message?.usage;
    if (e.type !== 'assistant' || e.isSidechain || !u || !e.message.model || e.message.model === '<synthetic>') return null;
    const used = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    return { model: e.message.model, ...(e.effort ? { effort: e.effort } : {}), context: { used } };
  });
  return { state, ...last, ...p };
}

/** What a transcript line says (the user's words or Claude's), for a search: null for tool output, commands, notes. */
function spoken(e) {
  const c = e.message?.content;
  const unwrap = s => unheaded(s);
  if (typeof c === 'string') return e.type === 'user' && !/^\s*</.test(c) ? unwrap(c) : null;
  if (!Array.isArray(c)) return null;
  const text = c.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
  return text && !(e.type === 'user' && /^\s*</.test(text)) ? unwrap(text) : null;
}

/**
 * The sessions whose conversation mentions text (any case): [{ id (its transcript's), chat (its claude.ai id, when it's
 * a Claude app chat), snippet (around the newest mention), at (ms) }]. A Claude app chat is listed by its claude.ai id,
 * so each such transcript's chat is found (its running record, else claude.ai's events: sessionsOf).
 */
export async function search(text) {
  const hits = new Map();
  for (const { file, line } of await grepFiles(PROJECTS, text)) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if ((e.type !== 'user' && e.type !== 'assistant') || e.isSidechain || e.isMeta) continue;
    const said = spoken(e), s = said && snippet(said, text);
    if (!s) continue;
    const id = path.basename(file, '.jsonl'), at = Date.parse(e.timestamp ?? '') || 0, had = hits.get(id);
    if (!had || at > had.at) hits.set(id, { id, snippet: s, at });
  }
  if (!hits.size) return [];
  const chatOf = new Map(Object.entries(knownChats()));
  for (const r of running().values()) if (r.bridgeSessionId) chatOf.set(r.sessionId, r.bridgeSessionId);
  // Claude app chats not known yet: claude.ai is asked which they are (once each)
  const files = transcripts();
  const unknown = [...hits.keys()].some(id => !chatOf.has(id) && files.has(id) && factsOf(files.get(id)).app);
  const envs = unknown ? new Set(listServers().map(sv => sv.env)) : new Set();
  const rows = envs.size ? await claudeChats() : null;
  if (rows) {
    for (const [chat, session] of Object.entries(await sessionsOf(rows.filter(r => envs.has(r.env)).map(r => r.id)))) {
      if (!chatOf.has(session)) chatOf.set(session, chat);
    }
  }
  return [...hits.values()].map(h => (chatOf.has(h.id) ? { ...h, chat: chatOf.get(h.id) } : h));
}

/**
 * Says text to session id: into its inbox while it runs, else by continuing it in the background. Returns
 * { how: 'live' | 'resumed', detail }. o.user (what they typed it on: "Kindle"): the user's own words, typed outside
 * the agent's app. Claude Code has no way in for those but the same inbox: a message sent with this machine's login,
 * through claude.ai too, arrives as another session's (tried 2026-12-12), and Claude Code tells its Claude so. So
 * they go headed as the user's (userHeader); Claude acts on them, and won't take them as approval for a prompt.
 */
export async function send(id, text, o = {}) {
  if (o.user) text = `${userHeader(o.user)}\n\n${text}`;
  const live = running();
  // A claude.ai chat can be named by its own id (session_…, as in its link) as well as Claude Code's.
  const r = live.get(id) ?? [...live.values()].find(x => x.bridgeSessionId && id.endsWith(x.bridgeSessionId.replace(/^session_/, '')));
  if (r) {
    await inbox(r, text);
    return { how: 'live', detail: `into the running session (pid ${r.pid}, ${r.status === 'busy' ? 'busy: it reads it next' : 'idle'})` };
  }
  // A claude.ai chat that's asleep: brought back as opening it does (its server started, or asked to take it back),
  // then the message goes in, so nothing has to keep servers running in case a message comes.
  if (/^session_[A-Za-z0-9]+$/.test(id)) {
    const o = await openChat(id);
    // A Claude just started sets up its inbox (socket and key) a moment after it's listed: wait for it.
    const end = Date.now() + 30_000;
    for (;;) {
      const w = [...running().values()].find(x => x.bridgeSessionId === id);
      try {
        if (!w) throw new Error(`chat ${id} came back (${o.how}) but its Claude isn't listed as running yet`);
        await inbox(w, text);
        return { how: 'woken', detail: `brought back (${o.how}, in ${o.cwd}), then into it (pid ${w.pid})` };
      } catch (e) {
        if (Date.now() > end || !/no inbox|isn't listed|takes no messages|ENOENT|ECONNREFUSED/.test(String(e?.message ?? e))) throw e;
        await new Promise(res => setTimeout(res, 500));
      }
    }
  }
  const t = transcripts().get(id);
  const cwd = t && readHead(t.file).cwd;
  if (!cwd) throw new Error(`no transcript with a folder for Claude session ${id}`);
  if (!fs.existsSync(cwd)) throw new Error(`session ${id}'s folder ${cwd} is gone`);
  if (fromApp(t.file)) throw new Error(`session ${id} is a chat in the Claude app with no process on this box right now. ` +
    `Continuing it here would make a copy the user can't see in that chat, so nothing was sent. Ask the user to open ` +
    `the chat (that brings it back), then send again.`);
  const said = await new Promise((resolve, reject) => {
    execFile(CLAUDE, ['--bg', '--resume', id, text], { cwd, timeout: 60_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`claude --bg --resume failed: ${String(stderr).trim() || err.message}`));
      else resolve(String(stdout).trim());
    });
  });
  return { how: 'resumed', detail: `continued in the background in ${cwd} (claude --bg --resume)${said ? `: ${said.split('\n').pop()}` : ''}` };
}

/**
 * Stops chat id's running turn and keeps the chat: through claude.ai, as the app's stop button does, so it takes a
 * chat on Remote Control (the Claude app's). Returns { stopped, detail }; nothing running is stopped: false.
 */
export async function stop(id) {
  const live = running();
  const r = live.get(id) ?? [...live.values()].find(x => x.bridgeSessionId && id.endsWith(x.bridgeSessionId.replace(/^session_/, '')));
  if (!r) return { stopped: false, detail: 'nothing was running: its Claude is not running here' };
  if (r.status !== 'busy') return { stopped: false, detail: 'nothing was running: it was idle' };
  const chat = /^session_[A-Za-z0-9]+$/.test(id) ? id : r.bridgeSessionId;
  if (chat) {
    await interrupt(chat);
    return { stopped: true, detail: `interrupted its turn (pid ${r.pid}); the chat stays` };
  }
  // A chat in a terminal only: Esc, as the user would press it, when that terminal is a tmux pane Otto can type into.
  // (A SIGINT would end the whole Claude, not the turn.)
  const pane = (typeof r.tmux === 'string' && r.tmux.match(/(%\d+)$/)?.[1]) || paneOf(r.pid);
  if (!pane) throw new Error(`session ${id} isn't on Remote Control and isn't in a tmux pane, so Otto can't reach its turn: stop it in its own terminal (Esc)`);
  execFileSync('tmux', ['send-keys', '-t', pane, 'Escape'], { timeout: 5000 });
  return { stopped: true, detail: `pressed Esc in its terminal (tmux ${pane}, pid ${r.pid}); the chat stays` };
}

/** The tmux pane a process runs in (when its record doesn't say: Claude Code writes `tmux` in it): the pane whose shell is it or one of its parents. */
function paneOf(pid) {
  let panes;
  try {
    panes = new Map(execFileSync('tmux', ['list-panes', '-a', '-F', '#{pane_pid} #{pane_id}'], { encoding: 'utf8', timeout: 3000 })
      .trim().split('\n').map(l => l.split(' ')).map(([p, pane]) => [Number(p), pane]));
  } catch { return null; }
  for (let p = Number(pid), i = 0; p > 1 && i < 30; i++) {
    if (panes.has(p)) return panes.get(p);
    try { p = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(p)], { encoding: 'utf8', timeout: 3000 }).trim()); } catch { return null; }
  }
  return null;
}

/**
 * A new chat in cwd, in the Claude app: made on the folder's Remote Control server (started first if it's down; made,
 * in a folder that never had one), as the app makes one, with text as its first message. Named by claude.ai, as the
 * app's are (or `name`). A server started for it opens with an empty chat of its own, which is archived, so only the
 * new one shows. Without text (otto sessions start --empty: a chat someone will type into, e.g. from Ink), an empty
 * chat, named `name` or "<machine> chat <time>", returned once a Claude serves it, so it answers when opened.
 * Returns { agent, id (session_…), cwd, url, how, detail }.
 */
export async function start({ text, cwd, name, model, permissionMode, trust = false }) {
  const { server, started, opened, trusted } = await ensureServer(cwd, { trust });
  // Named for what it's asked, not for who passed it on (a header like otto sessions send's)
  const asked = text ? unheaded(text) : '';
  const title = name || (asked ? await nameFor(asked) || titleOf(asked) : emptyTitle());
  const chat = await createChat({ env: server.env, text, title, model, permissionMode });
  if (opened && opened !== chat) {
    await archive(opened).catch(() => {});
    adopt(server.cwd, chat);
  }
  if (!text) {
    const end = Date.now() + 40_000;
    while (!liveChat(chat)) {
      if (Date.now() > end) throw new Error(`chat ${chat} was made, but its Claude didn't start in 40 s`);
      await new Promise(r => setTimeout(r, 400));
    }
  }
  return {
    agent: 'claude', id: chat, cwd: server.cwd, url: `https://claude.ai/code/${chat}`,
    how: started ? 'server started' : 'started',
    detail: `a new chat on the Remote Control server in ${server.cwd}${started ? ' (started for it)' : ''}${trusted ? `; Claude Code now trusts ${trusted}` : ''}`,
  };
}

/** An empty chat's name: the machine and the time, as nothing it's asked can name it yet. */
function emptyTitle() {
  const host = (process.env.OTTO_DEVICE || os.hostname()).split('.')[0];
  return `${host} chat ${new Date().toTimeString().slice(0, 5)}`;
}

/** Whether new chats can start here: Claude Code is installed, and tmux for its servers. */
export function canStart() { return fs.existsSync(CLAUDE) && hasTmux(); }

/** One user message through a running session's peer inbox: the auth line, the message line, then end. */
function inbox(r, text) {
  const sock = r.messagingSocketPath;
  if (!sock || !r.peerProtocol) throw new Error(`session ${r.sessionId} (pid ${r.pid}) takes no messages: it has no inbox`);
  // The key file is named by a hash of the socket's path: as Claude wrote it (macOS keeps /tmp/…, a link to
  // /private/tmp/…), or resolved.
  let token;
  let real = sock;
  try { real = fs.realpathSync(sock); } catch {}
  for (const p of new Set([sock, real])) {
    try {
      const key = crypto.createHash('sha256').update(p).digest('hex');
      token = JSON.parse(fs.readFileSync(path.join(SESSIONS, `${r.pid}.${key}.key`), 'utf8')).peerToken;
      if (token) break;
    } catch {}
  }
  if (!token) throw new Error(`no inbox key for session ${r.sessionId} (pid ${r.pid})`);
  const message = { msg_id: crypto.randomUUID(), type: 'user', message: { role: 'user', content: text }, priority: 'next' };
  return new Promise((resolve, reject) => {
    const c = net.createConnection(sock);
    const timer = setTimeout(() => { c.destroy(); reject(new Error(`session ${r.sessionId}'s inbox didn't answer`)); }, 10_000);
    c.on('connect', () => c.end(`${JSON.stringify({ type: 'auth', token })}\n${JSON.stringify(message)}\n`));
    c.on('error', e => { clearTimeout(timer); reject(new Error(`session ${r.sessionId}'s inbox: ${e.message}`)); });
    c.on('close', () => { clearTimeout(timer); resolve(); });
    c.resume();
  });
}
