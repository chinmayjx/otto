// Links into the Otto app: https://<door>/go/<machine>/<what>/<target>, for an agent to hand the user ("tap this").
//
//   /go/<machine>/files/<absolute path>     a folder opens in Files, a file in the viewer (with its folder behind it)
//   /go/<machine>/terminal[/<target>]       the machine's Terminal, at a tmux window ("session:@3", or "session")
//   /go/<machine>/desktop                   its Desktop
//   /go/<machine>/chat/<id>[?agent=<a>]     a chat, woken first if it's asleep, through its agent (claude by default)
//   /go/phone/browser/<tab id>              a tab of the phone's browser
//
// A link only takes the user somewhere: nothing in one runs anything. `otto terminal fill` types a command into a
// tmux window without pressing Enter, and gives the window's link; the Enter is the user's. The host is the hub's
// door, which the app claims (it's paired with it); on a laptop the same link gets the door's short page saying to
// open it on the phone.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { configFile, readToml, OttoError } from './lib.js';

/** The door's https address: the phone's pairing door ([phone] door_url, on the hub), else this machine's link to it. */
export function doorBase(t = readToml(configFile())): string {
  const door = t.phone?.door_url || t.device?.relay;
  if (typeof door !== 'string' || !/^wss?:\/\//.test(door)) {
    throw new OttoError(`links need the hub's door address: [device] relay = "wss://door.<domain>" in ${configFile()}`);
  }
  const u = new URL(door.replace(/^ws/, 'http'));
  return `https://${u.host}`;
}

/** This machine's name on the hub. */
export function machineName(t = readToml(configFile())): string {
  return String(t.device?.name ?? os.hostname()).toLowerCase();
}

/** A link: /go/<machine>/<what>[/<target>]. A path keeps its slashes; anything else is one segment. */
export function goLink(base: string, machine: string, what: string, target?: string, query?: Record<string, string>): string {
  // ':' and '@' are fine in a path (tmux's session:@3 stays readable)
  const seg = (s: string) => encodeURIComponent(s).replace(/%3A/g, ':').replace(/%40/g, '@');
  let p = `/go/${seg(machine)}/${what}`;
  if (target) p += what === 'files' ? target.split('/').map(seg).join('/') : `/${seg(target)}`;
  const q = query && Object.keys(query).length ? '?' + new URLSearchParams(query).toString() : '';
  return base + p + q;
}

const expand = (p: string) => p.replace(/^~(?=\/|$)/, os.homedir());

/** `otto link <what> …`: prints the link. */
export function link(what: string | undefined, args: { _: string[]; device?: string; agent?: string }): string {
  const t = readToml(configFile());
  const base = doorBase(t);
  const machine = String(args.device ?? machineName(t)).toLowerCase();
  const [x] = args._;
  switch (what) {
    case 'file': case 'folder': case 'files': {
      if (!x) throw new OttoError('otto link file <path>: which file or folder');
      const abs = args.device ? expand(x) : path.resolve(expand(x));
      if (!args.device && !fs.existsSync(abs)) throw new OttoError(`${abs} doesn't exist`);
      if (!abs.startsWith('/')) throw new OttoError(`a path on ${machine} from its root, please: ${x}`);
      return goLink(base, machine, 'files', abs);
    }
    case 'terminal':
      return goLink(base, machine, 'terminal', x ?? (args.device ? undefined : currentWindow()));
    case 'desktop':
      return goLink(base, machine, 'desktop');
    case 'chat':
      if (!x) throw new OttoError('otto link chat <id> [--agent <agent>]');
      return goLink(base, machine, 'chat', x, args.agent && args.agent !== 'claude' ? { agent: args.agent } : undefined);
    case 'tab':
      if (!x) throw new OttoError('otto link tab <tab id> (otto browser open prints its tab\'s link)');
      return goLink(base, 'phone', 'browser', x);
    default:
      throw new OttoError('otto link file|terminal|desktop|chat|tab …');
  }
}

/** The tmux window this runs in, as the app's terminal names it (session:@id); none outside tmux. */
function currentWindow(): string | undefined {
  if (!process.env.TMUX) return undefined;
  try { return tmux('display-message', '-p', '#{session_name}:#{window_id}').trim() || undefined; } catch { return undefined; }
}

function tmux(...args: string[]): string {
  return execFileSync('tmux', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A new window's shell: until it has printed its prompt (3 s at most), so the text lands at the prompt. */
function promptReady(target: string) {
  const until = Date.now() + 3000;
  while (Date.now() < until) {
    if (tmux('capture-pane', '-p', '-t', target).trim()) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}

const SHELLS = new Set(['bash', 'zsh', 'fish', 'sh', 'dash']);

/**
 * `otto terminal fill "<command>"`: the command typed into a tmux window at its prompt, without Enter, and that
 * window's link. By default a window called "otto" in the session the app's terminal opens ([device]
 * terminal_session, "phone"), made when it's missing or busy (running something other than a shell); --window
 * names another (session:@id, or session:name).
 */
export function terminalFill(command: string, opts: { window?: string } = {}): string {
  const t = readToml(configFile());
  const base = doorBase(t);
  let target = opts.window;
  if (!target) {
    const session = String(t.device?.terminal_session ?? 'phone');
    const has = (() => { try { tmux('has-session', '-t', `=${session}`); return true; } catch { return false; } })();
    if (!has) tmux('new-session', '-d', '-s', session, '-n', 'otto', '-c', os.homedir());
    const free = tmux('list-windows', '-t', `=${session}`, '-F', '#{window_id} #{window_name} #{pane_current_command}')
      .trim().split('\n').map(l => l.split(' ')).find(([, name, cmd]) => name === 'otto' && SHELLS.has(cmd));
    const id = free?.[0] ?? tmux('new-window', '-d', '-P', '-F', '#{window_id}', '-t', `=${session}:`, '-n', 'otto', '-c', os.homedir()).trim();
    target = `${session}:${id}`;
    if (!has || !free) promptReady(target); // a window just made
  } else if (!/^[^:]+:@\d+$/.test(target)) {
    target = tmux('display-message', '-p', '-t', target, '#{session_name}:#{window_id}').trim();
  }
  tmux('send-keys', '-t', target, 'C-u'); // an empty prompt first
  tmux('send-keys', '-t', target, '-l', '--', command);
  return goLink(base, machineName(t), 'terminal', target);
}
