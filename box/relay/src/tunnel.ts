// The phone's reverse tunnel. The Otto app dials the box (devices dial out: nothing listens on the phone) and
// keeps one control connection open; whenever the relay wants to reach one of the phone's services, it asks for
// a pipe on the control connection, and the app opens a fresh TCP connection to the pipe port for it. Inside a
// pipe travels the service's own protocol: CDP for the browser's DevTools socket, HTTP/1.1 for the device API.
//
// Control connection (TCP, the control port), lines of UTF-8 text ending in \n:
//   app to relay:  hello <package> <token> [<version>]   first line; version 2 speaks this tunnel (no version:
//                                                        an older app: a browser link only, no device API)
//                  hello <package> <token|-> 3 <key>     an app with a key (phone-keys.ts: SPKI DER, base64, P-256
//                                                        from the Keystore): answered "challenge <nonce>"; it signs
//                                                        "otto-phone <package> <nonce>" and sends "sig <base64>";
//                                                        then "ok", or "no <reason>" and closed. A key the hub doesn't
//                                                        know is kept first, if the token is right ([phone] keys_file)
//                  info <json>                           the phone: {"device", "android", "app", "versionCode"}
//                  browser up | browser down             the browser (its own process) came up or went away;
//                                                        "up" is followed by a "tab" line for each live tab
//                  ping                                  now and then; ignored
//                  chats watch <limit> [<known>] | chats unwatch   Chats open or closed: its chats, live (live.ts)
//                  dial <req> <service>                  the app wants a pipe of its own, to the relay's <service>:
//                                                        box (the box API, served by the relay: clips)
//                  ... and the browser's lines (browser.ts)
//   relay to app:  open <pipe> <service>                 open a pipe for <service>: devtools | device
//                  dialed <req> <pipe> | dialed <req> -  the pipe the app asked for (or none: an unknown service)
//                  ping                                  every 30 s, so the app notices a dead path
//                  chats-on, chats <machine> <json>      the chats while watched (live.ts)
//                  ... and the browser's lines (browser.ts)
//
// Devices (the user's other machines, box/device) dial the same ports, with their own first line and lines:
//   device to relay: device <name> - 2 <key>            first line: a device that joined, and its public key (SPKI
//                                                        DER, base64; Ed25519, or a P-256 key). Answered "challenge
//                                                        <nonce>": the device signs "otto-link <name> <nonce>" with
//                                                        its private key and sends "sig <base64>"; then ok | no.
//                    device <name> <token> 2 <key>       a device from before keys (a token, no key kept yet): the
//                                                        token is checked, and the key kept in its place, once.
//                                                        After "ok", "keyed" says the hub keeps its key (either way
//                                                        in): only then does the device delete its token.
//                    device <name> <token> 1             an older device: its token, until its key is kept
//                    join <name> <key> <code|-> 2        first line instead: this machine joins the hub (devices.ts).
//                                                        With an invite code (otto devices invite): at once. Without:
//                                                        the owner approves it (on the phone, or otto devices approve
//                                                        on the hub); answered "wait <check>" (the six digits both
//                                                        show) and then "joined" or "no <reason>", and closed
//                    info <json>                         what the device is: host, agents, version, ...
//                    ping                                every 30 s
//                    dial <req> box                      a pipe of its own to the box API, as the app's
//                    chats <json>                        its chats while watched, then what changed (live.ts)
//   relay to app (joins): join? <id> <name> <check> <address> [replaces]  a machine asks to join: the phone shows it
//                    join- <id>                          that ask is settled (approved, denied, or given up)
//   app to relay:    join approve <id> | join deny <id>
//   relay to device: ok | no <reason>                    accepted, or refused and closed
//                    open <pipe> sessions                open a pipe to the device's chats API (HTTP/1.1)
//                    dialed <req> <pipe> | dialed <req> -
//                    bye <reason>                        the link is dropped (replaced, removed), then closed
//                    chats watch <limit> | chats unwatch while a phone has Chats open (live.ts)
//                    ping                                every 30 s
// A device that says nothing for 90 s (OTTO_DEVICE_SILENCE_MS) is dropped: a stopped EC2 or a sleeping laptop
// leaves a half-open connection that TCP takes many minutes to notice.
//
// Pipe (TCP, the pipe port): the app connects, sends "<pipe>\n", and from then on the connection is the service's
// stream. A pipe id is 24 random hex digits, asked for moments before and good once, so it needs no token. The
// same goes for a pipe the app dials for itself: it asks on the (authenticated) control connection, and the pipe
// it then opens is the relay's service's stream, spoken to by the app (the box API: HTTP/1.1, the app the client).
import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { listenDoor } from './door.js';
import { PhoneKeys, signedHello } from './phone-keys.js';

const PING_MS = 30_000;
const SILENCE_MS = Number(process.env.OTTO_DEVICE_SILENCE_MS) || 90_000;

export type Service = 'devtools' | 'device' | 'sessions' | 'bots' | 'dictation' | `port:${number}`;

/** What the relay serves the app on a pipe the app dials. */
export const DIALS = new Set(['box']);

export interface Tab { tab: string; group: string | null }

export interface Phone {
  kind?: 'phone';
  sock: net.Socket;
  app: string;
  /** What the app speaks: 2 for this tunnel, 1 for an older app's browser link. */
  version: number;
  info: Record<string, any>;
  /** The browser's process is up and its tabs are known. */
  browser: boolean;
  tabs: Map<string, Tab>; // target id -> tab
  active: number;
  since: number;
}

/** One of the user's machines, linked to the relay (box/device). */
export interface DevicePeer {
  kind: 'device';
  name: string;
  sock: net.Socket;
  version: number;
  info: Record<string, any>;
  since: number;
  lastSeen: number;
  address: string;
}

export type Peer = Phone | DevicePeer;

/** What the tunnel asks of the device registry (devices.ts). */
export interface DeviceCheck {
  /** A joined device: its key, or (from before keys) only a token. */
  entry(name: string): { key?: string; token?: boolean } | null;
  verifyToken(name: string, token: string): boolean;
  /** A token device's key, kept in place of its token. */
  setKey(name: string, key: string): void;
  /** A machine asks to join: settled now (an invite code), or once the owner says. */
  join(name: string, key: string, address: string, code: string | null): Join;
}

export type Join = { now: 'ok' | string } | { check: string; settled: Promise<'ok' | string>; cancel(): void };

/** A public key as the link carries it (SPKI DER, base64), or null when it isn't one this hub takes. */
export function publicKey(b64: string | undefined): crypto.KeyObject | null {
  if (!b64 || b64.length > 400) return null;
  try {
    const k = crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
    if (k.asymmetricKeyType === 'ed25519') return k;
    if (k.asymmetricKeyType === 'ec' && k.asymmetricKeyDetails?.namedCurve === 'prime256v1') return k;
  } catch {}
  return null;
}

/** Whether sig is key's signature of what the device signs for a link. */
export function signedLink(key: crypto.KeyObject, name: string, nonce: string, sig: string): boolean {
  try {
    const data = Buffer.from(`otto-link ${name} ${nonce}`);
    return crypto.verify(key.asymmetricKeyType === 'ed25519' ? null : 'sha256', data, key, Buffer.from(sig, 'base64'));
  } catch { return false; }
}

interface Waiting { resolve: (s: net.Socket) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; peer: Peer }

/**
 * Events: "phone" (p) once a phone has said hello, "line" (p, words, line) for each control line after that,
 * "gone" (p) when its control connection closes, "dial" (peer, service, socket) for a pipe the app or a device
 * dialled; "device" (d) once a device is accepted, "device-info" (d) when it says what it is, "device-gone" (d).
 */
export class Tunnel extends EventEmitter {
  readonly phones = new Set<Phone>();
  readonly devices = new Map<string, DevicePeer>();
  private pipes = new Map<string, Waiting>();

  constructor(private token: string, private log = console.log, private check: DeviceCheck | null = null,
    private phoneKeys: PhoneKeys = new PhoneKeys(null), private requireKey = false) { super(); }

  /** The tunnel over WebSockets (door.ts), beside or instead of its TCP ports. */
  listenDoor(host: string, port: number) {
    listenDoor(host, port, s => this.accept(s), s => this.acceptPipe(s), this.log);
  }

  /** Its two servers, the control port's and the pipes' (for a test to close). */
  listen(host: string, controlPort: number, pipePort: number): net.Server[] {
    const servers = [
      net.createServer(s => this.accept(s)).listen(controlPort, host, () => this.log(`tunnel on ${host}:${controlPort} (pipes ${pipePort})`)),
      net.createServer(s => this.acceptPipe(s)).listen(pipePort, host),
    ];
    setInterval(() => {
      for (const p of this.phones) this.send(p, 'ping');
      for (const d of this.devices.values()) this.send(d, 'ping');
    }, PING_MS).unref();
    setInterval(() => {
      const now = Date.now();
      for (const d of this.devices.values()) if (now - d.lastSeen > SILENCE_MS) {
        this.log(`tunnel: device ${d.name} silent for ${Math.round((now - d.lastSeen) / 1000)} s: dropped`);
        d.sock.destroy();
      }
    }, Math.min(15_000, SILENCE_MS / 3)).unref();
    return servers;
  }

  /** Drops a device's link, telling it why. */
  drop(name: string, reason: string) {
    const d = this.devices.get(name);
    if (!d) return;
    this.send(d, `bye ${reason}`);
    d.sock.end();
    setTimeout(() => d.sock.destroy(), 1000).unref();
  }

  /** The phone used last, if any is connected (and, given a test, the last used of those that pass it). */
  phone(test: (p: Phone) => boolean = () => true): Phone | null {
    let best: Phone | null = null;
    for (const p of this.phones) if (test(p) && (!best || p.active > best.active)) best = p;
    return best;
  }

  send(p: Peer, line: string) {
    if (!p.sock.destroyed) p.sock.write(line + '\n');
  }

  /** A new pipe to one of the phone's (or a device's) services. */
  openPipe(p: Peer, service: Service, timeoutMs = 10_000): Promise<net.Socket> {
    const id = crypto.randomBytes(12).toString('hex');
    this.send(p, `open ${id} ${service}`);
    const who = p.kind === 'device' ? `device ${p.name}` : 'the phone';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pipes.delete(id)) reject(new Error(`${who} did not open a ${service} pipe`));
      }, timeoutMs);
      this.pipes.set(id, { resolve, reject, timer, peer: p });
    });
  }

  private accept(sock: net.Socket) {
    sock.setKeepAlive(true, 10_000);
    sock.setNoDelay(true);
    sock.on('error', () => {});
    const p: Phone = { sock, app: '?', version: 1, info: {}, browser: true, tabs: new Map(), active: 0, since: Date.now() };
    let ok = false, buf = '';
    // An app with a key: the challenge it was sent, until it signs it.
    let asked: { nonce: string; key: crypto.KeyObject; app: string; version: number } | null = null;
    const hello = setTimeout(() => { if (!ok) sock.destroy(); }, 10_000);
    const refuse = (why: string) => {
      this.log(`tunnel: refused ${sock.remoteAddress}: ${why}`);
      sock.end(`no ${why}\n`);
      setTimeout(() => sock.destroy(), 1000).unref();
    };
    const welcome = (app: string, version: number) => {
      clearTimeout(hello);
      ok = true;
      p.app = app;
      p.version = version;
      p.browser = p.version < 2; // a newer app says when its browser is up
      p.active = Date.now();
      this.phones.add(p);
      this.log(`tunnel: ${app} connected${p.version < 2 ? ' (browser link only)' : ''}${asked ? ' (its key)' : ''}`);
      this.emit('phone', p);
    };
    sock.on('data', d => {
      buf += d;
      if (!ok && buf.length > 4096) return void sock.destroy();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!ok && asked) {
          const [w, sig] = line.split(' ');
          if (w !== 'sig' || !signedHello(asked.key, asked.app, asked.nonce, sig ?? '')) return void refuse('bad signature');
          sock.write('ok\n');
          welcome(asked.app, asked.version);
          continue;
        }
        if (!ok) {
          const [w, app, token, version, key] = line.split(' ');
          if ((w === 'device' || w === 'join' || w === 'register') && this.check) {
            clearTimeout(hello);
            sock.removeAllListeners('data');
            sock.removeAllListeners('close');
            return void this.acceptDevice(sock, line, buf);
          }
          if (w !== 'hello' || !app) {
            this.log(`tunnel: refused ${sock.remoteAddress}`);
            return void sock.destroy();
          }
          if (key) {
            // Its key: known, or kept now on the pairing token; then a fresh challenge, signed.
            const k = publicKey(key);
            if (!k) return void refuse('not a key this hub takes');
            if (!this.phoneKeys.has(key)) {
              if (!same(token, this.token)) return void refuse('unknown key, and no token to enroll it');
              const e = this.phoneKeys.enroll(app, key, sock.remoteAddress);
              this.log(`tunnel: ${app} enrolled its key ${e.id}`);
            }
            asked = { nonce: crypto.randomBytes(24).toString('base64url'), key: k, app, version: Number(version) || 3 };
            sock.write(`challenge ${asked.nonce}\n`);
            continue;
          }
          if (this.requireKey) return void refuse('a key, please (this hub requires one: update the Otto app)');
          if (!same(token, this.token)) {
            this.log(`tunnel: refused ${sock.remoteAddress}`);
            return void sock.destroy();
          }
          welcome(app, Number(version) || 1);
          continue;
        }
        this.control(p, line);
      }
    });
    sock.on('close', () => {
      clearTimeout(hello);
      if (!this.phones.delete(p)) return;
      this.log(`tunnel: ${p.app} gone`);
      for (const [id, w] of this.pipes) {
        if (w.peer !== p) continue;
        this.pipes.delete(id);
        clearTimeout(w.timer);
        w.reject(new Error('the phone disconnected'));
      }
      this.emit('gone', p);
    });
  }

  private control(p: Phone, line: string) {
    const w = line.split(' ');
    switch (w[0]) {
      case 'ping': return;
      case 'active': p.active = Date.now(); break;
      case 'info':
        try { p.info = JSON.parse(line.slice(5)); } catch {}
        this.log(`tunnel: ${p.info.device ?? '?'}, Android ${p.info.android ?? '?'}, ${p.app} ${p.info.app ?? ''}`);
        break;
      case 'browser':
        p.browser = w[1] === 'up';
        p.tabs.clear(); // "up" is followed by the live tabs
        break;
      case 'dial': return this.dial(p, w);
    }
    this.emit('line', p, w, line);
  }

  /** A pipe the app or a device asked for, to one of the relay's own services. */
  private dial(p: Peer, w: string[]) {
    if (!w[1] || !DIALS.has(w[2])) return void this.send(p, `dialed ${w[1] ?? '-'} -`);
    const id = crypto.randomBytes(12).toString('hex'), service = w[2];
    const timer = setTimeout(() => this.pipes.delete(id), 10_000);
    this.pipes.set(id, { resolve: s => this.emit('dial', p, service, s), reject: () => {}, timer, peer: p });
    this.send(p, `dialed ${w[1]} ${id}`);
  }

  /** A device's first line: its link (device …), or a machine joining (join …). */
  private acceptDevice(sock: net.Socket, first: string, rest: string) {
    const w = first.split(' ');
    const name = w[1];
    const address = sock.remoteAddress ?? '?';
    const check = this.check!;
    sock.on('error', () => {});
    const refuse = (why: string) => {
      this.log(`tunnel: device ${name} refused (${why}) from ${address}`);
      sock.end(`no ${why}\n`);
      setTimeout(() => sock.destroy(), 1000).unref(); // over the door, a device's end alone never closes it
    };
    if (!name || !/^[\w.-]{1,64}$/.test(name)) return void sock.end('no bad name\n');
    if (w[0] === 'register') return refuse('this hub takes machines by key now: update Otto here and run otto setup again');
    if (w[0] === 'join') {
      if (!publicKey(w[2])) return refuse('bad key');
      const j = check.join(name, w[2], address, w[3] && w[3] !== '-' ? w[3] : null);
      if ('now' in j) {
        if (j.now === 'ok') this.drop(name, 'replaced'); // a machine that joined again: its old link goes
        return void sock.end(j.now === 'ok' ? 'joined\n' : `no ${j.now}\n`);
      }
      sock.write(`wait ${j.check}\n`);
      let settled = false;
      sock.on('close', () => { if (!settled) j.cancel(); });
      j.settled.then(r => {
        settled = true;
        if (r === 'ok') this.drop(name, 'replaced'); // a machine that joined again: its old link goes
        if (!sock.destroyed) sock.end(r === 'ok' ? 'joined\n' : `no ${r}\n`);
      });
      return;
    }
    const token = w[2] && w[2] !== '-' ? w[2] : null, version = Number(w[3]) || 1, key = w[4];
    const e = check.entry(name);
    if (!e) return refuse('unknown device');
    if (!e.key) {
      if (!token || !check.verifyToken(name, token)) return refuse('wrong token');
      const keyed = version >= 2 && !!publicKey(key);
      if (keyed) {
        check.setKey(name, key);
        this.log(`tunnel: device ${name} gave its key: its token is forgotten`);
      }
      return this.linked(sock, name, version, address, rest, keyed);
    }
    // Its key: a fresh challenge, signed.
    const k = publicKey(e.key);
    if (version < 2 || !k) return refuse('this device has a key: update Otto on it');
    const nonce = crypto.randomBytes(24).toString('base64url');
    sock.write(`challenge ${nonce}\n`);
    let buf = rest;
    const timer = setTimeout(() => refuse('no signature'), 10_000);
    const onData = (c: Buffer) => {
      buf += c;
      let nl = buf.indexOf('\n');
      // A device from before 2026-12-10 can send its "ping" before the signature: it isn't one, skip it
      while (nl >= 0 && buf.slice(0, nl).trim() === 'ping') { buf = buf.slice(nl + 1); nl = buf.indexOf('\n'); }
      if (nl < 0) { if (buf.length > 4096) { clearTimeout(timer); sock.destroy(); } return; }
      clearTimeout(timer);
      sock.off('data', onData);
      const [sw, sig] = buf.slice(0, nl).trim().split(' ');
      if (sw !== 'sig' || !signedLink(k, name, nonce, sig ?? '')) return refuse('bad signature');
      this.linked(sock, name, version, address, buf.slice(nl + 1), true);
    };
    sock.on('data', onData);
  }

  /** A device that proved who it is: its link, from now on. */
  /** keyed: the device's key is what the hub keeps for it now (it says so after "ok", so the device can drop its token). */
  private linked(sock: net.Socket, name: string, version: number, address: string, rest: string, keyed = false) {
    const d: DevicePeer = { kind: 'device', name, sock, version, info: {}, since: Date.now(), lastSeen: Date.now(), address };
    const old = this.devices.get(name);
    if (old) {
      this.send(old, 'bye replaced');
      old.sock.destroy();
    }
    this.devices.set(name, d);
    this.send(d, 'ok');
    if (keyed) this.send(d, 'keyed');
    this.log(`tunnel: device ${name} linked from ${address}`);
    this.emit('device', d);
    let buf = rest;
    const take = () => {
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this.deviceLine(d, line);
      }
    };
    sock.on('data', c => {
      d.lastSeen = Date.now();
      buf += c;
      if (buf.length > 1 << 20) return void sock.destroy();
      take();
    });
    sock.on('close', () => {
      if (this.devices.get(name) === d) this.devices.delete(name);
      for (const [id, x] of this.pipes) {
        if (x.peer !== d) continue;
        this.pipes.delete(id);
        clearTimeout(x.timer);
        x.reject(new Error(`device ${name} disconnected`));
      }
      this.log(`tunnel: device ${name} gone`);
      this.emit('device-gone', d);
    });
    take();
  }

  private deviceLine(d: DevicePeer, line: string) {
    const w = line.split(' ');
    switch (w[0]) {
      case 'ping': return;
      case 'info':
        try { d.info = JSON.parse(line.slice(5)); } catch { return; }
        return void this.emit('device-info', d);
      case 'dial': return this.dial(d, w);
      case 'chats': return void this.emit('device-chats', d, line.slice(6));
    }
  }

  private acceptPipe(s: net.Socket) {
    s.on('error', () => {});
    s.setNoDelay(true);
    let head = Buffer.alloc(0);
    const timer = setTimeout(() => s.destroy(), 10_000);
    const onData = (d: Buffer) => {
      head = Buffer.concat([head, d]);
      const nl = head.indexOf(10);
      if (nl < 0) {
        if (head.length > 100) s.destroy();
        return;
      }
      clearTimeout(timer);
      s.off('data', onData);
      s.pause();
      const id = head.subarray(0, nl).toString();
      const w = this.pipes.get(id);
      this.pipes.delete(id);
      if (!w) return void s.destroy();
      clearTimeout(w.timer);
      if (head.length > nl + 1) s.unshift(head.subarray(nl + 1));
      w.resolve(s);
    };
    s.on('data', onData);
  }
}

function same(a: string | undefined, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
