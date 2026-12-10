// The door: the tunnel (tunnel.ts) over WebSockets, for machines and phones that reach the hub over the internet
// (through Cloudflare: https://door.<domain>) instead of over the tailnet. Nothing about the tunnel changes: each
// WebSocket is one of its TCP connections, its bytes in binary messages.
//
//   GET /link   (WebSocket)  a control connection: a phone's (hello …) or a machine's (device …, join …)
//   GET /pipe   (WebSocket)  a pipe: "<pipe>\n" first, then the service's stream
//   GET /health              200 "ok"
//
// It listens where only the edge (Caddy) reaches it. The address a peer is seen at is what Cloudflare says
// (cf-connecting-ip), else the edge's x-forwarded-for, else the connection's.
import http from 'node:http';
import type net from 'node:net';
import { WebSocketServer, createWebSocketStream, type WebSocket } from 'ws';

/** A WebSocket silent this long (no pong, no message) is cut. */
const PONG_MS = Number(process.env.OTTO_DOOR_PONG_MS) || 75_000;

/** A WebSocket as the stream the tunnel's code takes for a socket. Pings every 30 s keep idle pipes open through
 * Cloudflare (it drops a connection quiet for 100 s). The stream closes when the WebSocket does (ws's stream only
 * ends its reading side then, and the tunnel forgets a peer on 'close': a phone gone that way stayed "linked", and
 * sends to it failed with "WebSocket is not open"), and a WebSocket that answers no ping for 75 s is cut. */
export function wsSocket(ws: WebSocket, address: string, pongMs = PONG_MS): net.Socket {
  const d = createWebSocketStream(ws) as any;
  d.remoteAddress = address;
  d.setNoDelay = () => d;
  d.setKeepAlive = () => d;
  d.setTimeout = () => d;
  d.ref = () => d;
  d.unref = () => d;
  let heard = Date.now();
  ws.on('pong', () => { heard = Date.now(); });
  ws.on('message', () => { heard = Date.now(); });
  const ping = setInterval(() => {
    if (ws.readyState !== ws.OPEN) return;
    if (Date.now() - heard > pongMs) return void ws.terminate();
    ws.ping();
  }, Math.min(30_000, pongMs / 2));
  ping.unref();
  ws.on('close', () => {
    clearInterval(ping);
    if (!d.destroyed) d.destroy();
  });
  d.on('error', () => {});
  return d as net.Socket;
}

export function listenDoor(host: string, port: number, link: (s: net.Socket) => void, pipe: (s: net.Socket) => void, log = console.log) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 << 20, perMessageDeflate: false });
  const server = http.createServer((req, res) => {
    const ok = req.url === '/health';
    res.writeHead(ok ? 200 : 404, { 'content-type': 'text/plain' });
    res.end(ok ? 'ok\n' : 'not found\n');
  });
  server.on('upgrade', (req, sock, head) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    sock.on('error', () => {});
    if (p !== '/link' && p !== '/pipe') return void sock.destroy();
    const fwd = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
    const address = String(req.headers['cf-connecting-ip'] ?? '') || fwd || req.socket.remoteAddress || '?';
    wss.handleUpgrade(req, sock, head, ws => (p === '/link' ? link : pipe)(wsSocket(ws, address)));
  });
  server.listen(port, host, () => log(`door on ${host}:${port} (the tunnel over WebSockets)`));
  return server;
}
