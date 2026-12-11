// Claude Code's sessions on this box, for `otto sessions`: list() and send(id, text), from what Claude Code itself
// leaves on disk, and through its own ways in. Otto starts, keeps and routes nothing.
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
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { HOME, grepFiles, snippet, titleOf } from '../lib.mjs';
import { chats as claudeChats, knownChats, remember, sessionsOf } from './claudeai.mjs';
import { alive, list as listServers, open as openChat } from './servers.mjs';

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
      let mtime;
      try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
      const id = f.slice(0, -6), had = all.get(id);
      if (!had || mtime > had.mtime) all.set(id, { file, mtime });
    }
  }
  return all;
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
        if (typeof text === 'string') text = text.replace(/^\[From [^\]\n]* via Otto\.[^\]\n]*\]\s*/, '');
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
 * running | stopped), pid (while running) }.
 */
export async function list({ since = 0 } = {}) {
  const local = listLocal({ since });
  // The Remote Control servers' chats, from claude.ai: every one of them (not only those that ran lately on this
  // machine), with its title and link, and the state of its server; a running one's process adds its state.
  const servers = listServers(), byEnv = new Map(servers.map(sv => [sv.env, sv]));
  const serverOf = cwd => servers.find(sv => sv.folders.includes(cwd));
  const rows = byEnv.size ? await claudeChats() : null;
  if (!rows) return local.map(x => (x.remote && serverOf(x.cwd) ? { ...x, server: serverOf(x.cwd).running ? 'running' : 'stopped' } : x));
  const byChat = new Map(local.filter(x => x.chat).map(x => [x.chat, x]));
  const out = [];
  for (const c of rows) {
    const sv = byEnv.get(c.env), l = byChat.get(c.id);
    if (!sv || (!l && c.updated < since)) continue;
    out.push({
      agent: 'claude', id: c.id, name: null, title: c.title ?? l?.title ?? null, cwd: sv.cwd,
      lastActive: Math.max(c.updated, l?.lastActive ?? 0), state: l?.state ?? 'not running', remote: true, chat: c.id,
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
  const f = { mtime: t.mtime, head: readHead(t.file), name: customName(t.file), app: fromApp(t.file) };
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
    const f = t ? factsOf(t) : null;
    const h = f ? f.head : { title: null, cwd: null, headless: false };
    if (!r && h.headless) continue;
    const named = r?.nameSource && r.nameSource !== 'derived' ? r.name : null;
    out.push({
      agent: 'claude', id,
      name: f?.name || named || r?.name || null,
      title: h.title,
      cwd: r?.cwd ?? h.cwd,
      lastActive: Math.max(t?.mtime ?? 0, r?.updatedAt ?? 0),
      state: r ? (r.status === 'busy' ? 'busy' : 'idle') : 'not running',
      remote: r ? !!r.bridgeSessionId : !!f?.app,
      ...(r?.bridgeSessionId ? { chat: r.bridgeSessionId } : {}),
      ...(r ? { pid: r.pid } : {}),
    });
  }
  return out;
}

/** What a transcript line says (the user's words or Claude's), for a search: null for tool output, commands, notes. */
function spoken(e) {
  const c = e.message?.content;
  const unwrap = s => s.replace(/^\[From [^\]\n]* via Otto\.[^\]\n]*\]\s*/, '');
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
 * { how: 'live' | 'resumed', detail }.
 */
export async function send(id, text) {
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
 * A new session in the background, in cwd: `claude --bg` with the text as its first prompt. Never Remote Control:
 * it stays on this machine. `--session-id` isn't taken with `--bg` (it gets an id of its own), so the id is read
 * from what `claude --bg` prints ("backgrounded · <short id>") and looked up in `claude agents --json`.
 * Returns { id, name, cwd, how: 'started', detail }.
 */
export async function start({ text, cwd, name, model, permissionMode = 'auto' }) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) delete env[k];
  const args = ['--bg', '--permission-mode', permissionMode, '-n', name, ...(model ? ['--model', model] : []), text];
  const out = await new Promise((resolve, reject) => {
    execFile(CLAUDE, args, { cwd, env, timeout: 60_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`claude --bg failed: ${String(stderr).trim() || String(stdout).trim() || err.message}`));
      else resolve(String(stdout));
    });
  });
  const short = out.match(/backgrounded\s*·\s*([0-9a-f]{8})/)?.[1];
  if (!short) throw new Error(`claude --bg said nothing about the new session: ${out.trim().slice(0, 200)}`);
  const agents = await new Promise(resolve => {
    execFile(CLAUDE, ['agents', '--json'], { cwd, env, timeout: 20_000 }, (err, stdout) => {
      try { resolve(err ? [] : JSON.parse(String(stdout))); } catch { resolve([]); }
    });
  });
  const found = agents.find(a => a.id === short || String(a.sessionId ?? '').startsWith(short));
  return { id: found?.sessionId ?? short, name, cwd, how: 'started', detail: `started in the background in ${cwd} (claude --bg, ${short})` };
}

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
