// Unlocking a Mac's lock screen from the phone, with the desktop page's Unlock button. The Mac's password stays on the
// Mac (the one the desktop already logs in with, [device.desktop] password_file); what the phone proves is that it's
// the owner's phone, unlocked (no fingerprint is asked for: the phone's own lock is the proof it's in their hand):
//
//   GET  /desktop/lock     {locked, nonce?, enrolled}   whether the Mac's screen is locked; when it is, a one-time
//                                                       nonce to sign (60 s)
//   POST /desktop/unlock   {nonce, key, sig}            sig: SHA256withECDSA over "otto-unlock <machine> <nonce>" by
//                                                       the phone's unlock key, a Keystore key that never leaves
//                                                       the phone; key: its SPKI, base64
//
// Only the phone may ask (x-otto-from: phone, which the hub sets for the app's requests, the app having signed in with
// its own device key). The first unlock key the phone shows is kept (unlockKeyFile()) and from then on it's the only
// one: the hub's word that a request is the phone's isn't enough by itself. A new phone (or Otto reinstalled there, or
// the app's key made again, as from stable 93's fingerprint key to the one without) needs the file deleted on the Mac
// first.
//
// The unlock types the password into the desktop's session with the Mac (desktop.ts), as a viewer would, then Return,
// and waits for the Mac to say it's unlocked.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configPath, expand } from './config.js';
import { session, type DesktopConfig } from './desktop.js';

/**
 * Where the phone's unlock key is kept: beside the device's config, one for each (a machine on a dev hub as well as the
 * real one has two, and each phone app its own key): config.toml's is unlock-key, dev.toml's dev-unlock-key.
 */
export function unlockKeyFile(): string {
  const config = configPath(), name = path.basename(config, '.toml');
  return path.join(path.dirname(config), name === 'config' ? 'unlock-key' : `${name}-unlock-key`);
}
const NONCE_MS = 60_000;

const nonces = new Map<string, number>(); // nonce → when it lapses

/** Whether the Mac's screen is locked; null off a Mac, or when it can't tell. */
export function locked(): Promise<boolean | null> {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  return new Promise(resolve => {
    execFile('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a'], { timeout: 5000, maxBuffer: 4 << 20 }, (e, out) => {
      if (e) return resolve(null);
      resolve(/<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(out));
    });
  });
}

export function enrolledKey(file = unlockKeyFile()): string | null {
  try { return fs.readFileSync(file, 'utf8').trim() || null; } catch { return null; }
}

/** GET /desktop/lock's answer. */
export async function lockState(): Promise<{ locked: boolean | null; nonce?: string; enrolled: boolean }> {
  const l = await locked();
  const enrolled = !!enrolledKey();
  if (!l) return { locked: l, enrolled };
  const now = Date.now();
  for (const [n, until] of nonces) if (until < now) nonces.delete(n);
  const nonce = crypto.randomBytes(18).toString('base64url');
  nonces.set(nonce, now + NONCE_MS);
  return { locked: true, nonce, enrolled };
}

/**
 * Checks an unlock request: the nonce one of ours and unused, the key the enrolled one (or, with none yet, enrolled
 * now), the signature its. Throws with a reason (status: 403 or 409) otherwise.
 */
export function verify(machine: string, body: { nonce?: unknown; key?: unknown; sig?: unknown }, file = unlockKeyFile()): void {
  const { nonce, key, sig } = body;
  if (typeof nonce !== 'string' || typeof key !== 'string' || typeof sig !== 'string') throw status(400, 'nonce, key and sig, please');
  const until = nonces.get(nonce);
  nonces.delete(nonce);
  if (!until || until < Date.now()) throw status(403, 'that unlock request is too old: try again');
  let pub: crypto.KeyObject;
  try { pub = crypto.createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }); } catch { throw status(400, 'the key is not a public key'); }
  const ok = crypto.verify('sha256', Buffer.from(`otto-unlock ${machine} ${nonce}`), pub, Buffer.from(sig, 'base64'));
  if (!ok) throw status(403, "the phone's signature doesn't check out");
  const enrolled = enrolledKey(file);
  if (enrolled && enrolled !== key) {
    throw status(409, `${machine} unlocks with another key (the phone's was made again: a new phone, or Otto reinstalled). To use this one, delete ${file.replace(os.homedir(), '~')} on ${machine}, then unlock again`);
  }
  if (!enrolled) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, key + '\n', { mode: 0o600 });
  }
}

/**
 * Types the password at the lock screen and waits for the Mac to be unlocked: up to waitMs, then once more, slower.
 * The first try can miss: the display asleep, its first keys are lost while it wakes, or the field holds what an
 * earlier try left. So each try wakes the screen, waits for the field, empties it, and only then types; and the Mac is
 * asked again whether it's locked before the second, so the password is never typed into an unlocked desktop.
 */
export async function unlock(c: DesktopConfig, log: (s: string) => void, waitMs = 6000): Promise<boolean> {
  if (!c.passwordFile) throw status(409, 'no password to type: set [device.desktop] password_file');
  const password = fs.readFileSync(expand(c.passwordFile), 'utf8').replace(/\r?\n$/, '');
  const s = await session(c, log);
  const key = (sym: number, down: boolean) => {
    const m = Buffer.alloc(8);
    m[0] = 4; // KeyEvent
    m[1] = down ? 1 : 0;
    m.writeUInt32BE(sym, 4);
    s.up.write(m);
  };
  const tap = (sym: number) => { key(sym, true); key(sym, false); };
  for (const [n, wake] of WAKE_MS.entries()) {
    if (n > 0) {
      if ((await locked()) !== true) return true;
      log(`unlock: still locked after ${waitMs} ms: trying once more`);
    }
    // A key first, to wake the display and bring up the password field; the field emptied; then the password, as
    // the app types text.
    tap(SHIFT);
    await sleep(wake);
    for (let i = 0; i < CLEAR; i++) tap(BACKSPACE);
    await sleep(150);
    for (const ch of password) tap(keysym(ch.codePointAt(0)!));
    tap(RETURN);
    s.keepWarm();
    for (const until = Date.now() + waitMs; Date.now() < until;) {
      await sleep(400);
      if ((await locked()) === false) return true;
    }
  }
  return false;
}

// How long each try gives the screen to wake and show the field, by the test's clock when it sets one
const WAKE_MS = process.env.OTTO_UNLOCK_WAKE_MS ? process.env.OTTO_UNLOCK_WAKE_MS.split(',').map(Number) : [1200, 3000];
const CLEAR = 48;

const SHIFT = 0xffe1, RETURN = 0xff0d, BACKSPACE = 0xff08;

/** X11 keysym for a character: Latin-1 as itself, the rest as Unicode keysyms (what noVNC sends for them). */
function keysym(cp: number): number {
  return cp < 0x100 ? cp : 0x01000000 + cp;
}

function sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }

function status(code: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status: code });
}

/** Test hook: a nonce as lockState would hand out. */
export function issueNonce(): string {
  const nonce = crypto.randomBytes(18).toString('base64url');
  nonces.set(nonce, Date.now() + NONCE_MS);
  return nonce;
}
