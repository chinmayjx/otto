// The desktop component: this machine's VNC server, over a WebSocket (what noVNC speaks, web/desktop.js). The device
// only bridges: each binary frame is VNC bytes, both ways. Where the VNC server is comes from the desktop provider
// that set it up (docs/device-components.md):
//
//   [device.desktop]
//   vnc = "127.0.0.1:5901"
//
// linux-virtual (install/desktop/linux-virtual.sh): TigerVNC's own display with an XFCE session. macOS: Screen
// Sharing's server, 127.0.0.1:5900.
import net from 'node:net';
import type { WebSocket } from 'ws';

export function attachDesktop(ws: WebSocket, vnc: string, log = console.log) {
  const [host, port] = vnc.includes(':') ? [vnc.slice(0, vnc.lastIndexOf(':')), Number(vnc.slice(vnc.lastIndexOf(':') + 1))] : ['127.0.0.1', Number(vnc)];
  const up = net.connect(port, host || '127.0.0.1');
  up.setNoDelay(true);
  up.on('data', d => {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(d, { binary: true });
    // Back-pressure: a slow phone pauses the VNC server rather than filling memory.
    if (ws.bufferedAmount > 4 << 20) { up.pause(); waitDrain(ws, () => up.resume()); }
  });
  up.on('error', e => { log(`desktop: ${vnc}: ${e.message}`); ws.close(1011, 'no desktop here'); });
  up.on('close', () => ws.close());
  ws.on('message', (d: Buffer) => up.write(d));
  ws.on('close', () => up.destroy());
  const ping = setInterval(() => { if (ws.readyState === ws.OPEN) ws.ping(); }, 30_000);
  ws.on('close', () => clearInterval(ping));
}

function waitDrain(ws: WebSocket, then: () => void) {
  const t = setInterval(() => {
    if (ws.readyState !== ws.OPEN || ws.bufferedAmount < 1 << 20) { clearInterval(t); then(); }
  }, 20);
}
