#!/usr/bin/env node
// otto-device: this machine on the Otto hub. One link to the hub's relay (link.ts), this machine's chats served on the
// pipes the relay opens (chats.ts), and, unless this is the hub itself, the otto CLI's way to the hub (proxy.ts).
// Set up with `otto setup --hub <hub>`; runs as the otto-device service.
import { execFileSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chatsServer } from './chats.js';
import { reviveServers, startAgents } from '@otto/cli/sessions';
import { configPath, loadConfig } from './config.js';
import { exposedFile } from '@otto/cli/expose';
import { servePort } from './ports.js';
import { rtcLib } from './rtc.js';
import { Link } from './link.js';
import { LiveChats } from './live.js';
import { proxy } from './proxy.js';
import { startSampling } from './status.js';

const config = loadConfig();
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** What this is: an installed copy's VERSION (written when it was packaged), else the checkout's commit. */
function version(): string {
  try { return fs.readFileSync(path.join(repo, 'VERSION'), 'utf8').trim(); } catch {}
  try { return execFileSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return '?'; }
}

function has(cmd: string): boolean {
  try { execFileSync('/bin/sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore', env: { ...process.env, PATH: `${os.homedir()}/.local/bin:${process.env.PATH}` } }); return true; } catch { return false; }
}

// A terminal needs tmux, and python3 for its pty.
const terminal = config.terminal && has('tmux') && has('python3');
if (config.status) startSampling();

// Direct (WebRTC) desktops, when node-datachannel is installed here: said in the info, so the app only tries them then.
let rtc = false;
await rtcLib().then(m => { rtc = !!m; });

// The agents that can start a chat here (cli/src/sessions.ts startAgents), for the app's new chat: looked at once
// now, and again every few minutes, the hub told when it changed (an agent installed, Codex paired).
let starts: { agent: string; label: string }[] = config.chats ? await startAgents().catch(() => []) : [];

const info = () => ({
  ...(config.label ? { label: config.label } : {}), // the name the app shows
  host: os.hostname(),
  os: process.platform,
  arch: process.arch,
  version: process.env.OTTO_VERSION || version(),
  agents: ['claude'].filter(has),
  starts,
  cwd: config.cwd.replace(os.homedir(), '~'),
  hub: !config.localPort || !!config.botsPort, // the relay's machine, or the assistant's container
  serves: [
    ...(config.chats ? ['sessions'] : []), ...(config.exec ? ['exec'] : []), ...(config.files ? ['files'] : []),
    ...(terminal ? ['terminal'] : []), ...(config.desktopVnc ? ['desktop'] : []), ...(config.status ? ['status'] : []),
    ...(config.botsPort ? ['bots'] : []), ...(config.dictationBots ? ['dictation'] : []), ...(config.desktopVnc && rtc ? ['rtc'] : []),
    ...Object.keys(config.forward), // services passed through to the app: artifacts, panel (forward.ts)
  ],
});

const link = new Link(config, info);
// Live chats (live.ts): watched while the hub says so, on this link; a new link starts unwatched
const live = new LiveChats();
live.on('say', (json: string) => link.say(`chats ${json}`));
link.on('chats', (w: string[]) => {
  if (!config.chats) return;
  if (w[0] === 'watch') live.watch(Number(w[1]) || 50);
  else if (w[0] === 'unwatch') live.unwatch();
});
link.on('state', (s: string) => { if (s !== 'linked') live.unwatch(); });
const chats = chatsServer(config, console.log, live);
link.on('pipe', (service: string, s: net.Socket) => {
  if (service === 'sessions') return void chats.emit('connection', s);
  // otto-bots here: the pipe's bytes both ways, HTTP and WebSockets alike. Dictation's pipe too, when otto-bots does
  // it: the relay asks for /transcribe on it, which otto-bots' voice server answers.
  if ((service === 'bots' || (service === 'dictation' && config.dictationBots)) && config.botsPort) {
    const up = net.connect(config.botsPort, '127.0.0.1', () => { up.pipe(s); s.pipe(up); });
    up.on('error', () => s.destroy());
    s.on('error', () => up.destroy());
    s.on('close', () => up.destroy());
    up.on('close', () => s.destroy());
    return;
  }
  // A port this machine exposed (otto expose; ports.ts): the pipe's bytes both ways. Any other port: refused.
  if (servePort(service, s, exposedFile(configPath()))) return;
  s.destroy();
});
link.start();
if (config.chats) {
  setInterval(() => {
    void startAgents().then(now => {
      if (JSON.stringify(now) === JSON.stringify(starts)) return;
      starts = now;
      if (link.state === 'linked') link.sendInfo();
    }).catch(() => {});
  }, 5 * 60_000).unref();
  // Claude's servers that quit while the machine was offline: started again, as themselves, once it's back
  let reviving = false;
  setInterval(() => {
    if (reviving) return;
    reviving = true;
    void reviveServers().then(done => {
      for (const d of done) console.log(`servers: ${d.cwd} (${d.env}), which Claude gave up on offline: ${d.how}`);
    }).catch(e => console.log(`servers: reviving: ${e?.message ?? e}`)).finally(() => { reviving = false; });
  }, 60_000).unref();
}
if (config.localPort) proxy(config, link);

const stop = () => { link.stop(); setTimeout(() => process.exit(0), 300); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
