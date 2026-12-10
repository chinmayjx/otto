// `otto expose`: a port on this machine at a web address of its own, through the hub.
//
// `otto expose 8787 --name ink` asks the hub for the name "ink"; the hub keeps which machine and port it stands for
// (box/relay/src/expose.ts) and from then on serves https://ink.<domain> from 127.0.0.1:8787 here, over this
// machine's link, behind the hub's login. Without --name the name is "<machine>-<port>". A name is the first
// machine's to ask for it: another machine is refused, and this one asking again moves it to the new port.
//
// Only this machine opens its ports: the hub asks for a "port:<n>" pipe and otto-device connects it to the port only
// if this machine exposed it (the list here, beside the config: exposed.json, or <config>.exposed.json for another
// config, so a second device on the machine keeps its own). The hub can't reach any other port.
import fs from 'node:fs';
import path from 'node:path';
import { type Config, configFile, OttoError, relay } from './lib.js';

type Out = (s: string) => void;
interface Args { _: string[]; [k: string]: any }

/** A name a machine may ask for: one DNS label, lowercase. */
export const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** This machine's list of exposed ports (name → port), beside its config. */
export function exposedFile(config = configFile()): string {
  const base = path.basename(config).replace(/\.toml$/, '');
  return path.join(path.dirname(config), base === 'config' ? 'exposed.json' : `${base}.exposed.json`);
}

export function readExposed(file = exposedFile()): Record<string, number> {
  try {
    const all = JSON.parse(fs.readFileSync(file, 'utf8')).exposed ?? {};
    return Object.fromEntries(Object.entries(all).filter(([k, v]) => NAME.test(k) && Number.isInteger(v))) as Record<string, number>;
  } catch { return {}; }
}

function writeExposed(all: Record<string, number>, file = exposedFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ exposed: all }, null, 1) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Whether this machine exposed the port: otto-device asks on each pipe the hub opens to it. */
export function isExposed(port: number, file = exposedFile()): boolean {
  return Object.values(readExposed(file)).includes(port);
}

export interface Exposed { name: string; device: string; port: number; added: string; url: string | null; online?: boolean }

export async function expose(config: Config, a: Args, out: Out) {
  if (a.list || a._[0] === 'list') return list(config, a, out);
  const port = Number(a._[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new OttoError('otto expose <port> [--name N]: a port, 1 to 65535');
  // On a machine, its link says which one it is; on the hub's own host, its [device] (the same config: the same
  // otto-device, so the same list of exposed ports).
  if (!config.machine) throw new OttoError('otto expose runs on a machine linked to the hub (otto setup): this one has no [device]');
  const name = a.name === undefined ? undefined : String(a.name).toLowerCase();
  if (name !== undefined && !NAME.test(name)) throw new OttoError(`"${a.name}": a name is lowercase letters, digits and dashes (one word of a web address)`);
  const e: Exposed = await (await relay(config, 'POST', '/expose', { port, ...(name ? { name } : {}), ...(config.device ? {} : { device: config.machine }) })).json();
  const all = readExposed();
  for (const [k, v] of Object.entries(all)) if (k === e.name && v !== port) delete all[k];
  all[e.name] = port;
  writeExposed(all);
  out(`${e.url ?? e.name}  →  port ${port} here${e.url ? '' : ' (the hub has no domain set: [expose] domain)'}`);
}

export async function unexpose(config: Config, a: Args, out: Out) {
  const name = String(a._[0] ?? '').toLowerCase();
  if (!NAME.test(name)) throw new OttoError('otto unexpose <name>');
  await relay(config, 'DELETE', `/expose/${name}`);
  const all = readExposed();
  if (name in all) { delete all[name]; writeExposed(all); }
  out(`${name}: no longer exposed`);
}

async function list(config: Config, a: Args, out: Out) {
  const all: Exposed[] = (await (await relay(config, 'GET', '/expose')).json()).exposed;
  if (a.json) return out(JSON.stringify(all, null, 1));
  if (!all.length) return out('nothing exposed (otto expose <port> on a machine)');
  const w = Math.max(...all.map(e => (e.url ?? e.name).length));
  for (const e of all) out(`${(e.url ?? e.name).padEnd(w)}  ${e.device}:${e.port}${e.online === false ? '  (offline)' : ''}`);
}
