// Claude Code's Remote Control servers on this machine, for `otto servers` and the app's Chats: list(), start(cwd),
// stop(cwd). A server is `claude remote-control --spawn=same-dir` in a folder: it makes the folder a device on
// claude.ai, and each chat there gets a Claude process of its own, in that folder. Everything comes from what Claude
// Code leaves on disk, and one record of Otto's own: every device (environment) this machine has had, and its folder.
//
// - That record (~/.local/state/otto/claude-servers.json: { env: { cwd, last, seen } }) is kept because a folder's
//   pointer (below) holds only its newest device, and can go: Claude's server left offline for a while (2026-12-13:
//   the Lenovo half an hour without a network) is gone with its pointer, and a server started in a folder without
//   one is a new device. Every device seen in a pointer is written down, and listed from the record when its pointer
//   is gone or holds another: its chats stay listed (as stopped), and waking one starts its own device again.
//
// - Each folder a server has run in has ~/.claude/projects/<folder, non-alphanumerics as "-">/bridge-pointer.json:
//   {environmentId (the device), sessionId (its last chat), pid, procStart, dir}. The server is running while that pid
//   is. Its folder is the pointer's dir; a pointer without one (older, or Otto's own) has it found again from
//   ~/.claude.json's projects and the transcripts beside it (the directory's name loses the path).
// - Starting writes the pointer back without its pid (the device and the chat to bring back), then runs the server in
//   tmux session "rcf-<sha1(folder), 10 hex>", so it outlives Otto and can be looked at (tmux attach -t rcf-…). The
//   same names as the devbox hub's (devbox-hub/hub/sessions.py), so either stops what the other started.
// - Stopping ends that tmux session (and with it the server and its chats' Claudes), or the server's process when
//   it was started some other way.
// - A folder no server has run in gets one only for a new chat there (ensure(): `claude remote-control` run there,
//   in the same tmux session), never from start(): `otto servers start` and opening a chat work on existing servers.
// - Trust: Claude asks once per folder whether to trust it, and a server won't start until it's answered. A user
//   typing a folder into New chat has answered it (there's no lesser mode the question would choose between), so
//   ensure(cwd, { trust: true }) records the answer as Claude's own dialog does (trust()); without it, an untrusted
//   folder is refused. An agent starting a chat passes it only when the user asked for that folder: a repo it just
//   cloned shouldn't run its hooks on its own say-so.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { HOME } from '../lib.mjs';
import { changed, envOf, reachable, reconnect } from './claudeai.mjs';

const CLAUDE_DIR = process.env.OTTO_CLAUDE_DIR || path.join(HOME, '.claude');
const PROJECTS = path.join(CLAUDE_DIR, 'projects');
const SESSIONS = path.join(CLAUDE_DIR, 'sessions');
const CLAUDE_JSON = process.env.OTTO_CLAUDE_JSON || path.join(HOME, '.claude.json');
const CLAUDE = process.env.CLAUDE_BIN || path.join(HOME, '.local/bin/claude');
const startMs = () => Number(process.env.OTTO_SERVER_START_MS) || 30_000;
// A start an earlier wait gave up on is waited on again, not begun again, while it's this young
const JOIN_MS = 3 * 60_000;
const OPEN_MS = Number(process.env.OTTO_CHAT_OPEN_MS) || 40_000;

const STATE = path.join(process.env.XDG_STATE_HOME || path.join(HOME, '.local/state'), 'otto', 'claude-servers.json');
// Claude refuses to start in a folder it thinks is still served (for minutes after a server there stopped: claude.ai
// still counts the old one online). That's waited through, trying again every BUSY_RETRY_MS for up to BUSY_MS.
const busyMs = () => Number(process.env.OTTO_SERVER_BUSY_MS) || 6 * 60_000;
const busyRetryMs = () => Number(process.env.OTTO_SERVER_BUSY_RETRY_MS) || 15_000;
const BUSY = /already served by a terminal/;

const isDir = cwd => { try { return fs.statSync(cwd).isDirectory(); } catch { return false; } };
// A server Claude gave up on is restarted for this long after; then it's left for the user.
const REVIVE_MS = 24 * 3_600_000;

const projectDir = cwd => path.join(PROJECTS, cwd.replace(/[^A-Za-z0-9]/g, '-'));
const tmuxName = cwd => 'rcf-' + crypto.createHash('sha1').update(cwd).digest('hex').slice(0, 10);

/** The pid runs, and (on Linux, when the record has it) started at procStart: field 22 of /proc/<pid>/stat. */
export function alive(pid, procStart) {
  if (!pid) return false;
  if (process.platform === 'linux') {
    try {
      const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const stat = f.slice(f.lastIndexOf(') ') + 2).split(' ');
      // A zombie (Z: exited, not yet reaped) or a dead one (X) has quit
      return !/^[ZX]$/.test(stat[0]) && (!procStart || stat[19] === String(procStart));
    } catch { return false; }
  }
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** tmux, wherever it is (a Mac's launchd PATH has no /opt/homebrew/bin). */
let tmuxBin;
function tmux() {
  if (tmuxBin !== undefined) return tmuxBin;
  for (const p of [...(process.env.PATH ?? '').split(':').filter(Boolean).map(d => path.join(d, 'tmux')), '/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux']) {
    try { fs.accessSync(p, fs.constants.X_OK); return (tmuxBin = p); } catch {}
  }
  return (tmuxBin = null);
}

export const hasTmux = () => !!tmux();

function runTmux(...args) {
  const bin = tmux();
  if (!bin) throw new Error('tmux is not installed on this machine');
  // OTTO_TMUX_SOCKET: a tmux server of its own (the tests'), never the user's.
  const sock = process.env.OTTO_TMUX_SOCKET ? ['-S', process.env.OTTO_TMUX_SOCKET] : [];
  try { return { ok: true, out: execFileSync(bin, [...sock, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; }
  catch (e) { return { ok: false, out: String(e.stdout ?? ''), err: String(e.stderr ?? e.message) }; }
}

/** The folders Claude knows (their paths), by project directory name. */
let known = { at: 0, size: 0, map: new Map() };
function folders() {
  let st;
  try { st = fs.statSync(CLAUDE_JSON); } catch { st = null; }
  if (st && st.mtimeMs === known.at && st.size === known.size) return known.map;
  const map = new Map();
  for (const cwd of Object.keys(readJson(CLAUDE_JSON)?.projects ?? {})) map.set(path.basename(projectDir(cwd)), cwd);
  known = { at: st?.mtimeMs ?? 0, size: st?.size ?? 0, map };
  return map;
}

/** A transcript's folder: the first "cwd" in its first lines. */
function transcriptCwd(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(1 << 16);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(buf.subarray(0, n).toString('utf8'));
      return m ? JSON.parse(`"${m[1]}"`) : null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

/** A project directory's folder, and when its chats last wrote (ms). */
function folderOf(dir) {
  let cwd = folders().get(dir) ?? null, active = 0;
  let files = [];
  try { files = fs.readdirSync(path.join(PROJECTS, dir)).filter(f => f.endsWith('.jsonl')); } catch {}
  for (const f of files) {
    const file = path.join(PROJECTS, dir, f);
    try { active = Math.max(active, fs.statSync(file).mtimeMs); } catch {}
    if (!cwd) {
      const c = transcriptCwd(file);
      if (c && path.basename(projectDir(c)) === dir) cwd = c;
    }
  }
  return { cwd, active };
}

/** The chats a Claude serves now, by folder: their claude.ai ids, and when the folder's last did something. */
function liveChats() {
  const live = new Map();
  let files = [];
  try { files = fs.readdirSync(SESSIONS).filter(f => /^\d+\.json$/.test(f)); } catch {}
  for (const f of files) {
    const r = readJson(path.join(SESSIONS, f));
    if (!r?.bridgeSessionId || !r.cwd || !alive(r.pid, r.procStart)) continue;
    const l = live.get(r.cwd) ?? { chats: [], at: 0 };
    l.chats.push(r.bridgeSessionId);
    l.at = Math.max(l.at, Number(r.updatedAt) || 0);
    live.set(r.cwd, l);
  }
  return live;
}

/**
 * The devices this machine has had: { env: { cwd, last (its last chat), seen (ms: last seen in a pointer), up (its
 * server ran when last looked), chats (the chats it served then), gaveUp (ms: when its server was found gone with its
 * pointer, which only Claude giving up does: revive()) } }.
 */
function devices() {
  return readJson(STATE) ?? {};
}

function save(had) {
  try {
    fs.mkdirSync(path.dirname(STATE), { recursive: true });
    const tmp = `${STATE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(had, null, 1));
    fs.renameSync(tmp, STATE);
  } catch {}
}

/**
 * Writes down what the pointers say now (seen: { env: { cwd, last, running, chats } }), when that changes the record.
 * A device whose server ran and whose pointer is now gone (not replaced by another device's) was given up on by
 * Claude: a server left offline for 10 minutes quits and deletes its pointer (tried 2026-12-13), where a stop, a kill
 * or Ctrl-C leave it.
 */
function record(seen) {
  const had = devices(), before = JSON.stringify(had);
  // The device a folder's pointer held last: the one seen there most lately
  const newest = cwd => Object.entries(had).filter(([, d]) => d.cwd === cwd).sort((a, b) => b[1].seen - a[1].seen)[0]?.[0];
  const stamp = () => Math.max(Date.now(), ...Object.values(had).map(x => (x.seen ?? 0) + 1));
  for (const [env, d] of Object.entries(seen)) {
    const h = had[env] ?? {};
    const fresh = h.cwd === d.cwd && newest(d.cwd) === env && Date.now() - (h.seen ?? 0) < 86_400_000;
    const { gaveUp, ...rest } = h;
    had[env] = {
      ...rest, cwd: d.cwd, last: d.last ?? h.last ?? null, seen: fresh ? h.seen : stamp(), up: d.running,
      chats: d.running && d.chats.length ? d.chats : h.chats ?? [],
    };
  }
  const pointed = new Set(Object.values(seen).map(d => d.cwd));
  for (const [env, h] of Object.entries(had)) {
    if (env in seen || !h.up) continue;
    had[env] = { ...h, up: false, ...(pointed.has(h.cwd) ? {} : { gaveUp: Date.now() }) };
  }
  if (JSON.stringify(had) !== before) save(had);
}

/**
 * The servers: every folder a Remote Control server has run in (that still exists), most recently active first.
 * One per device (env: its environmentId). Each: { cwd, env, running, pid (while running), chats (how many of its chats a Claude
 * serves now), live (their claude.ai ids), active (ms: its chats' last activity), last (its last chat, session_…),
 * folders (cwd and the folders its chats ran in) }.
 */
export function list() {
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS); } catch {}
  const live = liveChats(), out = [], found = new Map();
  for (const dir of dirs) {
    const p = readJson(path.join(PROJECTS, dir, 'bridge-pointer.json'));
    if (!p?.environmentId) continue;
    // The folder: the pointer's own (Claude writes it there), else ~/.claude.json's projects or a transcript's
    const f = folderOf(dir);
    const own = typeof p.dir === 'string' && path.basename(projectDir(p.dir)) === dir ? p.dir : null;
    const cwd = own ?? f.cwd, active = f.active;
    if (!cwd) continue;
    found.set(cwd, f);
    const running = alive(p.pid, p.procStart), l = live.get(cwd);
    if (!isDir(cwd)) continue;
    out.push({
      cwd, env: p.environmentId, running, ...(running ? { pid: p.pid } : {}),
      chats: l?.chats.length ?? 0, live: l?.chats ?? [],
      active: Math.max(active, l?.at ?? 0),
      ...(p.sessionId ? { last: p.sessionId } : {}),
      current: true,
    });
  }
  // The devices whose pointer is gone or holds another now: stopped (a server's pid is only ever in its pointer, and
  // a folder runs one server at a time), their chats still theirs.
  const listed = new Set(out.map(x => x.env));
  for (const [env, d] of Object.entries(devices())) {
    if (listed.has(env) || !d?.cwd || !isDir(d.cwd)) continue;
    const f = found.get(d.cwd) ?? folderOf(path.basename(projectDir(d.cwd)));
    out.push({ cwd: d.cwd, env, running: false, chats: 0, live: [], active: f.active, ...(d.last ? { last: d.last } : {}), current: false, seen: d.seen ?? 0 });
  }
  // A server's chats can run in folders of their own (~/.rc/<id>), each with a copy of its pointer: one device is
  // one server, listed at its own folder (not a hidden one; else the shortest path).
  // Its chats and activity are the whole group's; `folders` are all of them, for matching chats to their server.
  const hidden = cwd => path.relative(HOME, cwd).split(path.sep).some(s => s.startsWith('.'));
  const groups = new Map();
  for (const s of out) groups.set(s.env, [...(groups.get(s.env) ?? []), s]);
  const merged = [...groups.values()].map(g => {
    const main = g.reduce((a, b) => (hidden(a.cwd) !== hidden(b.cwd) ? (hidden(a.cwd) ? b : a) : (b.cwd.length < a.cwd.length ? b : a)));
    const live = g.flatMap(x => x.live);
    return { ...main, running: g.some(x => x.running), chats: live.length, live, active: Math.max(...g.map(x => x.active)), folders: g.map(x => x.cwd), current: g.some(x => x.current) };
  });
  record(Object.fromEntries(merged.filter(x => x.current).map(x => [x.env, { cwd: x.cwd, last: x.last ?? null, running: x.running, chats: x.live }])));
  return merged.sort((a, b) => Number(b.running) - Number(a.running) || b.active - a.active || Number(b.current) - Number(a.current));
}

/**
 * The folder's server: of the devices it has had, the running one, else the one its pointer names, else the last
 * seen. (A folder runs one at a time.)
 */
function serverIn(rows, cwd) {
  const all = rows.filter(x => x.cwd === cwd || x.folders.includes(cwd));
  return all.find(x => x.running) ?? all.find(x => x.current) ?? all.sort((a, b) => (b.seen ?? 0) - (a.seen ?? 0))[0] ?? null;
}

function server(cwd) {
  const s = serverIn(list(), cwd);
  if (!s) throw new Error(`no Remote Control server has run in ${cwd} on this machine (start one there once: claude remote-control)`);
  return s;
}

/** The last thing Claude printed in tmux session `name` (one line, cut short), or ''. */
function lastSaid(name) {
  const out = runTmux('capture-pane', '-p', '-J', '-S', '-', '-t', `=${name}:`).out;
  const line = out.split('\n').map(l => l.trim()).filter(l => l && !/^Pane is dead/.test(l)).pop() ?? '';
  return line.replace(/\s+/g, ' ').slice(0, 160);
}

/**
 * Why Claude didn't start in tmux session `name`, and the session gone: its "Error: …" text, else `what` with the
 * last thing it printed.
 */
function failure(name, what) {
  const out = runTmux('capture-pane', '-p', '-J', '-S', '-', '-t', `=${name}:`).out;
  const last = lastSaid(name);
  runTmux('kill-session', '-t', `=${name}`);
  const said = out.split('Error:')[1]?.split('Pane is dead')[0]?.replace(/\s+/g, ' ').trim();
  return new Error(said || (last ? `${what} (it said: ${last})` : what));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** The folder Claude keeps cwd's trust under: its git repo's root (Claude looks no higher), else cwd itself. */
function trustRoot(cwd) {
  try {
    const top = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (top) return top;
  } catch {}
  return cwd;
}

/** Whether Claude Code trusts cwd (its trust dialog was answered yes there). */
export function trusted(cwd) {
  return readJson(CLAUDE_JSON)?.projects?.[trustRoot(cwd)]?.hasTrustDialogAccepted === true;
}

/**
 * Records cwd as trusted, as Claude's trust dialog does when answered yes: ~/.claude.json's
 * projects.<root>.hasTrustDialogAccepted (root: trustRoot). Written whole and renamed into place, so a Claude reading it
 * never sees half of it. Returns the folder trusted.
 */
export function trust(cwd) {
  const root = trustRoot(cwd);
  const data = readJson(CLAUDE_JSON);
  if (!data) throw new Error(`can't read ${CLAUDE_JSON} to record the trust in ${root}`);
  const project = ((data.projects ??= {})[root] ??= {});
  if (project.hasTrustDialogAccepted === true) return root;
  project.hasTrustDialogAccepted = true;
  const tmp = `${CLAUDE_JSON}.otto-tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  try { fs.chmodSync(tmp, fs.statSync(CLAUDE_JSON).mode & 0o777); } catch {}
  fs.renameSync(tmp, CLAUDE_JSON);
  return root;
}

/**
 * Starts the folder's server (as its device, bringing back `chat`, else its last chat), unless it runs. Returns its
 * row. env: which of the folder's devices (a chat's own, to wake it); else the folder's (serverIn()). Never a new one:
 * its pointer is written back as that device first, which Claude takes up.
 */
export async function start(cwd, chat, env) {
  const rows = list();
  const s = env ? rows.find(x => x.env === env) : serverIn(rows, cwd);
  if (!s) throw new Error(env ? `device ${env} was never a Remote Control server on this machine`
    : `no Remote Control server has run in ${cwd} on this machine (start one there once: claude remote-control)`);
  if (s.running) return s;
  const other = rows.find(x => x.running && x.env !== s.env && (x.folders.includes(s.cwd) || s.folders.includes(x.cwd)));
  if (other) throw new Error(`${s.cwd} is served by another of its Remote Control devices now (${other.env}), and a folder `
    + `runs one at a time: ${chat ? `chat ${chat}` : 'what was asked'} is on ${s.env}. Stop that server first (otto servers stop ${s.cwd})`);
  return launch(s.cwd, { sessionId: chat ?? s.last ?? '', environmentId: s.env, source: 'standalone' });
}

/** What tmux session `name`'s pane says, whole. */
const paneText = name => runTmux('capture-pane', '-p', '-J', '-S', '-', '-t', `=${name}:`).out;

/**
 * Runs `claude remote-control` in cwd, in its tmux session, and waits until its pointer says it's up: its row.
 * pointer: what's written to the folder's pointer before each try (the device and the chat to bring back); none for a
 * folder that never had a server (Claude makes a device).
 * Claude can take longer than the wait to come up (its first run after the machine restarted or Claude updated, on a
 * Mac: over 30 s): it's left starting then, and the next call waits on that same start instead of killing it and
 * beginning again, which would never get there.
 * For minutes after a server in the folder stopped, Claude refuses ("already served by a terminal claude
 * remote-control"): it's tried again until it takes (BUSY_MS), as the same device, never answered with a new one.
 */
async function launch(cwd, pointer) {
  const file = path.join(projectDir(cwd), 'bridge-pointer.json');
  const name = tmuxName(cwd);
  const begin = () => {
    if (pointer) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(pointer));
    }
    runTmux('kill-session', '-t', `=${name}`);
    // The pane stays if Claude exits at once, so failure() can read why; once it's up, it may go.
    const made = runTmux('new-session', '-d', '-s', name, '-c', cwd, CLAUDE, 'remote-control', '--spawn=same-dir', ';',
      'set-option', '-w', '-t', `=${name}:`, 'remain-on-exit', 'on');
    if (!made.ok) throw new Error(`tmux couldn't start it: ${made.err.trim()}`);
  };
  const [dead, created] = runTmux('display-message', '-p', '-t', `=${name}:`, '#{pane_dead} #{session_created}').out.trim().split(' ');
  const joined = dead === '0' && Date.now() - Number(created) * 1000 < JOIN_MS;
  if (!joined) begin();
  const busyEnd = Date.now() + busyMs();
  for (;;) {
    const wait = startMs(), end = Date.now() + wait;
    let died = false;
    while (Date.now() < end) {
      const q = readJson(file);
      if (q?.pid && q.environmentId && alive(q.pid, q.procStart)) {
        runTmux('set-option', '-w', '-t', `=${name}:`, 'remain-on-exit', 'off');
        return server(cwd);
      }
      if (runTmux('display-message', '-p', '-t', `=${name}:`, '#{pane_dead}').out.trim() === '1') { died = true; break; }
      // A folder Claude Code hasn't been trusted in asks first, and would wait for an answer: that's the user's to give
      if (/Trust .*\[y\/N\]/.test(runTmux('capture-pane', '-p', '-J', '-t', `=${name}:`).out)) {
        runTmux('kill-session', '-t', `=${name}`);
        throw new Error(`Claude Code doesn't trust ${trustRoot(cwd)} yet: start the chat with --trust if the user asked for this folder`);
      }
      await sleep(400);
    }
    if (died && BUSY.test(paneText(name)) && Date.now() < busyEnd) {
      await sleep(busyRetryMs());
      begin();
      continue;
    }
    if (died) throw failure(name, "Claude's Remote Control server didn't start");
    const last = lastSaid(name);
    throw new Error(`Claude's Remote Control server is still starting after ${Math.round(wait / 1000)} s`
      + ` (its first start after a restart or an update can be slow): try again in a minute${last ? ` (it says: ${last})` : ''}`);
  }
}

/**
 * The folder's server, running, for a new chat there: as it is, started, or made (a folder no server has run in).
 * trust: the folder is trusted first (trust()), when it isn't. { server: its row, started: whether it had to be,
 * opened: the chat it opened with, when starting it made a new one (a fresh server always does: an empty chat named
 * after the machine), trusted: the folder whose trust was recorded for it, if any }.
 */
export async function ensure(cwd, { trust: allow = false } = {}) {
  const s = serverIn(list(), cwd);
  if (s?.running) return { server: s, started: false, opened: null, trusted: null };
  const recorded = allow && !trusted(s?.cwd ?? cwd) ? trust(s?.cwd ?? cwd) : null;
  const file = path.join(projectDir(s?.cwd ?? cwd), 'bridge-pointer.json');
  // The chat a known device comes back with is its last one (from its pointer, or the record when that's gone)
  const before = (s ? s.last : readJson(file)?.sessionId) || null;
  const up = s ? await start(s.cwd, undefined, s.env) : await launch(cwd);
  const after = readJson(file)?.sessionId || null;
  return { server: up, started: true, opened: after && after !== before ? after : null, trusted: recorded };
}

/**
 * Makes chat the folder's last one in its pointer (what starting it again brings back), in place of the empty chat a
 * new server opened with, which was archived.
 */
export function adopt(cwd, chat) {
  const file = path.join(projectDir(cwd), 'bridge-pointer.json');
  const p = readJson(file);
  if (p) fs.writeFileSync(file, JSON.stringify({ ...p, sessionId: chat }));
}

/** Stops the folder's server, and its chats' Claudes with it. Returns its row. */
export async function stop(cwd) {
  const s = server(cwd);
  const name = tmuxName(cwd);
  if (tmux() && runTmux('has-session', '-t', `=${name}`).ok) runTmux('kill-session', '-t', `=${name}`);
  const p = readJson(path.join(projectDir(cwd), 'bridge-pointer.json'));
  if (p && alive(p.pid, p.procStart)) {
    try { process.kill(p.pid, 'SIGTERM'); } catch {}
  }
  for (let i = 0; i < 25 && s.pid && alive(s.pid); i++) await sleep(200);
  return server(cwd);
}

/** A Claude serving this claude.ai chat now: its session record (status busy | idle), or null. */
export function liveChat(chat) {
  let files = [];
  try { files = fs.readdirSync(SESSIONS).filter(f => /^\d+\.json$/.test(f)); } catch {}
  for (const f of files) {
    const r = readJson(path.join(SESSIONS, f));
    if (r?.bridgeSessionId === chat && alive(r.pid, r.procStart)) return r;
  }
  return null;
}

/**
 * Brings a claude.ai chat of one of this machine's servers back, so it answers when opened: its server is asked to
 * take it back (bridge/reconnect) when it runs, else started with it. Waits until a Claude serves it. Returns
 * { chat, cwd, url, how: live | reconnected | started }.
 */
export async function open(chat) {
  if (!/^session_[A-Za-z0-9]+$/.test(chat ?? '')) throw new Error('a claude.ai chat id, please (session_…)');
  const url = `https://claude.ai/code/${chat}`;
  const now = liveChat(chat);
  if (now) return { chat, cwd: now.cwd, url, how: 'live' };
  const env = await envOf(chat);
  const s = list().find(x => x.env === env);
  if (!s) throw new Error(`chat ${chat} isn't on a Remote Control server of this machine`);
  let how;
  if (s.running) { await reconnect(env, chat); how = 'reconnected'; }
  else { await start(s.cwd, chat, env); how = 'started'; }
  changed();
  const end = Date.now() + OPEN_MS;
  while (Date.now() < end) {
    if (liveChat(chat)) return { chat, cwd: s.cwd, url, how };
    await sleep(400);
  }
  throw new Error(`the server in ${s.cwd} is up, but the chat's Claude didn't start in ${OPEN_MS / 1000} s`);
}

/**
 * Restarts the servers Claude gave up on (record()), once claude.ai answers again: each as its own device, bringing
 * back its last chat, and the others it served then asked back (bridge/reconnect). A server stopped on purpose (otto
 * servers stop, Ctrl-C, the machine's restart) keeps its pointer and isn't one of them. For the device daemon, every
 * minute. Returns what it did: [{ env, cwd, how: restarted | left (why) | failed (tried again next time) }].
 */
export async function revive() {
  list();
  const due = Object.entries(devices()).filter(([, d]) => d.gaveUp);
  if (!due.length || !(await reachable())) return [];
  const out = [];
  for (const [env, d] of due) {
    let how;
    try {
      if (!isDir(d.cwd)) throw Object.assign(new Error('its folder is gone'), { final: true });
      await start(d.cwd, undefined, env);
      for (const c of d.chats ?? []) if (c !== d.last) await reconnect(env, c).catch(() => {});
      changed();
      how = 'restarted';
    } catch (e) {
      const why = String(e?.message ?? e);
      if (!e?.final && !/served by another/.test(why) && Date.now() - d.gaveUp < REVIVE_MS) { out.push({ env, cwd: d.cwd, how: `failed: ${why}` }); continue; }
      how = `left: ${why}`;
    }
    const had = devices();
    if (had[env]) { delete had[env].gaveUp; save(had); }
    out.push({ env, cwd: d.cwd, how });
  }
  return out;
}

export const _test = { tmuxName, projectDir, trustRoot };
