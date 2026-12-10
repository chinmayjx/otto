// Who may run commands on a machine (otto exec): any machine the relay names, unless exec = false there.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { chatsServer } from '../chats.js';
import type { DeviceConfig } from '../config.js';

function config(over: Partial<DeviceConfig>): DeviceConfig {
  return {
    name: 'lenovo', relay: 'hub', port: 9401, pipePort: 9402, token: null, tokenFile: '', keyFile: '',
    localPort: 9334, cwd: '/tmp', chats: true, exec: true, files: true, terminal: true,
    terminalSession: 'phone', status: true, desktopVnc: null, desktopPasswordFile: null, desktopUser: null,
    desktopDisplay: null, botsPort: null, forward: {}, ...over,
  };
}

async function exec(c: DeviceConfig, from?: string) {
  const server = chatsServer(c, () => {});
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const port = (server.address() as AddressInfo).port;
    const r = await fetch(`http://127.0.0.1:${port}/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(from ? { 'x-otto-from': from } : {}) },
      body: JSON.stringify({ command: 'echo hi' }),
    });
    return { status: r.status, text: await r.text() };
  } finally { server.close(); }
}

test('it takes any machine the relay names: itself, another, the hub', async () => {
  for (const from of ['lenovo', 'devbox', 'clpt2401', 'hub']) {
    const r = await exec(config({}), from);
    assert.equal(r.status, 200, from);
    assert.equal(JSON.parse(r.text).stdout, 'hi\n');
  }
});

test('a caller the relay didn\'t name is refused', async () => {
  assert.equal((await exec(config({}))).status, 403);
});

test('exec = false refuses everyone', async () => {
  assert.equal((await exec(config({ exec: false }), 'devbox')).status, 403);
  assert.equal((await exec(config({ exec: false }), 'lenovo')).status, 403);
});
