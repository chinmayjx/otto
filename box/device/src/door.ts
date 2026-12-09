// The hub's door (box/relay/src/door.ts): the tunnel over WebSockets, for a machine that reaches the hub over the
// internet. [device] relay is then its address (wss://door.<domain>), and the link and each pipe are a WebSocket to
// /link and /pipe, their bytes as binary messages; else they're TCP connections to the relay's ports (the tailnet).
import type net from 'node:net';
import WebSocket, { createWebSocketStream } from 'ws';

export const isDoor = (relay: string) => /^(wss?|https?):\/\//.test(relay);

/** A WebSocket to the door, as the stream the link's code takes for a socket: "connect" once it's open. */
export function dialDoor(relay: string, path: '/link' | '/pipe'): net.Socket {
  const url = relay.replace(/^http/, 'ws').replace(/\/+$/, '') + path;
  const ws = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: 10_000 });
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
  ws.on('close', () => clearInterval(ping));
  return d as net.Socket;
}
