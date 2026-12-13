// Antigravity's chats (the `agy` CLI's conversations) on this machine, for `otto sessions` and the app's Chats: list().
// From what the CLI keeps in ~/.gemini/antigravity-cli:
// - conversation_summaries.db (read-only): each conversation's title, folder (workspace_uris), status, last change.
// - log/cli-<start>.log, one per agy process: its remote-control connection ("[remote-control-<id>-v2] Starting V2
//   remote control connection") and the conversation it's on ("Created/Streaming conversation <id>"). A running
//   `agy --remote-control` gives its conversation a link, https://antigravity.google.com/r/<id>-v2, that takes it
//   over; `agy remote-control serve` (the machine's instance) gives the others the instance's own link.
// - antigravity-oauth-token: only its id_token_email, the account the links name (see LINK).
// Which log a process writes is read from its open files (/proc/<pid>/fd; Linux only for now).
//
// A new chat (start) is `agy -p <text> --output-format stream-json` in the folder: print mode runs the first turn and
// keeps the conversation, and its first line names it (init, conversation_id). That line is all start waits for: agy
// goes on with the turn on its own (detached, its output to a file, so nothing breaks when Otto stops reading), and the
// chat opens on the machine's instance like any other.
import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, unheaded } from '../lib.mjs';
import { page, lastLine } from '../transcript.mjs';
import { convert } from './messages.mjs';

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

/** The first bytes of a file, as text (where agy logs its language server's ports). */
function head(file, bytes = 64 << 10) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, bytes, 0));
  } finally { fs.closeSync(fd); }
}

/** The running agy processes: { pid, port (its language server's HTTP), serve (the instance), link (its remote control's), conversation (a CLI's) }. */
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
    let port = null;
    try { port = Number(head(log).match(/listening on random port at (\d+) for HTTP$/m)?.[1]) || null; } catch {}
    out.push({
      pid: Number(pid), port,
      serve: cmd.includes('serve') && cmd.includes('remote-control'),
      link: links.length ? links[links.length - 1][1] : null,
      conversation: convs.length ? convs[convs.length - 1][1] : null,
    });
  }
  return out;
}

/** The machine's instance's remote-control link (agy remote-control serve), or null while it isn't running. */
const instanceOf = procs => procs.find(p => p.serve && p.link)?.link ?? null;

/**
 * Whether the user archived a conversation (in the web app or the CLI): annotations/<id>.pbtxt says `archived:true`
 * (Antigravity keeps that beside the summaries, not in them). Archived ones aren't listed.
 */
function archived(id) {
  try { return /(^|\s)archived:\s*true\b/.test(fs.readFileSync(path.join(DIR, 'annotations', `${id}.pbtxt`), 'utf8')); } catch { return false; }
}

const when = s => Date.parse(String(s).replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1')) || 0;

/**
 * Whether a conversation is at work: its status says so, or it changed in the last few seconds. A conversation the
 * machine's instance runs (one taken over from the web app, no agy process of its own) isn't known to have its status
 * kept up to date; its last change does move on while it answers (seen 2026-12-11), so that counts too.
 */
const busy = r => /RUNNING/.test(r.status) || Date.now() - when(r.last_modified_time) < 20_000;

/** Until when a conversation the last list() saw counts as busy for its recent change alone (busy()). */
let busyUntil = 0;

/**
 * A cheap fingerprint of what list() reads, for watching it (box/device/src/live.ts): the summaries database (and its
 * write-ahead log), and while a conversation counts as busy for a recent change, the time, so its going idle shows.
 * Not agy's processes (a scan of /proc): an agy started or stopped shows when the list is next read in full.
 */
export function stamp() {
  const m = f => { try { return String(fs.statSync(f).mtimeMs); } catch { return '-'; } };
  const file = path.join(DIR, 'conversation_summaries.db');
  return [m(file), m(file + '-wal'), Date.now() < busyUntil ? Math.floor(Date.now() / 5000) : 0].join('|');
}

/**
 * Antigravity's conversations active since `since` (ms), and those open in a running agy: { agent: 'antigravity', id,
 * name, title, cwd, lastActive, state: busy | idle | not running, remote, chat, url }. With the machine's instance
 * running (agy remote-control serve) every conversation can be taken up, so none is "not running".
 */
export function list({ since = 0 } = {}) {
  const d = db();
  if (!d) return [];
  busyUntil = 0;
  try {
    const procs = running();
    const live = new Map(procs.filter(p => !p.serve && p.conversation && p.link).map(p => [p.conversation, p.link]));
    const instance = instanceOf(procs);
    const email = account();
    const rows = d.prepare(`select conversation_id, title, preview, last_modified_time, workspace_uris, status from conversation_summaries
      where parent_conversation_id = '' and killed = 0 order by last_modified_time desc limit 200`).all();
    return rows.filter(r => !archived(r.conversation_id) && (live.has(r.conversation_id) || when(r.last_modified_time) >= since)).map(r => {
      let cwd = null;
      try { cwd = decodeURIComponent((JSON.parse(r.workspace_uris)[0] ?? '').replace(/^file:\/\//, '')) || null; } catch {}
      const link = live.get(r.conversation_id);
      busyUntil = Math.max(busyUntil, when(r.last_modified_time) + 20_000);
      return {
        agent: 'antigravity', id: r.conversation_id, name: null,
        title: (unheaded(r.title) || unheaded(r.preview)).split('\n')[0].slice(0, 120) || null,
        cwd, lastActive: when(r.last_modified_time),
        state: link || instance ? (busy(r) ? 'busy' : 'idle') : 'not running',
        remote: !!(link || instance), chat: r.conversation_id,
        ...(link || instance ? { url: LINK(link ?? instance, r.conversation_id, email) } : {}),
      };
    });
  } catch { return []; } finally { d.close(); }
}

/**
 * A chat's history, from the transcript Antigravity keeps beside the conversation (adapters/transcript.mjs: page() and
 * the items; messages.mjs: what a line becomes): { state: working | idle | not running, model?, context?: { used }
 * (tokens), items, cursor, older, more?, reset? }. o: { before, after (cursors), limit, full }.
 */
export function messages(id, o = {}) {
  if (!/^[0-9a-f-]{36}$/.test(id)) id = list().find(s => s.id.startsWith(id))?.id ?? id;
  const file = path.join(DIR, 'brain', path.basename(id), '.system_generated/logs/transcript_full.jsonl');
  if (!fs.existsSync(file)) throw Object.assign(new Error(`no transcript on this machine for Antigravity chat ${id}`), { status: 404 });
  const p = page(file, convert, o);
  const row = list().find(s => s.id === id);
  const state = row?.state === 'busy' ? 'working' : row?.state === 'idle' ? 'idle' : 'not running';
  const turn = lastLine(file, ['"type":"PLANNER_RESPONSE"'], e => (e.type === 'PLANNER_RESPONSE' && e.model
    ? { model: e.model, context: { used: (e.input_tokens ?? 0) + (e.cache_read_tokens ?? 0) } } : null));
  return { state, ...turn, ...p };
}

// Messages into a chat go through Antigravity's own chat-to-chat messaging, `agy agentapi send-message`: an agent
// message to the conversation, which a busy chat takes mid-turn without cancelling anything (`agy -p --conversation`
// would cancel the running step). It talks to the language server of the agy process that runs the conversation, and
// needs that server's CSRF token. agy takes the token from ANTIGRAVITY_SERVER_CSRF_TOKEN, so Otto keeps one (TOKEN, a
// 0600 file in systemd's EnvironmentFile form) and gives it to the agy processes it can: the chats it starts, and the
// machine's instance through a drop-in on its systemd unit (setup). A chat running in an agy someone started in a
// terminal has a token Otto doesn't know: open it instead.
const STATE = path.join(process.env.XDG_STATE_HOME || path.join(HOME, '.local/state'), 'otto');
const TOKEN = path.join(STATE, 'antigravity.env');
const UNIT = 'antigravity-cli-daemon.service';
const UNIT_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'systemd/user');

/** Otto's token for agy's language servers, made the first time. */
export function token() {
  const read = () => fs.readFileSync(TOKEN, 'utf8').match(/^ANTIGRAVITY_SERVER_CSRF_TOKEN=(\S+)$/m)?.[1];
  try { const t = read(); if (t) return t; } catch {}
  fs.mkdirSync(STATE, { recursive: true });
  try {
    fs.writeFileSync(TOKEN, `ANTIGRAVITY_SERVER_CSRF_TOKEN=${crypto.randomUUID()}\n`, { mode: 0o600, flag: 'wx' });
  } catch (e) { if (e.code !== 'EEXIST') throw e; }
  return read();
}

/**
 * The drop-in that gives the machine's instance (agy's own systemd user unit) Otto's token. Written when the unit is
 * there and the drop-in isn't; it takes effect when the instance restarts, which interrupts its chats briefly, so
 * that's left to the user (returns true when it was just written).
 */
export function setup() {
  if (!fs.existsSync(path.join(UNIT_DIR, UNIT))) return false;
  const file = path.join(UNIT_DIR, `${UNIT}.d`, 'otto-token.conf');
  token();
  const want = `# Otto's token for this instance's language server, so otto sessions send can message its chats.\n[Service]\nEnvironmentFile=${TOKEN}\n`;
  try { if (fs.readFileSync(file, 'utf8') === want) return false; } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, want);
  return true;
}

const SEND_MS = Number(process.env.OTTO_AGY_SEND_MS) || 30_000;

/** Text into conversation `id`: into the agy process that has it open, else the machine's instance. */
export async function send(id, text) {
  const bin = agyBin();
  if (!bin) throw new Error('Antigravity (agy) is not installed here');
  const procs = running();
  const own = procs.find(p => !p.serve && p.conversation === id);
  const p = own ?? procs.find(p => p.serve);
  if (!p) throw new Error("the chat isn't open in an agy here and the machine's instance (agy remote-control serve) isn't running");
  if (!p.port) throw new Error(`can't tell agy ${p.pid}'s language server port from its log`);
  const fresh = setup();
  const env = { ...process.env, ANTIGRAVITY_LS_ADDRESS: `localhost:${p.port}`, ANTIGRAVITY_CSRF_TOKEN: token() };
  const said = await new Promise(resolve => execFile(bin, ['agentapi', 'send-message', id, text],
    { env, timeout: SEND_MS, maxBuffer: 1 << 20 }, (err, stdout, stderr) => resolve({ err, out: `${stdout}${stderr}`.trim() })));
  if (said.err) {
    const why = said.out.split('\n').pop()?.slice(0, 300) || said.err.message;
    if (/401|unauthenticated|csrf/i.test(said.out)) {
      throw new Error(own
        ? `the chat runs in an agy Otto didn't start (pid ${p.pid}, likely a terminal's), whose token Otto doesn't know: open the chat`
        : `the machine's instance doesn't have Otto's token yet${fresh ? ' (its drop-in was just written)' : ''}: ` +
          `systemctl --user restart ${UNIT} gives it (that interrupts its chats for a few seconds)`);
    }
    throw new Error(`agy agentapi send-message failed: ${why}`);
  }
  return { how: 'live', detail: own ? `into its agy process (pid ${p.pid})` : "through the machine's Antigravity instance" };
}
/**
 * Stops conversation id's running turn (the language server's CancelCascadeInvocation: its running step is canceled,
 * the conversation stays), in the agy process that has it open, else the machine's instance. { stopped, detail }.
 */
export async function stop(id) {
  const d = db();
  let status = '';
  try { status = d?.prepare('select status from conversation_summaries where conversation_id = ?').get(id)?.status ?? ''; } finally { d?.close(); }
  if (!/RUNNING/.test(status)) return { stopped: false, detail: 'nothing was running: the conversation is idle' };
  const procs = running();
  const own = procs.find(p => !p.serve && p.conversation === id);
  const p = own ?? procs.find(p => p.serve);
  if (!p?.port) throw new Error("the chat isn't open in an agy here that Otto can reach");
  const r = await fetch(`http://127.0.0.1:${p.port}/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-codeium-csrf-token': token() },
    body: JSON.stringify({ cascadeId: id }), signal: AbortSignal.timeout(15_000),
  });
  if (r.status === 401) throw new Error(own
    ? `the chat runs in an agy Otto didn't start (pid ${p.pid}), whose token Otto doesn't know: stop it there`
    : `the machine's instance doesn't have Otto's token yet: systemctl --user restart ${UNIT} gives it`);
  if (!r.ok) throw new Error(`Antigravity said ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return { stopped: true, detail: `canceled its running step (${own ? `agy ${p.pid}` : "the machine's instance"}); the chat stays` };
}

/** The agy CLI: on PATH, else where its installer puts it (otto-device's PATH can be a service's). */
function agyBin() {
  for (const d of [...(process.env.PATH ?? '').split(':'), path.join(HOME, '.local/bin'), '/usr/local/bin', '/opt/homebrew/bin']) {
    const f = d && path.join(d, 'agy');
    try { if (f) { fs.accessSync(f, fs.constants.X_OK); return f; } } catch {}
  }
  return null;
}

/** Whether new chats can start here: the agy CLI is installed. */
export function canStart() { return !!agyBin(); }

const START_MS = Number(process.env.OTTO_AGY_START_MS) || 60_000;

/**
 * A new chat in cwd: agy's print mode, with text as the first message, left running its first turn. Antigravity names
 * it. Returns { agent, id (the conversation), cwd, url (while the machine's instance runs), how, detail } as soon as
 * the conversation exists.
 */
export async function start({ text, cwd, model }) {
  const bin = agyBin();
  if (!bin) throw new Error('Antigravity (agy) is not installed here');
  const dir = path.join(process.env.XDG_STATE_HOME || path.join(HOME, '.local/state'), 'otto');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `agy-start-${Date.now()}-${process.pid}.jsonl`);
  const fd = fs.openSync(out, 'w');
  let exited = null;
  try {
    const child = spawn(bin, ['-p', text, '--output-format', 'stream-json', ...(model ? ['--model', model] : [])],
      { cwd, detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, ANTIGRAVITY_SERVER_CSRF_TOKEN: token() } });
    child.on('exit', code => { exited = code ?? 'a signal'; });
    child.on('error', e => { exited = e.message; });
    child.unref();
  } finally { fs.closeSync(fd); }
  const end = Date.now() + START_MS;
  try {
    for (;;) {
      let said = '';
      try { said = fs.readFileSync(out, 'utf8'); } catch {}
      const id = said.match(/"conversation_id":"([0-9a-f-]{36})"/)?.[1];
      if (id) {
        const instance = instanceOf(running());
        return {
          agent: 'antigravity', id, cwd, ...(instance ? { url: LINK(instance, id, account()) } : {}), how: 'started',
          detail: `a new Antigravity chat in ${cwd} (agy -p, answering in the background)${instance ? '' : "; it opens once the machine's instance runs (agy remote-control serve)"}`,
        };
      }
      if (exited !== null) throw new Error(`agy stopped (${exited}) before the conversation started: ${said.trim().split('\n').pop()?.slice(0, 300) || 'it said nothing'}`);
      if (Date.now() > end) throw new Error(`agy didn't start the conversation in ${START_MS / 1000} s`);
      await new Promise(r => setTimeout(r, 200));
    }
  } finally {
    // Its output isn't needed past the first line: the conversation is agy's to keep. (On Linux it writes on into
    // the unlinked file, then that's gone too.)
    try { fs.unlinkSync(out); } catch {}
  }
}
