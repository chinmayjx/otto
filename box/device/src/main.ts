#!/usr/bin/env node
// otto-device: this machine on the Otto hub. One link to the hub's relay (link.ts), this machine's chats served on the
// pipes the relay opens (chats.ts), and, unless this is the hub itself, the otto CLI's way to the hub (proxy.ts).
// Set up with `otto setup --hub <hub>`; runs as the otto-device service.
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chatsServer } from './chats.js';
import { loadConfig } from './config.js';
import { Link } from './link.js';
import { proxy } from './proxy.js';

const config = loadConfig();
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function version(): string {
  try { return execFileSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return '?'; }
}

function has(cmd: string): boolean {
  try { execFileSync('/bin/sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore', env: { ...process.env, PATH: `${os.homedir()}/.local/bin:${process.env.PATH}` } }); return true; } catch { return false; }
}

const info = () => ({
  host: os.hostname(),
  os: process.platform,
  arch: process.arch,
  version: version(),
  agents: ['claude'].filter(has),
  cwd: config.cwd.replace(os.homedir(), '~'),
  hub: !config.localPort, // no way to the hub of its own: it is the hub
});

const link = new Link(config, info);
const chats = chatsServer(config);
link.on('pipe', (service: string, s) => {
  if (service !== 'sessions') return void s.destroy();
  chats.emit('connection', s);
});
link.start();
if (config.localPort) proxy(config, link);

const stop = () => { link.stop(); setTimeout(() => process.exit(0), 300); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
