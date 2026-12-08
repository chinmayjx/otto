// `otto devices` and `otto setup`: the user's machines on the Otto hub.
//
// `otto setup --hub <hub>` makes this machine a device: it registers with the hub's relay over the tailnet (the
// relay gives it a token), writes [device] into the config and the token beside it, and runs otto-device as a
// service, which keeps one link to the hub open. Run it again to register again (a new token; the old link drops).
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { type Config, configFile, OttoError, relay } from './lib.js';

type Out = (s: string) => void;
interface Args { _: string[]; [k: string]: any }

export interface Device {
  name: string;
  state: 'online' | 'offline';
  since: string | null;
  lastSeen: string | null;
  address: string | null;
  info: Record<string, any>;
}

export async function listDevices(config: Config): Promise<Device[]> {
  return (await (await relay(config, 'GET', '/devices')).json()).devices;
}

export function ago(iso: string | null): string {
  if (!iso) return 'never';
  const m = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}

export async function devices(config: Config, cmd: string | undefined, a: Args, out: Out) {
  switch (cmd) {
    case undefined: case 'list': case 'ls': {
      const list = await listDevices(config);
      if (a.json) return out(JSON.stringify(list, null, 2));
      if (!list.length) return out('no devices yet: run otto setup --hub <hub> on a machine to add it');
      const rows = list.map(d => [
        d.name + (d.name === config.device ? ' (this one)' : ''),
        d.state === 'online' ? `online since ${ago(d.since)}` : `offline, last seen ${ago(d.lastSeen)}`,
        d.info.host ?? '-',
        (d.info.agents ?? []).join(',') || '-',
        d.info.hub ? 'hub' : '',
        d.info.version ?? '',
      ]);
      const w = rows.reduce((w, r) => w.map((n, i) => Math.max(n, r[i].length)), rows[0].map(() => 0));
      return out(rows.map(r => r.map((c, i) => c.padEnd(w[i])).join('  ').trimEnd()).join('\n'));
    }
    case 'rm': case 'remove': {
      const name = a._[0];
      if (!name) throw new OttoError('otto devices rm <name>');
      if (config.device) throw new OttoError('devices are removed on the hub: run this there');
      return out(await (await relay(config, 'DELETE', `/devices/${encodeURIComponent(name)}`)).text());
    }
  }
  throw new OttoError('otto devices [--json] | otto devices rm <name>');
}

/** Registers with the hub's relay: the token it gives this machine. */
function register(hub: string, port: number, name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, hub);
    let buf = '';
    const timer = setTimeout(() => { s.destroy(); reject(new OttoError(`no answer from ${hub}:${port} (is the relay running there, and is this machine on the tailnet?)`)); }, 15_000);
    s.on('connect', () => s.write(`register ${name} 1\n`));
    s.on('data', d => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      clearTimeout(timer);
      s.destroy();
      const [w, ...rest] = buf.slice(0, nl).trim().split(' ');
      if (w === 'token' && rest[0]) resolve(rest[0]);
      else reject(new OttoError(`the hub refused: ${[w, ...rest].join(' ')}`));
    });
    s.on('error', e => { clearTimeout(timer); reject(new OttoError(`can't reach ${hub}:${port}: ${e.message}`)); });
  });
}

/** The config file with its [device] section replaced by `section`. */
function withSection(text: string, section: string): string {
  const lines = text.split('\n'), out: string[] = [];
  let skip = false;
  for (const l of lines) {
    if (/^\s*\[[^\]]+\]\s*$/.test(l)) skip = /^\s*\[device\]\s*$/.test(l);
    if (!skip) out.push(l);
  }
  return (out.join('\n').trimEnd() + '\n\n' + section).replace(/^\n+/, '');
}

/** This machine's name on the tailnet (what the other machines call it), when Tailscale can say. */
function tailnetName(): string | null {
  const r = spawnSync('tailscale', ['status', '--self', '--json'], { encoding: 'utf8', timeout: 5000 });
  try { return JSON.parse(r.stdout).Self.DNSName.split('.')[0] || null; } catch { return null; }
}

/**
 * What the agents on this machine need to use Otto: the otto command on PATH (~/.local/bin/otto, run by the Node that
 * runs this, unless an otto is on PATH already), and Claude Code set up for it (adapters/claude/setup.mjs: its
 * instructions, `otto send` allowed, the eyes MCP server). Without them a chat here can't reply.
 */
function forAgents(out: Out) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const bin = path.join(os.homedir(), '.local/bin');
  const mine = path.join(bin, 'otto');
  const found = spawnSync('/bin/sh', ['-c', 'command -v otto'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).stdout.trim();
  if (!found || found === mine) {
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(mine, `#!/bin/sh\n# Otto's CLI, from ${root} (otto setup)\nexec "${process.execPath}" "${path.join(root, 'cli/dist/main.js')}" "$@"\n`, { mode: 0o755 });
    out(`otto: ${mine}`);
  } else out(`otto: already on PATH (${found})`);
  const r = spawnSync(process.execPath, [path.join(root, 'adapters/claude/setup.mjs')], { encoding: 'utf8' });
  out((r.stdout + r.stderr).trim().split('\n').map(l => `claude: ${l}`).join('\n'));
}

export async function setup(config: Config, a: Args, out: Out) {
  const hub = a.hub;
  if (!hub) throw new OttoError('otto setup --hub <hub> [--name N] [--port 9401] [--pipe-port 9402] [--local-port 9334] [--no-service]');
  const name = String(a.name ?? tailnetName() ?? os.hostname()).toLowerCase();
  if (!/^[\w.-]{1,64}$/.test(name)) throw new OttoError(`"${name}" can't be a device's name: letters, digits, . _ - only`);
  const port = Number(a.port ?? 9401), pipePort = Number(a['pipe-port'] ?? port + 1);
  // The hub itself is a device too (its chats), but its CLI talks to the relay directly: no local port.
  const self = a['is-hub'] || [os.hostname(), tailnetName(), 'localhost', '127.0.0.1'].includes(String(hub).split('.')[0]);
  const localPort = self ? null : Number(a['local-port'] ?? 9334);

  const file = configFile();
  // Beside the config: device-token for config.toml, <name>.device-token for another (dev.toml: dev.device-token).
  const base = path.basename(file, '.toml');
  const tokenFile = path.join(path.dirname(file), base === 'config' ? 'device-token' : `${base}.device-token`);
  const token = await register(hub, port, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  fs.chmodSync(tokenFile, 0o600);
  const section = [
    '# This machine on the Otto hub (otto setup). otto-device keeps its link open.',
    '[device]',
    `name = "${name}"`,
    `relay = "${hub}"`,
    `port = ${port}`,
    `pipe_port = ${pipePort}`,
    `token_file = "${tokenFile}"`,
    ...(localPort ? [`local_port = ${localPort}  # the otto CLI here reaches the hub through this`] : []),
    '',
  ].join('\n');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  fs.writeFileSync(file, withSection(text, section));
  out(`registered with ${hub} as "${name}"; [device] written to ${file}, the token to ${tokenFile}`);

  forAgents(out);
  const main = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../box/device/dist/main.js');
  if (a['no-service']) return out(`start the link with: node ${main}`);
  const unit = [
    '[Unit]',
    'Description=Otto device: this machine on the Otto hub (its chats, and the otto CLI\'s way to the hub)',
    'After=network-online.target tailscaled.service',
    'Wants=network-online.target',
    '',
    '[Service]',
    `User=${os.userInfo().username}`,
    `Environment=PATH=${os.homedir()}/.local/bin:${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    ...(process.env.OTTO_CONFIG ? [`Environment=OTTO_CONFIG=${process.env.OTTO_CONFIG}`] : []),
    `ExecStart=${process.execPath} ${main}`,
    'Restart=always',
    'RestartSec=3',
    '# Chats it starts (claude --bg) belong to Claude Code\'s own background service: a restart of this one leaves them be.',
    'KillMode=process',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
  const sudo = (args: string[], input?: string) => spawnSync('sudo', ['-n', ...args], { input, encoding: 'utf8' });
  const wrote = sudo(['tee', '/etc/systemd/system/otto-device.service'], unit);
  if (wrote.status !== 0) {
    const tmp = path.join(os.tmpdir(), 'otto-device.service');
    fs.writeFileSync(tmp, unit);
    return out(`couldn't install the service without a password. Do it yourself:\n  sudo cp ${tmp} /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now otto-device && sudo systemctl restart otto-device`);
  }
  for (const c of [['systemctl', 'daemon-reload'], ['systemctl', 'enable', 'otto-device'], ['systemctl', 'restart', 'otto-device']]) {
    const r = sudo(c);
    if (r.status !== 0) throw new OttoError(`sudo ${c.join(' ')}: ${r.stderr.trim()}`);
  }
  out('otto-device is running as a service: it links to the hub now, and after every boot. Check with: otto devices');
}
