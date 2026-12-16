// The otto CLI's way to the hub from this machine: an HTTP server on 127.0.0.1:[device] local_port that passes every
// request to the relay's box API over a pipe of this device's link (kept alive and reused), and answers GET /link
// itself, and what's asked of this machine's own screen (otto mac, mac.ts), which needs no hub. So on any device `otto devices`, `otto sessions --device`, `otto send` and `otto phone` work as on the hub.
import http from 'node:http';
import type net from 'node:net';
import { ownerOnly } from '@otto/cli/peer';
import type { DeviceConfig } from './config.js';
import type { Link } from './link.js';

class BoxAgent extends http.Agent {
  constructor(private link: Link) { super({ keepAlive: true, maxSockets: 8, maxFreeSockets: 2, timeout: 5 * 60_000 }); }

  createConnection(_opts: unknown, cb?: (err: Error | null, s: any) => void): any {
    if (!cb) throw new Error('a box pipe opens asynchronously');
    this.link.pipe('box').then(s => cb(null, s), e => cb(e, null));
  }
}

export function proxy(config: DeviceConfig, link: Link, own: http.Server, log = console.log): http.Server {
  const agent = new BoxAgent(link);
  const here = `/devices/${config.name}`;
  const server = http.createServer((req, res) => {
    if (req.url === '/link') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ name: config.name, relay: config.relay, state: link.state, since: new Date(link.since).toISOString(), why: link.why }) + '\n');
    }
    const path = req.url?.startsWith(here + '/') ? req.url.slice(here.length) : '';
    if (/^\/(mac|desktop\/screenshot)(\?|$)/.test(path)) {
      req.url = path;
      req.headers['x-otto-from'] = config.name;
      return void own.emit('request', req, res);
    }
    if (link.state !== 'linked') {
      res.writeHead(502, { 'content-type': 'text/plain' });
      return void res.end(`not linked to the hub (${config.relay}): ${link.why}\n`);
    }
    const headers = { ...req.headers };
    delete headers.host;
    const up = http.request({ agent, host: 'hub', method: req.method, path: req.url, headers }, r => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', e => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`the hub (${config.relay}): ${e.message}\n`);
    });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    req.pipe(up);
  });
  ownerOnly(server, "the CLI's way to the hub", log);
  server.listen(config.localPort!, '127.0.0.1', () => log(`the CLI's way to the hub on 127.0.0.1:${config.localPort}`));
  return server;
}

export type { net };
