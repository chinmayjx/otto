// One display out of a VNC server's desktop: what the app gets from a Mac with Otto's virtual display
// (install/desktop/macos/otto-display) beside its own screen. macOS Screen Sharing sends every display as one wide
// framebuffer; with [device.desktop] display = "1080x2160", the device passes on only that display: the app is told the
// desktop is that size, its update requests and pointer are moved onto it, and only its pixels come back.
//
// The display is taken to be the rightmost one, at the top (otto-display puts itself right of the Mac's own screen);
// with the lid closed it's the only one, and nothing moves. The Mac is asked for raw pixels (cheap: it's on the same
// machine), which are cut here and sent on compressed as ZRLE (when the app takes it; raw otherwise), with a zlib stream
// of this side's own. Pixels are cut at any depth but compressed only at 32 bits (raw otherwise).
import zlib from 'node:zlib';
import type net from 'node:net';
import type { WebSocket } from 'ws';

interface Rect { x: number; y: number; w: number; h: number }

/** Reads exact amounts from a stream of chunks (see desktop.ts's Reader). */
export interface Take { take(n: number): Promise<Buffer>; rest(): Buffer[] }

const ENC = { raw: 0, copyRect: 1, zrle: 16, cursor: -239, desktopSize: -223, lastRect: -224 };

export class Cropper {
  private fb = { w: 0, h: 0 };
  private crop: Rect = { x: 0, y: 0, w: 0, h: 0 };
  private zrle = false;
  private deflate = zlib.createDeflate({ level: 3 });
  private bpp = 4;

  constructor(private want: { w: number; h: number }, private up: net.Socket, private ws: WebSocket, private log: (s: string) => void) {}

  /** The app's ServerInit: the cut display's size, the server's pixel format and name. */
  serverInit(head: Buffer, name: Buffer): Buffer {
    this.fb = { w: head.readUInt16BE(0), h: head.readUInt16BE(2) };
    this.bpp = head[4] / 8;
    this.place();
    const out = Buffer.from(head);
    out.writeUInt16BE(this.crop.w, 0);
    out.writeUInt16BE(this.crop.h, 2);
    return Buffer.concat([out, name]);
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
        if (this.bpp !== 4) this.log(`desktop: the app asked for ${m[4]}-bit pixels; only 32 are cut`);
        this.up.write(m);
      } else if (t === 2) { // SetEncodings: the app's choice noted; the server is asked for what can be cut
        const head = await r.take(3), n = head.readUInt16BE(1), list = await r.take(4 * n);
        const encs = Array.from({ length: n }, (_, i) => list.readInt32BE(4 * i));
        this.zrle = encs.includes(ENC.zrle);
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
        m.writeUInt16BE(Math.min(m.readUInt16BE(2), this.crop.w - 1) + this.crop.x, 2);
        m.writeUInt16BE(Math.min(m.readUInt16BE(4), this.crop.h - 1) + this.crop.y, 4);
        this.up.write(m);
      } else if (t === 6) { // ClientCutText
        const head = await r.take(7);
        this.up.write(Buffer.concat([Buffer.from([t]), head, await r.take(head.readUInt32BE(3))]));
      } else if (t === 150) await r.take(9); // EnableContinuousUpdates: not asked for, dropped
      else if (t === 248) { const head = await r.take(8); await r.take(head[7]); } // Fence
      else if (t === 251) { const head = await r.take(7); await r.take(16 * head[5]); } // SetDesktopSize
      else if (t === 255) await r.take(11); // QEMU extended key event
      else throw new Error(`the app sent a message of a kind this doesn't know (${t})`);
    }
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
    const n = (await r.take(3)).readUInt16BE(1);
    const out: Buffer[] = [];
    let count = 0;
    for (let i = 0; i < n; i++) {
      const h = await r.take(12);
      const rect = { x: h.readUInt16BE(0), y: h.readUInt16BE(2), w: h.readUInt16BE(4), h: h.readUInt16BE(6) }, enc = h.readInt32BE(8);
      if (enc === ENC.lastRect) break;
      if (enc === ENC.desktopSize) { // the displays changed (the lid): the display found again
        this.fb = { w: rect.w, h: rect.h };
        const before = { ...this.crop };
        this.place();
        if (before.w !== this.crop.w || before.h !== this.crop.h) { out.push(header(0, 0, this.crop.w, this.crop.h, ENC.desktopSize)); count++; }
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
      if (this.zrle && this.bpp === 4) out.push(header(at.x, at.y, at.w, at.h, ENC.zrle), await this.zrleRect(pixels, at.w, at.h));
      else out.push(header(at.x, at.y, at.w, at.h, ENC.raw), pixels);
      count++;
    }
    const head = Buffer.alloc(4);
    head.writeUInt16BE(count, 2);
    this.send(Buffer.concat([head, ...out]));
  }

  /**
   * ZRLE: 64x64 tiles, each solid (one CPIXEL) or raw (CPIXELs), CPIXELs being the 3 colour bytes of each 32-bit pixel
   * (little-endian, as the app's pixel format is), all through one zlib stream; the rect's compressed bytes with their
   * length first.
   */
  private zrleRect(px: Buffer, w: number, h: number): Promise<Buffer> {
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
      this.deflate.on('data', onData);
      this.deflate.write(Buffer.concat(parts));
      this.deflate.flush(zlib.constants.Z_SYNC_FLUSH, () => {
        this.deflate.off('data', onData);
        const z = Buffer.concat(chunks), len = Buffer.alloc(4);
        len.writeUInt32BE(z.length);
        resolve(Buffer.concat([len, z]));
      });
      this.deflate.once('error', reject);
    });
  }

  private send(b: Buffer) { if (this.ws.readyState === this.ws.OPEN) this.ws.send(b, { binary: true }); }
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
