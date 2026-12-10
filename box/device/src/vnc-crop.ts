// One display out of a VNC server's desktop: what the app gets from a Mac with Otto's virtual display
// (install/desktop/macos/otto-display) beside its own screen. macOS Screen Sharing sends every display as one wide
// framebuffer; with [device.desktop] display = "1080x2160", the device passes on only that display: the app is told the
// desktop is that size, its update requests and pointer are moved onto it, and only its pixels come back.
//
// The display is taken to be the rightmost one, at the top (otto-display puts itself right of the Mac's own screen);
// with the lid closed it's the only one, and nothing moves. The Mac is asked for raw pixels (cheap: it's on the same
// machine), which are cut here and sent on compressed as ZRLE (when the app takes it; raw otherwise), with a zlib stream
// of this side's own. Pixels are cut at any depth but compressed only at 32 bits (raw otherwise).
//
// The app's Mobile/Desktop button asks for a size (SetDesktopSize), which Screen Sharing can't do: here it's the
// display's own resolution that changes. The size goes in a file and otto-display is told (SIGUSR1) to take it; the
// Mac then reports its new desktop, and the cut follows. The file also tells a restarted device the display's size.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type net from 'node:net';
import type { WebSocket } from 'ws';

interface Rect { x: number; y: number; w: number; h: number }

/** Reads exact amounts from a stream of chunks (see desktop.ts's Reader). */
export interface Take { take(n: number): Promise<Buffer>; rest(): Buffer[] }

const ENC = { raw: 0, copyRect: 1, zrle: 16, cursor: -239, desktopSize: -223, lastRect: -224, extendedDesktopSize: -308 };

const WHEEL = 8 | 16 | 32 | 64, WHEEL_CLICKS = 40;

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
export function displaySize(): { w: number; h: number } | null {
  try {
    const m = /^(\d+)x(\d+)/.exec(fs.readFileSync(DISPLAY_SIZE_FILE, 'utf8'));
    return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
  } catch { return null; }
}

export class Cropper {
  private fb = { w: 0, h: 0 };
  private crop: Rect = { x: 0, y: 0, w: 0, h: 0 };
  private zrle = false;
  private deflate = zlib.createDeflate({ level: 3 });
  private bpp = 4;
  private extended = false; // the app takes ExtendedDesktopSize: told it can resize, and of each new size
  private told = false;
  private asked = false; // a resize the app asked for, not yet seen

  private head = Buffer.alloc(24); // the server's ServerInit, without its name; its pixel format as last set
  updates = 0; // FramebufferUpdates read from the server: how a session shows it's still answering
  private gen = 0; // which viewer: an update read while the viewer changed isn't sent (its zlib stream was the old one's)

  constructor(private want: { w: number; h: number }, private up: net.Socket, private ws: WebSocket | null, private log: (s: string) => void) {}

  /** The server's ServerInit (its first 24 bytes): its framebuffer and pixel format. */
  init(head: Buffer) {
    this.head = Buffer.from(head);
    this.fb = { w: head.readUInt16BE(0), h: head.readUInt16BE(2) };
    this.bpp = head[4] / 8;
    this.place();
  }

  /** The app's ServerInit: the cut display's size, the server's pixel format and name. */
  serverInit(name: Buffer): Buffer {
    const out = Buffer.from(this.head);
    out.writeUInt16BE(this.crop.w, 0);
    out.writeUInt16BE(this.crop.h, 2);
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

  get region(): Rect { return this.crop; }

  /** Where the display is in the framebuffer: the rightmost want.w columns, from the top. */
  private place() {
    const w = Math.min(this.want.w, this.fb.w), h = Math.min(this.want.h, this.fb.h);
    this.crop = { x: this.fb.w - w, y: 0, w, h };
    this.log(`desktop: ${this.fb.w}x${this.fb.h} from the Mac, ${w}x${h} at ${this.crop.x},0 to the app`);
  }

  /** The app's messages, moved onto the display, to the server. */
  async fromApp(r: Take) {
    for (;;) {
      const t = (await r.take(1))[0];
      if (t === 0) { // SetPixelFormat
        const m = Buffer.concat([Buffer.from([t]), await r.take(19)]);
        this.bpp = m[4] / 8;
        m.copy(this.head, 4, 4, 20);
        if (this.bpp !== 4) this.log(`desktop: the app asked for ${m[4]}-bit pixels; only 32 are cut`);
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
        this.up.write(this.request(m[1] === 1, { x: m.readUInt16BE(2), y: m.readUInt16BE(4), w: m.readUInt16BE(6), h: m.readUInt16BE(8) }));
      } else if (t === 4) { // KeyEvent
        this.up.write(Buffer.concat([Buffer.from([t]), await r.take(7)]));
      } else if (t === 5) { // PointerEvent
        const m = Buffer.concat([Buffer.from([t]), await r.take(5)]);
        m.writeUInt16BE(edge(m.readUInt16BE(2), this.crop.w) + this.crop.x, 2);
        m.writeUInt16BE(edge(m.readUInt16BE(4), this.crop.h) + this.crop.y, 4);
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

  /** The display set to w×h: written down, and otto-display told. */
  private resize(w: number, h: number) {
    w = Math.min(3840, Math.max(640, w & ~1));
    h = Math.min(3840, Math.max(640, h & ~1));
    if (w === this.crop.w && h === this.crop.h) { this.sizeRect(1); return; }
    this.log(`desktop: the display to ${w}x${h}`);
    this.want = { w, h };
    this.asked = true;
    try {
      fs.mkdirSync(path.dirname(DISPLAY_SIZE_FILE), { recursive: true });
      fs.writeFileSync(DISPLAY_SIZE_FILE, `${w}x${h}\n`);
    } catch (e: any) { this.log(`desktop: ${DISPLAY_SIZE_FILE}: ${e.message}`); }
    execFile('pkill', ['-USR1', '-x', 'otto-display'], e => { if (e) this.log('desktop: no otto-display running to resize'); });
  }

  /** An ExtendedDesktopSize rect on its own: the display's size, for a reason (0 the Mac, 1 the app asked). */
  private sizeRect(reason: number) {
    if (!this.extended) return;
    const head = Buffer.alloc(4);
    head.writeUInt16BE(1, 2);
    this.send(Buffer.concat([head, this.extendedRect(reason)]));
  }

  private extendedRect(reason: number): Buffer {
    const screen = Buffer.alloc(20);
    screen[0] = 1; // one screen, id 0, at 0,0
    screen.writeUInt16BE(this.crop.w, 12);
    screen.writeUInt16BE(this.crop.h, 14);
    return Buffer.concat([header(reason, 0, this.crop.w, this.crop.h, ENC.extendedDesktopSize), screen]);
  }

  /** An update request from the app, for its part of the display, in the server's terms. */
  request(incremental: boolean, a: Rect = { x: 0, y: 0, w: this.crop.w, h: this.crop.h }): Buffer {
    const x = Math.min(a.x, this.crop.w), y = Math.min(a.y, this.crop.h);
    const m = Buffer.alloc(10);
    m[0] = 3;
    m[1] = incremental ? 1 : 0;
    m.writeUInt16BE(x + this.crop.x, 2);
    m.writeUInt16BE(y + this.crop.y, 4);
    m.writeUInt16BE(Math.max(1, Math.min(a.w, this.crop.w - x)), 6);
    m.writeUInt16BE(Math.max(1, Math.min(a.h, this.crop.h - y)), 8);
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
        const before = { ...this.crop };
        this.place();
        if (before.w !== this.crop.w || before.h !== this.crop.h || this.asked) {
          out.push(this.extended ? this.extendedRect(this.asked ? 1 : 0) : header(0, 0, this.crop.w, this.crop.h, ENC.desktopSize));
          count++;
          this.asked = false;
        }
        this.up.write(this.request(false)); // all of it again, from its new place
        continue;
      }
      if (enc === ENC.cursor) {
        const data = await r.take(rect.w * rect.h * this.bpp + Math.ceil(rect.w / 8) * rect.h);
        out.push(h, data);
        count++;
        continue;
      }
      if (enc !== ENC.raw) throw new Error(`the Mac sent pixels in an encoding this doesn't cut (${enc})`);
      const data = await r.take(rect.w * rect.h * this.bpp);
      const cut = intersect(rect, this.crop);
      if (!cut) continue;
      const pixels = slice(data, rect, cut, this.bpp);
      const at = { x: cut.x - this.crop.x, y: cut.y - this.crop.y, w: cut.w, h: cut.h };
      if (!this.ws || gen !== this.gen) continue; // no one to show it to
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
