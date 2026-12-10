// The phones' keys: each Otto app makes a key pair in the Android Keystore (it never leaves the phone) and enrolls
// its public half once, with the pairing token; from then on its tunnel signs the relay's challenge with it. Kept in
// [phone] keys_file (0600): {"keys": [{"id", "app", "key": "<SPKI DER, base64>", "added", "address"}]}.
//
// [phone] require_key = true then turns away an app that comes with the token alone (an older app, or a copied
// token): once every phone in use has enrolled, the token only lets a new phone in, and can be changed or removed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface PhoneKey { id: string; app: string; key: string; added: string; address?: string }

const MAX = 10;

export class PhoneKeys {
  private keys: PhoneKey[] = [];

  constructor(private file: string | null) {
    if (!file) return;
    try { this.keys = JSON.parse(fs.readFileSync(file, 'utf8')).keys ?? []; } catch (e: any) {
      if (e.code !== 'ENOENT') throw new Error(`${file}: ${e.message}`);
    }
  }

  has(key: string): boolean { return this.keys.some(k => k.key === key); }

  list(): PhoneKey[] { return this.keys.map(k => ({ ...k })); }

  /** Keeps a phone's key (an app that came with the token); the oldest goes past MAX. */
  enroll(app: string, key: string, address?: string): PhoneKey {
    const k: PhoneKey = { id: crypto.createHash('sha256').update(key).digest('hex').slice(0, 12), app, key, added: new Date().toISOString(), address };
    this.keys = [...this.keys.filter(x => x.key !== key), k].slice(-MAX);
    this.save();
    return k;
  }

  remove(id: string): boolean {
    const n = this.keys.length;
    this.keys = this.keys.filter(k => k.id !== id);
    if (this.keys.length === n) return false;
    this.save();
    return true;
  }

  private save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ keys: this.keys }, null, 1) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

/** Whether sig is key's signature of what an app signs for its tunnel. */
export function signedHello(key: crypto.KeyObject, app: string, nonce: string, sig: string): boolean {
  try {
    const data = Buffer.from(`otto-phone ${app} ${nonce}`);
    return crypto.verify(key.asymmetricKeyType === 'ed25519' ? null : 'sha256', data, key, Buffer.from(sig, 'base64'));
  } catch { return false; }
}
