// Who is at the other end of a connection to one of Otto's loopback servers. Only this machine's Otto user (the one the
// server runs as) and root (how `tailscale serve` passes the tailnet's requests on) may use them; another user on the
// machine, such as the one a public web app runs as, may not. Being on the machine used to be enough.
//
// The kernel knows each connection's owner: on Linux /proc/net/tcp lists it (the uid column of the client's own end),
// on macOS lsof does. No token to pass around, so Playwright, the Codex sandbox and the raw pipes need nothing new.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import type http from 'node:http';
import type net from 'node:net';
import os from 'node:os';

const ALLOWED = new Set([process.getuid?.() ?? -1, 0]);

/** The uid of the process at the other end of a loopback connection, or null when it can't be told. */
export async function peerUid(s: net.Socket): Promise<number | null> {
  const ra = s.remoteAddress, rp = s.remotePort, la = s.localAddress, lp = s.localPort;
  if (!ra || !rp || !la || !lp) return null;
  if (process.platform === 'linux') return linux(ra, rp, la, lp);
  if (process.platform === 'darwin') return darwin(ra, rp, la, lp);
  return null;
}

/** /proc/net/tcp: the line whose local end is the client's and remote end the server's, its uid. IPv4 only. */
async function linux(ra: string, rp: number, la: string, lp: number): Promise<number | null> {
  const hex = (ip: string, port: number) => {
    const v4 = ip.replace(/^::ffff:/, '');
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(v4)) return null;
    return v4.split('.').reverse().map(b => Number(b).toString(16).padStart(2, '0')).join('').toUpperCase()
      + ':' + port.toString(16).toUpperCase().padStart(4, '0');
  };
  const client = hex(ra, rp), server = hex(la, lp);
  if (!client || !server) return null;
  const table = await fs.readFile('/proc/net/tcp', 'utf8');
  for (const line of table.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f[1] === client && f[2] === server) return Number(f[7]);
  }
  return null;
}

/** lsof lists only what this user may see, so another user's connection comes back as null: refused, as it should be. */
function darwin(ra: string, rp: number, la: string, lp: number): Promise<number | null> {
  return new Promise(resolve => {
    execFile('lsof', ['-nP', `-iTCP@${ra}:${rp}`, '-sTCP:ESTABLISHED', '-Fpun'], { timeout: 3000 }, (e, out) => {
      if (e && !out) return resolve(null);
      let uid: number | null = null;
      for (const l of String(out).split('\n')) {
        if (l[0] === 'u') uid = Number(l.slice(1));
        else if (l[0] === 'p') uid = null;
        else if (l === `n${ra}:${rp}->${la}:${lp}`) return resolve(uid);
      }
      resolve(null);
    });
  });
}

const checked = new WeakMap<net.Socket, Promise<boolean>>();

/** Whether this connection is this machine's Otto user (or root). Asked once per connection. */
export function fromOwner(s: net.Socket): Promise<boolean> {
  let p = checked.get(s);
  if (!p) {
    p = peerUid(s).then(uid => uid !== null && ALLOWED.has(uid), () => false);
    checked.set(s, p);
  }
  return p;
}

/**
 * Lets only this machine's Otto user (and root) use a loopback HTTP server: its request and upgrade listeners, as
 * registered so far, run only for them; anyone else gets 403 (or a closed socket, for an upgrade). Call it after adding
 * the listeners.
 */
export function ownerOnly(server: http.Server, what: string, log: (s: string) => void = console.log): http.Server {
  // In a container the user may have no name (no passwd entry): its uid, then.
  let user: string;
  try { user = os.userInfo().username; } catch { user = `uid ${process.getuid?.()}`; }
  const refuse = (req: http.IncomingMessage) => log(`${what}: refused a connection from another user on this machine (${req.method} ${(req.url ?? '').split('?')[0]})`);
  const requests = server.listeners('request') as ((...a: any[]) => void)[];
  server.removeAllListeners('request');
  server.on('request', async (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (await fromOwner(req.socket)) return void requests.forEach(l => l(req, res));
    refuse(req);
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end(`only ${user} (the user Otto runs as) may use this\n`);
  });
  const upgrades = server.listeners('upgrade') as ((...a: any[]) => void)[];
  if (upgrades.length) {
    server.removeAllListeners('upgrade');
    server.on('upgrade', async (req: http.IncomingMessage, sock: net.Socket, head: Buffer) => {
      if (await fromOwner(req.socket)) return void upgrades.forEach(l => l(req, sock, head));
      refuse(req);
      sock.destroy();
    });
  }
  return server;
}
