// Requests between chats: `otto sessions send --require-response <chat> "…"`. The message goes as any other does, and
// the sender never waits; the chat asked owes an answer, which it gives with `otto sessions send --reply <token> "…"`
// (to the asking chat, on whichever machine it is), and that closes the request.
//
// - Kept on the asked chat's machine (~/.local/state/otto/requests.json), where its turns are seen: when the chat
//   finishes a turn (busy, then idle) with the request still open, Otto reminds it (watch(), run by the device
//   daemon). After MAX_NUDGES reminders it stops and tells the asking chat there was no answer.
// - Nothing ever blocks, so chats asking each other in a circle can't deadlock: each just owes an answer. What could
//   run away is ping-pong, so a reply can't itself require one, and one chat can have at most MAX_OPEN open requests
//   to another.
// - Only a chat can ask (its id from the agent's adapter, OTTO_SESSION_COMMAND), as the answer goes back into it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Config, OttoError, relay } from './lib.js';

/** A chat, as a request names it: its machine (as the hub names it; null off the hub), its id, what to call it. */
export interface Party { device: string | null; id: string; label: string }

export interface Request {
  token: string;
  from: Party; // the chat that asked
  to: Party & { agent: string }; // the chat asked (on this machine)
  at: number; // asked
  last: number; // asked, or last reminded
  sawBusy: boolean; // the chat asked has worked since `last`
  nudges: number;
  /** The user stopped the chat's turn: no reminder until it's seen working again (otto sessions stop). */
  stopped?: boolean;
  state: 'open' | 'answered' | 'unanswered';
  closed?: number;
}

export const MAX_NUDGES = 3;
export const MAX_OPEN = 3;
/** How long after asking (or reminding) a chat that was never seen working may be taken to have had its turn. */
const GRACE_MS = 30_000;
/** Closed requests are kept this long (a late --reply then says it was answered, not that it's unknown). */
const KEEP_MS = 7 * 86400_000;

const file = () => process.env.OTTO_REQUESTS_FILE
  || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'otto', 'requests.json');

function load(): Request[] {
  try { const r = JSON.parse(fs.readFileSync(file(), 'utf8')); return Array.isArray(r) ? r : []; } catch { return []; }
}

/**
 * Reads the requests, lets fn change them, writes them back: under a lock (the CLI and the daemon both write), whole
 * and renamed into place. fn's result.
 */
export function update<T>(fn: (list: Request[]) => T): T {
  const f = file();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const lock = f + '.lock';
  const end = Date.now() + 5000;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
      // A lock left by a process that died holding it
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) { fs.rmdirSync(lock); continue; } } catch {}
      if (Date.now() > end) throw new OttoError(`the requests file is locked (${lock})`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    const list = load();
    const r = fn(list);
    const kept = list.filter(q => q.state === 'open' || Date.now() - (q.closed ?? q.at) < KEEP_MS);
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(kept, null, 2));
    fs.renameSync(tmp, f);
    return r;
  } finally { try { fs.rmdirSync(lock); } catch {} }
}

export const openRequests = () => load().filter(r => r.state === 'open');
export const findRequest = (token: string) => load().find(r => r.token === token) ?? null;

/** A new open request from one chat to another (refused past MAX_OPEN between the two). */
export function openRequest(from: Party, to: Request['to']): Request {
  return update(list => {
    const same = list.filter(r => r.state === 'open' && r.from.id === from.id && r.from.device === from.device && r.to.id === to.id);
    if (same.length >= MAX_OPEN) {
      throw new OttoError(`${to.label} already owes ${from.label} ${same.length} answers (${same.map(r => r.token).join(', ')}): wait for those, or send without --require-response`);
    }
    let token: string;
    do token = 'r' + crypto.randomBytes(3).toString('hex'); while (list.some(r => r.token === token));
    const now = Date.now();
    const r: Request = { token, from, to, at: now, last: now, sawBusy: false, nudges: 0, state: 'open' };
    list.push(r);
    return r;
  });
}

/** Drops a request that never went out (its delivery failed). */
export function dropRequest(token: string) { update(list => { const i = list.findIndex(r => r.token === token); if (i >= 0) list.splice(i, 1); }); }

export function closeRequest(token: string, state: 'answered' | 'unanswered') {
  update(list => { const r = list.find(q => q.token === token); if (r) Object.assign(r, { state, closed: Date.now() }); });
}

/** The header of a message that asks for a response. */
export const askHeader = (from: string, token: string) =>
  `[From ${from} via Otto. It asks for a response: answer with otto sessions send --reply ${token} "…"]`;
/** The header of the answer. */
export const replyHeader = (from: string, token: string) => `[Reply from ${from} via Otto, to request ${token}]`;

const nudgeText = (r: Request) =>
  `[From Otto: ${r.from.label} is still waiting for your response to request ${r.token} (reminder ${r.nudges + 1} of ${MAX_NUDGES}). `
  + `Answer with: otto sessions send --reply ${r.token} "…". If you can't help, say so in the answer.]`;
const unansweredText = (r: Request) =>
  `[From Otto: ${r.to.label} finished ${MAX_NUDGES + 1} turns without answering your request ${r.token}, so Otto has stopped `
  + `reminding it. Look into it yourself, or ask it again.]`;

/** The chat a party names: delivered here when it's on this machine, else through the hub to its machine. */
async function sendTo(config: Config, p: Party, text: string, deliver: (q: string, t: string) => Promise<unknown>) {
  if (!p.device || p.device === config.device) return deliver(p.id, text);
  return relay(config, 'POST', `/devices/${encodeURIComponent(p.device)}/sessions/send`, { chat: p.id, text });
}

/** Answers request token with text, from `by` (what to call the answering chat): delivered to the chat that asked. */
export async function answer(config: Config, token: string, text: string, by: string, deliver: (q: string, t: string) => Promise<unknown>) {
  const r = findRequest(token);
  if (!r) throw new OttoError(`no request ${token} on this machine (a request is answered on the machine of the chat it asked)`);
  if (r.state !== 'open') throw new OttoError(`request ${token} is already ${r.state}; to say more, send ${r.from.label} a message: otto sessions send${r.from.device ? ` --device ${r.from.device}` : ''} ${r.from.id} "…"`);
  await sendTo(config, r.from, `${replyHeader(by, token)}\n\n${text}`, deliver);
  closeRequest(token, 'answered');
  return r;
}

/**
 * The user stopped the turn of chat(s) ids (its listed id, its claude.ai chat): the requests it owes stay open, but the
 * stopped turn doesn't count as one that went unanswered, and nothing is reminded until the chat works again.
 */
export function pauseRequests(ids: string[]) {
  update(l => {
    for (const q of l) if (q.state === 'open' && ids.includes(q.to.id)) Object.assign(q, { stopped: true, sawBusy: false, last: Date.now() });
  });
}

interface Seen { id: string; chat?: string; state: string; lastActive: number }

/**
 * One look at the open requests against the chats now (list: this machine's): a chat that has worked and is idle again
 * with its request open is reminded; after MAX_NUDGES, the asking chat is told instead and the request closed. The
 * device daemon runs it every few seconds while requests are open.
 */
export async function check(config: Config, list: Seen[], deliver: (q: string, t: string) => Promise<unknown>, log: (m: string) => void = () => {}) {
  for (const r of openRequests()) {
    const s = list.find(x => x.id === r.to.id || x.chat === r.to.id);
    if (!s) continue;
    if (s.state === 'busy') {
      if (!r.sawBusy || r.stopped) update(l => { const q = l.find(x => x.token === r.token); if (q) Object.assign(q, { sawBusy: true, stopped: false, last: r.stopped ? Date.now() : q.last }); });
      continue;
    }
    if (r.stopped) continue;
    const now = Date.now();
    // Its turn is over: it was seen working, or it wrote since and the grace for catching it at work has passed
    const done = r.sawBusy || (s.lastActive > r.last + 2000 && now - r.last > GRACE_MS);
    if (!done) continue;
    try {
      if (r.nudges >= MAX_NUDGES) {
        closeRequest(r.token, 'unanswered');
        await sendTo(config, r.from, unansweredText(r), deliver);
        log(`requests: ${r.token} unanswered after ${MAX_NUDGES} reminders; told ${r.from.label}`);
      } else {
        update(l => { const q = l.find(x => x.token === r.token); if (q) Object.assign(q, { nudges: q.nudges + 1, last: Date.now(), sawBusy: false }); });
        await deliver(s.id, nudgeText(r));
        log(`requests: reminded ${r.to.label} of ${r.token} (${r.nudges + 1}/${MAX_NUDGES})`);
      }
    } catch (e: any) { log(`requests: ${r.token}: ${e.message ?? e}`); }
  }
}
