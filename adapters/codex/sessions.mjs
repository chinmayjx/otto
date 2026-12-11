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
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, grepFiles, snippet } from '../lib.mjs';

const CODEX = process.env.CODEX_HOME || path.join(HOME, '.codex');
const link = (thread, host) => `codex://threads/${thread}?hostId=${encodeURIComponent(host)}`;

const KINDS = new Set(['codex-tui', 'codex_chatgpt_android_remote', 'codex_chatgpt_ios_remote', 'codex_chatgpt_remote', 'codex_vscode', 'Codex Desktop']);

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

/** The remote-control daemon is up: its control socket's target exists. */
function daemonUp() {
  try { return fs.statSync(path.join(CODEX, 'app-server-control', 'app-server-control.sock')).isSocket(); } catch { return false; }
}

/**
 * Codex's chats active since `since` (ms): { agent: 'codex', id, name, title, cwd, lastActive, state: idle | not
 * running, remote, chat, url }.
 */
export function list({ since = 0 } = {}) {
  const d = db();
  if (!d) return [];
  try {
    const host = d.prepare('select environment_id from remote_control_enrollments where environment_id is not null order by updated_at desc limit 1').get()?.environment_id ?? null;
    const rows = d.prepare(`select id, cwd, name, title, first_user_message, updated_at_ms, originator, thread_source
      from threads where archived = 0 and updated_at_ms >= ? order by updated_at_ms desc limit 200`).all(since);
    const up = daemonUp();
    return rows.filter(r => (r.thread_source ?? 'user') === 'user' && KINDS.has(r.originator)).map(r => ({
      agent: 'codex', id: r.id, name: r.name || null,
      title: (r.title || r.first_user_message || '').split('\n')[0].slice(0, 120) || null,
      cwd: r.cwd || null, lastActive: Number(r.updated_at_ms) || 0,
      state: up && host ? 'idle' : 'not running', remote: !!host, chat: r.id, ...(host && !up ? { wake: true } : {}),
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

/** The codex CLI: on PATH, else where npm and Homebrew put it (otto-device's PATH can be a service's). */
function codexBin() {
  for (const d of [...(process.env.PATH ?? '').split(':'), '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', path.join(HOME, '.local/bin')]) {
    const f = d && path.join(d, 'codex');
    if (f && fs.existsSync(f)) return f;
  }
  return 'codex';
}

/**
 * A chat made ready to answer: the remote-control daemon started if it's down (so the ChatGPT app finds its host),
 * then its link. { chat, cwd, url, how: opened | started }.
 */
export async function open(id) {
  const chat = list().find(c => c.id === id);
  if (!chat) throw Object.assign(new Error(`no Codex chat ${id} here`), { status: 404 });
  if (!chat.url) throw new Error("this machine isn't paired with the ChatGPT app (codex remote-control pair)");
  if (daemonUp()) return { chat: id, cwd: chat.cwd ?? '', url: chat.url, how: 'opened' };
  await new Promise((resolve, reject) => execFile(codexBin(), ['remote-control', 'start', '--json'], { timeout: 60_000 },
    (err, stdout, stderr) => err ? reject(new Error(`codex remote-control start: ${String(stderr || err.message).trim().slice(0, 300)}`)) : resolve(stdout)));
  for (let i = 0; i < 60 && !daemonUp(); i++) await new Promise(r => setTimeout(r, 500));
  if (!daemonUp()) throw new Error("Codex's remote-control daemon didn't come up");
  return { chat: id, cwd: chat.cwd ?? '', url: chat.url, how: 'started' };
}

export async function send() { throw new Error('messages into Codex chats are not supported yet: open the chat in the ChatGPT app'); }
export async function start() { throw new Error('starting Codex chats is not supported yet: start one from the ChatGPT app'); }
