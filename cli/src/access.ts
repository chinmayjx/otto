// The door's service token (Cloudflare Access): what a machine shows at wss://door.<domain> before its own key is
// checked, once the door is behind Access. It lives in ~/.config/otto/door-access (0600), beside the config, as
//   CF_ACCESS_CLIENT_ID=<id>.access
//   CF_ACCESS_CLIENT_SECRET=<secret>
// (OTTO_DOOR_ACCESS names another file). No file: no headers, as before the door had Access.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const accessFile = () =>
  process.env.OTTO_DOOR_ACCESS || path.join(path.dirname(process.env.OTTO_CONFIG || path.join(os.homedir(), '.config/otto/config.toml')), 'door-access');

/** The headers for a request to the door: Access's service-token pair, or none. */
export function accessHeaders(file = accessFile()): Record<string, string> {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return {}; }
  const v: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(CF_ACCESS_CLIENT_ID|CF_ACCESS_CLIENT_SECRET)\s*=\s*"?([^"\s]+)"?\s*$/);
    if (m) v[m[1]] = m[2];
  }
  if (!v.CF_ACCESS_CLIENT_ID || !v.CF_ACCESS_CLIENT_SECRET) throw new Error(`${file} should have CF_ACCESS_CLIENT_ID=… and CF_ACCESS_CLIENT_SECRET=…`);
  return { 'CF-Access-Client-Id': v.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': v.CF_ACCESS_CLIENT_SECRET };
}
