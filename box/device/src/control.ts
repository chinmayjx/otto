// This machine's desktop, for agents to use as they do the phone (otto desktop …): its windows' elements as text with a
// ref each, and acts on them. The same requests and output on every OS; how is the OS's backend (control-mac.ts,
// control-linux.ts).
//
//   POST /desktop/control   {op, …}: {text}, with png (base64) for a screenshot. op:
//     windows
//     ui {app?, window?, menu?, all?, depth?}
//     screenshot {app?, window?, full?, max?}                  max: the picture's long side at most
//     click {ref | text | x, y, right?, double?}
//     type {ref | text | neither: what has the focus, value, append?, submit?}
//     key {key, app?, window?}                                 "ctrl+s", "enter"
//     scroll {ref | text | x, y, dir?, n?}                     a ref without dir: into view
//     focus {ref | text: the keyboard to it | window, app: to the front}
//     close {window}
//   app: a name, an id or a pid. window: w123, or part of its title. text: what an element says, with app?, window?, index?
//
// A machine's to ask, as the relay names it, never the app's. [device.desktop] control = false turns it off, and so does
// exec = false: it's no less than running commands. Each act is logged in ~/.local/state/otto/control.log: when, who
// asked, on what; never what was typed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DeviceConfig } from './config.js';
import { linuxControl } from './control-linux.js';
import { macControl } from './control-mac.js';

export interface Answer { text: string; png?: string }

/** A thrown Error's status is the HTTP status. */
export interface Backend {
  run(op: string, args: Record<string, unknown>): Promise<Answer>;
  stop(): void;
}

export const failed = (status: number, message: string) => Object.assign(new Error(message), { status });

const READS = new Set(['windows', 'ui', 'screenshot']);
const ACTS = new Set(['click', 'type', 'key', 'scroll', 'focus', 'close']);

const STATE = process.env.OTTO_CONTROL_STATE || path.join(os.homedir(), '.local/state/otto');

export function backend(config: DeviceConfig, log: (s: string) => void): Backend | null {
  if (!config.exec || config.desktopControl === false) return null;
  if (process.platform === 'darwin') {
    return macControl(config.desktopVnc ? { vnc: config.desktopVnc, passwordFile: config.desktopPasswordFile, user: config.desktopUser, display: config.desktopDisplay } : null, log);
  }
  return config.desktopVnc ? linuxControl({ vnc: config.desktopVnc }) : null;
}

/** One request, from the machine named. */
export async function control(b: Backend, body: Record<string, unknown>, from: string, log: (s: string) => void): Promise<Answer> {
  const { op, ...args } = body;
  if (typeof op !== 'string' || !(READS.has(op) || ACTS.has(op))) throw failed(400, `op: ${[...READS, ...ACTS].join(', ')}`);
  // An unset variable in someone's script: taken as left out, it would act on whatever the user has in front
  for (const k of ['ref', 'text', 'app', 'window', 'key']) {
    if (args[k] !== undefined && (typeof args[k] !== 'string' || !args[k].trim())) throw failed(400, `${k} is empty`);
  }
  if (READS.has(op)) return b.run(op, args);
  const done = (how: string) => {
    log(`control: ${op} from ${from}: ${how}`);
    const { value: _, ...what } = args;
    record({ at: new Date().toISOString(), from, op, ...what, how });
  };
  try {
    const r = await b.run(op, args);
    done('ok');
    return r;
  } catch (e: any) {
    done(`failed (${e.status ?? 502})`); // not its message, which may quote what a field holds
    throw e;
  }
}

// Refs are numbered on across restarts, so an old one is refused, never taken for another element.

export function firstRef(): number {
  try { return Math.max(1, Number(fs.readFileSync(path.join(STATE, 'control-ref'), 'utf8')) || 1); } catch { return 1; }
}

/** The next ref not yet given out. */
export function saveRef(next: number) {
  try { fs.mkdirSync(STATE, { recursive: true }); fs.writeFileSync(path.join(STATE, 'control-ref'), `${next}\n`); } catch {}
}

function record(entry: Record<string, unknown>) {
  try {
    fs.mkdirSync(STATE, { recursive: true });
    fs.appendFileSync(path.join(STATE, 'control.log'), JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch {}
}
