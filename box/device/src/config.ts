// A device's part of the Otto config: [device] in ~/.config/otto/config.toml (OTTO_CONFIG), written by `otto setup`.
//
//   name         the device's name on the hub (default: the host name)
//   relay        the hub's tailnet name or address (required)
//   port         the relay's tunnel port (9401), pipe_port its pipe port (9402)
//   key_file     this machine's key on the hub (~/.config/otto/device-key; made by otto setup, cli/src/key.ts)
//   token_file   a device from before keys: its token (~/.config/otto/device-token), given once more, with the
//                key, and then deleted
//   local_port   where the otto CLI on this machine reaches the hub through this link; leave it out on the hub itself
//                (the CLI there talks to the relay directly)
//   cwd          where chats it's asked to start begin, when no folder is given (~/code, or ~ without it)
//   chats        false: this machine has no chats to serve (the assistant's container)
//   exec         false: the hub can't run commands here (otto exec); on by default
//   files        false: the app can't see this machine's files; on by default
//   terminal     false: no terminal for the app (it needs tmux and python3); on by default
//   terminal_session   the tmux session the app's terminal attaches to ("phone")
//   status       false: the app can't see how this machine is doing; on by default
//   [device.desktop] vnc   where this machine's VNC server is ("127.0.0.1:5901"), written by its desktop provider
//                (install/desktop/); without it, no desktop. password_file: its VNC password, for a server that asks
//                for one (macOS Screen Sharing); the device logs in with it. user: log in as that Mac user (Apple's
//                own login, into that user's session), the password being that user's
//   serve_bots   true: otto-bots runs here ([voice] port), and the relay reaches it through this link (the hub's
//                assistant: its voice, schedules, otto send)
//   [device.dictation] deepgram_key_file   this machine does the hub's dictation (dictation.ts): the file with the
//                Deepgram key, which never leaves this machine. On the hub's host only.
//                engine = "bots": otto-bots here does it instead ([voice] port, its /transcribe: OpenAI on the Codex
//                sign-in, Deepgram as the fallback from [voice] deepgram_key_file). For the assistant's container,
//                with serve_bots. Only one machine on a hub may do dictation: the relay takes the first it finds.
//   [device.forward.<name>] url   a service on this machine the app reaches through the hub (forward.ts): its
//                requests at /fwd/<name>/… go to url as they are. headers: added to each ({ "x-hub-via" = "…" }).
//                On the hub's host: the artifact hub's owner listener (artifacts) and the devbox panel (panel).
//                machines: the requests machines may make of it too ("METHOD /path", * a segment); the app makes any.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import type { Forward } from './forward.js';

export interface DeviceConfig {
  name: string;
  /** How the app shows it ("Mac"); the name stays its id everywhere else. */
  label?: string | null;
  relay: string;
  port: number;
  pipePort: number;
  /** From before keys: given with the key at the next link, then deleted. */
  token: string | null;
  tokenFile: string;
  keyFile: string;
  localPort: number | null;
  cwd: string;
  chats: boolean;
  exec: boolean;
  files: boolean;
  terminal: boolean;
  terminalSession: string;
  status: boolean;
  /** The VNC server the app's desktop is bridged to, or null for no desktop. */
  desktopVnc: string | null;
  /** The VNC server's password (a file), when it asks for one. */
  desktopPasswordFile: string | null;
  /** The Mac user the device logs in to Screen Sharing as (with password_file), when set. */
  desktopUser: string | null;
  /** The one display passed on, out of a VNC desktop of several ([device.desktop] display = "1080x2160"), when set. */
  desktopDisplay: { w: number; h: number } | null;
  /** otto-bots' port on this machine, when the relay reaches it through this link. */
  botsPort: number | null;
  /** The file with the Deepgram key, on the machine that does the hub's dictation ([device.dictation] deepgram_key_file; dictation.ts). */
  dictationKeyFile?: string | null;
  /** otto-bots here does the hub's dictation ([device.dictation] engine = "bots", with serve_bots). */
  dictationBots?: boolean;
  /** Services on this machine the app reaches at /fwd/<name>/… ([device.forward.<name>]). */
  forward: Record<string, Forward>;
}

// What a machine serves already: a forward can't take one of these names.
const TAKEN = new Set(['sessions', 'exec', 'files', 'terminal', 'desktop', 'status', 'bots', 'rtc', 'dictation']);

const home = os.homedir();
export const expand = (p: string) => p.replace(/^~(?=\/|$)/, home);
export const configPath = () => process.env.OTTO_CONFIG || path.join(home, '.config/otto/config.toml');

export function loadConfig(file = configPath()): DeviceConfig {
  let t: Record<string, any> = {};
  try { t = parse(fs.readFileSync(file, 'utf8')) as Record<string, any>; } catch (e: any) {
    if (e.code !== 'ENOENT') throw new Error(`${file}: ${e.message}`);
  }
  const d = t.device ?? {};
  if (!d.relay) throw new Error(`no [device] relay in ${file}: run otto setup --hub <hub> first`);
  const tokenFile = expand(d.token_file ?? '~/.config/otto/device-token');
  let token: string | null = null;
  try { token = fs.readFileSync(tokenFile, 'utf8').trim() || null; } catch {}
  const keyFile = expand(d.key_file ?? path.join(path.dirname(tokenFile), path.basename(tokenFile).replace(/token$/, 'key')));
  const code = path.join(home, 'code');
  return {
    name: d.name ?? os.hostname(),
    label: typeof d.label === 'string' && d.label.trim() ? d.label.trim() : null,
    relay: d.relay,
    port: d.port ?? 9401,
    pipePort: d.pipe_port ?? 9402,
    token,
    tokenFile,
    keyFile,
    localPort: d.local_port ?? null,
    cwd: expand(d.cwd ?? (fs.existsSync(code) ? code : home)),
    chats: d.chats ?? true,
    exec: d.exec ?? true,
    files: d.files ?? true,
    terminal: d.terminal ?? true,
    terminalSession: d.terminal_session ?? 'phone',
    status: d.status ?? true,
    desktopVnc: d.desktop?.vnc ?? null,
    desktopPasswordFile: d.desktop?.password_file ?? null,
    desktopUser: d.desktop?.user ?? null,
    desktopDisplay: size(d.desktop?.display),
    botsPort: d.serve_bots ? (t.voice?.port ?? 9336) : null,
    dictationKeyFile: d.dictation?.engine !== 'bots' && typeof d.dictation?.deepgram_key_file === 'string' ? expand(d.dictation.deepgram_key_file) : null,
    dictationBots: d.dictation?.engine === 'bots' && !!d.serve_bots,
    forward: forwards(d.forward ?? {}),
  };
}


function forwards(t: Record<string, any>): Record<string, Forward> {
  const out: Record<string, Forward> = {};
  for (const [name, f] of Object.entries(t)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name) || TAKEN.has(name)) throw new Error(`[device.forward.${name}]: a name like "artifacts", not one of ${[...TAKEN].join(', ')}`);
    let url: URL;
    try { url = new URL(String(f?.url)); } catch { throw new Error(`[device.forward.${name}] url should be like "http://127.0.0.1:8080"`); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`[device.forward.${name}] url: http or https only`);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(f?.headers ?? {})) headers[k.toLowerCase()] = String(v);
    const machines = f?.machines ?? [];
    if (!Array.isArray(machines) || !machines.every(r => typeof r === 'string' && /^[A-Z]+ \/\S*$/.test(r))) {
      throw new Error(`[device.forward.${name}] machines: a list like ["GET /api/artifacts", "PATCH /api/artifacts/*"]`);
    }
    out[name] = { url, headers, machines };
  }
  return out;
}

/** "1080x2160" as a size; null when not set. */
function size(s: string | undefined): { w: number; h: number } | null {
  if (!s) return null;
  const m = /^(\d+)x(\d+)$/.exec(s.trim());
  if (!m) throw new Error(`[device.desktop] display should be like "1080x2160", not ${JSON.stringify(s)}`);
  return { w: Number(m[1]), h: Number(m[2]) };
}
