// A forwarded service: the app reaches all of it, a machine only what its `machines` lists.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { machineMay, serveForward, type Forward } from '../forward.js';

const rules = ['GET /api/artifacts', 'POST /api/artifacts', 'PATCH /api/artifacts/*', 'DELETE /api/artifacts/*'];
const f = (machines = rules): Forward => ({ url: new URL('http://127.0.0.1:1'), headers: {}, machines });

test('machineMay: method and path, * one segment', () => {
  assert.ok(machineMay(f(), 'GET', '/api/artifacts'));
  assert.ok(machineMay(f(), 'get', '/api/artifacts/'));
  assert.ok(machineMay(f(), 'PATCH', '/api/artifacts/abc_-1'));
  assert.ok(!machineMay(f(), 'PATCH', '/api/artifacts'));
  assert.ok(!machineMay(f(), 'PATCH', '/api/artifacts/a/b'));
  assert.ok(!machineMay(f(), 'GET', '/api/artifacts/abc'));
  assert.ok(!machineMay(f(), 'POST', '/api/artifacts/abc/data'));
  assert.ok(!machineMay(f(), 'PATCH', '/api/artifacts/a%2Fb'));
  assert.ok(!machineMay(f(), 'GET', '/api/artifactsX'));
  assert.ok(!machineMay(f([]), 'GET', '/api/artifacts'));
  assert.ok(!machineMay(f(['GET /a.b']), 'GET', '/aXb'));
});

test('machineMay: otto artifact get reads one version and its original file, nothing else', () => {
  const get = f([...rules, 'GET /api/artifacts/*/versions/*', 'GET /a/*/*/download']);
  assert.ok(machineMay(get, 'GET', '/api/artifacts/abc/versions/latest'));
  assert.ok(machineMay(get, 'GET', '/a/abc/v3/download'));
  assert.ok(!machineMay(get, 'GET', '/api/artifacts/abc'));
  assert.ok(!machineMay(get, 'GET', '/a/abc/v3'));
  assert.ok(!machineMay(get, 'GET', '/a/abc/v3/download/x'));
  assert.ok(!machineMay(get, 'DELETE', '/a/abc/v3/download'));
});

async function call(machines: string[], from: string | null, method: string, p: string) {
  const svc = http.createServer((req, res) => { res.writeHead(200); res.end(`${req.method} ${req.url} ${req.headers['x-otto-from'] ?? '-'}`); });
  await new Promise<void>(r => svc.listen(0, '127.0.0.1', r));
  const fwd = { svc: { url: new URL(`http://127.0.0.1:${(svc.address() as AddressInfo).port}`), headers: {}, machines } };
  const dev = http.createServer((req, res) => { if (!serveForward(req, res, fwd, () => {})) { res.writeHead(404); res.end(); } });
  await new Promise<void>(r => dev.listen(0, '127.0.0.1', r));
  try {
    const r = await fetch(`http://127.0.0.1:${(dev.address() as AddressInfo).port}${p}`, { method, headers: from ? { 'x-otto-from': from } : {} });
    return { status: r.status, text: await r.text() };
  } finally { svc.close(); dev.close(); }
}

test('the app reaches anything; a machine what machines lists; no one unnamed', async () => {
  assert.deepEqual(await call([], 'phone', 'DELETE', '/fwd/svc/x?y=1'), { status: 200, text: 'DELETE /x?y=1 -' });
  assert.equal((await call([], 'devbox', 'GET', '/fwd/svc/api/artifacts')).status, 403);
  assert.equal((await call(rules, 'devbox', 'GET', '/fwd/svc/api/artifacts?q=deck')).text, 'GET /api/artifacts?q=deck -');
  assert.equal((await call(rules, 'hub', 'POST', '/fwd/svc/api/artifacts/x/data')).status, 403);
  assert.equal((await call(rules, null, 'GET', '/fwd/svc/api/artifacts')).status, 403);
});
