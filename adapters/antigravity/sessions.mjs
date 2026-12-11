// Antigravity's chats (the `agy` CLI's conversations) on this machine, for `otto sessions` and the app's Chats: list().
// From what the CLI keeps in ~/.gemini/antigravity-cli:
// - conversation_summaries.db (read-only): each conversation's title, folder (workspace_uris), status, last change.
// - log/cli-<start>.log, one per agy process: its remote-control connection ("[remote-control-<id>-v2] Starting V2
//   remote control connection") and the conversation it's on ("Created/Streaming conversation <id>"). A running
//   `agy --remote-control` gives its conversation a link, https://antigravity.google.com/r/<id>-v2, that takes it
//   over; `agy remote-control serve` (the machine's instance) gives the others the instance's own link.
// - antigravity-oauth-token: only its id_token_email, the account the links name (see LINK).
// Which log a process writes is read from its open files (/proc/<pid>/fd; Linux only for now).
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from '../lib.mjs';

const DIR = process.env.OTTO_AGY_DIR || path.join(HOME, '.gemini/antigravity-cli');
/**
 * A conversation's link: the remote-control session's /r/<id> with the conversation as ?p=c/<conversation> (what the
 * web app itself writes), and the Google account agy uses as authuser. Without it, a phone signed in to several
 * accounts may pick another, where the session is "unavailable".
 */
const LINK = (id, conversation, email) => `https://antigravity.google.com/r/${id}?p=c/${conversation}` +
  (email ? `&authuser=${encodeURIComponent(email)}` : '');

/** The Google account agy is signed in with (id_token_email in its token file; the token itself is not read). */
function account() {
  try { return JSON.parse(fs.readFileSync(path.join(DIR, 'antigravity-oauth-token'), 'utf8')).id_token_email || null; } catch { return null; }
}

function db() {
  const file = path.join(DIR, 'conversation_summaries.db');
  if (!fs.existsSync(file)) return null;
  const warn = process.emitWarning;
  process.emitWarning = (w, ...a) => (String(w).includes('SQLite') ? undefined : warn.call(process, w, ...a));
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    return new DatabaseSync(file, { readOnly: true });
  } catch { return null; } finally { process.emitWarning = warn; }
}

/** The last bytes of a file, as text. */
function tail(file, bytes = 4 << 20) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}

/** The running agy processes: { serve (the instance), link (its remote control's), conversation (a CLI's) }. */
function running() {
  const out = [];
  if (process.platform !== 'linux') return out;
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)); } catch { return out; }
  for (const pid of pids) {
    let cmd;
    try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { continue; }
    if (!/(^|\/)agy$/.test(cmd[0] ?? '')) continue;
    let log = null;
    try {
      for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
        const t = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (/\/log\/cli-[\d_]+\.log$/.test(t)) { log = t; break; }
      }
    } catch {}
    if (!log) continue;
    let text = '';
    try { text = tail(log); } catch { continue; }
    const links = [...text.matchAll(/\[remote-control-([0-9a-f-]+-v2)\] Starting V2 remote control/g)];
    const convs = [...text.matchAll(/(?:Created|Streaming) conversation ([0-9a-f-]{36})/g)];
    out.push({
      serve: cmd.includes('serve') && cmd.includes('remote-control'),
      link: links.length ? links[links.length - 1][1] : null,
      conversation: convs.length ? convs[convs.length - 1][1] : null,
    });
  }
  return out;
}

const when = s => Date.parse(String(s).replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1')) || 0;

/**
 * Whether a conversation is at work: its status says so, or it changed in the last few seconds. A conversation the
 * machine's instance runs (one taken over from the web app, no agy process of its own) isn't known to have its status
 * kept up to date; its last change does move on while it answers (seen 2026-12-11), so that counts too.
 */
const busy = r => /RUNNING/.test(r.status) || Date.now() - when(r.last_modified_time) < 20_000;

/**
 * Antigravity's conversations active since `since` (ms), and those open in a running agy: { agent: 'antigravity', id,
 * name, title, cwd, lastActive, state: busy | idle | not running, remote, chat, url }. With the machine's instance
 * running (agy remote-control serve) every conversation can be taken up, so none is "not running".
 */
export function list({ since = 0 } = {}) {
  const d = db();
  if (!d) return [];
  try {
    const procs = running();
    const live = new Map(procs.filter(p => !p.serve && p.conversation && p.link).map(p => [p.conversation, p.link]));
    const instance = procs.find(p => p.serve && p.link)?.link ?? null;
    const email = account();
    const rows = d.prepare(`select conversation_id, title, preview, last_modified_time, workspace_uris, status from conversation_summaries
      where parent_conversation_id = '' and killed = 0 order by last_modified_time desc limit 200`).all();
    return rows.filter(r => live.has(r.conversation_id) || when(r.last_modified_time) >= since).map(r => {
      let cwd = null;
      try { cwd = decodeURIComponent((JSON.parse(r.workspace_uris)[0] ?? '').replace(/^file:\/\//, '')) || null; } catch {}
      const link = live.get(r.conversation_id);
      return {
        agent: 'antigravity', id: r.conversation_id, name: null,
        title: (r.title || r.preview || '').split('\n')[0].slice(0, 120) || null,
        cwd, lastActive: when(r.last_modified_time),
        state: link || instance ? (busy(r) ? 'busy' : 'idle') : 'not running',
        remote: !!(link || instance), chat: r.conversation_id,
        ...(link || instance ? { url: LINK(link ?? instance, r.conversation_id, email) } : {}),
      };
    });
  } catch { return []; } finally { d.close(); }
}

export async function send() { throw new Error('messages into Antigravity chats are not supported yet: open the chat'); }
export async function start() { throw new Error('starting Antigravity chats is not supported yet'); }
