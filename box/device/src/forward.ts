// A machine's forwarded services: [device.forward.<name>] url = "http://…" passes the app's requests at
// /fwd/<name>/… on to that address, as they are (any method, the body streamed both ways), and the answer back. For
// a service on this machine the app should reach without a web address of its own: on the hub's host, the artifact
// hub's owner listener and the devbox panel.
//
// The relay says who asks (x-otto-from: phone, kindle, a machine's name, or hub). The user's own surfaces (the app,
// and the hub's Kindle pages) reach everything; a machine (or
// the hub's CLI) only what the service's `machines` lists: "METHOD /path" each, * standing for one path segment, e.g.
// machines = ["GET /api/artifacts", "POST /api/artifacts", "PATCH /api/artifacts/*"] (otto artifact), plus
// "GET /api/artifacts/*/versions/*" and "GET /a/*/*/download" for otto artifact get. None by default.
import http from 'node:http';
import https from 'node:https';

export interface Forward { url: URL; headers: Record<string, string>; machines: string[] }

/** Whether a machine may make this request of the service: its method and path match one of machines. */
export function machineMay(f: Forward, method: string, path: string): boolean {
  // An encoded slash or backslash could stand for a segment the patterns don't see.
  if (/%2f|%5c|\\/i.test(path)) return false;
  return f.machines.some(rule => {
    const [m, p] = rule.split(/\s+/, 2);
    if (m.toUpperCase() !== method.toUpperCase() || !p) return false;
    const re = new RegExp('^' + p.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+') + '/?$');
    return re.test(path);
  });
}

// Hop-by-hop headers, and the ones that name the caller's side of the link: not passed on.
const DROP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'host',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'cookie', 'authorization', 'x-otto-from']);

/** Serves /fwd/<name>/<rest> from the service named; false when the path isn't one (or names no service here). */
export function serveForward(req: http.IncomingMessage, res: http.ServerResponse, forwards: Record<string, Forward>, log = console.log): boolean {
  const u = new URL(req.url ?? '/', 'http://x');
  const m = u.pathname.match(/^\/fwd\/([a-z][a-z0-9-]{0,31})(\/.*)?$/);
  if (!m) return false;
  const f = forwards[m[1]];
  if (!f) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end(`no service called ${m[1]} here\n`), true;
  }
  const from = String(req.headers['x-otto-from'] ?? '');
  if (from !== 'phone' && from !== 'kindle' && !(from && machineMay(f, req.method ?? 'GET', m[2] ?? '/'))) {
    log(`forward ${m[1]}: refused ${req.method} ${m[2] ?? '/'} from ${from || 'someone unnamed'}`);
    res.writeHead(403, { 'content-type': 'text/plain' });
    return res.end(`${m[1]} here takes ${req.method} ${m[2] ?? '/'} from the app only (machines: [device.forward.${m[1]}] machines)\n`), true;
  }
  const base = f.url.pathname.replace(/\/$/, '');
  const target = new URL(base + (m[2] ?? '/') + u.search, f.url);
  const headers: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !DROP.has(k)) headers[k] = v;
  Object.assign(headers, f.headers, { host: target.host });
  const up = (target.protocol === 'https:' ? https : http).request(target, { method: req.method, headers }, r => {
    const out: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !DROP.has(k) && k !== 'set-cookie') out[k] = v;
    // A redirect within the service: as a path from the service's root, which the app takes as its own address for it
    // (http://<service>.otto-relay), so it stays on the app's way there.
    const loc = r.headers.location;
    if (loc) try {
      const l = new URL(loc, target);
      if (l.origin === target.origin) out.location = (l.pathname.startsWith(base) ? l.pathname.slice(base.length) || '/' : l.pathname) + l.search;
    } catch {}
    res.writeHead(r.statusCode ?? 502, out);
    r.pipe(res);
  });
  up.setTimeout(60_000, () => up.destroy(new Error(`no answer from ${m[1]} after 60 s`)));
  up.on('error', e => {
    log(`forward ${m[1]}: ${e.message}`);
    if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain' }); res.end(`${m[1]}: ${e.message}\n`); } else res.destroy();
  });
  res.on('close', () => { if (!res.writableFinished) up.destroy(); });
  req.pipe(up);
  return true;
}
