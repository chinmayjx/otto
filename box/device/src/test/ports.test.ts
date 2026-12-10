// Exposed ports on the machine's side: a pipe reaches a port only if this machine exposed it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { servePort } from '../ports.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-ports-test-'));
const file = path.join(dir, 'exposed.json');

/** A pipe's two ends: the side servePort gets, and the hub's. */
function pipe(): Promise<[net.Socket, net.Socket]> {
  return new Promise(resolve => {
    const srv = net.createServer(s => { srv.close(); resolve([s, client]); });
    let client: net.Socket;
    srv.listen(0, '127.0.0.1', () => { client = net.connect((srv.address() as net.AddressInfo).port, '127.0.0.1'); });
  });
}

test('a pipe to an exposed port reaches it; any other port is refused; other services are not its business', async () => {
  const echo = net.createServer(s => s.pipe(s));
  await new Promise<void>(r => echo.listen(0, '127.0.0.1', r));
  const port = (echo.address() as net.AddressInfo).port;
  const logs: string[] = [];

  assert.equal(servePort('sessions', null as unknown as net.Socket, file), false);

  // Not exposed (no list yet): refused, the pipe closed.
  let [mine, hubs] = await pipe();
  assert.equal(servePort(`port:${port}`, mine, file, l => logs.push(l)), true);
  await new Promise(r => hubs.on('close', r));
  assert.match(logs[0], new RegExp(`port ${port}, which this machine didn't expose`));

  // Exposed: the bytes go both ways.
  fs.writeFileSync(file, JSON.stringify({ exposed: { app: port } }));
  [mine, hubs] = await pipe();
  servePort(`port:${port}`, mine, file);
  hubs.write('hello');
  const got = await new Promise<string>(r => hubs.once('data', d => r(String(d))));
  assert.equal(got, 'hello');
  hubs.destroy();

  // Another port, with a list that doesn't have it: refused.
  [mine, hubs] = await pipe();
  servePort(`port:${port + 1}`, mine, file, () => {});
  await new Promise(r => hubs.on('close', r));
  echo.close();
});
