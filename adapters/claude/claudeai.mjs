// claude.ai's sessions API, as this machine's signed-in Claude Code (its OAuth token): the chats of the Remote Control
// servers here, with their titles, and bringing a chat back to its server. The same calls the CLI makes.
//
// The token is the CLI's own: ~/.claude/.credentials.json on Linux, the "Claude Code-credentials" Keychain item on a
// Mac. The CLI refreshes it when it runs; a machine where no Claude has run for a while may hold an expired one, and
// then these calls fail (the chats still list, from what's on disk, without their titles).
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

let cache = { at: 0, rows: null, error: null };

/**
 * The account's recent chats on claude.ai (the newest 100, not archived): [{ id (session_…), title, env
 * (environment_id: the server's device), updated (ms) }], kept 10 s. null when claude.ai can't be asked.
 */
export async function chats() {
  if (cache.rows && Date.now() - cache.at < 10_000) return cache.rows;
  if (!cache.rows && cache.error && Date.now() - cache.at < 60_000) return null; // failing: ask once a minute
  try {
    const data = (await api('GET', '/v1/sessions?limit=100')).data ?? [];
    cache = {
      at: Date.now(), error: null,
      rows: data.filter(x => /^session_[A-Za-z0-9]+$/.test(x.id ?? '') && x.session_status !== 'archived' && x.environment_id)
        .map(x => ({ id: x.id, title: x.title || null, env: x.environment_id, updated: Date.parse(x.updated_at ?? '') || 0 })),
    };
  } catch (e) {
    cache = { at: Date.now(), rows: cache.rows, error: String(e.message ?? e) };
  }
  return cache.rows;
}

/** Asks claude.ai again on the next chats() (a chat was brought back). */
export function changed() { cache.at = 0; }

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
