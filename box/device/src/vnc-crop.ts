// One display out of a VNC server's desktop: what the app gets from a Mac with Otto's virtual display
// (install/desktop/macos/otto-display) beside its own screen. macOS Screen Sharing sends every display as one wide
// framebuffer; with [device.desktop] display = "1080x2160", the device passes on only one display: the app is told the
// desktop is that size, its update requests and pointer are moved onto it, and only its pixels come back.
//
// Which display: the Mac's own screen while the lid is open, Otto's virtual one while it's shut. With the lid open the
// person is at the Mac, or could be, and the phone shows what they'd see there; Otto's display then is only somewhere
// for windows to fall when the lid closes (it has to exist before then, or a Mac with no screen sleeps). macOS is asked
// where the displays are (osascript: NSScreen and CoreGraphics, `screens`), whenever the framebuffer changes (the lid
// opening or closing, a display added); its layout is checked against the framebuffer's size before it's believed. With
// no answer that fits, it's as before there was a choice: Otto's display taken to be the rightmost one, at the top
// (otto-display puts itself right of the Mac's own screen).
//
// The Mac's own screen is a Retina panel, 3024x1964 pixels on a 14" MacBook Pro: over 2.5 times Otto's 1600x900, for a
// phone that can't show more anyway. It's shrunk here by a whole factor (2 for that panel: 1512x982), each pixel the
// average of the block it stands for, so text stays readable. The app is told the smaller size; its pointer and update
// requests are scaled back up onto the screen. The screen's pixels are kept here as they arrive (a shadow copy), so a
// changed rect that doesn't start or end on a block's edge is shrunk with its unchanged neighbours, and nothing is left
// half-updated. The cursor's shape shrinks with it.
//
// The Mac is asked for raw pixels (cheap: it's on the same machine), which are cut (and shrunk) here and sent on
// compressed as ZRLE (when the app takes it; raw otherwise), with a zlib stream of this side's own. Pixels are cut at any
// depth but compressed, and averaged, only at 32 bits (raw, and the block's first pixel, otherwise).
//
// The app's Mobile/Desktop button asks for a size (SetDesktopSize), which Screen Sharing can't do: here it's Otto's
// display's own resolution that changes. The size goes in a file and otto-display is told (SIGUSR1) to take it; the Mac
// then reports its new desktop, and the cut follows. The file also tells a restarted device the display's size. While
// the Mac's own screen is shown the ask is turned down (the app is told "prohibited", and keeps its size): that screen
// can't be reshaped for a phone, and resizing Otto's unseen display meanwhile would rearrange the person's windows on it
// and flash the Mac's screens for nothing. With the lid shut the button works again, on Otto's display.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type net from 'node:net';
import type { WebSocket } from 'ws';

export interface Rect { x: number; y: number; w: number; h: number }

/** Reads exact amounts from a stream of chunks (see desktop.ts's Reader). */
export interface Take { take(n: number): Promise<Buffer>; rest(): Buffer[] }

/** A display as macOS has it: where (points, top-left origin, the main display at 0,0), its pixels, what it is. */
export interface Screen {
  name: string;
  x: number; y: number; w: number; h: number; // points
  pw: number; ph: number; // pixels
  builtin: boolean;
  otto: boolean; // otto-display's (its vendor id, "OT")
}

const ENC = { raw: 0, copyRect: 1, zrle: 16, cursor: -239, desktopSize: -223, lastRect: -224, extendedDesktopSize: -308 };

const WHEEL = 8 | 16 | 32 | 64, WHEEL_CLICKS = 40;

/** The long side the Mac's own screen is shrunk to, about: Otto's display in the app's Desktop mode. */
const LONG_SIDE = 1600;

/**
 * A pointer coordinate on the display: within it, and a finger's width from an edge taken as the edge itself (the
 * Dock at the bottom, the menu bar of a full-screen app at the top, hot corners: macOS wants the very last pixel).
 */
function edge(v: number, size: number): number {
  return v < 6 ? 0 : v >= size - 6 ? size - 1 : v;
}

/** The display's size as last asked for, which otto-display reads on SIGUSR1. */
export const DISPLAY_SIZE_FILE = path.join(os.homedir(), '.local/state/otto/display-size');

/** The display's size as last set, if it has been. */
/** OTTO_DESKTOP_DEBUG=1: each update's rects logged, as the Mac sent them and as the app gets them. */
const DEBUG = !!process.env.OTTO_DESKTOP_DEBUG;

export function displaySize(): { w: number; h: number } | null {
  try {
    const m = /^(\d+)x(\d+)/.exec(fs.readFileSync(DISPLAY_SIZE_FILE, 'utf8'));
    return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
  } catch { return null; }
}

// The displays, from AppKit (each screen's id) and CoreGraphics (where, how many pixels, built in, whose).
const SCREENS_JXA = `ObjC.import('AppKit'); ObjC.import('CoreGraphics');
var s = $.NSScreen.screens, o = [];
for (var i = 0; i < s.count; i++) {
  var id = s.objectAtIndex(i).deviceDescription.objectForKey('NSScreenNumber').js;
  var b = $.CGDisplayBounds(id), m = $.CGDisplayCopyDisplayMode(id);
  o.push({ name: s.objectAtIndex(i).localizedName.js, x: b.origin.x, y: b.origin.y, w: b.size.width, h: b.size.height,
    pw: Number($.CGDisplayModeGetPixelWidth(m)), ph: Number($.CGDisplayModeGetPixelHeight(m)),
    builtin: !!$.CGDisplayIsBuiltin(id), vendor: Number($.CGDisplayVendorNumber(id)) });
}
JSON.stringify(o);`;

/** The Mac's displays, or null when they can't be had (not a Mac, no window server). About 0.2 s. */
export function macScreens(): Promise<Screen[] | null> {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  return new Promise(resolve => {
    execFile('osascript', ['-l', 'JavaScript', '-e', SCREENS_JXA], { timeout: 5000 }, (e, out) => {
      if (e) return resolve(null);
      try {
        const list = JSON.parse(out) as (Screen & { vendor: number })[];
        resolve(list.map(({ vendor, ...s }) => ({ ...s, otto: vendor === 0x4f54 })));
      } catch { resolve(null); }
    });
  });
}

/**
 * Where each display is in Screen Sharing's framebuffer (pixels), or null if macOS's layout doesn't explain its size.
 * Screen Sharing puts each display at its own pixel size, its place scaled by the densest one's pixels per point (the
 * 14" panel at 0,0 and Otto's right of it at 1512 points: 3024 pixels in). Laid out in a row, left to right, is the
 * other reading of the same; either is believed only if it fills the framebuffer exactly, with no overlap.
 */
export function placeScreens(list: Screen[], fb: { w: number; h: number }): Rect[] | null {
  if (!list.length) return null;
  const minX = Math.min(...list.map(s => s.x)), minY = Math.min(...list.map(s => s.y));
  const scale = Math.max(...list.map(s => s.pw / s.w));
  const scaled = list.map(s => ({ x: Math.round((s.x - minX) * scale), y: Math.round((s.y - minY) * scale), w: s.pw, h: s.ph }));
  const order = list.map((s, i) => i).sort((a, b) => list[a].x - list[b].x);
  const row: Rect[] = new Array(list.length);
  let x = 0;
  for (const i of order) { row[i] = { x, y: 0, w: list[i].pw, h: list[i].ph }; x += list[i].pw; }
  for (const at of [scaled, row]) if (fits(at, fb)) return at;
  return null;
}

function fits(at: Rect[], fb: { w: number; h: number }): boolean {
  const w = Math.max(...at.map(r => r.x + r.w)), h = Math.max(...at.map(r => r.y + r.h));
  if (w !== fb.w || h !== fb.h) return false;
  for (let i = 0; i < at.length; i++) for (let j = i + 1; j < at.length; j++) if (intersect(at[i], at[j])) return false;
  return true;
}

/** What the app gets: the part of the framebuffer, whether it's the Mac's own screen, and the factor it's shrunk by. */
export interface View { src: Rect; own: boolean; k: number }

/**
 * The display to show, from macOS's list: the Mac's built-in screen when it's on (the lid open), otherwise Otto's.
 * Null when neither is found where the framebuffer says (the caller falls back to the rightmost display). An external
 * screen with the lid shut isn't shown: Otto's display is, as with no external screen.
 */
export function pickView(list: Screen[], fb: { w: number; h: number }): View | null {
  const at = placeScreens(list, fb);
  if (!at) return null;
  const own = list.findIndex(s => s.builtin && !s.otto), otto = list.findIndex(s => s.otto);
  if (own >= 0) return { src: at[own], own: true, k: shrink(at[own]) };
  if (otto >= 0) return { src: at[otto], own: false, k: 1 };
  return null;
}

/** The whole factor that brings the long side to about LONG_SIDE (3024 → 2; 1440 → 1). */
export function shrink(r: { w: number; h: number }): number {
  return Math.max(1, Math.round(Math.max(r.w, r.h) / LONG_SIDE));
}

/** A rect of the display (its own coordinates) on the shrunk one: rounded outward, so every pixel it touched is in. */
export function shrinkRect(r: Rect, k: number, out: { w: number; h: number }): Rect {
  const x = Math.floor(r.x / k), y = Math.floor(r.y / k);
  const x2 = Math.min(out.w, Math.ceil((r.x + r.w) / k)), y2 = Math.min(out.h, Math.ceil((r.y + r.h) / k));
  return { x, y, w: Math.max(0, x2 - x), h: Math.max(0, y2 - y) };
}

/**
 * The pixels of `r` (a rect of the shrunk display) out of the display's own (sw × sh, `bpp` bytes each): each the
 * average of its k × k block, fewer at the right and bottom edges where the display ends mid-block. At 32 bits the
 * four bytes are averaged two at a time in one integer (each sum fits in 16 bits up to k = 16); at other depths the
 * block's first pixel stands for it.
 */
export function downscale(src: Buffer, sw: number, sh: number, bpp: number, k: number, r: Rect): Buffer {
  if (bpp !== 4 || src.byteOffset % 4) {
    const out = Buffer.alloc(r.w * r.h * bpp);
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
      const from = (Math.min(sh - 1, (r.y + y) * k) * sw + Math.min(sw - 1, (r.x + x) * k)) * bpp;
      src.copy(out, (y * r.w + x) * bpp, from, from + bpp);
    }
    return out;
  }
  const s = new Uint32Array(src.buffer, src.byteOffset, sw * sh), o = new Uint32Array(r.w * r.h);
  for (let y = 0, i = 0; y < r.h; y++) {
    const y0 = (r.y + y) * k, y1 = Math.min(y0 + k, sh);
    for (let x = 0; x < r.w; x++, i++) {
      const x0 = (r.x + x) * k, x1 = Math.min(x0 + k, sw);
      let rb = 0, ga = 0;
      if (k === 2 && y1 - y0 === 2 && x1 - x0 === 2) { // the usual block, unrolled
        const a = y0 * sw + x0, b = a + sw, p = s[a], q = s[a + 1], u = s[b], v = s[b + 1];
        rb = (p & 0xff00ff) + (q & 0xff00ff) + (u & 0xff00ff) + (v & 0xff00ff) + 0x20002;
        ga = ((p >>> 8) & 0xff00ff) + ((q >>> 8) & 0xff00ff) + ((u >>> 8) & 0xff00ff) + ((v >>> 8) & 0xff00ff) + 0x20002;
        o[i] = (((rb >>> 2) & 0xff00ff) | (((ga >>> 2) & 0xff00ff) << 8)) >>> 0;
        continue;
      }
      for (let yy = y0; yy < y1; yy++) for (let xx = x0, j = yy * sw + x0; xx < x1; xx++, j++) {
        const p = s[j];
        rb += p & 0xff00ff;
        ga += (p >>> 8) & 0xff00ff;
      }
      const n = (y1 - y0) * (x1 - x0), half = n >> 1;
      const lo = (v: number) => (((v & 0xffff) + half) / n) | 0, hi = (v: number) => (((v >>> 16) + half) / n) | 0;
      o[i] = (lo(rb) | (hi(rb) << 16) | (lo(ga) << 8) | (hi(ga) << 24)) >>> 0;
    }
  }
  return Buffer.from(o.buffer);
}

/**
 * A cursor (pixels, then a bitmask a row at a time, a bit a pixel, high bit first) shrunk by k: each pixel of the new
 * one the first shown pixel of its block (averaging would blend in the hidden ones' colour), shown if any is.
 */
export function shrinkCursor(data: Buffer, w: number, h: number, bpp: number, k: number): { w: number; h: number; data: Buffer } {
  const nw = Math.ceil(w / k), nh = Math.ceil(h / k), row = Math.ceil(w / 8), nrow = Math.ceil(nw / 8);
  const px = Buffer.alloc(nw * nh * bpp), mask = Buffer.alloc(nrow * nh), m0 = w * h * bpp;
  const shown = (x: number, y: number) => (data[m0 + y * row + (x >> 3)] >> (7 - (x & 7))) & 1;
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
    let fx = x * k, fy = y * k, on = false;
    for (let yy = y * k; yy < Math.min(h, y * k + k) && !on; yy++) for (let xx = x * k; xx < Math.min(w, x * k + k); xx++) {
      if (shown(xx, yy)) { fx = xx; fy = yy; on = true; break; }
    }
    data.copy(px, (y * nw + x) * bpp, (fy * w + fx) * bpp, (fy * w + fx + 1) * bpp);
    if (on) mask[y * nrow + (x >> 3)] |= 0x80 >> (x & 7);
  }
  return { w: nw, h: nh, data: Buffer.concat([px, mask]) };
}

export class Cropper {
  private fb = { w: 0, h: 0 };
  private src: Rect = { x: 0, y: 0, w: 0, h: 0 }; // the display, in the framebuffer
  private out = { w: 0, h: 0 }; // its size to the app (shrunk by k)
  private k = 1;
  private own = false; // the Mac's own screen: shrunk, and not resized by the app
  private shadow: Buffer | null = null; // the Mac's own screen's pixels as last sent, when shrunk
  private zrle = false;
  private deflate = zlib.createDeflate({ level: 3 });
  private bpp = 4;
  private extended = false; // the app takes ExtendedDesktopSize: told it can resize, and of each new size
  private told = false;
  private asked = false; // a resize the app asked for, not yet seen

  private head = Buffer.alloc(24); // the server's ServerInit, without its name; its pixel format as last set
  updates = 0; // FramebufferUpdates read from the server: how a session shows it's still answering
  private gen = 0; // which viewer: an update read while the viewer changed isn't sent (its zlib stream was the old one's)

  constructor(private want: { w: number; h: number }, private up: net.Socket | { write(b: Buffer): unknown },
              private ws: WebSocket | null, private log: (s: string) => void,
              private screens: () => Promise<Screen[] | null> = macScreens) {}

  /** The server's ServerInit (its first 24 bytes): its framebuffer and pixel format. */
  async init(head: Buffer) {
    this.head = Buffer.from(head);
    this.fb = { w: head.readUInt16BE(0), h: head.readUInt16BE(2) };
    this.bpp = head[4] / 8;
    await this.place();
  }

  /** The app's ServerInit: the display's size (shrunk), the server's pixel format and name. */
  serverInit(name: Buffer): Buffer {
    const out = Buffer.from(this.head);
    out.writeUInt16BE(this.out.w, 0);
    out.writeUInt16BE(this.out.h, 2);
    out.writeUInt32BE(name.length, 20);
    return Buffer.concat([out, name]);
  }

  /**
   * The viewer the display goes to from now on (null: none; what the server sends meanwhile is read and dropped).
   * Each viewer says afresh what it takes, and gets its own zlib stream.
   */
  attach(ws: WebSocket | null) {
    this.ws = ws;
    this.gen++;
    this.zrle = false;
    this.extended = false;
    this.told = false;
    this.deflate = zlib.createDeflate({ level: 3 });
  }

  /** The server's framebuffer: every display's pixels. */
  get framebuffer() { return { ...this.fb }; }

  /** What's shown: the display's place in the framebuffer, its size to the app, the factor. */
  get view() { return { src: { ...this.src }, out: { ...this.out }, k: this.k, own: this.own }; }

  /**
   * Which display, and where: macOS asked (a few times, a moment apart: just after the displays change its answer
   * may be from before), else the rightmost want.w columns, from the top.
   */
  private async place() {
    let view: View | null = null;
    for (let i = 0; i < 3 && !view; i++) {
      if (i) await new Promise(r => setTimeout(r, 300));
      const list = await this.screens();
      if (!list) break; // not a Mac: no use asking again
      view = pickView(list, this.fb);
      if (!view && i === 2) this.log(`desktop: macOS's displays don't explain a ${this.fb.w}x${this.fb.h} framebuffer: ${JSON.stringify(list)}`);
    }
    if (!view) {
      const w = Math.min(this.want.w, this.fb.w), h = Math.min(this.want.h, this.fb.h);
      view = { src: { x: this.fb.w - w, y: 0, w, h }, own: false, k: 1 };
    }
    this.src = view.src;
    this.own = view.own;
    this.k = view.k;
    this.out = { w: Math.ceil(this.src.w / this.k), h: Math.ceil(this.src.h / this.k) };
    this.reshadow();
    const what = this.own ? 'its own screen' : 'Otto\'s display';
    const size = this.k > 1 ? `, shrunk to ${this.out.w}x${this.out.h},` : '';
    this.log(`desktop: ${this.fb.w}x${this.fb.h} from the Mac, ${what} ${this.src.w}x${this.src.h} at ${this.src.x},${this.src.y}${size} to the app`);
  }

  /** A shadow of the display's pixels, when it's shrunk (zeros until the Mac sends them: the first request is for all). */
  private reshadow() {
    const n = this.k > 1 ? this.src.w * this.src.h * this.bpp : 0;
    if (!n) { this.shadow = null; return; }
    if (this.shadow?.length !== n) this.shadow = Buffer.from(new ArrayBuffer(n)); // its own memory: 4-byte aligned
  }

  /** The app's messages, moved onto the display, to the server. */
  async fromApp(r: Take) {
    for (;;) {
      const t = (await r.take(1))[0];
      if (t === 0) { // SetPixelFormat
        const m = Buffer.concat([Buffer.from([t]), await r.take(19)]);
        this.bpp = m[4] / 8;
        m.copy(this.head, 4, 4, 20);
        this.reshadow();
        if (this.bpp !== 4) this.log(`desktop: the app asked for ${m[4]}-bit pixels; only 32 are compressed`);
        this.up.write(m);
      } else if (t === 2) { // SetEncodings: the app's choice noted; the server is asked for what can be cut
        const head = await r.take(3), n = head.readUInt16BE(1), list = await r.take(4 * n);
        const encs = Array.from({ length: n }, (_, i) => list.readInt32BE(4 * i));
        this.zrle = encs.includes(ENC.zrle);
        this.extended = encs.includes(ENC.extendedDesktopSize);
        const ask = [ENC.raw, ENC.desktopSize, ...(encs.includes(ENC.cursor) ? [ENC.cursor] : [])];
        const m = Buffer.alloc(4 + 4 * ask.length);
        m[0] = 2;
        m.writeUInt16BE(ask.length, 2);
        ask.forEach((e, i) => m.writeInt32BE(e, 4 + 4 * i));
        this.up.write(m);
      } else if (t === 3) { // FramebufferUpdateRequest
        const m = Buffer.concat([Buffer.from([t]), await r.take(9)]);
        if (DEBUG) this.log(`desktop debug: the app asks ${m[1] ? 'what changed in' : 'all of'} ${m.readUInt16BE(2)},${m.readUInt16BE(4)} ${m.readUInt16BE(6)}x${m.readUInt16BE(8)}`);
        this.up.write(this.request(m[1] === 1, { x: m.readUInt16BE(2), y: m.readUInt16BE(4), w: m.readUInt16BE(6), h: m.readUInt16BE(8) }));
      } else if (t === 4) { // KeyEvent
        this.up.write(Buffer.concat([Buffer.from([t]), await r.take(7)]));
      } else if (t === 5) { // PointerEvent
        const m = Buffer.concat([Buffer.from([t]), await r.take(5)]);
        m.writeUInt16BE(this.pointer(m.readUInt16BE(2), this.out.w, this.src.w) + this.src.x, 2);
        m.writeUInt16BE(this.pointer(m.readUInt16BE(4), this.out.h, this.src.h) + this.src.y, 4);
        if (m[1] & WHEEL) { // macOS scrolls a pixel or so a click: many clicks for each of the app's
          const off = Buffer.from(m);
          off[1] &= ~WHEEL;
          this.up.write(Buffer.concat(Array.from({ length: WHEEL_CLICKS }, () => [m, off]).flat()));
        } else this.up.write(m);
      } else if (t === 6) { // ClientCutText
        const head = await r.take(7);
        this.up.write(Buffer.concat([Buffer.from([t]), head, await r.take(head.readUInt32BE(3))]));
      } else if (t === 150) await r.take(9); // EnableContinuousUpdates: not asked for, dropped
      else if (t === 248) { const head = await r.take(8); await r.take(head[7]); } // Fence
      else if (t === 251) { // SetDesktopSize: the display's resolution
        const head = await r.take(7);
        await r.take(16 * head[5]);
        this.resize(head.readUInt16BE(1), head.readUInt16BE(3));
      }
      else if (t === 255) await r.take(11); // QEMU extended key event
      else throw new Error(`the app sent a message of a kind this doesn't know (${t})`);
    }
  }

  /** A pointer coordinate from the app (0..size-1 of the shrunk display) on the display's own (0..full-1). */
  private pointer(v: number, size: number, full: number): number {
    const e = edge(v, size);
    if (this.k === 1 || e === 0) return e;
    return e === size - 1 ? full - 1 : Math.min(full - 1, e * this.k + (this.k >> 1)); // the block's middle
  }

  /** Otto's display set to w×h: written down, and otto-display told. Turned down while the Mac's own screen shows. */
  private resize(w: number, h: number) {
    if (this.own) { this.sizeRect(1, 1); return; } // 1: "administratively prohibited"; the app keeps its size
    w = Math.min(3840, Math.max(640, w & ~1));
    h = Math.min(3840, Math.max(640, h & ~1));
    if (w === this.src.w && h === this.src.h) { this.sizeRect(1); return; }
    this.log(`desktop: the display to ${w}x${h}`);
    this.want = { w, h };
    this.asked = true;
    try {
      fs.mkdirSync(path.dirname(DISPLAY_SIZE_FILE), { recursive: true });
      fs.writeFileSync(DISPLAY_SIZE_FILE, `${w}x${h}\n`);
    } catch (e: any) { this.log(`desktop: ${DISPLAY_SIZE_FILE}: ${e.message}`); }
    execFile('pkill', ['-USR1', '-x', 'otto-display'], e => { if (e) this.log('desktop: no otto-display running to resize'); });
  }

  /** An ExtendedDesktopSize rect on its own: the display's size, for a reason (0 the Mac, 1 the app asked), a status. */
  private sizeRect(reason: number, status = 0) {
    if (!this.extended) return;
    const head = Buffer.alloc(4);
    head.writeUInt16BE(1, 2);
    this.send(Buffer.concat([head, this.extendedRect(reason, status)]));
  }

  private extendedRect(reason: number, status = 0): Buffer {
    const screen = Buffer.alloc(20);
    screen[0] = 1; // one screen, id 0, at 0,0
    screen.writeUInt16BE(this.out.w, 12);
    screen.writeUInt16BE(this.out.h, 14);
    return Buffer.concat([header(reason, status, this.out.w, this.out.h, ENC.extendedDesktopSize), screen]);
  }

  /** An update request from the app, for its part of the (shrunk) display, in the server's terms. */
  request(incremental: boolean, a: Rect = { x: 0, y: 0, w: this.out.w, h: this.out.h }): Buffer {
    // What changed: asked of the whole framebuffer, whatever the app asked of. macOS Screen Sharing answers an
    // incremental request for part of it (the Mac's own screen, beside Otto's) a few times and then never again
    // (2026-12-11, lid open: 4 updates in 75 s against 173 for the whole); the rest is cut away here anyway.
    if (incremental && this.fb.w && this.fb.h) {
      const m = Buffer.alloc(10);
      m[0] = 3;
      m[1] = 1;
      m.writeUInt16BE(this.fb.w, 6);
      m.writeUInt16BE(this.fb.h, 8);
      return m;
    }
    const k = this.k;
    const x = Math.min(a.x * k, this.src.w), y = Math.min(a.y * k, this.src.h);
    const m = Buffer.alloc(10);
    m[0] = 3;
    m[1] = incremental ? 1 : 0;
    m.writeUInt16BE(x + this.src.x, 2);
    m.writeUInt16BE(y + this.src.y, 4);
    m.writeUInt16BE(Math.max(1, Math.min(a.w * k, this.src.w - x)), 6);
    m.writeUInt16BE(Math.max(1, Math.min(a.h * k, this.src.h - y)), 8);
    return m;
  }

  /** The server's messages, cut to the display, to the app. */
  async fromServer(r: Take) {
    for (;;) {
      const t = (await r.take(1))[0];
      if (t === 0) await this.update(r);
      else if (t === 2) this.send(Buffer.from([2])); // Bell
      else if (t === 3) { // ServerCutText
        const head = await r.take(7);
        this.send(Buffer.concat([Buffer.from([t]), head, await r.take(head.readUInt32BE(3))]));
      } else throw new Error(`the Mac sent a message of a kind this doesn't know (${t})`);
    }
  }

  private async update(r: Take) {
    this.updates++;
    const n = (await r.take(3)).readUInt16BE(1);
    const gen = this.gen, zrle = this.zrle, deflate = this.deflate;
    const out: Buffer[] = [];
    let count = 0;
    // The app learns it can resize from an ExtendedDesktopSize rect, sent once.
    if (this.extended && !this.told) { this.told = true; out.push(this.extendedRect(0)); count++; }
    for (let i = 0; i < n; i++) {
      const h = await r.take(12);
      const rect = { x: h.readUInt16BE(0), y: h.readUInt16BE(2), w: h.readUInt16BE(4), h: h.readUInt16BE(6) }, enc = h.readInt32BE(8);
      if (enc === ENC.lastRect) break;
      if (enc === ENC.desktopSize) { // the displays changed (the lid): the display found again
        this.fb = { w: rect.w, h: rect.h };
        const before = { ...this.out };
        await this.place();
        if (before.w !== this.out.w || before.h !== this.out.h || this.asked) {
          out.push(this.extended ? this.extendedRect(this.asked ? 1 : 0) : header(0, 0, this.out.w, this.out.h, ENC.desktopSize));
          count++;
          this.asked = false;
        }
        this.up.write(this.request(false)); // all of it again, from its new place
        continue;
      }
      if (enc === ENC.cursor) {
        const data = await r.take(rect.w * rect.h * this.bpp + Math.ceil(rect.w / 8) * rect.h);
        if (this.k === 1) out.push(h, data);
        else {
          const c = shrinkCursor(data, rect.w, rect.h, this.bpp, this.k);
          out.push(header(Math.floor(rect.x / this.k), Math.floor(rect.y / this.k), c.w, c.h, ENC.cursor), c.data);
        }
        count++;
        continue;
      }
      if (enc !== ENC.raw) throw new Error(`the Mac sent pixels in an encoding this doesn't cut (${enc})`);
      const data = await r.take(rect.w * rect.h * this.bpp);
      const cut = intersect(rect, this.src);
      if (DEBUG) this.log(`desktop debug: from the Mac ${rect.x},${rect.y} ${rect.w}x${rect.h}${cut ? '' : ' (off the display)'}`);
      if (!cut) continue;
      const on = { x: cut.x - this.src.x, y: cut.y - this.src.y, w: cut.w, h: cut.h }; // on the display
      let at: Rect, pixels: Buffer;
      if (this.shadow) {
        // Kept, then the blocks it touched shrunk from the shadow (with the neighbours they share).
        const row = this.src.w * this.bpp;
        for (let y = 0; y < cut.h; y++) {
          const from = ((cut.y - rect.y + y) * rect.w + (cut.x - rect.x)) * this.bpp;
          data.copy(this.shadow, (on.y + y) * row + on.x * this.bpp, from, from + cut.w * this.bpp);
        }
        at = shrinkRect(on, this.k, this.out);
        if (!at.w || !at.h) continue;
        if (!this.ws || gen !== this.gen) continue; // no one to show it to
        pixels = downscale(this.shadow, this.src.w, this.src.h, this.bpp, this.k, at);
      } else {
        if (!this.ws || gen !== this.gen) continue;
        at = on;
        pixels = slice(data, rect, cut, this.bpp);
      }
      if (DEBUG) this.log(`desktop debug: to the app ${at.x},${at.y} ${at.w}x${at.h}`);
      if (zrle && this.bpp === 4) out.push(header(at.x, at.y, at.w, at.h, ENC.zrle), await this.zrleRect(deflate, pixels, at.w, at.h));
      else out.push(header(at.x, at.y, at.w, at.h, ENC.raw), pixels);
      count++;
    }
    if (gen !== this.gen) return;
    const head = Buffer.alloc(4);
    head.writeUInt16BE(count, 2);
    this.send(Buffer.concat([head, ...out]));
  }

  /**
   * ZRLE: 64x64 tiles, each solid (one CPIXEL) or raw (CPIXELs), CPIXELs being the 3 colour bytes of each 32-bit pixel
   * (little-endian, as the app's pixel format is), all through one zlib stream; the rect's compressed bytes with their
   * length first.
   *
   * Not ZRLE's palette or run-length tiles: tried (2026-12-10), they made full frames 0-35% smaller on the wire (zlib
   * already does most of it; nothing for photos), but noVNC 1.3 decodes them a byte at a time (an inflate call for each)
   * where a raw tile is one: the phone took 1.5-8x longer per frame. Raw tiles it is, unless the app's decoder changes.
   */
  private zrleRect(deflate: zlib.Deflate, px: Buffer, w: number, h: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for (let ty = 0; ty < h; ty += 64) {
      const th = Math.min(64, h - ty);
      for (let tx = 0; tx < w; tx += 64) {
        const tw = Math.min(64, w - tx);
        const first = px.readUIntLE((ty * w + tx) * 4, 3);
        let solid = true;
        for (let y = 0; y < th && solid; y++) for (let x = 0; x < tw; x++) if (px.readUIntLE(((ty + y) * w + tx + x) * 4, 3) !== first) { solid = false; break; }
        if (solid) {
          const b = Buffer.alloc(4);
          b[0] = 1;
          b.writeUIntLE(first, 1, 3);
          parts.push(b);
          continue;
        }
        const b = Buffer.alloc(1 + tw * th * 3);
        let o = 1;
        for (let y = 0; y < th; y++) {
          const row = ((ty + y) * w + tx) * 4;
          for (let x = 0; x < tw; x++, o += 3) px.copy(b, o, row + x * 4, row + x * 4 + 3);
        }
        parts.push(b);
      }
    }
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const onData = (c: Buffer) => chunks.push(c);
      deflate.on('data', onData);
      deflate.write(Buffer.concat(parts));
      deflate.flush(zlib.constants.Z_SYNC_FLUSH, () => {
        deflate.off('data', onData);
        const z = Buffer.concat(chunks), len = Buffer.alloc(4);
        len.writeUInt32BE(z.length);
        resolve(Buffer.concat([len, z]));
      });
      deflate.once('error', reject);
    });
  }

  private send(b: Buffer) { if (this.ws && this.ws.readyState === this.ws.OPEN) this.ws.send(b, { binary: true }); }
}

function header(x: number, y: number, w: number, h: number, enc: number): Buffer {
  const b = Buffer.alloc(12);
  b.writeUInt16BE(x, 0); b.writeUInt16BE(y, 2); b.writeUInt16BE(w, 4); b.writeUInt16BE(h, 6); b.writeInt32BE(enc, 8);
  return b;
}

function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  return x2 > x && y2 > y ? { x, y, w: x2 - x, h: y2 - y } : null;
}

/** The pixels of `cut`, out of a rect's pixels. */
function slice(data: Buffer, rect: Rect, cut: Rect, bpp: number): Buffer {
  if (cut.x === rect.x && cut.w === rect.w && cut.y === rect.y && cut.h === rect.h) return data;
  const out = Buffer.alloc(cut.w * cut.h * bpp);
  for (let y = 0; y < cut.h; y++) {
    const from = ((cut.y - rect.y + y) * rect.w + (cut.x - rect.x)) * bpp;
    data.copy(out, y * cut.w * bpp, from, from + cut.w * bpp);
  }
  return out;
}
