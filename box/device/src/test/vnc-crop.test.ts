// The Mac's display as the app gets it (vnc-crop.ts): which display, where, and the Mac's own screen shrunk, with a
// made-up framebuffer and macOS's display list as the 14" MacBook Pro gives it, lid open and shut.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Cropper, downscale, pickView, placeScreens, shrinkRect, type Screen, type Take } from '../vnc-crop.js';

const BUILTIN: Screen = { name: 'Built-in Retina Display', x: 0, y: 0, w: 1512, h: 982, pw: 3024, ph: 1964, builtin: true, otto: false };
const OTTO: Screen = { name: 'Otto', x: 1512, y: 0, w: 1600, h: 900, pw: 1600, ph: 900, builtin: false, otto: true };

test('lid open: the Mac\'s own screen, halved; lid shut: Otto\'s display as it is', () => {
  assert.deepEqual(pickView([BUILTIN, OTTO], { w: 4624, h: 1964 }), { src: { x: 0, y: 0, w: 3024, h: 1964 }, own: true, k: 2 });
  assert.deepEqual(pickView([OTTO], { w: 1600, h: 900 }), { src: { x: 0, y: 0, w: 1600, h: 900 }, own: false, k: 1 });
  // macOS's answer from before the change: it doesn't fit, so it isn't believed.
  assert.equal(pickView([BUILTIN, OTTO], { w: 1600, h: 900 }), null);
});

test('displays placed by points times the densest scale, or in a row, whichever fills the framebuffer', () => {
  assert.deepEqual(placeScreens([BUILTIN, OTTO], { w: 4624, h: 1964 }), [{ x: 0, y: 0, w: 3024, h: 1964 }, { x: 3024, y: 0, w: 1600, h: 900 }]);
  // Otto's left of the Mac's: scaled, it'd be 6224 wide; in a row it's 4624.
  const left = { ...OTTO, x: -1600 };
  assert.deepEqual(placeScreens([BUILTIN, left], { w: 4624, h: 1964 }), [{ x: 1600, y: 0, w: 3024, h: 1964 }, { x: 0, y: 0, w: 1600, h: 900 }]);
  assert.deepEqual(pickView([BUILTIN, left], { w: 4624, h: 1964 })?.src, { x: 1600, y: 0, w: 3024, h: 1964 });
});

/** w×h pixels, 32 bits, each from f(x, y) as [b, g, r, a]. */
function image(w: number, h: number, f: (x: number, y: number) => number[]): Buffer {
  const b = Buffer.from(new ArrayBuffer(w * h * 4));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b.set(f(x, y), (y * w + x) * 4);
  return b;
}

/** The average of each block, the slow way. */
function reference(src: Buffer, sw: number, sh: number, k: number, ow: number, oh: number): Buffer {
  const out = Buffer.alloc(ow * oh * 4);
  for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) for (let c = 0; c < 4; c++) {
    let sum = 0, n = 0;
    for (let yy = y * k; yy < Math.min(sh, y * k + k); yy++) for (let xx = x * k; xx < Math.min(sw, x * k + k); xx++) { sum += src[(yy * sw + xx) * 4 + c]; n++; }
    out[(y * ow + x) * 4 + c] = Math.floor((sum + (n >> 1)) / n);
  }
  return out;
}

test('shrinking averages each block, partial ones at the edges too', () => {
  // A 2x2 checker of black and white: every 2x2 block is mid-grey.
  const checker = image(4, 4, (x, y) => (x + y) % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]);
  assert.deepEqual([...downscale(checker, 4, 4, 4, 2, { x: 0, y: 0, w: 2, h: 2 })], Array(4).fill([128, 128, 128, 255]).flat());
  // Channels kept apart: one block of red, green, blue, white.
  const four = image(2, 2, (x, y) => [[0, 0, 255, 0], [0, 255, 0, 0], [255, 0, 0, 0], [255, 255, 255, 0]][y * 2 + x]);
  assert.deepEqual([...downscale(four, 2, 2, 4, 2, { x: 0, y: 0, w: 1, h: 1 })], [128, 128, 128, 0]);
  // Random pixels, sizes that don't divide, k 2 and 3, the whole and a part.
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24;
  const noise = image(37, 23, () => [rand(), rand(), rand(), rand()]);
  for (const k of [2, 3]) {
    const ow = Math.ceil(37 / k), oh = Math.ceil(23 / k), all = reference(noise, 37, 23, k, ow, oh);
    assert.deepEqual(downscale(noise, 37, 23, 4, k, { x: 0, y: 0, w: ow, h: oh }), all);
    const part = downscale(noise, 37, 23, 4, k, { x: 2, y: 3, w: ow - 2, h: oh - 3 });
    for (let y = 0; y < oh - 3; y++) assert.deepEqual(part.subarray(y * (ow - 2) * 4, (y + 1) * (ow - 2) * 4), all.subarray(((y + 3) * ow + 2) * 4, ((y + 3) * ow + ow) * 4));
  }
});

test('a changed rect covers every shrunk pixel it touched', () => {
  assert.deepEqual(shrinkRect({ x: 3, y: 1, w: 2, h: 2 }, 2, { w: 10, h: 10 }), { x: 1, y: 0, w: 2, h: 2 });
  assert.deepEqual(shrinkRect({ x: 4, y: 4, w: 2, h: 2 }, 2, { w: 10, h: 10 }), { x: 2, y: 2, w: 1, h: 1 });
  assert.deepEqual(shrinkRect({ x: 3022, y: 1962, w: 2, h: 2 }, 2, { w: 1512, h: 982 }), { x: 1511, y: 981, w: 1, h: 1 });
});

/** Takes from what's given, then fails (the stream ended). */
function feed(...parts: Buffer[]): Take {
  let b = Buffer.concat(parts);
  return {
    async take(n) { if (b.length < n) throw new Error('end'); const r = b.subarray(0, n); b = b.subarray(n); return r; },
    rest: () => [b],
  };
}

function serverHead(w: number, h: number): Buffer {
  const head = Buffer.alloc(24);
  head.writeUInt16BE(w, 0); head.writeUInt16BE(h, 2);
  head[4] = 32; head[5] = 24; head[7] = 1; head.writeUInt16BE(255, 8); head.writeUInt16BE(255, 10); head.writeUInt16BE(255, 12);
  head[14] = 16; head[15] = 8;
  return head;
}

function rectHead(x: number, y: number, w: number, h: number, enc: number): Buffer {
  const b = Buffer.alloc(12);
  b.writeUInt16BE(x, 0); b.writeUInt16BE(y, 2); b.writeUInt16BE(w, 4); b.writeUInt16BE(h, 6); b.writeInt32BE(enc, 8);
  return b;
}

function update(...rects: Buffer[][]): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(rects.length, 2);
  return Buffer.concat([head, ...rects.flat()]);
}

async function mac(screens: () => Screen[]) {
  const up: Buffer[] = [], sent: Buffer[] = [];
  const crop = new Cropper({ w: 1600, h: 900 }, { write: (b: Buffer) => up.push(Buffer.from(b)) }, null, () => {}, async () => screens());
  await crop.init(serverHead(4624, 1964));
  crop.attach({ readyState: 1, OPEN: 1, send: (b: Buffer) => sent.push(b) } as any);
  return { crop, up, sent };
}

test('lid open: the app is told the halved size, and its pointer and requests are scaled back onto the screen', async () => {
  const { crop, up, sent } = await mac(() => [BUILTIN, OTTO]);
  assert.deepEqual([...crop.serverInit(Buffer.from('mac')).subarray(0, 4)], [1512 >> 8, 1512 & 255, 982 >> 8, 982 & 255]);

  const pointer = (x: number, y: number) => { const m = Buffer.alloc(6); m[0] = 5; m.writeUInt16BE(x, 2); m.writeUInt16BE(y, 4); return m; };
  const request = Buffer.from([3, 1, 0, 0, 0, 0, 1512 >> 8, 1512 & 255, 982 >> 8, 982 & 255]);
  const encodings = Buffer.alloc(8); encodings[0] = 2; encodings.writeUInt16BE(1, 2); encodings.writeInt32BE(-308, 4);
  const resize = Buffer.alloc(24); resize[0] = 251; resize.writeUInt16BE(1080, 2); resize.writeUInt16BE(2160, 4); resize[6] = 1;
  await crop.fromApp(feed(pointer(0, 0), pointer(100, 50), pointer(1511, 981), request, encodings, resize)).catch(() => {});
  const at = (m: Buffer) => [m.readUInt16BE(2), m.readUInt16BE(4)];
  assert.deepEqual(at(up[0]), [0, 0]);
  assert.deepEqual(at(up[1]), [201, 101]); // the middle of its 2x2 block
  assert.deepEqual(at(up[2]), [3023, 1963]); // the last pixel: macOS's edges
  // What changed is asked of the whole framebuffer (Screen Sharing stops answering for a part of it)
  assert.deepEqual([...up[3]], [3, 1, 0, 0, 0, 0, 4624 >> 8, 4624 & 255, 1964 >> 8, 1964 & 255]);
  // The Mobile/Desktop button: turned down (status 1), at the size it is, and Otto's display left alone.
  assert.equal(sent.length, 1);
  const r = sent[0].subarray(4);
  assert.deepEqual([r.readUInt16BE(0), r.readUInt16BE(2), r.readUInt16BE(4), r.readUInt16BE(6), r.readInt32BE(8)], [1, 1, 1512, 982, -308]);
});

test('lid open: changed pixels arrive shrunk, unaligned ones with their neighbours; Otto\'s display\'s are dropped', async () => {
  const { crop, sent } = await mac(() => [BUILTIN, OTTO]);
  const red = (n: number) => Buffer.from(Array(n).fill([0, 0, 255, 0]).flat());
  await crop.fromServer(feed(
    update([rectHead(2, 2, 2, 2, 0), red(4)]),
    update([rectHead(5, 5, 2, 2, 0), red(4)]),
    update([rectHead(3100, 10, 2, 2, 0), red(4)]),
  )).catch(() => {});
  assert.equal(sent.length, 3);
  const rect = (b: Buffer) => [b.readUInt16BE(4), b.readUInt16BE(6), b.readUInt16BE(8), b.readUInt16BE(10), b.readInt32BE(12)];
  // Aligned: one pixel, all red.
  assert.deepEqual(rect(sent[0]), [1, 1, 1, 1, 0]);
  assert.deepEqual([...sent[0].subarray(16)], [0, 0, 255, 0]);
  // 5,5 to 6,6 touches four blocks, a quarter red each (the rest still black).
  assert.deepEqual(rect(sent[1]), [2, 2, 2, 2, 0]);
  assert.deepEqual([...sent[1].subarray(16)], Array(4).fill([0, 0, 64, 0]).flat());
  // On Otto's display: nothing to show.
  assert.equal(sent[2].readUInt16BE(2), 0);
});

test('the lid shut: Otto\'s display, unshrunk, and the app told its size', async () => {
  let list = [BUILTIN, OTTO];
  const { crop, up, sent } = await mac(() => list);
  list = [OTTO];
  await crop.fromServer(feed(update([rectHead(0, 0, 1600, 900, -223)]))).catch(() => {});
  assert.deepEqual(crop.view, { src: { x: 0, y: 0, w: 1600, h: 900 }, out: { w: 1600, h: 900 }, k: 1, own: false });
  const r = sent[0].subarray(4);
  assert.deepEqual([r.readUInt16BE(4), r.readUInt16BE(6), r.readInt32BE(8)], [1600, 900, -223]);
  assert.deepEqual([...up.at(-1)!], [3, 0, 0, 0, 0, 0, 1600 >> 8, 1600 & 255, 900 >> 8, 900 & 255]);
});
