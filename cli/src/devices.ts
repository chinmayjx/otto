// `otto devices` and `otto setup`: the user's machines on the Otto hub.
//
// `otto setup --hub <hub>` makes this machine a device: it makes a key (cli/src/key.ts; only its public half leaves
// the machine) and asks the hub's relay to let it join. With --code (an invite code: `otto devices invite` on the hub)
// it's in at once; without one, the owner approves it on the phone (or with `otto devices approve` on the hub),
// checking the six digits both show. Then it writes [device] into the config and runs otto-device as a service,
// which keeps one link to the hub open. Run it again to join again (the hub forgets the old key; the old link drops).
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { accessHeaders } from './access.js';
import { checkDigits, deviceKey, publicB64 } from './key.js';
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
    case 'invite': {
      if (config.device) throw new OttoError('invites come from the hub: run this there');
      const r = await (await relay(config, 'POST', '/invites')).json();
      return out(`invite code ${r.code} (one machine, until ${new Date(r.expires).toLocaleTimeString()}). On it:\n  otto setup --hub <hub> --code ${r.code}`);
    }
    case 'joins': {
      if (config.device) throw new OttoError('joins are settled on the hub (or on the phone): run this there');
      const { joins } = await (await relay(config, 'GET', '/joins')).json();
      if (a.json) return out(JSON.stringify(joins, null, 2));
      if (!joins.length) return out('no machine is asking to join');
      return out(joins.map((j: any) => `${j.id}  ${j.name}${j.replaces ? ' (joins again: its old key goes)' : ''}  from ${j.address}  check ${j.check}  asked ${ago(j.at)}`).join('\n')
        + '\nCheck the six digits match what the machine shows, then: otto devices approve <id>  (or deny <id>)');
    }
    case 'approve': case 'deny': {
      const id = a._[0];
      if (!id) throw new OttoError(`otto devices ${cmd} <id> (otto devices joins lists them)`);
      if (config.device) throw new OttoError('joins are settled on the hub (or on the phone): run this there');
      return out(await (await relay(config, 'POST', `/joins/${encodeURIComponent(id)}/${cmd}`)).text());
    }
    case 'rm': case 'remove': {
      const name = a._[0];
      if (!name) throw new OttoError('otto devices rm <name>');
      if (config.device) throw new OttoError('devices are removed on the hub: run this there');
      return out(await (await relay(config, 'DELETE', `/devices/${encodeURIComponent(name)}`)).text());
    }
  }
  throw new OttoError('otto devices [--json] | invite | joins | approve <id> | deny <id> | rm <name>');
}

/**
 * Asks the hub's relay to let this machine join, with its key's public half: at once with an invite code, else once the
 * owner approves (on the phone, or otto devices approve on the hub). Resolves when it's in.
 */
function join(hub: string, port: number, name: string, pub: string, code: string | null, out: Out): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = /^(wss?|https?):\/\//.test(hub) ? doorSocket(hub) : net.connect(port, hub);
    let buf = '';
    const fail = (why: string) => { clearTimeout(timer); s.destroy(); reject(new OttoError(why)); };
    let timer = setTimeout(() => fail(`no answer from ${hub}:${port} (is the relay running there, and can this machine reach it?)`), 15_000);
    s.on('connect', () => s.write(`join ${name} ${pub} ${code ?? '-'} 2\n`));
    s.on('data', d => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const [w, ...rest] = buf.slice(0, nl).trim().split(' ');
        buf = buf.slice(nl + 1);
        if (w === 'wait') {
          clearTimeout(timer);
          timer = setTimeout(() => fail('nobody approved it in time'), 11 * 60_000);
          out(`asked ${hub} to let "${name}" join. Approve it on your phone (Otto shows it), or on the hub: otto devices joins.\n`
            + `It should show these six digits: ${rest.join(' ')}. Waiting (up to 10 minutes; Ctrl-C gives up)...`);
        } else if (w === 'joined') {
          clearTimeout(timer);
          s.destroy();
          return resolve();
        } else return fail(`the hub refused: ${rest.join(' ') || w}`);
      }
    });
    s.on('error', e => fail(`can't reach ${hub}:${port}: ${e.message}`));
    s.on('close', () => fail(`${hub} closed the connection`)); // after "joined": nothing (it's settled)
  });
}

/** A WebSocket to the hub's door (/link), as much of a socket as join() uses. */
function doorSocket(hub: string): net.Socket {
  const url = hub.replace(/^http/, 'ws').replace(/\/+$/, '') + '/link';
  // Node's WebSocket takes headers (undici): Access's service token, once the door is behind it.
  const ws = new (WebSocket as any)(url, { headers: accessHeaders() }) as WebSocket;
  ws.binaryType = 'arraybuffer';
  const s = new EventEmitter() as any;
  ws.onopen = () => s.emit('connect');
  ws.onmessage = (m: MessageEvent) => s.emit('data', Buffer.from(typeof m.data === 'string' ? m.data : new Uint8Array(m.data as ArrayBuffer)));
  ws.onerror = (e: any) => s.emit('error', new Error(e?.message ?? 'the door refused the connection'));
  ws.onclose = () => s.emit('close');
  s.write = (t: string) => { ws.send(Buffer.from(t)); return true; };
  s.destroy = () => { ws.close(); return s; };
  return s as net.Socket;
}

/** The config file with its [device] section replaced by `section`. */
export function withSection(text: string, section: string): string {
  const lines = text.split('\n'), out: string[] = [], kept: string[] = [];
  // What setup writes is replaced; the rest of the old [device] (exec = false, chats = false, ...) stays.
  const ours = /^\s*(name|relay|port|pipe_port|key_file|token_file|local_port)\s*=/;
  let inDevice = false;
  for (const l of lines) {
    if (/^\s*\[[^\]]+\]\s*$/.test(l)) inDevice = /^\s*\[device\]\s*$/.test(l);
    else if (inDevice && /^\s*[\w-]+\s*=/.test(l) && !ours.test(l)) kept.push(l);
    if (!inDevice) out.push(l);
  }
  const body = section.trimEnd() + (kept.length ? '\n' + kept.join('\n') : '') + '\n';
  return (out.join('\n').trimEnd() + '\n\n' + body).replace(/^\n+/, '');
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
  // An installed otto: its installer wrote ~/.local/bin/otto
  if (process.env.OTTO_BIN) out(`otto: ${process.env.OTTO_BIN}`);
  else if (!found || found === mine) {
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(mine, `#!/bin/sh\n# Otto's CLI, from ${root} (otto setup)\nexec "${process.execPath}" "${path.join(root, 'cli/dist/main.js')}" "$@"\n`, { mode: 0o755 });
    out(`otto: ${mine}`);
  } else out(`otto: already on PATH (${found})`);
  const r = spawnSync(process.execPath, [path.join(root, 'adapters/claude/setup.mjs')], { encoding: 'utf8' });
  out((r.stdout + r.stderr).trim().split('\n').map(l => `claude: ${l}`).join('\n'));
}

export async function setup(config: Config, a: Args, out: Out) {
  const hub = a.hub;
  if (!hub) throw new OttoError('otto setup --hub <hub> [--code <invite code>] [--name N] [--port 9401] [--pipe-port 9402] [--local-port 9334] [--no-service] [--no-agents]');
  const name = String(a.name ?? tailnetName() ?? os.hostname()).toLowerCase();
  if (!/^[\w.-]{1,64}$/.test(name)) throw new OttoError(`"${name}" can't be a device's name: letters, digits, . _ - only`);
  const port = Number(a.port ?? 9401), pipePort = Number(a['pipe-port'] ?? port + 1);
  // The hub itself is a device too (its chats), but its CLI talks to the relay directly: no local port.
  const self = a['is-hub'] || [os.hostname(), tailnetName(), 'localhost', '127.0.0.1'].includes(String(hub).split('.')[0]);
  const localPort = self ? null : Number(a['local-port'] ?? 9334);

  const file = configFile();
  // Beside the config: device-token for config.toml, <name>.device-token for another (dev.toml: dev.device-token).
  const base = path.basename(file, '.toml');
  const keyFile = path.join(path.dirname(file), base === 'config' ? 'device-key' : `${base}.device-key`);
  const pub = publicB64(deviceKey(keyFile));
  if (!a.code) out(`this machine's key: ${keyFile} (check ${checkDigits(pub)})`);
  await join(hub, port, name, pub, a.code ? String(a.code) : null, out);
  const section = [
    '# This machine on the Otto hub (otto setup). otto-device keeps its link open.',
    '[device]',
    `name = "${name}"`,
    `relay = "${hub}"`,
    `port = ${port}`,
    `pipe_port = ${pipePort}`,
    `key_file = "${keyFile}"`,
    ...(localPort ? [`local_port = ${localPort}  # the otto CLI here reaches the hub through this`] : []),
    '',
  ].join('\n');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  fs.writeFileSync(file, withSection(text, section));
  out(`joined ${hub} as "${name}"; [device] written to ${file}, the key in ${keyFile}`);

  // A machine with no agents of its own (the hub's host, serving artifacts and panel) leaves them alone.
  if (!a['no-agents']) forAgents(out);
  const main = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../box/device/dist/main.js');
  if (a['no-service']) return out(`start the link with: ${process.env.OTTO_BIN ? `${process.env.OTTO_BIN} daemon` : `node ${main}`}`);
  // An installed otto: its installer sets the service up (systemd or launchd), running <installed>/bin/otto daemon
  if (process.env.OTTO_ROOT) {
    const r = spawnSync('/bin/sh', [path.join(process.env.OTTO_ROOT, 'install.sh'), '--service-only'], { encoding: 'utf8' });
    if (r.status !== 0) throw new OttoError(`install.sh --service-only: ${(r.stderr || r.stdout).trim()}`);
    return out(r.stdout.trim());
  }
  // A Mac: Otto.app (Node under Otto's name, so macOS asks for "Otto") and a LaunchAgent (install/macos/otto-app.sh)
  if (process.platform === 'darwin') {
    const root = path.resolve(path.dirname(main), '../../..');
    const r = spawnSync('/bin/sh', [path.join(root, 'install/macos/otto-app.sh'), root], {
      encoding: 'utf8', env: { ...process.env, NODE: process.execPath },
    });
    if (r.status !== 0) throw new OttoError(`install/macos/otto-app.sh: ${(r.stderr || r.stdout).trim()}`);
    return out(r.stdout.trim());
  }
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
    '# What it starts for chats (Remote Control servers in tmux, an agy turn) lives on: a restart of this one leaves them be.',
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
