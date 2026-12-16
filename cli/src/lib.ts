// What the otto CLI and the eyes MCP server share: the config, the session, and calls to the relay.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parse } from 'smol-toml';
import { accessHeaders } from './access.js';

const home = os.homedir();

export interface Config {
  relay: string; // the relay's local API (on a device: its link to the hub, otto-device)
  device: string | null; // this machine's name on the hub, when it's a device ([device] local_port: not the hub)
  machine: string | null; // its name as a device on the hub, whenever this config has a [device] (the hub's host too)
  chats: boolean; // whether this machine has chats of its own ([device] chats = false: the hub's assistant container)
  bots: string; // otto-bots' local API (the voice server's port): otto send, channel, schedule
  timezone: string; // the user's, for schedules' times ([schedules] timezone)
  display: string; // the box's desktop
  sessionCommand: string | null; // an adapter's command that prints this agent's session id (and title)
  shots: string; // where screenshots are saved
}

export const configFile = () => process.env.OTTO_CONFIG || path.join(home, '.config/otto/config.toml');

export function readToml(file: string): Record<string, any> {
  try { return parse(fs.readFileSync(file, 'utf8')) as Record<string, any>; } catch (e: any) {
    if (e.code !== 'ENOENT') throw new Error(`${file}: ${e.message}`);
    return {};
  }
}

export function loadConfig(): Config {
  const t = readToml(configFile());
  // A device (otto setup) reaches the hub through its link; otto-bots' routes too, which the hub passes on.
  const link = t.device?.local_port;
  return {
    relay: `http://127.0.0.1:${link ?? t.relay?.local_port ?? 9334}`,
    device: link ? String(t.device.name ?? os.hostname()) : null,
    machine: t.device ? String(t.device.name ?? os.hostname()) : null,
    chats: t.device?.chats !== false,
    // otto-bots on another machine ([voice] device, on the hub): through the relay, which passes its routes on.
    bots: link ? `http://127.0.0.1:${link}` : t.voice?.device ? `http://127.0.0.1:${t.relay?.local_port ?? 9334}` : `http://127.0.0.1:${t.voice?.port ?? 9336}`,
    timezone: t.schedules?.timezone ?? 'Asia/Kolkata',
    display: t.desktop?.display ?? ':1',
    sessionCommand: process.env.OTTO_SESSION_COMMAND || t.session?.command || null,
    shots: process.env.OTTO_SHOTS || path.join(os.tmpdir(), 'otto-shots'),
  };
}

/**
 * What the phone needs to pair with this box, from the config file and the token file it points to: the relay's
 * tunnel (the box's tailnet name, its ports, the token) and the web services' URLs ([phone] hub_url,
 * artifacts_url, and optionally public_artifacts_url, panel_url).
 */
export interface Pairing {
  box: string;
  port: number;
  pipePort: number;
  token: string;
  /** Optional with a door: the app reaches the hub's services through its pipes then. */
  hub?: string;
  artifacts?: string;
  publicArtifacts?: string;
  panel?: string;
  /** otto, or otto-dev for the dev app ([box] pair_scheme). */
  scheme?: string;
  /** The hub's door ([phone] door_url: wss://door.<domain>): the app's tunnel goes there, over the internet. */
  door?: string;
  /** The phone's own service token for the door ([phone] door_access_file, as cli/src/access.ts reads it). */
  access?: { id: string; secret: string };
}

function phoneAccess(file: string) {
  let h: Record<string, string>;
  try { h = accessHeaders(file); } catch (e: any) { throw new OttoError(e.message); }
  if (!h['CF-Access-Client-Id']) throw new OttoError(`no ${file}: [phone] door_access_file names it`);
  return { id: h['CF-Access-Client-Id'], secret: h['CF-Access-Client-Secret'] };
}

export function pairing(box?: string): Pairing {
  const file = configFile();
  const t = readToml(file);
  const relay = t.relay ?? {}, phone = t.phone ?? {};
  const token = (f: string) => {
    try { return fs.readFileSync(f.replace(/^~(?=\/|$)/, home), 'utf8').trim(); } catch {
      throw new OttoError(`no token at ${f} (set phone.token_file in ${file})`);
    }
  };
  const need = (v: any, key: string) => {
    if (!v) throw new OttoError(`set ${key} in ${file} (see install/config.example.toml)`);
    return String(v).replace(/\/+$/, '');
  };
  let host = box || phone.box;
  if (!host && t.box?.url) { try { host = new URL(t.box.url).hostname; } catch {} }
  host ||= relay.tailnet_host || tailnetAddress();
  if (!host) throw new OttoError(`can't tell the box's tailnet name: set [box] url in ${file}, or pass --box`);
  return {
    box: host,
    port: relay.tunnel_port ?? relay.browser_port ?? 9401,
    pipePort: relay.pipe_port ?? 9402,
    token: token(phone.token_file ?? phone.browser_token_file ?? '~/.config/otto/token'),
    hub: phone.door_url && !phone.hub_url ? undefined : need(phone.hub_url, '[phone] hub_url'),
    artifacts: phone.door_url && !phone.artifacts_url ? undefined : need(phone.artifacts_url, '[phone] artifacts_url'),
    publicArtifacts: phone.public_artifacts_url || undefined,
    panel: phone.panel_url || undefined,
    scheme: t.box?.pair_scheme || 'otto',
    door: phone.door_url ? String(phone.door_url).replace(/\/+$/, '') : undefined,
    access: phone.door_access_file ? phoneAccess(String(phone.door_access_file).replace(/^~(?=\/|$)/, home)) : undefined,
  };
}

/** The pairing link the Otto app takes: otto://pair?box=…&port=…&pipe_port=…&token=…&hub=…&artifacts=… */
export function pairingLink(p: Pairing): string {
  const q = new URLSearchParams({
    box: p.box,
    port: String(p.port),
    pipe_port: String(p.pipePort),
    token: p.token,
  });
  if (p.hub) q.set('hub', p.hub);
  if (p.artifacts) q.set('artifacts', p.artifacts);
  if (p.publicArtifacts) q.set('public_artifacts', p.publicArtifacts);
  if (p.panel) q.set('panel', p.panel);
  if (p.door) q.set('door', p.door);
  if (p.access) { q.set('access_id', p.access.id); q.set('access_secret', p.access.secret); }
  return `${p.scheme ?? 'otto'}://pair?${q}`;
}

/** This machine's Tailscale IPv4 address (100.64.0.0/10), if it has one. */
function tailnetAddress(): string {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4') continue;
      const [x, y] = a.address.split('.').map(Number);
      if (x === 100 && y >= 64 && y < 128) return a.address;
    }
  }
  return '';
}

export interface Session { id: string; title: string }

/**
 * Which agent session this is: OTTO_SESSION (and OTTO_SESSION_TITLE), set by the agent's adapter; or what the
 * adapter's session command prints (id on the first line, title on the second); or a shared default.
 */
export function session(config: Config): Session {
  if (process.env.OTTO_SESSION) return { id: process.env.OTTO_SESSION, title: process.env.OTTO_SESSION_TITLE ?? '' };
  if (config.sessionCommand) {
    try {
      const [id, title = ''] = execFileSync('/bin/sh', ['-c', config.sessionCommand], { encoding: 'utf8', timeout: 5000 }).split('\n');
      if (id.trim()) return { id: id.trim(), title: title.trim() };
    } catch {}
  }
  return { id: 'default', title: 'Agent' };
}

export class OttoError extends Error {}

/** A call to the relay: text (or JSON) back, or bytes for images. */
export async function relay(config: Config, method: string, p: string, body?: unknown): Promise<Response> {
  let r: Response;
  try {
    r = await fetch(config.relay + p, {
      method,
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
    });
  } catch {
    throw new OttoError(config.device
      ? `otto-device isn't running (expected at ${config.relay}); start it with: sudo systemctl start otto-device`
      : `the Otto relay isn't running (expected at ${config.relay}); start it with: systemctl start otto-relay`);
  }
  if (!r.ok) throw new OttoError((await r.text()).trim() || `${p}: HTTP ${r.status}`);
  return r;
}

/** A call to otto-bots' local API (box/bots local.ts). */
export async function bots(config: Config, method: string, p: string, body?: unknown): Promise<Response> {
  let r: Response;
  try {
    r = await fetch(config.bots + p, {
      method,
      ...(body === undefined ? {} : Buffer.isBuffer(body)
        ? { body: new Uint8Array(body), headers: { 'content-type': 'application/octet-stream' } }
        : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new OttoError(`otto-bots isn't running (expected at ${config.bots}); start it with: systemctl start otto-bots`);
  }
  if (!r.ok) throw new OttoError((await r.text()).trim() || `${p}: HTTP ${r.status}`);
  return r;
}

export async function browser(config: Config, s: Session, cmd: string, args: Record<string, unknown> = {}): Promise<Response> {
  // Not the session's title as its group's name: the session names its group for the user (otto browser name).
  return relay(config, 'POST', `/browser/${encodeURIComponent(s.id)}/${cmd}`, args);
}

export async function phone(config: Config, cmd: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<{ result: any; body: Buffer | null }> {
  const r = await relay(config, 'POST', `/phone/${cmd}${timeoutMs ? `?timeout=${timeoutMs}` : ''}`, args);
  if (r.headers.get('content-type')?.startsWith('application/json')) return { result: (await r.json()).result, body: null };
  return { result: JSON.parse(r.headers.get('x-otto-result') ?? 'null'), body: Buffer.from(await r.arrayBuffer()) };
}

/** Saves a screenshot and returns its path. */
export function saveShot(config: Config, kind: string, data: Buffer, ext: string): string {
  fs.mkdirSync(config.shots, { recursive: true });
  const file = path.join(config.shots, `${kind}-${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`);
  fs.writeFileSync(file, data);
  return file;
}

/** The box's desktop as a PNG, at most `max` pixels on its long side (0: full size). */
export function desktopShot(config: Config, max = 0): Buffer {
  const args = ['-window', 'root'];
  if (max) args.push('-resize', `${max}x${max}>`);
  try {
    return execFileSync('import', [...args, 'png:-'], { env: { ...process.env, DISPLAY: config.display }, maxBuffer: 64 << 20 });
  } catch (e: any) {
    throw new OttoError(`can't capture the desktop on ${config.display}: ${e.stderr?.toString().trim() || e.message}`);
  }
}

/** One request to a machine's desktop (box/device/src/control.ts): the device named, or this one. */
export async function desktopControl(config: Config, device: string | undefined, body: Record<string, unknown>): Promise<{ text: string; png?: string }> {
  const name = device ?? config.machine;
  if (!name) throw new OttoError('otto desktop works through otto-device: make this machine a device (otto setup), or name one with --device');
  return (await relay(config, 'POST', `/devices/${encodeURIComponent(name)}/desktop/control`, body)).json() as Promise<{ text: string; png?: string }>;
}

/**
 * A machine's desktop as a PNG: the one named, or this one's. A Mac's own comes through its otto-device too, which is
 * what macOS lets see the screen; a Linux box's own is captured right here.
 */
export async function desktopScreenshot(config: Config, max = 0, device?: string): Promise<Buffer> {
  if (!device && process.platform !== 'darwin') return desktopShot(config, max);
  return Buffer.from((await desktopControl(config, device, { op: 'screenshot', max, full: !max })).png!, 'base64');
}

/** The phone's screenshot scale that makes its long side about `max` pixels. */
export async function phoneScale(config: Config, max: number): Promise<number> {
  const { result } = await phone(config, 'info');
  const long = Math.max(...String(result?.screen ?? '').split('x').map(Number).filter(n => n > 0), 0); // "1080x2340"
  return long > max ? Math.round((max / long) * 100) / 100 : 1;
}
