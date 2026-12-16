// The Mac backend of otto desktop (control.ts): windows' elements pressed and typed into through the Accessibility API by
// the helper (install/macos/otto-mac.swift), in windows that stay where they are, behind the user's. For an app whose
// elements say nothing, clicks at a point and keys through the session with Screen Sharing that the desktop uses
// (desktop.ts): those are the user's own pointer and keyboard, so they reach only what's in front, and what that is
// gets checked first.
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { type Answer, type Backend, failed, firstRef, saveRef } from './control.js';
import { session, type DesktopConfig, type Session } from './desktop.js';
import { locked } from './unlock.js';
import { macScreens, placeScreens, type Rect, type Screen } from './vnc-crop.js';
import { combo, KEY, pointerEvent, tap as tapKey, typed } from './vnc-input.js';

const HELPER = process.env.OTTO_MAC_HELPER || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../install/macos/otto-mac');
/** How long the helper is kept with nothing asked: its refs go with it. */
const IDLE_MS = 30 * 60_000;
const ANSWER_MS = 60_000;

/** The helper, started when first asked and ended when idle; one request at a time. */
class Helper {
  private child: ChildProcess | null = null;
  private waiting = new Map<number, { resolve: (a: any) => void; reject: (e: Error) => void }>();
  private n = 0;
  private idle: NodeJS.Timeout | null = null;

  async ask(op: string, q: Record<string, unknown> = {}): Promise<Answer> {
    const child = this.child ?? this.start();
    const id = ++this.n;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.child?.stdin!.end(), IDLE_MS);
    this.idle.unref();
    let timer: NodeJS.Timeout;
    const r = await new Promise<any>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      timer = setTimeout(() => {
        reject(failed(504, `no answer in ${ANSWER_MS / 1000} s: the app may be hung`));
        child.kill();
      }, ANSWER_MS);
      child.stdin!.write(JSON.stringify({ ...q, op, id }) + '\n');
    }).finally(() => { clearTimeout(timer); this.waiting.delete(id); });
    if (r.error) throw failed(r.status ?? 502, r.error);
    if (r.next) saveRef(r.next);
    return { text: r.text, ...(r.png ? { png: r.png } : {}) };
  }

  private start(): ChildProcess {
    if (!fs.existsSync(HELPER)) throw failed(501, `otto-mac isn't built here: it needs Xcode's command line tools (xcode-select --install), then ${path.join(path.dirname(HELPER), 'otto-mac.sh')}`);
    const child = spawn(HELPER, [String(firstRef())], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.child = child;
    const gone = (why: string) => {
      if (this.child === child) this.child = null;
      for (const w of this.waiting.values()) w.reject(failed(502, why));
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

const WHEEL: Record<string, number> = { up: 8, down: 16, left: 32, right: 64 };
/** Wheel clicks a step: macOS scrolls about a pixel for each (vnc-crop.ts). */
const CLICKS = 80;

export function macControl(desk: DesktopConfig | null, log: (s: string) => void): Backend {
  const helper = new Helper();

  /** The session with Screen Sharing, once what's at the place (or in front) is known to be the app meant. */
  const screen = async (app: unknown, x?: number, y?: number) => {
    if (!desk) throw failed(501, "that goes through this Mac's Screen Sharing, which Otto isn't set up for ([device.desktop])");
    if ((await locked()) !== false) throw failed(409, 'this Mac is locked');
    const { text } = await helper.ask('at', { app, x, y });
    return { at: text, s: await session(desk, log) };
  };

  const place = async (s: Session, x: number, y: number) => {
    const p = onFramebuffer(await macScreens() ?? [], s.crop.framebuffer, x, y);
    if (!p) throw failed(400, `${x},${y} is on none of this Mac's screens`);
    s.up.write(pointerEvent(0, p.x, p.y));
    await sleep(60);
    return p;
  };

  return {
    stop: () => helper.end(),
    async run(op, a) {
      const element = !!(a.ref || a.text), point = a.x !== undefined || a.y !== undefined;
      let x = Number(a.x), y = Number(a.y);
      if (point && !(Number.isFinite(x) && Number.isFinite(y))) throw failed(400, 'where: x and y, as otto desktop ui gives bounds');

      if (op === 'click' && point) {
        const { at, s } = await screen(a.app, x, y);
        try {
          const p = await place(s, x, y);
          for (let i = 0; i < (a.double ? 2 : 1); i++) {
            for (const b of [a.right ? 4 : 1, 0]) { s.up.write(pointerEvent(b, p.x, p.y)); await sleep(40); }
          }
          return { text: `clicked ${x},${y}: ${at}` };
        } finally { s.keepWarm(); }
      }
      if (op === 'click' && a.double) throw failed(400, '--double goes with a place: otto desktop click <x> <y> --double');

      if (op === 'scroll' && (point || a.dir)) {
        const button = WHEEL[String(a.dir)];
        if (!button) throw failed(400, 'which way: up, down, left or right');
        let app = a.app;
        if (!point) ({ x, y, app } = JSON.parse((await helper.ask('where', a)).text));
        const { at, s } = await screen(app, x, y);
        try {
          const p = await place(s, x, y), n = Math.min(50, Math.max(1, Number(a.n) || 3));
          for (let i = 0; i < n; i++) {
            s.up.write(Buffer.concat(Array.from({ length: CLICKS }, () => [pointerEvent(button, p.x, p.y), pointerEvent(0, p.x, p.y)]).flat()));
            await sleep(30);
          }
          return { text: `scrolled ${a.dir} ${n} at ${x},${y}: ${at}` };
        } finally { s.keepWarm(); }
      }

      if ((op === 'type' || op === 'key') && !element && !a.app && !a.window) {
        const value = String(a.value ?? '');
        const keys = op === 'key' ? combo(String(a.key ?? '')) : [...typed(value), ...(a.submit ? tapKey(KEY.enter) : [])];
        const { at, s } = await screen(undefined);
        s.up.write(Buffer.concat(keys));
        s.keepWarm();
        return { text: op === 'key' ? `pressed ${a.key} in ${at}` : `typed ${[...value].length} characters into ${at}, in front` };
      }
      return helper.ask(op, a);
    },
  };
}

/** A point on the Mac's screens (points, as macOS places them) in Screen Sharing's framebuffer (pixels). */
export function onFramebuffer(screens: Screen[], fb: { w: number; h: number }, x: number, y: number): { x: number; y: number } | null {
  const at: Rect[] | null = placeScreens(screens, fb);
  const i = screens.findIndex(s => x >= s.x && x < s.x + s.w && y >= s.y && y < s.y + s.h);
  if (!at || i < 0) return null;
  const s = screens[i];
  return { x: Math.round(at[i].x + ((x - s.x) * s.pw) / s.w), y: Math.round(at[i].y + ((y - s.y) * s.ph) / s.h) };
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
