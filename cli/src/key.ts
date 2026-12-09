// A machine's key on the Otto hub: an Ed25519 key it makes once and keeps (PKCS#8 PEM, readable by its user only).
// The hub keeps only the public half (SPKI DER, base64, as the tunnel's lines carry it); each link, the machine signs
// the hub's challenge with the private half (box/relay/src/tunnel.ts). Nothing secret ever goes to the hub.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** The key in file, made (and written, 0600) if there's none yet. */
export function deviceKey(file: string): crypto.KeyObject {
  try { return crypto.createPrivateKey(fs.readFileSync(file)); } catch (e: any) {
    if (e.code !== 'ENOENT') throw new Error(`${file}: ${e.message}`);
  }
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return privateKey;
}

/** The public half, as the tunnel's lines carry it. */
export function publicB64(key: crypto.KeyObject): string {
  return crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
}

/** The answer to the hub's challenge: the key's signature of "otto-link <name> <nonce>". */
export function signLink(key: crypto.KeyObject, name: string, nonce: string): string {
  return crypto.sign(key.asymmetricKeyType === 'ed25519' ? null : 'sha256', Buffer.from(`otto-link ${name} ${nonce}`), key).toString('base64');
}

/** The six digits the hub and the phone show for a key (the same, it's the same machine). */
export function checkDigits(pub: string): string {
  const n = parseInt(crypto.createHash('sha256').update(pub).digest('hex').slice(0, 12), 16) % 1_000_000;
  const d = String(n).padStart(6, '0');
  return `${d.slice(0, 3)} ${d.slice(3)}`;
}
