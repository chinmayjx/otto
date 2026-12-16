// This Mac, for agents to use as they do the phone (otto mac …): its windows' elements as text, a ref each, pressed and
// typed into through the Accessibility API by the helper (install/macos/otto-mac.swift), in windows that stay where they
// are, behind the user's. For an app whose elements say nothing, clicks at a point and keys through the session with
// Screen Sharing that the desktop uses (desktop.ts): those are the user's own pointer and keyboard, so they reach only
// what's in front, and what that is gets checked first.
//
//   POST /mac                  {cmd, …}: {text}, or {text, png} (base64) for a screenshot. cmd:
//                              windows | ui {app?, window?, menu?, all?, depth?} | screenshot {app?, window?, full?, max?}
//                              click {ref | text, right?} | type {ref | text?, value, append?, submit?} | focus | scroll
//                              key {key, app?} | tap {x, y, app?, right?, double?} | front {app?, window?}
//                              app: a name, bundle id or pid; window: w123 or part of its title
//   GET  /desktop/screenshot   this machine's desktop, a PNG (?max=: its long side): a Mac's main screen, or the VNC desktop
//
// A machine's to ask, as the relay names it, never the app's; [device] exec = false turns it off, as it's no less than
// running commands. Each act is logged in ~/.local/state/otto/mac.log: when, who asked, on what; never what was typed.
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { session, type DesktopConfig } from './desktop.js';
import { locked } from './unlock.js';
import { macScreens, placeScreens, type Rect, type Screen } from './vnc-crop.js';
import { combo, KEY, pointerEvent, tap as tapKey, typed } from './vnc-input.js';

const HELPER = process.env.OTTO_MAC_HELPER || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../install/macos/otto-mac');
const STATE = path.join(os.homedir(), '.local/state/otto');
const REF_FILE = process.env.OTTO_MAC_REF_FILE || path.join(STATE, 'mac-ref');
const LOG = process.env.OTTO_MAC_LOG || path.join(STATE, 'mac.log');
/** How long the helper is kept with nothing asked: its refs go with it. */
const IDLE_MS = 30 * 60_000;
const ANSWER_MS = 60_000;

export interface Answer { text: string; png?: string }
type Ask = Record<string, unknown> & { cmd: string };

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

/** The helper, started when first asked and ended when idle; one request at a time. */
class Helper {
  private child: ChildProcess | null = null;
  private waiting = new Map<number, { resolve: (a: any) => void; reject: (e: Error) => void }>();
  private n = 0;
  private idle: NodeJS.Timeout | null = null;

  async ask(q: Ask): Promise<Answer> {
    const child = this.child ?? this.start();
    const id = ++this.n;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.child?.stdin!.end(), IDLE_MS);
    this.idle.unref();
    let timer: NodeJS.Timeout;
    const r = await new Promise<any>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      timer = setTimeout(() => {
        reject(fail(504, `no answer in ${ANSWER_MS / 1000} s: the app may be hung`));
        child.kill();
      }, ANSWER_MS);
      child.stdin!.write(JSON.stringify({ ...q, id }) + '\n');
    }).finally(() => { clearTimeout(timer); this.waiting.delete(id); });
    if (r.error) throw fail(r.status ?? 502, r.error);
    if (r.next) save(REF_FILE, String(r.next));
    return { text: r.text, ...(r.png ? { png: r.png } : {}) };
  }

  private start(): ChildProcess {
    if (!fs.existsSync(HELPER)) throw fail(501, `otto-mac isn't built here: it needs Xcode's command line tools (xcode-select --install), then ${path.join(path.dirname(HELPER), 'otto-mac.sh')}`);
    let from = '1';
    try { from = fs.readFileSync(REF_FILE, 'utf8').trim() || '1'; } catch {}
    const child = spawn(HELPER, [from], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.child = child;
    const gone = (why: string) => {
      if (this.child === child) this.child = null;
      for (const w of this.waiting.values()) w.reject(fail(502, why));
    };
    child.on('error', e => gone(`otto-mac: ${e.message}`));
    child.on('exit', (code, signal) => gone(`otto-mac ended (${signal ?? code}) before it answered: try again`));
    child.stdin!.on('error', () => {});
    readline.createInterface({ input: child.stdout! }).on('line', l => {
      try { const r = JSON.parse(l); this.waiting.get(r.id)?.resolve(r); } catch {}
    });
    return child;
  }

  end() { this.child?.stdin!.end(); }
}

const helper = new Helper();
/** Ends the helper (tests). */
export const endHelper = () => helper.end();

const ACTS = new Set(['click', 'type', 'focus', 'scroll', 'key', 'tap', 'front']);
const READS = new Set(['windows', 'ui', 'screenshot']);

/** One request, from the machine named. desk: how to log in to this Mac's Screen Sharing, when it's set up. */
export async function mac(q: Ask, desk: DesktopConfig | null, from: string, log: (s: string) => void): Promise<Answer> {
  if (!READS.has(q.cmd) && !ACTS.has(q.cmd)) throw fail(400, `cmd: ${[...READS, ...ACTS].join(', ')}`);
  if (READS.has(q.cmd)) return helper.ask(q);
  const done = (how: string) => {
    log(`mac: ${q.cmd} from ${from}`);
    const { value: _, ...what } = q; // what was typed may be a secret
    record({ at: new Date().toISOString(), from, ...what, how });
  };
  try {
    const r = await act(q, desk, log);
    done('ok');
    return r;
  } catch (e: any) { done(`failed (${e.status ?? 502})`); throw e; } // its message may quote what a field holds
}

async function act(q: Ask, desk: DesktopConfig | null, log: (s: string) => void): Promise<Answer> {
  const named = !!(q.ref || q.text || q.app || q.window);
  if (q.cmd !== 'tap' && !((q.cmd === 'type' || q.cmd === 'key') && !named)) return helper.ask(q);

  // Through the screen, at what's in front
  const { x, y } = q as { x?: number; y?: number };
  if (q.cmd === 'tap' && !(Number.isFinite(x) && Number.isFinite(y))) throw fail(400, 'where: x and y, as otto mac ui gives bounds');
  const keys = q.cmd === 'key' ? combo(String(q.key ?? '')) : [];
  if (!desk) throw fail(501, "that goes through this Mac's Screen Sharing, which Otto isn't set up for ([device.desktop])");
  if ((await locked()) !== false) throw fail(409, 'this Mac is locked');
  const at = await helper.ask({ cmd: 'at', app: q.app, ...(q.cmd === 'tap' ? { x, y } : {}) });
  const s = await session(desk, log);
  try {
    if (q.cmd === 'tap') {
      const p = onFramebuffer(await macScreens() ?? [], s.crop.framebuffer, x!, y!);
      if (!p) throw fail(400, `${x},${y} is on none of this Mac's screens`);
      const button = q.right ? 4 : 1;
      s.up.write(pointerEvent(0, p.x, p.y));
      await sleep(60);
      for (let i = 0; i < (q.double ? 2 : 1); i++) {
        s.up.write(pointerEvent(button, p.x, p.y));
        await sleep(40);
        s.up.write(pointerEvent(0, p.x, p.y));
        await sleep(40);
      }
      return { text: `tapped ${x},${y}: ${at.text}` };
    }
    if (q.cmd === 'key') {
      s.up.write(Buffer.concat(keys));
      return { text: `pressed ${q.key} in ${at.text}` };
    }
    s.up.write(Buffer.concat([...typed(String(q.value ?? '')), ...(q.submit ? tapKey(KEY.enter) : [])]));
    return { text: `typed ${[...String(q.value ?? '')].length} characters into ${at.text}, in front` };
  } finally { s.keepWarm(); }
}

/** A point on the Mac's screens (points, as macOS places them) in Screen Sharing's framebuffer (pixels). */
export function onFramebuffer(screens: Screen[], fb: { w: number; h: number }, x: number, y: number): { x: number; y: number } | null {
  const at: Rect[] | null = placeScreens(screens, fb);
  const i = screens.findIndex(s => x >= s.x && x < s.x + s.w && y >= s.y && y < s.y + s.h);
  if (!at || i < 0) return null;
  const s = screens[i];
  return { x: Math.round(at[i].x + ((x - s.x) * s.pw) / s.w), y: Math.round(at[i].y + ((y - s.y) * s.ph) / s.h) };
}

function record(entry: Record<string, unknown>) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch {}
}

function save(file: string, text: string) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text + '\n'); } catch {}
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
