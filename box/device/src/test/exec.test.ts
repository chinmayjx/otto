// Who may run commands on a machine (otto exec): itself, the hub's CLI when it is the hub, and its exec_from.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { chatsServer } from '../chats.js';
import type { DeviceConfig } from '../config.js';

function config(over: Partial<DeviceConfig>): DeviceConfig {
  return {
    name: 'lenovo', relay: 'hub', port: 9401, pipePort: 9402, token: null, tokenFile: '', keyFile: '',
    localPort: 9334, cwd: '/tmp', chats: true, exec: true, execFrom: [], files: true, terminal: true,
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

test('a machine takes no one else\'s commands by default', async () => {
  const r = await exec(config({}), 'devbox');
  assert.equal(r.status, 403);
  assert.match(r.text, /add "devbox" to exec_from/);
});

test('it takes its own, and those in exec_from', async () => {
  assert.equal((await exec(config({}), 'lenovo')).status, 200);
  const r = await exec(config({ execFrom: ['devbox'] }), 'devbox');
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.text).stdout, 'hi\n');
  assert.equal((await exec(config({ execFrom: ['devbox'] }), 'clpt2401')).status, 403);
});

test('the hub\'s CLI only where this machine is the hub', async () => {
  assert.equal((await exec(config({}), 'hub')).status, 403);
  assert.equal((await exec(config({ localPort: null }), 'hub')).status, 200);
});

test('a caller the relay didn\'t name is refused', async () => {
  assert.equal((await exec(config({ execFrom: ['devbox'] })) ).status, 403);
});

test('exec = false refuses everyone', async () => {
  assert.equal((await exec(config({ exec: false, execFrom: ['devbox'] }), 'devbox')).status, 403);
});
