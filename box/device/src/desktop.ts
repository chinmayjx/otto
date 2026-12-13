// The desktop component: this machine's VNC server, over a WebSocket (what noVNC speaks, web/desktop.js). The device
// bridges: each binary frame is VNC bytes, both ways. Where the VNC server is comes from the desktop provider that set
// it up (docs/device-components.md):
//
//   [device.desktop]
//   vnc = "127.0.0.1:5901"
//   user = "<login>"                                  (macOS: log in as this user, Apple's way)
//   password_file = "~/.config/otto/desktop-password" (only for a server that asks for one)
//   display = "1080x2160"                            (macOS: one display, the lid decides which; vnc-crop.ts)
//
// linux-virtual (install/desktop/linux-virtual.sh): TigerVNC's own display with an XFCE session, no password (it
// listens on loopback only). macOS: Screen Sharing's server, 127.0.0.1:5900. With a user, the device logs in as that
// Mac user (Apple's own authentication, as the Screen Sharing app does), straight into that user's session; with only
// a password, VNC authentication ("VNC viewers may control screen with password"), which macOS answers with a login
// screen of its own for every viewer. Either way the device logs in itself and offers the app no security at all: the
// password never leaves this machine.
//
// With a display (a Mac), the session with the server outlives the app's connection: kept warm for WARM_MS after the
// app leaves, so coming back to the desktop skips the login and Screen Sharing's slow start (its first frames are black
// for a few seconds). While no one watches, nothing is asked of the server, so it sends nothing. One viewer per
// session: one that comes while the warm session has a viewer gets a session of its own, ended when it leaves (as
// every viewer had before warm sessions). The warm session is also what unlock.ts types the password into.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebSocket } from 'ws';
import { expand } from './config.js';
import { Cropper, displaySize } from './vnc-crop.js';

/** How long the Mac's session is kept after the app leaves the desktop. */
const WARM_MS = Number(process.env.OTTO_DESKTOP_WARM_MS) || 10 * 60_000;
/**
 * How long a viewer waits for the session's first update before the session is taken for stale and ended (the viewer
 * with it; the app reconnects, to a new one). The app's first request is for the whole display, which a live server
 * always answers; one that doesn't (the Mac's displays changed under it, the lid) would otherwise freeze every
 * reconnect.
 */
const staleMs = () => Number(process.env.OTTO_DESKTOP_STALE_MS) || 5000;

export interface DesktopConfig {
  vnc: string;
  passwordFile: string | null;
  user: string | null;
  display: { w: number; h: number } | null;
}

export function attachDesktop(ws: WebSocket, vnc: string, passwordFile: string | null, user: string | null,
                              display: { w: number; h: number } | null, log = console.log) {
  const ping = setInterval(() => { if (ws.readyState === ws.OPEN) ws.ping(); }, 30_000);
  ws.on('close', () => clearInterval(ping));
  if (display) return void attachWarm(ws, { vnc, passwordFile, user, display }, log);

  const up = connect(vnc);
  const fail = (why: string) => { log(`desktop: ${vnc}: ${why}`); ws.close(1011, why.slice(0, 120)); up.destroy(); };
  up.on('error', e => fail(e.message));
  up.on('close', () => ws.close());
  ws.on('close', () => up.destroy());

  const bridge = (fromUp: Buffer[] = [], fromWs: Buffer[] = []) => {
    for (const b of fromUp) send(ws, up, b);
    for (const b of fromWs) up.write(b);
    up.on('data', d => send(ws, up, d));
    ws.on('message', (d: Buffer) => up.write(d));
  };

  if (!passwordFile) return bridge();
  let password: string;
  try { password = readPassword(passwordFile); } catch (e: any) { return fail(`no VNC password: ${e.message}`); }
  let closed = false;
  ws.on('close', () => { closed = true; });
  up.on('close', () => { closed = true; });
  // Both handshakes, then the bytes as they come.
  const fromUp = new Reader(), fromWs = new Reader();
  const onUp = (d: Buffer) => fromUp.push(d), onWs = (d: Buffer) => fromWs.push(d);
  up.on('data', onUp);
  ws.on('message', onWs);
  ws.on('close', () => { fromUp.end(); fromWs.end(); });
  up.on('close', () => { fromUp.end(); fromWs.end(); });
  (async () => {
    await loginUpstream(up, fromUp, password, user);
    await greetApp(ws, fromWs);
    // ClientInit and ServerInit pass through here.
    up.write(await fromWs.take(1));
    const head = await fromUp.take(24);
    const name = await fromUp.take(head.readUInt32BE(20));
    ws.send(Buffer.concat([head, name]), { binary: true });
    up.off('data', onUp);
    ws.off('message', onWs);
    bridge(fromUp.rest(), fromWs.rest());
    // macOS Screen Sharing's first full frame is black (its capture is still starting), and after it only what changes
    // is sent: on a still screen the viewer stays black. Whole frames asked for again, a moment later, fix that.
    const w = head.readUInt16BE(0), h = head.readUInt16BE(2);
    const full = Buffer.alloc(10);
    full[0] = 3; // FramebufferUpdateRequest, not incremental
    full.writeUInt16BE(w, 6);
    full.writeUInt16BE(h, 8);
    for (const ms of [1200, 3500]) setTimeout(() => { if (!up.destroyed) up.write(full); }, ms).unref();
  })().catch((e: Error) => { if (!closed) fail(e.message); });
}

function connect(vnc: string): net.Socket {
  const at = vnc.lastIndexOf(':');
  const [host, port] = at >= 0 ? [vnc.slice(0, at) || '127.0.0.1', Number(vnc.slice(at + 1))] : ['127.0.0.1', Number(vnc)];
  const up = net.connect(port, host);
  up.setNoDelay(true);
  up.setKeepAlive(true, 30_000);
  return up;
}

function readPassword(file: string): string {
  return fs.readFileSync(expand(file), 'utf8').replace(/\r?\n$/, '');
}

/** The Mac's session: logged in, its display cut out (Cropper), and the viewer it's showing, if any. */
export class Session {
  viewer: WebSocket | null = null;
  private idle: NodeJS.Timeout | null = null;
  private fresh = true; // no one has watched yet: Screen Sharing's first frames are black
  dead = false;

  private constructor(readonly key: string, readonly up: net.Socket, readonly crop: Cropper, private name: Buffer,
                      private log: (s: string) => void) {}

  /** Logs in to the server and starts reading it. Throws when it can't. */
  static async open(c: DesktopConfig, key: string, log: (s: string) => void): Promise<Session> {
    const password = c.passwordFile ? readPassword(c.passwordFile) : null;
    const up = connect(c.vnc);
    const fromUp = new Reader();
    up.on('data', d => fromUp.push(d));
    up.on('close', () => fromUp.end());
    up.on('error', () => {});
    try {
      await loginUpstream(up, fromUp, password, c.user);
      up.write(Buffer.from([1])); // ClientInit: shared, so the Mac's own Screen Sharing viewers stay on
      const head = await fromUp.take(24);
      const name = await fromUp.take(head.readUInt32BE(20));
      const crop = new Cropper(displaySize() ?? c.display!, up, null, log);
      await crop.init(head);
      const s = new Session(key, up, crop, name, log);
      up.on('close', () => s.end('the VNC server closed the session'));
      crop.fromServer(fromUp).catch((e: Error) => s.end(e.message));
      return s;
    } catch (e) {
      up.destroy();
      throw e;
    }
  }

  /** A viewer from the app: its handshake, then its messages, until it goes. */
  async attach(ws: WebSocket) {
    const fromWs = new Reader();
    ws.on('message', (d: Buffer) => fromWs.push(d));
    ws.on('close', () => fromWs.end());
    await greetApp(ws, fromWs);
    await fromWs.take(1); // the app's ClientInit: the session is shared already
    if (this.dead || ws.readyState !== ws.OPEN) return;
    if (this.viewer && this.viewer !== ws) this.viewer.close(1000, 'the desktop was opened somewhere else');
    if (this.idle) { clearTimeout(this.idle); this.idle = null; }
    this.viewer = ws;
    ws.send(this.crop.serverInit(this.name), { binary: true });
    this.crop.attach(ws);
    const seen = this.crop.updates;
    setTimeout(() => {
      if (!this.dead && this.viewer === ws && this.crop.updates === seen) this.end('the Mac stopped answering');
    }, staleMs()).unref();
    if (this.fresh) {
      this.fresh = false;
      // Screen Sharing's first full frame is black (its capture is still starting), and after it only what changes is
      // sent: on a still screen the viewer stays black. Whole frames asked for again, a moment later, fix that.
      for (const ms of [1200, 3500]) setTimeout(() => { if (!this.dead && this.viewer === ws) this.up.write(this.crop.request(false)); }, ms).unref();
    }
    ws.on('close', () => this.leave(ws));
    await this.crop.fromApp(fromWs).catch(() => {});
  }

  /**
   * Whole frames asked for again, now and a moment later. After the Mac is unlocked, Screen Sharing goes on to the
   * user's desktop without sending it: it answers requests for what changed with nothing, and the viewer keeps
   * showing the lock screen.
   */
  refresh() {
    for (const ms of [0, 1200, 3500]) setTimeout(() => { if (!this.dead && this.viewer) this.up.write(this.crop.request(false)); }, ms).unref();
  }

  private leave(ws: WebSocket) {
    if (this.viewer !== ws) return;
    this.viewer = null;
    this.crop.attach(null);
    this.keepWarm();
  }

  /** Kept for WARM_MS from now unless someone watches meanwhile (also after the unlock typed into it). */
  keepWarm() {
    if (this.viewer || this.dead) return;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.end('nobody watched for a while'), WARM_MS);
    this.idle.unref();
  }

  end(why: string) {
    if (this.dead) return;
    this.dead = true;
    if (this.idle) clearTimeout(this.idle);
    if (current === this) current = null;
    this.log(`desktop: session ended: ${why}`);
    this.viewer?.close(1011, why.slice(0, 120));
    this.up.destroy();
  }
}

let current: Session | null = null;
let opening: Promise<Session> | null = null;

/** The Mac's session, the warm one if there is one, otherwise a new one. */
export async function session(c: DesktopConfig, log: (s: string) => void): Promise<Session> {
  const key = JSON.stringify([c.vnc, c.user, c.passwordFile]);
  if (current && !current.dead && current.key === key) return current;
  if (!opening) {
    opening = Session.open(c, key, log).then(s => {
      current?.end('replaced');
      log('desktop: logged in to the Mac');
      return (current = s);
    }).finally(() => { opening = null; });
  }
  return opening;
}

/** The warm session's viewer is sent the whole screen again (the Mac was just unlocked). */
export function refreshSession() {
  if (current && !current.dead) current.refresh();
}

/** Ends the warm session, if any (the device stopping; tests). */
export function endSession(why = 'closed') {
  current?.end(why);
}

function attachWarm(ws: WebSocket, c: DesktopConfig, log: (s: string) => void) {
  if (current && !current.dead && current.viewer) {
    // Someone watches already (another page, another phone): a session of this viewer's own.
    Session.open(c, 'own', log).then(s => {
      ws.on('close', () => s.end('its viewer left'));
      if (ws.readyState !== ws.OPEN) return s.end('its viewer left');
      return s.attach(ws);
    }).catch((e: Error) => {
      log(`desktop: ${c.vnc}: ${e.message}`);
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1011, e.message.slice(0, 120));
    });
    return;
  }
  const warm = !!current && !current.dead;
  session(c, log).then(s => {
    if (warm) log('desktop: the warm session');
    return s.attach(ws);
  }).catch((e: Error) => {
    log(`desktop: ${c.vnc}: ${e.message}`);
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1011, e.message.slice(0, 120));
  });
}

/** RFB 3.8 with the server, as a client: Apple's authentication as a user, VNC authentication, or none. */
async function loginUpstream(up: net.Socket, r: Reader, password: string | null, user: string | null) {
  const version = (await r.take(12)).toString('latin1');
  if (!version.startsWith('RFB ')) throw new Error(`not a VNC server (${JSON.stringify(version)})`);
  up.write('RFB 003.008\n');
  const n = (await r.take(1))[0];
  if (n === 0) throw new Error(`the VNC server refused: ${await reason(r)}`);
  const types = [...await r.take(n)];
  if (password === null) {
    if (!types.includes(1)) throw new Error(`the VNC server wants a login (its types: ${types.join(', ')}); set [device.desktop] password_file`);
    up.write(Buffer.from([1]));
    if ((await r.take(4)).readUInt32BE(0) !== 0) throw new Error(`the VNC server refused: ${await reason(r)}`);
    return;
  }
  if (user) {
    if (!types.includes(30)) throw new Error(`the VNC server offers no Mac user login (its types: ${types.join(', ')})`);
    up.write(Buffer.from([30]));
    await appleLogin(up, r, user, password);
    if ((await r.take(4)).readUInt32BE(0) !== 0) throw new Error(`the Mac didn't take ${user}'s password: ${await reason(r)}`);
    return;
  }
  if (!types.includes(2)) throw new Error(`the VNC server offers no password login (its types: ${types.join(', ')}); on a Mac, turn on "VNC viewers may control screen with password" in Screen Sharing`);
  up.write(Buffer.from([2]));
  const challenge = [...await r.take(16)];
  const key = [...Buffer.from(password, 'latin1').subarray(0, 8)];
  while (key.length < 8) key.push(0);
  const Des = await des();
  up.write(Buffer.from(new Des(key).encrypt(challenge)));
  if ((await r.take(4)).readUInt32BE(0) !== 0) throw new Error(`the VNC server didn't take the password: ${await reason(r)}`);
}

/**
 * Apple's authentication (security type 30, as Screen Sharing.app logs in): Diffie-Hellman with the server's group,
 * the shared secret's MD5 as an AES-128 key, and the user name and password (64 bytes each, NUL-ended, the rest random)
 * sent encrypted, then this side's public key.
 */
async function appleLogin(up: net.Socket, r: Reader, user: string, password: string) {
  const head = await r.take(4);
  const generator = head.subarray(0, 2), len = head.readUInt16BE(2);
  const prime = await r.take(len), theirs = await r.take(len);
  const dh = crypto.createDiffieHellman(prime, generator);
  const ours = pad(dh.generateKeys(), len), secret = pad(dh.computeSecret(theirs), len);
  const key = crypto.createHash('md5').update(secret).digest();
  const creds = crypto.randomBytes(128);
  const field = (s: string, at: number) => {
    const b = Buffer.from(s, 'utf8');
    if (b.length > 63) throw new Error('a user name or password over 63 bytes');
    b.copy(creds, at);
    creds[at + b.length] = 0;
  };
  field(user, 0);
  field(password, 64);
  const aes = crypto.createCipheriv('aes-128-ecb', key, null).setAutoPadding(false);
  up.write(Buffer.concat([aes.update(creds), aes.final(), ours]));
}

/** A big-endian number as exactly len bytes. */
function pad(b: Buffer, len: number): Buffer {
  return b.length >= len ? b.subarray(b.length - len) : Buffer.concat([Buffer.alloc(len - b.length), b]);
}

/** RFB 3.8 with the app, as a server with no security: the login is done already. */
async function greetApp(ws: WebSocket, r: Reader) {
  ws.send(Buffer.from('RFB 003.008\n', 'latin1'), { binary: true });
  await r.take(12); // the app's version
  ws.send(Buffer.from([1, 1]), { binary: true }); // one security type: None
  await r.take(1);
  ws.send(Buffer.from([0, 0, 0, 0]), { binary: true }); // SecurityResult: OK
}

async function reason(r: Reader) {
  try { const len = (await r.take(4)).readUInt32BE(0); return (await r.take(Math.min(len, 1024))).toString('utf8'); } catch { return 'no reason given'; }
}

// noVNC's DES (web/vendor/novnc/core/des.js), as VNC authentication uses it: Node's OpenSSL has no DES any more.
let DES: any = null;
async function des() {
  if (!DES) {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../web/vendor/novnc/core/des.js');
    DES = (await import(file)).default;
  }
  return DES;
}

/** Bytes from one side, read in exact amounts. */
class Reader {
  private bufs: Buffer[] = [];
  private len = 0;
  private wait: { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void } | null = null;
  private ended = false;

  push(b: Buffer) { this.bufs.push(Buffer.from(b)); this.len += b.length; this.check(); }
  end() { this.ended = true; this.check(); }

  take(n: number): Promise<Buffer> {
    if (n === 0) return Promise.resolve(Buffer.alloc(0));
    return new Promise((resolve, reject) => { this.wait = { n, resolve, reject }; this.check(); });
  }

  /** What came beyond what was read, to pass on. */
  rest(): Buffer[] { const b = this.bufs; this.bufs = []; this.len = 0; return b; }

  private check() {
    const w = this.wait;
    if (!w) return;
    if (this.len >= w.n) {
      // Only what's asked for is joined: the rest may be megabytes of pixels still to read.
      const parts: Buffer[] = [];
      for (let need = w.n; need > 0;) {
        const b = this.bufs[0];
        if (b.length <= need) { parts.push(b); this.bufs.shift(); need -= b.length; }
        else { parts.push(b.subarray(0, need)); this.bufs[0] = b.subarray(need); need = 0; }
      }
      this.len -= w.n;
      this.wait = null;
      w.resolve(parts.length === 1 ? parts[0] : Buffer.concat(parts));
    } else if (this.ended) {
      this.wait = null;
      w.reject(new Error('the connection closed'));
    }
  }
}

function send(ws: WebSocket, up: net.Socket, d: Buffer) {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(d, { binary: true });
  // Back-pressure: a slow phone pauses the VNC server rather than filling memory.
  if (ws.bufferedAmount > 4 << 20) {
    up.pause();
    const t = setInterval(() => {
      if (ws.readyState !== ws.OPEN || ws.bufferedAmount < 1 << 20) { clearInterval(t); up.resume(); }
    }, 20);
  }
}
