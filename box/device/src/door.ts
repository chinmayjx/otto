// The hub's door (box/relay/src/door.ts): the tunnel over WebSockets, for a machine that reaches the hub over the
// internet. [device] relay is then its address (wss://door.<domain>), and the link and each pipe are a WebSocket to
// /link and /pipe, their bytes as binary messages; else they're TCP connections to the relay's ports (the tailnet).
// With a door-access file (cli/src/access.ts), each carries Access's service token, read afresh each time.
import type net from 'node:net';
import WebSocket, { createWebSocketStream } from 'ws';
import { accessHeaders } from '@otto/cli/access';

export const isDoor = (relay: string) => /^(wss?|https?):\/\//.test(relay);

/** Access's service token, or none when the file is broken (said once per dial: the door then turns the link away). */
function access(): Record<string, string> {
  try { return accessHeaders(); } catch (e: any) { console.error(`door: ${e.message}`); return {}; }
}

/** A WebSocket to the door, as the stream the link's code takes for a socket: "connect" once it's open. */
export function dialDoor(relay: string, path: '/link' | '/pipe'): net.Socket {
  const url = relay.replace(/^http/, 'ws').replace(/\/+$/, '') + path;
  const ws = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: 10_000, headers: access() });
  const d = createWebSocketStream(ws) as any;
  d.setNoDelay = () => d;
  d.setKeepAlive = () => d;
  d.setTimeout = () => d;
  d.ref = () => d;
  d.unref = () => d;
  ws.on('open', () => d.emit('connect'));
  // Cloudflare drops a connection quiet for 100 s: pings keep an idle pipe (a terminal) open.
  const ping = setInterval(() => { if (ws.readyState === ws.OPEN) ws.ping(); }, 30_000);
  ping.unref();
  // The stream only ends when the WebSocket closes (it never closes on its own unless destroyed), and the link
  // dials again on 'close': without this, a link the hub ended ("no …", "bye replaced") would never be tried again.
  ws.on('close', () => {
    clearInterval(ping);
    if (!d.destroyed) d.destroy();
  });
  return d as net.Socket;
}
