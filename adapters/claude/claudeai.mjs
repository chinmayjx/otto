// claude.ai's sessions API, as this machine's signed-in Claude Code (its OAuth token): the chats of the Remote Control
// servers here, with their titles, bringing a chat back to its server, and a new chat on one. The same calls the CLI
// and the Claude apps make.
//
// A new chat is what the Claude app does when you start one on a machine: POST /v1/sessions with the server's device
// (environment_id), a title, and its first events (the user's message); the server sees the work and starts a Claude
// for it in its folder. The title is claude.ai's own name for a chat that starts with that message
// (dust/generate_title_and_branch, as the CLI asks it when it hands a session to the cloud).
//
// The token is the CLI's own: ~/.claude/.credentials.json on Linux, the "Claude Code-credentials" Keychain item on a
// Mac. The CLI refreshes it when it runs; a machine where no Claude has run for a while may hold an expired one, and
// then these calls fail (the chats still list, from what's on disk, without their titles).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { HOME } from '../lib.mjs';

const CLAUDE_DIR = process.env.OTTO_CLAUDE_DIR || path.join(HOME, '.claude');
const CLAUDE_JSON = process.env.OTTO_CLAUDE_JSON || path.join(HOME, '.claude.json');
const API = process.env.OTTO_CLAUDE_API || 'https://api.anthropic.com';
const BETA = 'ccr-byoc-2025-07-29,environments-2025-11-01';

function token() {
  let raw = null;
  try { raw = fs.readFileSync(path.join(CLAUDE_DIR, '.credentials.json'), 'utf8'); } catch {}
  if (!raw && process.platform === 'darwin') {
    try { raw = execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }); } catch {}
  }
  const t = raw && JSON.parse(raw)?.claudeAiOauth?.accessToken;
  if (!t) throw new Error("this machine's Claude Code isn't signed in to claude.ai");
  return t;
}

function org() {
  try { return JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8'))?.oauthAccount?.organizationUuid ?? null; } catch { return null; }
}

/** A call to the sessions API: its JSON, or an Error saying what claude.ai said. */
export async function api(method, p, body) {
  const o = org();
  const r = await fetch(API + p, {
    method,
    headers: {
      authorization: `Bearer ${token()}`, 'anthropic-version': '2023-06-01', 'content-type': 'application/json',
      'anthropic-beta': BETA, ...(o ? { 'x-organization-uuid': o } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`claude.ai said ${r.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

let cache = { at: 0, rows: null, error: null, dirty: false };

/**
 * The account's recent chats on claude.ai (the newest 100, not archived): [{ id (session_…), title, env
 * (environment_id: the server's device), updated (ms) }], kept maxAge ms (Infinity: asked only once, and again after
 * a change made from here, changed()). null when claude.ai can't be asked.
 */
export async function chats(maxAge = 10_000) {
  if (cache.rows && !cache.dirty && Date.now() - cache.at < maxAge) return cache.rows;
  if (!cache.rows && cache.error && !cache.dirty && Date.now() - cache.at < Math.max(maxAge, 60_000)) return null; // failing: ask once a minute at most
  try {
    const data = (await api('GET', '/v1/sessions?limit=100')).data ?? [];
    cache = {
      at: Date.now(), error: null, dirty: false,
      rows: data.filter(x => /^session_[A-Za-z0-9]+$/.test(x.id ?? '') && x.session_status !== 'archived' && x.environment_id)
        .map(x => ({ id: x.id, title: x.title || null, env: x.environment_id, updated: Date.parse(x.updated_at ?? '') || 0 })),
    };
  } catch (e) {
    cache = { at: Date.now(), rows: cache.rows, error: String(e.message ?? e), dirty: false };
  }
  return cache.rows;
}

/** claude.ai's name for a chat that starts with text, or null when it can't say. */
export async function nameFor(text) {
  const o = org();
  if (!o) return null;
  try {
    const r = await api('POST', `/api/organizations/${o}/dust/generate_title_and_branch`, { first_session_message: String(text).slice(0, 4000) });
    return typeof r.title === 'string' && r.title.trim() ? r.title.trim() : null;
  } catch { return null; }
}

/**
 * A new chat on a Remote Control server (env: its device), text its first message (none: an empty chat): its id (session_…). The server
 * picks it up and starts its Claude. permissionMode: the mode it starts in (else the server's own); model: its model.
 */
export async function createChat({ env, text, title, model, permissionMode }) {
  const events = [];
  if (permissionMode) {
    events.push({ type: 'event', data: { type: 'control_request', request_id: `set-mode-${crypto.randomUUID()}`, request: { subtype: 'set_permission_mode', mode: permissionMode } } });
  }
  if (text) events.push({ type: 'event', data: { type: 'user', uuid: crypto.randomUUID(), session_id: '', parent_tool_use_id: null, message: { role: 'user', content: text } } });
  const s = await api('POST', '/v1/sessions', {
    environment_id: env, ...(title ? { title } : {}), session_context: { sources: [], outcomes: [], ...(model ? { model } : {}) }, events,
  });
  if (!/^session_[A-Za-z0-9]+$/.test(s.id ?? '')) throw new Error(`claude.ai made no chat: ${JSON.stringify(s).slice(0, 200)}`);
  changed();
  return s.id;
}

/**
 * Interrupts a chat's running turn, as the app's stop button does: an interrupt control request among its events. Its
 * Claude stops at the next checkpoint and the chat stays (tried 2026-12-13: "[Request interrupted by user]").
 */
export async function interrupt(chat) {
  await api('POST', `/v1/sessions/${chat}/events`, { events: [{ type: 'control_request', request_id: `interrupt-${crypto.randomUUID()}`, request: { subtype: 'interrupt' } }] });
}

/** Archives a chat (as the app's Archive does): its server stops its Claude. */
export async function archive(chat) {
  await api('POST', `/v1/sessions/${chat}/archive`, {});
  changed();
}

/** Whether claude.ai's API answers at all (any HTTP answer): the network is back. */
export async function reachable() {
  try { await fetch(API + '/v1/environments', { signal: AbortSignal.timeout(8000) }); return true; } catch { return false; }
}

/** Asks claude.ai again on the next chats() (a chat was brought back). */
export function changed() { cache.at = 0; cache.dirty = true; }

/** One chat's device (environment_id). */
export async function envOf(chat) {
  const known = (cache.rows ?? []).find(x => x.id === chat);
  if (known) return known.env;
  return (await api('GET', `/v1/sessions/${chat}`)).environment_id ?? null;
}

/** Asks a running server (its device env) to take a chat back. */
export async function reconnect(env, chat) {
  await api('POST', `/v1/environments/${env}/bridge/reconnect`, { session_id: chat.replace(/^session_/, 'cse_') });
}

// Which local session (transcript, ~/.claude/projects/<folder>/<id>.jsonl) each claude.ai chat is. A transcript
// doesn't say, and claude.ai's chat list doesn't either; a running chat's record does (bridgeSessionId), and so do
// a chat's first events on claude.ai (session_id). It never changes, so it's asked once per chat and kept.
const KNOWN = path.join(process.env.XDG_STATE_HOME || path.join(HOME, '.local/state'), 'otto', 'claude-chats.json');
let known = null;

function loadKnown() {
  if (!known) { try { known = JSON.parse(fs.readFileSync(KNOWN, 'utf8')) ?? {}; } catch { known = {}; } }
  return known;
}

function saveKnown() {
  try {
    fs.mkdirSync(path.dirname(KNOWN), { recursive: true });
    fs.writeFileSync(KNOWN + '.tmp', JSON.stringify(known));
    fs.renameSync(KNOWN + '.tmp', KNOWN);
  } catch {}
}

/** The chats known so far, by their local session: { id: session_… }. */
export function knownChats() {
  return Object.fromEntries(Object.entries(loadKnown()).map(([chat, session]) => [session, chat]));
}

/** Chat (session_…) runs as local session id: seen in its running record. */
export function remember(chat, session) {
  const k = loadKnown();
  if (k[chat] !== session) { k[chat] = session; saveKnown(); }
}

/** The local session of each of these chats, where it's known or claude.ai says: { session_…: id }. */
export async function sessionsOf(chatIds) {
  const k = loadKnown(), missing = chatIds.filter(c => !k[c]);
  let added = false;
  for (let i = 0; i < missing.length; i += 8) {
    await Promise.all(missing.slice(i, i + 8).map(async c => {
      try {
        const events = (await api('GET', `/v1/sessions/${c}/events?limit=20`)).data ?? [];
        const s = events.map(e => e.session_id).find(x => typeof x === 'string' && /^[0-9a-f-]{36}$/.test(x));
        if (s) { k[c] = s; added = true; }
      } catch {} // asked again next time
    }));
  }
  if (added) saveKnown();
  return Object.fromEntries(chatIds.filter(c => k[c]).map(c => [c, k[c]]));
}
