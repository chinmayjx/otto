// A device's part of the Otto config: [device] in ~/.config/otto/config.toml (OTTO_CONFIG), written by `otto setup`.
//
//   name         the device's name on the hub (default: the host name)
//   relay        the hub's tailnet name or address (required)
//   port         the relay's tunnel port (9401), pipe_port its pipe port (9402)
//   token_file   this device's token (~/.config/otto/device-token)
//   local_port   where the otto CLI on this machine reaches the hub through this link; leave it out on the hub itself
//                (the CLI there talks to the relay directly)
//   cwd          where chats it's asked to start begin, when no folder is given (~/code, or ~ without it)
//   chats        false: this machine has no chats to serve (the assistant's container)
//   exec         false: the hub can't run commands here (otto exec); on by default
//   files        false: the app can't see this machine's files; on by default
//   serve_bots   true: otto-bots runs here ([voice] port), and the relay reaches it through this link (the hub's
//                assistant: its voice, schedules, otto send)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';

export interface DeviceConfig {
  name: string;
  relay: string;
  port: number;
  pipePort: number;
  token: string;
  localPort: number | null;
  cwd: string;
  chats: boolean;
  exec: boolean;
  files: boolean;
  /** otto-bots' port on this machine, when the relay reaches it through this link. */
  botsPort: number | null;
}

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
  let token: string;
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch {
    throw new Error(`no token at ${tokenFile}: run otto setup --hub ${d.relay} again`);
  }
  const code = path.join(home, 'code');
  return {
    name: d.name ?? os.hostname(),
    relay: d.relay,
    port: d.port ?? 9401,
    pipePort: d.pipe_port ?? 9402,
    token,
    localPort: d.local_port ?? null,
    cwd: expand(d.cwd ?? (fs.existsSync(code) ? code : home)),
    chats: d.chats ?? true,
    exec: d.exec ?? true,
    files: d.files ?? true,
    botsPort: d.serve_bots ? (t.voice?.port ?? 9336) : null,
  };
}
