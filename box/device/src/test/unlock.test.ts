// The desktop's unlock (unlock.ts): only the phone asks; the first key it shows is kept, then only that one signs.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chatsServer } from '../chats.js';
import type { DeviceConfig } from '../config.js';
import { issueNonce, verify } from '../unlock.js';

function phoneKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const sign = (text: string) => crypto.sign('sha256', Buffer.from(text), privateKey).toString('base64');
  return { key, sign };
}

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'otto-unlock-')), 'unlock-key');

test('the first key is kept, then only it unlocks', () => {
  const file = tmpFile(), a = phoneKey(), b = phoneKey();
  let nonce = issueNonce();
  verify('mac', { nonce, key: a.key, sig: a.sign(`otto-unlock mac ${nonce}`) }, file);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), a.key);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  nonce = issueNonce();
  verify('mac', { nonce, key: a.key, sig: a.sign(`otto-unlock mac ${nonce}`) }, file);

  nonce = issueNonce();
  assert.throws(() => verify('mac', { nonce, key: b.key, sig: b.sign(`otto-unlock mac ${nonce}`) }, file),
    (e: any) => e.status === 409 && /another key/.test(e.message));
  assert.equal(fs.readFileSync(file, 'utf8').trim(), a.key);
});

test('a nonce is ours, used once, and the signature must be over this machine and it', () => {
  const file = tmpFile(), a = phoneKey();
  assert.throws(() => verify('mac', { nonce: 'made-up', key: a.key, sig: a.sign('otto-unlock mac made-up') }, file),
    (e: any) => e.status === 403);
  const nonce = issueNonce();
  assert.throws(() => verify('mac', { nonce, key: a.key, sig: a.sign(`otto-unlock other ${nonce}`) }, file),
    (e: any) => e.status === 403 && /signature/.test(e.message));
  assert.throws(() => verify('mac', { nonce, key: a.key, sig: a.sign(`otto-unlock mac ${nonce}`) }, file),
    (e: any) => e.status === 403 && /too old/.test(e.message)); // spent by the failed try
  assert.equal(fs.existsSync(file), false); // nothing enrolled by failures
  assert.throws(() => verify('mac', { nonce: 'x' }, file), (e: any) => e.status === 400);
});

function config(over: Partial<DeviceConfig>): DeviceConfig {
  return {
    name: 'mac', relay: 'hub', port: 9401, pipePort: 9402, token: null, tokenFile: '', keyFile: '',
    localPort: 9334, cwd: '/tmp', chats: true, exec: true, execFrom: [], files: true, terminal: true,
    terminalSession: 'phone', status: true, desktopVnc: '127.0.0.1:1', desktopPasswordFile: null, desktopUser: null,
    desktopDisplay: { w: 1080, h: 2160 }, botsPort: null, forward: {}, ...over,
  };
}

async function call(c: DeviceConfig, p: string, from?: string, body?: unknown) {
  const server = chatsServer(c, () => {});
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const port = (server.address() as AddressInfo).port;
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...(from ? { 'x-otto-from': from } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, text: await r.text() };
  } finally { server.close(); }
}

test('only the phone asks, and only of a Mac desktop', async () => {
  assert.equal((await call(config({}), '/desktop/lock')).status, 403);
  assert.equal((await call(config({}), '/desktop/lock', 'devbox')).status, 403);
  assert.equal((await call(config({}), '/desktop/unlock', 'hub', {})).status, 403);
  assert.equal((await call(config({ desktopDisplay: null }), '/desktop/lock', 'phone')).status, 404);
  const r = await call(config({}), '/desktop/lock', 'phone');
  assert.equal(r.status, 200);
  if (process.platform !== 'darwin') assert.equal(JSON.parse(r.text).locked, null); // no lock screen to read here
  assert.equal((await call(config({}), '/desktop/unlock', 'phone', { nonce: 'x', key: 'y', sig: 'z' })).status, 403);
});
