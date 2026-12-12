// The device's one connection to the hub's relay (the tunnel, box/relay/src/tunnel.ts): dialled from here, so nothing
// listens on the device. "Online" on the hub means this connection is up.
//
//   to the relay:   device <name> <token|-> 2 <key>; "sig <signature>" for the relay's "challenge <nonce>"; then
//                   info <json>, ping every 30 s, dial <req> box
//   from the relay: challenge <nonce>, ok | no <reason>, open <pipe> sessions, dialed <req> <pipe>|-, bye <reason>, ping,
//                   chats watch <limit> | chats unwatch (live.ts)
//   and to it:      chats <json> (live.ts: the chats, then what changed in them, while watched)
//
// The key (cli/src/key.ts) is this machine's on the hub: the relay checks each link's signature against the public
// half it kept when the machine joined. A device from before keys still has a token: it goes once more, with the key,
// and the relay keeps the key in its place; then the token file is deleted here.
//
// A pipe is a fresh connection to the pipe port that starts with "<pipe>\n"; after that it's the service's stream
// (HTTP/1.1 both ways). Silence from the relay for 90 s (OTTO_DEVICE_SILENCE_MS) drops the link and dials again; so
// does any error, after 1, 2, 4, 8, 15, then 30 s. A refusal (a wrong token) or "bye replaced" (another machine with
// this name) waits 60 s, and says so loudly.
import crypto from 'node:crypto';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { deviceKey, publicB64, signLink } from '@otto/cli/key';
import type { DeviceConfig } from './config.js';
import { dialDoor, isDoor } from './door.js';

const PING_MS = Number(process.env.OTTO_DEVICE_PING_MS) || 30_000;
const SILENCE_MS = Number(process.env.OTTO_DEVICE_SILENCE_MS) || 90_000;
const BACKOFF = [1000, 2000, 4000, 8000, 15_000, 30_000];
const CONNECT_MS = 10_000;

export type LinkState = 'linking' | 'linked' | 'down';

/** Events: "pipe" (service, socket) for each pipe the relay opened; "state" (state); "chats" (the line's words after it). */
export class Link extends EventEmitter {
  state: LinkState = 'down';
  since = Date.now();
  why = 'not dialled yet';
  private sock: net.Socket | null = null;
  private tries = 0;
  private heard = 0;
  private dials = new Map<string, { resolve: (s: net.Socket) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private timers: NodeJS.Timeout[] = [];
  private stopped = false;

  constructor(private config: DeviceConfig, private info: () => Record<string, any>, private log = console.log) { super(); }

  start() {
    // Only on a link that's up: a ping in the middle of the hello would land where the hub waits for the signature
    this.timers.push(setInterval(() => { if (this.state === 'linked') this.write('ping'); }, PING_MS));
    this.timers.push(setInterval(() => {
      if (this.state === 'linked' && Date.now() - this.heard > SILENCE_MS) {
        this.log(`link: nothing from the relay for ${Math.round(SILENCE_MS / 1000)} s: dialling again`);
        this.sock?.destroy();
      }
    }, Math.min(10_000, SILENCE_MS / 3)));
    this.dial();
  }

  /** Closes the link cleanly (the relay shows this device offline at once). */
  stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.sock?.end();
  }

  /** Tells the relay what this device is now. */
  sendInfo() { this.write(`info ${JSON.stringify(this.info())}`); }

  /** A line to the relay, while linked (dropped otherwise). */
  say(line: string) { if (this.state === 'linked') this.write(line); }

  /** A pipe of this device's own to one of the relay's services (box: the box API). */
  pipe(service: string): Promise<net.Socket> {
    if (this.state !== 'linked') return Promise.reject(new Error(`not linked to the hub (${this.config.relay}): ${this.why}`));
    const req = crypto.randomBytes(6).toString('hex');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (this.dials.delete(req)) reject(new Error('the relay did not answer a dial')); }, 10_000);
      this.dials.set(req, { resolve, reject, timer });
      this.write(`dial ${req} ${service}`);
    });
  }

  private write(line: string) {
    if (this.sock && !this.sock.destroyed && this.state !== 'down') this.sock.write(line + '\n');
  }

  private set(state: LinkState, why: string) {
    if (state !== this.state) this.since = Date.now();
    this.state = state;
    this.why = why;
    this.emit('state', state);
  }

  private dial() {
    if (this.stopped) return;
    const { relay, port, name, token, keyFile, tokenFile } = this.config;
    const key = deviceKey(keyFile);
    this.set('linking', `dialling ${relay}:${port}`);
    const sock = isDoor(relay) ? dialDoor(relay, '/link') : net.connect(port, relay);
    this.sock = sock;
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 10_000);
    // A dial that doesn't connect soon is given up and tried again: at boot, before the tailnet is up, a connect can
    // hang for the kernel's two minutes, and the device shows offline all that time.
    const connecting = setTimeout(() => { this.why = `no answer in ${CONNECT_MS / 1000} s`; sock.destroy(); }, CONNECT_MS);
    let buf = '', wait = 0;
    sock.on('connect', () => { clearTimeout(connecting); sock.write(`device ${name} ${token ?? '-'} 2 ${publicB64(key)}\n`); });
    sock.on('close', () => clearTimeout(connecting));
    sock.on('data', d => {
      if (this.sock !== sock) return; // an older link's last words: this one has moved on
      this.heard = Date.now();
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        const w = line.split(' ');
        switch (w[0]) {
          // On the socket the challenge came on: a newer dial must never get an older one's signature
          case 'challenge': if (!sock.destroyed) sock.write(`sig ${signLink(key, name, w[1] ?? '')}\n`); break;
          case 'keyed':
            // The hub keeps this machine's key now (it took it with the token, or asked for its signature): no
            // token. Only on its word: a hub from before keys says "ok" to the token and keeps no key.
            if (this.config.token) {
              try { fs.unlinkSync(tokenFile); this.config.token = null; this.log(`link: the hub keeps this machine's key now: ${tokenFile} deleted`); } catch {}
            }
            break;
          case 'ok':
            this.tries = 0;
            this.set('linked', `linked to ${relay} as ${name}`);
            this.log(`link: linked to ${isDoor(relay) ? relay : `${relay}:${port}`} as ${name}`);
            this.sendInfo();
            break;
          case 'no':
            wait = 60_000;
            this.set('down', `the relay refused this device: ${w.slice(1).join(' ')}`);
            this.log(`link: REFUSED by ${relay}: ${w.slice(1).join(' ')}. Run otto setup --hub ${relay} again. Trying again in 60 s.`);
            break;
          case 'bye':
            if (w[1] === 'replaced' || w[1] === 'removed') wait = 60_000;
            this.log(`link: the relay dropped this link: ${w.slice(1).join(' ')}${wait ? ' (another machine with this name, or it was removed). Trying again in 60 s.' : ''}`);
            break;
          case 'open': this.openPipe(w[1], w[2]); break;
          case 'chats': this.emit('chats', w.slice(1)); break;
          case 'dialed': {
            const x = this.dials.get(w[1]);
            if (!x) break;
            this.dials.delete(w[1]);
            clearTimeout(x.timer);
            if (!w[2] || w[2] === '-') x.reject(new Error('the relay has no such service'));
            else this.connectPipe(w[2]).then(x.resolve, x.reject);
            break;
          }
        }
      }
    });
    sock.on('error', e => { this.why = e.message; });
    sock.on('close', () => {
      if (this.sock !== sock) return;
      for (const [id, x] of this.dials) { clearTimeout(x.timer); x.reject(new Error('the link to the hub closed')); this.dials.delete(id); }
      if (this.state === 'linked') this.log(`link: lost (${this.why})`);
      const why = this.state === 'down' ? this.why : `lost: ${this.why}`;
      this.set('down', why);
      if (this.stopped) return;
      const delay = wait || BACKOFF[Math.min(this.tries++, BACKOFF.length - 1)];
      setTimeout(() => this.dial(), delay);
    });
  }

  private connectPipe(id: string): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const { relay, pipePort } = this.config;
      const s = isDoor(relay) ? dialDoor(relay, '/pipe') : net.connect(pipePort, relay);
      s.once('connect', () => {
        s.write(id + '\n');
        resolve(s);
      });
      s.setNoDelay(true);
      s.once('error', reject);
    });
  }

  private openPipe(id: string, service: string) {
    if (!id || !service) return;
    this.connectPipe(id).then(s => {
      s.removeAllListeners('error');
      s.on('error', () => {});
      this.emit('pipe', service, s);
    }, e => this.log(`link: couldn't open a ${service} pipe: ${e.message}`));
  }
}
