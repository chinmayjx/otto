// The Mac's desktop session outlives the app's connection (desktop.ts): a second viewer gets the same, logged-in
// session, with no new login to the VNC server.
import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { attachDesktop, endSession } from '../desktop.js';

/** A VNC server enough for this: no security, a 2000x2160 framebuffer, a 1x1 raw rect for every update request. */
function fakeVnc() {
  let logins = 0, mute = false;
  const server = net.createServer(sock => {
    let buf = Buffer.alloc(0), stage = 0;
    sock.write('RFB 003.008\n');
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (stage === 0 && buf.length >= 12) { buf = buf.subarray(12); stage = 1; sock.write(Buffer.from([1, 1])); continue; }
        if (stage === 1 && buf.length >= 1) { buf = buf.subarray(1); stage = 2; sock.write(Buffer.alloc(4)); continue; }
        if (stage === 2 && buf.length >= 1) {
          buf = buf.subarray(1); stage = 3; logins++;
          const head = Buffer.alloc(24), name = Buffer.from('mac');
          head.writeUInt16BE(2000, 0); head.writeUInt16BE(2160, 2);
          head[4] = 32; head[5] = 24; head[7] = 1; head.writeUInt16BE(255, 8); head.writeUInt16BE(255, 10); head.writeUInt16BE(255, 12);
          head[14] = 16; head[15] = 8; head[16] = 0; head.writeUInt32BE(name.length, 20);
          sock.write(Buffer.concat([head, name]));
          continue;
        }
        if (stage === 3 && buf.length >= 1) {
          const len = ({ 0: 20, 3: 10, 4: 8, 5: 6 } as Record<number, number>)[buf[0]];
          if (buf[0] === 2) { if (buf.length < 4) break; const n = buf.readUInt16BE(2); if (buf.length < 4 + 4 * n) break; buf = buf.subarray(4 + 4 * n); continue; }
          if (!len || buf.length < len) break;
          if (buf[0] === 3 && !mute) { // one red pixel at the display's top-left (x 920: the rightmost 1080 columns)
            const m = Buffer.alloc(4 + 12 + 4);
            m.writeUInt16BE(1, 2); m.writeUInt16BE(920, 4); m.writeUInt16BE(0, 6); m.writeUInt16BE(1, 8); m.writeUInt16BE(1, 10);
            m.writeInt32BE(0, 12); m[18] = 255;
            sock.write(m);
          }
          buf = buf.subarray(len);
          continue;
        }
        break;
      }
    });
    sock.on('error', () => {});
  });
  return { server, logins: () => logins, mute: (m: boolean) => { mute = m; } };
}

/** A viewer: the handshake with the device, ServerInit's width, then one update request answered. */
async function view(url: string): Promise<{ width: number; rect: number[]; ws: WebSocket }> {
  const ws = new WebSocket(url);
  ws.binaryType = 'nodebuffer';
  let buf = Buffer.alloc(0);
  let wake: (() => void) | null = null;
  ws.on('message', (d: Buffer) => { buf = Buffer.concat([buf, d]); wake?.(); });
  const take = async (n: number) => {
    while (buf.length < n) await new Promise<void>(r => { wake = r; });
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    return out;
  };
  await new Promise(r => ws.once('open', r));
  await take(12); ws.send(Buffer.from('RFB 003.008\n'));
  await take(2); ws.send(Buffer.from([1]));
  await take(4); ws.send(Buffer.from([1]));
  const head = await take(24);
  await take(head.readUInt32BE(20));
  const req = Buffer.alloc(10);
  req[0] = 3; req.writeUInt16BE(1080, 6); req.writeUInt16BE(2160, 8);
  ws.send(req);
  const up = await take(4 + 12);
  return { width: head.readUInt16BE(0), rect: [up.readUInt16BE(4), up.readUInt16BE(6), up.readUInt16BE(8), up.readUInt16BE(10)], ws };
}

test('a second viewer gets the warm session: one login to the server', async () => {
  const vnc = fakeVnc();
  await new Promise<void>(r => vnc.server.listen(0, '127.0.0.1', r));
  const vncPort = (vnc.server.address() as AddressInfo).port;
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', ws => attachDesktop(ws, `127.0.0.1:${vncPort}`, null, null, { w: 1080, h: 2160 }, () => {}));
  await new Promise(r => wss.once('listening', r));
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  try {
    const a = await view(url);
    assert.equal(a.width, 1080); // the display, cut out of the 2000-wide framebuffer
    assert.deepEqual(a.rect, [0, 0, 1, 1]); // the pixel at 920,0 moved onto the display
    a.ws.close();
    await new Promise(r => setTimeout(r, 100));
    const b = await view(url);
    assert.equal(b.width, 1080);
    assert.deepEqual(b.rect, [0, 0, 1, 1]);
    assert.equal(vnc.logins(), 1);
    // A third viewer while the second watches gets a session of its own; neither is cut off.
    const c = await view(url);
    await new Promise(r => setTimeout(r, 100));
    assert.equal(b.ws.readyState, WebSocket.OPEN);
    assert.equal(vnc.logins(), 2);
    c.ws.close();
    b.ws.close();
  } finally {
    wss.close();
    vnc.server.close();
    endSession();
  }
});

test('a warm session that stopped answering is dropped, and the next viewer logs in afresh', async () => {
  process.env.OTTO_DESKTOP_STALE_MS = '300';
  const vnc = fakeVnc();
  await new Promise<void>(r => vnc.server.listen(0, '127.0.0.1', r));
  const vncPort = (vnc.server.address() as AddressInfo).port;
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', ws => attachDesktop(ws, `127.0.0.1:${vncPort}`, null, null, { w: 1080, h: 2160 }, () => {}));
  await new Promise(r => wss.once('listening', r));
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  try {
    (await view(url)).ws.close();
    await new Promise(r => setTimeout(r, 100));
    vnc.mute(true); // the Mac's session gone quiet (the lid)
    const stuck = new WebSocket(url);
    stuck.binaryType = 'nodebuffer';
    let got = Buffer.alloc(0);
    stuck.on('message', (d: Buffer) => {
      got = Buffer.concat([got, d]);
      if (got.length === 12) stuck.send(Buffer.from('RFB 003.008\n'));
      else if (got.length === 14) stuck.send(Buffer.from([1]));
      else if (got.length === 18) {
        stuck.send(Buffer.from([1]));
        const req = Buffer.alloc(10);
        req[0] = 3; req.writeUInt16BE(1080, 6); req.writeUInt16BE(2160, 8);
        setTimeout(() => stuck.send(req), 50);
      }
    });
    const closed = await new Promise<boolean>(r => { stuck.once('close', () => r(true)); setTimeout(() => r(false), 2000); });
    assert.equal(closed, true, 'the viewer of a silent session is let go');
    vnc.mute(false);
    const fresh = await view(url);
    assert.deepEqual(fresh.rect, [0, 0, 1, 1]);
    assert.equal(vnc.logins(), 2);
    fresh.ws.close();
  } finally {
    delete process.env.OTTO_DESKTOP_STALE_MS;
    wss.close();
    vnc.server.close();
    endSession();
  }
});
