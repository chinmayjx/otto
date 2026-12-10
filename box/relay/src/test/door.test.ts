// The door's WebSocket streams: a peer gone (closed, or silent) closes the stream, so the tunnel forgets it.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import { wsSocket } from '../door.js';

function done(server: http.Server, wss: WebSocketServer) {
  for (const c of wss.clients) c.terminate();
  wss.close();
  server.closeAllConnections();
  server.close();
}

async function pair(pongMs?: number) {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as any).port;
  const got = once(wss, 'connection');
  const client = new WebSocket(`ws://127.0.0.1:${port}`);
  const [[ws]] = await Promise.all([got, once(client, 'open')]) as [[WebSocket], unknown];
  const sock = wsSocket(ws, 'test', pongMs);
  return { server, wss, client, ws, sock };
}

test('a WebSocket closed by the peer closes its stream', async () => {
  const { server, wss, client, sock } = await pair();
  const closed = once(sock, 'close');
  client.close();
  await closed; // before the fix only 'end' came, and the tunnel kept the dead peer
  done(server, wss);
});

test('a peer that answers no pings is cut', async () => {
  const { server, wss, client, sock } = await pair(300);
  const t = Date.now();
  // ws answers pings by itself: stop the client's socket from reading, so no pong comes back (a phone gone quiet)
  (client as any)._socket.pause();
  await once(sock, 'close');
  assert.ok(Date.now() - t < 5000);
  client.terminate();
  done(server, wss);
});
