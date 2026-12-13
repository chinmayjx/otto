// Codex's chats on this machine, for `otto sessions` and the app's Chats: list(), from Codex's own state database
// (~/.codex/state_5.sqlite, read-only). Each chat opens in the ChatGPT app on its paired host by
// codex://threads/<thread>?hostId=<environment_id>: the form the app's own in-app links use (from its decompiled code).
// The app keys hosts by their remote-control environment id (env_e_…), not the server id (srv_e_…), and threadAccess
// is for shared threads only: with any other host it shows "This task is not available on a connected host" and stays
// on the list. environment_id is this machine's remote-control enrollment (table remote_control_enrollments), so only a
// machine paired with the ChatGPT app gives links.
// The app ignores a link to the thread already on top of its navigation, and Back from a linked thread only goes to the
// host's list (the thread's route stays on top), so opening the same chat again would do nothing. The app also takes
// the host as slingshot:<environment_id>:8765 (its own key for it), a different route to the same thread: urls gives
// both, and the phone app takes them in turn.
//
// Listed: the user's own threads from the Codex TUI and the ChatGPT app, not archived (not `codex exec` runs, subagents,
// reviews or other tools' threads). A chat is "idle" (answers when opened) while the remote-control daemon runs: its
// control socket, ~/.codex/app-server-control/app-server-control.sock, points at a live socket. With the daemon down a
// chat is "not running" and wake: open(id) starts the daemon (codex remote-control start) before its link is used.
//
// A new chat (start) is made in that daemon, as the ChatGPT app makes one: its control socket speaks the app-server's
// JSON-RPC over a WebSocket (what `codex app-server proxy` passes stdio through to), so Otto connects to it as a client
// (initialize, thread/start in the folder, turn/start with the message) and leaves. The daemon runs the turn on its own,
// and the thread is the daemon's (its originator is the daemon's, which the list shows), so the app has it on the host.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { HOME, grepFiles, snippet, unheaded } from '../lib.mjs';
import { convert } from './messages.mjs';
import { lastLine, page } from '../transcript.mjs';

const CODEX = process.env.CODEX_HOME || path.join(HOME, '.codex');
const link = (thread, host) => `codex://threads/${thread}?hostId=${encodeURIComponent(host)}`;

const KINDS = new Set(['otto', 'codex-tui', 'codex_chatgpt_android_remote', 'codex_chatgpt_ios_remote', 'codex_chatgpt_remote', 'codex_vscode', 'Codex Desktop']);

function db() {
  const file = path.join(CODEX, 'state_5.sqlite');
  if (!fs.existsSync(file)) return null;
  // node:sqlite is still flagged experimental: its one warning isn't news.
  const warn = process.emitWarning;
  process.emitWarning = (w, ...a) => (String(w).includes('SQLite') ? undefined : warn.call(process, w, ...a));
  try {
    // eslint-disable-next-line no-undef
    const { DatabaseSync } = globalThis.process.getBuiltinModule('node:sqlite');
    return new DatabaseSync(file, { readOnly: true });
  } catch { return null; } finally { process.emitWarning = warn; }
}

const SOCKET = path.join(CODEX, 'app-server-control', 'app-server-control.sock');

/** The remote-control daemon is up: its control socket's target exists. */
function daemonUp() {
  try { return fs.statSync(SOCKET).isSocket(); } catch { return false; }
}

/** This machine's remote-control enrollment (environment_id: its host in the ChatGPT app), or null when it isn't paired. */
function hostOf(d) {
  return d.prepare('select environment_id from remote_control_enrollments where environment_id is not null order by updated_at desc limit 1').get()?.environment_id ?? null;
}

/** A chat's title: Codex's (its first message, else its own name for it), without Otto's header; its first line. */
function said(title, first) {
  return (unheaded(title) || unheaded(first)).split('\n')[0].slice(0, 120) || null;
}

/**
 * Whether a chat is answering now: its transcript's last turn marker is task_started (a turn ends with task_complete
 * or turn_aborted), and it was written in the last 15 min (a turn cut off by a crash ends nothing). at: when the
 * transcript was last written. Only recent transcripts are read, back from the end to their last marker.
 */
function working(file) {
  if (!file) return null;
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (Date.now() - st.mtimeMs > 15 * 60_000) return { busy: false, at: st.mtimeMs };
  // The last turn marker, reading back from the end a chunk at a time (a long turn's tool output can be megabytes)
  let last;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const CHUNK = 256 << 10, OVERLAP = 64;
      for (let end = st.size; end > 0 && !last && st.size - end < (32 << 20); end -= CHUNK - OVERLAP) {
        const start = Math.max(0, end - CHUNK);
        const b = Buffer.alloc(end - start);
        fs.readSync(fd, b, 0, b.length, start);
        last = [...b.toString('utf8').matchAll(/"type":"(task_started|task_complete|turn_aborted)"/g)].pop()?.[1];
        if (start === 0) break;
      }
    } finally { fs.closeSync(fd); }
  } catch { return { busy: false, at: st.mtimeMs }; }
  return { busy: last === 'task_started', at: st.mtimeMs };
}

/** The transcripts of the chats the last list() saw active lately: the ones that can go busy or idle (stamp()). */
let recent = new Map();

/**
 * A cheap fingerprint of what list() reads, for watching it (box/device/src/live.ts): Codex's state database (and its
 * write-ahead log), whether its daemon is up, and the transcripts of the chats active lately, where busy and idle are.
 */
export function stamp() {
  const m = f => { try { return String(fs.statSync(f).mtimeMs); } catch { return '-'; } };
  const file = path.join(CODEX, 'state_5.sqlite');
  return [m(file), m(file + '-wal'), daemonUp(), ...[...recent.values()].map(m)].join('|');
}

/**
 * Codex's chats active since `since` (ms): { agent: 'codex', id, name, title, cwd, lastActive, state: busy | idle |
 * not running, remote, chat, url }.
 */
export function list({ since = 0 } = {}) {
  const d = db();
  if (!d) return [];
  recent = new Map();
  try {
    const host = hostOf(d);
    const rows = d.prepare(`select id, cwd, name, title, first_user_message, updated_at_ms, originator, thread_source, rollout_path
      from threads where archived = 0 and updated_at_ms >= ? order by updated_at_ms desc limit 200`).all(since);
    const up = daemonUp();
    for (const r of rows) if (r.rollout_path && Date.now() - (Number(r.updated_at_ms) || 0) < 15 * 60_000) recent.set(r.id, r.rollout_path);
    return rows.filter(r => (r.thread_source ?? 'user') === 'user' && KINDS.has(r.originator)).map(r => ({
      agent: 'codex', id: r.id, name: r.name || null,
      title: said(r.title, r.first_user_message),
      cwd: r.cwd || null, lastActive: Math.max(Number(r.updated_at_ms) || 0, working(r.rollout_path)?.at ?? 0),
      state: up && host ? (working(r.rollout_path)?.busy ? 'busy' : 'idle') : 'not running', remote: !!host, chat: r.id,
      ...(host && !up ? { wake: true } : {}),
      ...(host ? { url: link(r.id, host), urls: [link(r.id, host), link(r.id, `slingshot:${host}:8765`)] } : {}),
    }));
  } catch { return []; } finally { d.close(); }
}

/**
 * The chats whose conversation mentions text (any case), from Codex's transcripts (~/.codex/sessions/…/rollout-…-<thread
 * id>.jsonl): [{ id (the thread), snippet (around the newest mention), at (ms) }]. The user's words and Codex's replies
 * only: not instructions Codex was given (AGENTS.md, environment context), nor tool output.
 */
export async function search(text) {
  const hits = new Map();
  for (const { file, line } of await grepFiles(path.join(CODEX, 'sessions'), text)) {
    if (!line.includes('"type":"response_item"') || !/"role":"(user|assistant)"/.test(line)) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const p = e.payload;
    if (p?.type !== 'message' || (p.role !== 'user' && p.role !== 'assistant') || !Array.isArray(p.content)) continue;
    const said = p.content.filter(b => typeof b?.text === 'string').map(b => b.text).join('\n');
    if (p.role === 'user' && /^\s*(<|# AGENTS\.md instructions)/.test(said)) continue;
    const s = snippet(said, text);
    const id = path.basename(file, '.jsonl').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)?.[0];
    if (!s || !id) continue;
    const at = Date.parse(e.timestamp ?? '') || 0, had = hits.get(id);
    if (!had || at > had.at) hits.set(id, { id, snippet: s, at });
  }
  return [...hits.values()];
}

/** Each thread's transcript, once found (it never moves). */
const rollouts = new Map();
function rolloutOf(id) {
  if (rollouts.has(id)) return rollouts.get(id);
  const d = db();
  if (!d) return null;
  try {
    const f = d.prepare('select rollout_path from threads where id = ?').get(id)?.rollout_path ?? null;
    if (f) rollouts.set(id, f);
    return f;
  } catch { return null; } finally { d.close(); }
}

/**
 * A chat's history, from its transcript (adapters/transcript.mjs: page() and the items; messages.mjs: what a line
 * becomes): { state: working | idle | not running, model?, effort?, context?: { used, window } (tokens), items, cursor,
 * older, more?, reset? }. o: { before, after (cursors), limit, full }.
 */
export function messages(id, o = {}) {
  const file = rolloutOf(id);
  if (!file || !fs.existsSync(file)) throw Object.assign(new Error(`no transcript on this machine for Codex chat ${id}`), { status: 404 });
  const p = page(file, convert, o);
  const state = working(file)?.busy ? 'working' : daemonUp() ? 'idle' : 'not running';
  const turn = lastLine(file, ['"type":"turn_context"'], e => (e.type === 'turn_context' && e.payload?.model
    ? { model: e.payload.model, ...(e.payload.effort ? { effort: e.payload.effort } : {}) } : null));
  const context = lastLine(file, ['"type":"token_count"'], e => {
    const i = e.payload?.type === 'token_count' ? e.payload.info : null;
    return i?.last_token_usage ? { used: i.last_token_usage.total_tokens ?? 0, ...(i.model_context_window ? { window: i.model_context_window } : {}) } : null;
  });
  return { state, ...turn, ...(context ? { context } : {}), ...p };
}

/** The codex CLI: on PATH, else where npm and Homebrew put it (otto-device's PATH can be a service's). */
function codexBin() {
  for (const d of [...(process.env.PATH ?? '').split(':'), '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', path.join(HOME, '.local/bin')]) {
    const f = d && path.join(d, 'codex');
    if (f && fs.existsSync(f)) return f;
  }
  return 'codex';
}

/** The remote-control daemon started, if it's down (codex remote-control start); true when it had to be. */
async function wake() {
  if (daemonUp()) return false;
  await new Promise((resolve, reject) => execFile(codexBin(), ['remote-control', 'start', '--json'], { timeout: 60_000 },
    (err, stdout, stderr) => err ? reject(new Error(`codex remote-control start: ${String(stderr || err.message).trim().slice(0, 300)}`)) : resolve(stdout)));
  for (let i = 0; i < 60 && !daemonUp(); i++) await new Promise(r => setTimeout(r, 500));
  if (!daemonUp()) throw new Error("Codex's remote-control daemon didn't come up");
  return true;
}

/**
 * A chat made ready to answer: the remote-control daemon started if it's down (so the ChatGPT app finds its host),
 * then its link. { chat, cwd, url, how: opened | started }.
 */
export async function open(id) {
  const chat = list().find(c => c.id === id);
  if (!chat) throw Object.assign(new Error(`no Codex chat ${id} here`), { status: 404 });
  if (!chat.url) throw new Error("this machine isn't paired with the ChatGPT app (codex remote-control pair)");
  return { chat: id, cwd: chat.cwd ?? '', url: chat.url, how: (await wake()) ? 'started' : 'opened' };
}

/** This machine's paired host (environment_id), or null. */
function host() {
  const d = db();
  if (!d) return null;
  try { return hostOf(d); } catch { return null; } finally { d.close(); }
}

/** Whether new chats can start here: the codex CLI, and this machine paired with the ChatGPT app. */
export function canStart() {
  return codexBin() !== 'codex' && !!host();
}

/**
 * A new chat in cwd, made in the remote-control daemon (started if it's down) with text as its first message, which
 * the daemon goes on answering after Otto has gone. Codex names it. Returns { agent, id (the thread), cwd, url, how,
 * detail }.
 */
export async function start({ text, cwd, name, model }) {
  const h = host();
  if (!h) throw new Error("this machine isn't paired with the ChatGPT app (codex remote-control pair)");
  const woke = await wake();
  const c = await connect(SOCKET);
  try {
    await c.call('initialize', { clientInfo: { name: 'otto', title: 'Otto', version: '1' } });
    c.notify('initialized');
    // The sandbox the ChatGPT app gives a new chat: without one, Codex makes it read-only (no writes, no network, so
    // not even otto reaches its daemon), and every command waits for someone to approve it.
    const t = await c.call('thread/start', { cwd, threadSource: 'user', sandbox: 'workspace-write', approvalPolicy: 'on-request', ...(model ? { model } : {}) });
    const id = t?.thread?.id;
    if (!id) throw new Error(`Codex made no thread: ${JSON.stringify(t).slice(0, 200)}`);
    if (name) await c.call('thread/name/set', { threadId: id, name }).catch(() => {});
    await c.call('turn/start', { threadId: id, input: [{ type: 'text', text, text_elements: [] }] });
    return {
      agent: 'codex', id, cwd, url: link(id, h), how: woke ? 'daemon started' : 'started',
      detail: `a new Codex chat in ${cwd}, on this machine's ChatGPT app host${woke ? ' (its daemon started for it)' : ''}`,
    };
  } finally { c.close(); }
}

/**
 * A JSON-RPC client of the app-server on its control socket: a WebSocket (RFC 6455) on a unix socket, written out here
 * since it's only text frames. { call(method, params): its result (an error answer rejects), notify(method, params),
 * close() }.
 */
function connect(sock, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const s = net.connect(sock);
    const key = crypto.randomBytes(16).toString('base64');
    const waits = new Map();
    let buf = Buffer.alloc(0), open = false, next = 0, parts = [];
    const fail = e => {
      for (const w of waits.values()) w.reject(e);
      waits.clear();
      if (!open) reject(e);
      s.destroy();
    };
    const timer = setTimeout(() => fail(new Error("Codex's daemon didn't answer")), timeoutMs);
    const frame = (op, payload) => {
      const mask = crypto.randomBytes(4), n = payload.length;
      const head = n < 126 ? Buffer.from([0x80 | op, 0x80 | n])
        : n < 65536 ? Buffer.from([0x80 | op, 0x80 | 126, n >> 8, n & 255])
          : Buffer.concat([Buffer.from([0x80 | op, 0x80 | 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
      const body = Buffer.from(payload);
      for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
      s.write(Buffer.concat([head, mask, body]));
    };
    const send = o => frame(1, Buffer.from(JSON.stringify(o)));
    const onText = text => {
      let m;
      try { m = JSON.parse(text); } catch { return; }
      const w = m.id != null && waits.get(m.id);
      if (!w) return;
      waits.delete(m.id);
      if (m.error) w.reject(new Error(`Codex: ${m.error.message ?? JSON.stringify(m.error)}`));
      else w.resolve(m.result);
    };
    s.on('connect', () => s.write(`GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    s.on('error', e => fail(new Error(`Codex's daemon: ${e.message}`)));
    s.on('close', () => { clearTimeout(timer); fail(new Error("Codex's daemon closed the connection")); });
    s.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (!open) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const status = buf.subarray(0, end).toString().split('\r\n')[0];
        if (!/ 101 /.test(status)) return fail(new Error(`Codex's daemon refused the connection: ${status}`));
        buf = buf.subarray(end + 4);
        open = true;
        resolve({
          call: (method, params) => new Promise((res, rej) => { const id = ++next; waits.set(id, { resolve: res, reject: rej }); send({ id, method, params }); }),
          notify: (method, params) => send({ method, ...(params ? { params } : {}) }),
          close: () => { clearTimeout(timer); try { frame(8, Buffer.alloc(0)); } catch {} s.end(); },
        });
      }
      // Frames from the server: never masked.
      while (buf.length >= 2) {
        const op = buf[0] & 15, fin = buf[0] & 128;
        let n = buf[1] & 127, at = 2;
        if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); at = 4; }
        else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); at = 10; }
        if (buf.length < at + n) return;
        const payload = buf.subarray(at, at + n);
        buf = buf.subarray(at + n);
        if (op === 9) frame(10, payload); // ping: pong
        else if (op === 8) s.end();
        else if (op === 1 || op === 0) {
          parts.push(payload);
          if (fin) { const text = Buffer.concat(parts).toString('utf8'); parts = []; onText(text); }
        }
      }
    });
  });
}

/**
 * A message into a Codex chat, through the remote-control daemon (started if it's down), as the ChatGPT app sends one:
 * the thread resumed there (loaded, if it wasn't), then, while a turn runs, steered into it (turn/steer: Codex reads
 * it before its next step, as when you type while it works), else a new turn with it. { how, detail }. That is how the
 * user's own typing arrives too, so o.user (their words, typed on a Kindle say) needs nothing more: the text as it is.
 */
/** Stops thread id's running turn (turn/interrupt), keeping the thread. Returns { stopped, detail }. */
export async function stop(id) {
  await wake();
  const c = await connect(SOCKET);
  try {
    await c.call('initialize', { clientInfo: { name: 'otto', title: 'Otto', version: '1' } });
    c.notify('initialized');
    const r = await c.call('thread/resume', { threadId: id });
    const running = (r?.thread?.turns ?? []).findLast(t => t.status === 'inProgress');
    if (!running) return { stopped: false, detail: 'nothing was running: no turn in progress' };
    await c.call('turn/interrupt', { threadId: id, turnId: running.id });
    return { stopped: true, detail: "interrupted Codex's running turn; the chat stays" };
  } finally { c.close(); }
}

export async function send(id, text, _o = {}) {
  const woke = await wake();
  const c = await connect(SOCKET);
  try {
    await c.call('initialize', { clientInfo: { name: 'otto', title: 'Otto', version: '1' } });
    c.notify('initialized');
    const r = await c.call('thread/resume', { threadId: id });
    const input = [{ type: 'text', text, text_elements: [] }];
    const running = (r?.thread?.turns ?? []).findLast(t => t.status === 'inProgress');
    if (running) {
      await c.call('turn/steer', { threadId: id, expectedTurnId: running.id, input });
      return { how: 'live', detail: `steered into Codex's running turn${woke ? ' (its daemon started for it)' : ''}` };
    }
    await c.call('turn/start', { threadId: id, input });
    return { how: 'resumed', detail: `a new turn in the Codex chat${woke ? ' (its daemon started for it)' : ''}` };
  } finally { c.close(); }
}
