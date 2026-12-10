// Exposed ports on the machine's side (otto expose, cli/src/expose.ts): the hub asks for a "port:<n>" pipe to reach
// one, and gets it connected to localhost:<n> only if this machine exposed that port. Any other port: refused, so the
// hub (or anyone who took it over) reaches nothing on the machine that the user didn't open.
import net from 'node:net';
import { isExposed } from '@otto/cli/expose';

/** Serves a "port:<n>" pipe; false when the service isn't one. */
export function servePort(service: string, s: net.Socket, file: string, log = console.log): boolean {
  const m = /^port:(\d{1,5})$/.exec(service);
  if (!m) return false;
  const n = Number(m[1]);
  if (!isExposed(n, file)) {
    log(`expose: the hub asked for port ${n}, which this machine didn't expose: refused`);
    s.destroy();
    return true;
  }
  const up = net.connect({ port: n, host: 'localhost', autoSelectFamily: true }, () => { up.pipe(s); s.pipe(up); });
  up.on('error', () => s.destroy());
  s.on('error', () => up.destroy());
  s.on('close', () => up.destroy());
  up.on('close', () => s.destroy());
  return true;
}
