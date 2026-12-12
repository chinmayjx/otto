// The box's Otto config, ~/.config/otto/config.toml (see install/config.example.toml). Every value has a default,
// so a box with no config file runs with today's ports on its own tailnet address.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import type { ExposeConfig } from './expose.js';
import type { InkConfig } from './ink.js';
import type { AppsConfig } from './apps.js';

export interface Config {
  /** The box's tailnet address: where the phone dials in. */
  tailnetHost: string;
  /** The phone's tunnel: its control connection, and its pipes (tunnel.ts). */
  tunnelPort: number;
  pipePort: number;
  /** The local API: CLI, eyes MCP server, Playwright. */
  localPort: number;
  /** What the app presents on the tunnel (given to it at pairing). */
  token: string;
  /** The phones' enrolled keys (phone-keys.ts): [phone] keys_file, beside the devices' registry by default. */
  phoneKeysFile: string;
  /** [phone] require_key: an app without a key is turned away. */
  requireKey: boolean;
  /** Where the relay keeps which group is whose. */
  stateFile: string;
  /** Where clips from the phone are kept (clips.ts). */
  clipsDir: string;
  /** The assistant's voice server (box/bots), on this machine: the box API passes /voice/… on to it. */
  voicePort: number;
  /** The devices' registry (names and token hashes) and what the relay last saw of each (devices.ts). */
  devicesFile: string;
  devicesState: string;
  /** The device otto-bots runs on (the assistant's container), when it isn't this machine: [voice] device. */
  voiceDevice: string | null;
  /** [relay] door_port, door_host: the tunnel over WebSockets (door.ts), for the edge to reach; null without a port. */
  doorPort: number | null;
  doorHost: string;
  /** [expose]: machines' ports at <name>.<domain> (expose.ts). */
  expose: ExposeConfig;
  /** [ink]: the Kindle pages (ink.ts): name (their address among the exposed names) and/or port (a listener of their own), host (127.0.0.1), require_user (true). */
  ink: InkConfig;
  /** [apps]: apps that aren't the Otto app (apps.ts, docs/hub-apps.md): port (the tailnet listener), host (127.0.0.1),
   *  tailnet_owner (the Tailscale login allowed), from (peer addresses it takes, the host's), dictation_site (a name). */
  apps: AppsConfig;
}

const home = os.homedir();
const expand = (p: string) => p.replace(/^~(?=\/|$)/, home);

export function configPath(): string {
  return process.env.OTTO_CONFIG || path.join(home, '.config/otto/config.toml');
}

export function loadConfig(file = configPath()): Config {
  let t: Record<string, any> = {};
  try { t = parse(fs.readFileSync(file, 'utf8')) as Record<string, any>; } catch (e: any) {
    if (e.code !== 'ENOENT') throw new Error(`${file}: ${e.message}`);
  }
  const ink = t.ink ?? {};
  const apps = t.apps ?? {};
  const relay = t.relay ?? {}, phone = t.phone ?? {}, voice = t.voice ?? {}, devices = t.devices ?? {}, expose = t.expose ?? {};
  const token = (f: string) => {
    try { return fs.readFileSync(expand(f), 'utf8').trim(); } catch {
      throw new Error(`no token at ${f} (set phone.token_file in ${file})`);
    }
  };
  return {
    tailnetHost: process.env.OTTO_TAILNET_HOST || relay.tailnet_host || tailnetAddress(),
    tunnelPort: relay.tunnel_port ?? relay.browser_port ?? 9401,
    pipePort: relay.pipe_port ?? 9402,
    localPort: relay.local_port ?? 9334,
    // One token for the app. Before the tunnel it had one per link; the browser link's carries on.
    token: token(phone.token_file ?? phone.browser_token_file ?? '~/.config/otto/token'),
    phoneKeysFile: expand(phone.keys_file ?? path.join(path.dirname(expand(devices.registry ?? '~/.config/otto/devices.json')), 'phone-keys.json')),
    requireKey: phone.require_key === true,
    stateFile: expand(relay.state_file ?? '~/.local/state/otto/relay.json'),
    clipsDir: expand(relay.clips_dir ?? '~/.local/state/otto/clips'),
    voicePort: voice.port ?? 9336,
    devicesFile: expand(devices.registry ?? '~/.config/otto/devices.json'),
    devicesState: expand(devices.state_file ?? '~/.local/state/otto/devices.json'),
    voiceDevice: voice.device ?? null,
    doorPort: relay.door_port ?? null,
    doorHost: relay.door_host ?? '127.0.0.1',
    expose: {
      file: expand(expose.file ?? path.join(path.dirname(expand(devices.registry ?? '~/.config/otto/devices.json')), 'exposed.json')),
      domain: typeof expose.domain === 'string' && expose.domain ? expose.domain.toLowerCase() : null,
      aliases: Array.isArray(expose.aliases) ? expose.aliases.map((d: unknown) => String(d).toLowerCase()).filter(Boolean) : [],
      port: expose.port ?? null,
      host: expose.host ?? '127.0.0.1',
      reserved: Array.isArray(expose.reserved) ? expose.reserved.map(String) : [],
      requireUser: expose.require_user !== false,
    },
    apps: {
      port: apps.port ?? null,
      host: apps.host ?? '127.0.0.1',
      tailnetOwner: typeof apps.tailnet_owner === 'string' && apps.tailnet_owner ? apps.tailnet_owner : null,
      from: Array.isArray(apps.from) ? apps.from.map(String) : [],
      dictationSite: typeof apps.dictation_site === 'string' && apps.dictation_site ? apps.dictation_site.toLowerCase() : null,
    },
    ink: { name: typeof ink.name === 'string' && ink.name ? ink.name.toLowerCase() : null, port: ink.port ?? null, host: ink.host ?? '127.0.0.1', requireUser: ink.require_user !== false },
  };
}

/** This machine's Tailscale IPv4 address (100.64.0.0/10), or loopback when it isn't on a tailnet. */
function tailnetAddress(): string {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4') continue;
      const [x, y] = a.address.split('.').map(Number);
      if (x === 100 && y >= 64 && y < 128) return a.address;
    }
  }
  return '127.0.0.1';
}
