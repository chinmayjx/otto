// The phone's key: enrolled once on the pairing token, then a signed challenge each time; require_key turns the
// token alone away.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Tunnel } from '../tunnel.js';
import { PhoneKeys } from '../phone-keys.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-phone-keys-'));
const file = path.join(dir, 'phone-keys.json');
const tunnels: Tunnel[] = [];
after(() => { for (const t of tunnels) (t as any).server?.close?.(); fs.rmSync(dir, { recursive: true, force: true }); });

let port = 23000 + Math.floor(Math.random() * 500) * 2;
function start(requireKey: boolean): number {
  const t = new Tunnel('pair-token', () => {}, null, new PhoneKeys(file), requireKey);
  const p = port; port += 2;
  t.listen('127.0.0.1', p, p + 1);
  tunnels.push(t);
  return p;
}

// A P-256 key, as the Android Keystore makes: SPKI DER public half, SHA256withECDSA (DER) signatures.
const phone = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pub = phone.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

/** Says hello; answers a challenge with key's signature (of what the app is). Resolves with the relay's lines. */
function hello(p: number, first: string, signWith = phone.privateKey, app = 'io.example'): Promise<string[]> {
  return new Promise(resolve => {
    const lines: string[] = [];
    const s = net.connect(p, '127.0.0.1', () => s.write(first + '\n'));
    let buf = '';
    const done = () => { s.destroy(); resolve(lines); };
    s.on('data', d => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        lines.push(l);
        if (l.startsWith('challenge ')) {
          const sig = crypto.sign('sha256', Buffer.from(`otto-phone ${app} ${l.split(' ')[1]}`), signWith).toString('base64');
          s.write(`sig ${sig}\n`);
        } else if (l === 'ok' || l.startsWith('no')) setTimeout(done, 50);
      }
    });
    s.on('close', () => resolve(lines));
    setTimeout(done, 1500);
  });
}

test('an unknown key without the token is refused; with it, enrolled, then signed in', async () => {
  const p = start(false);
  await new Promise(r => setTimeout(r, 100));
  assert.match((await hello(p, `hello io.example - 3 ${pub}`)).join(), /no unknown key/);
  const lines = await hello(p, `hello io.example pair-token 3 ${pub}`);
  assert.match(lines[0], /^challenge \S+$/);
  assert.equal(lines[1], 'ok');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).keys.length, 1);
  // From now on the key alone.
  assert.deepEqual((await hello(p, `hello io.example - 3 ${pub}`)).slice(1), ['ok']);
});

test('a wrong signature, or one for another app, is refused', async () => {
  const p = start(false);
  await new Promise(r => setTimeout(r, 100));
  assert.match((await hello(p, `hello io.example - 3 ${pub}`, other.privateKey)).join(), /no bad signature/);
  assert.match((await hello(p, `hello io.other - 3 ${pub}`, phone.privateKey, 'io.example')).join(), /no bad signature/);
  assert.match((await hello(p, `hello io.example - 3 bm90LWEta2V5`)).join(), /no not a key/);
});

test('require_key: the token alone is turned away, a key still comes in', async () => {
  const p = start(true);
  await new Promise(r => setTimeout(r, 100));
  assert.match((await hello(p, 'hello io.example pair-token 2')).join(), /no a key, please/);
  assert.deepEqual((await hello(p, `hello io.example - 3 ${pub}`)).slice(1), ['ok']);
});

test('without require_key an older app comes in with the token, as before', async () => {
  const p = start(false);
  await new Promise(r => setTimeout(r, 100));
  const lines = await hello(p, 'hello io.example pair-token 2');
  assert.ok(!lines.some(l => l.startsWith('no')), lines.join());
});
