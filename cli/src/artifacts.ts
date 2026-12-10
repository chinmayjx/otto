// otto artifact: publish files for the user to the artifact hub, through the Otto hub, from any machine: the machine
// that serves "artifacts" ([device.forward.artifacts] on the hub's host) passes the requests on, and lets machines make
// the ones its `machines` lists (box/device/src/forward.ts). Nothing but the machine's link is needed.
//
//   otto artifact publish <file> [--title T] [--description D]   a new artifact; prints its markdown link
//   otto artifact publish <file> --artifact <id> [--note N]       the next version of one
//   otto artifact list [query]
//   otto artifact share <id> | unshare <id>
//   otto artifact rm <id>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Config, OttoError, relay } from './lib.js';

type Args = Record<string, any> & { _: string[] };
type Out = (s: string) => void;

const USAGE = `otto artifact publish <file> [--title T] [--description D] [--artifact ID] [--note N]
otto artifact list [query] | share <id> | unshare <id> | rm <id>`;

/** The machine that serves the artifact hub, online: its fwd path. */
async function base(config: Config): Promise<string> {
  const { devices } = await (await relay(config, 'GET', '/devices')).json() as { devices: any[] };
  const d = devices.find(x => x.state === 'online' && x.info?.serves?.includes('artifacts'))
    ?? devices.find(x => x.info?.serves?.includes('artifacts'));
  if (!d) throw new OttoError('no machine on the hub serves the artifact hub ([device.forward.artifacts] on the hub\'s host)');
  return `/devices/${encodeURIComponent(d.name)}/fwd/artifacts`;
}

async function call(config: Config, method: string, p: string, init: { body?: BodyInit; type?: string } = {}): Promise<any> {
  const at = await base(config);
  let r: Response;
  try {
    r = await fetch(config.relay + at + p, {
      method, body: init.body, headers: init.type ? { 'content-type': init.type } : {},
      signal: AbortSignal.timeout(300_000),
    });
  } catch (e: any) {
    throw new OttoError(`can't reach the hub (${config.relay}): ${e.message}`);
  }
  const text = await r.text();
  if (!r.ok) throw new OttoError(`artifact: ${method} ${p}: ${r.status} ${text.trim().slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

export async function artifact(config: Config, a: Args, out: Out) {
  const [cmd, arg] = a._;
  switch (cmd) {
    case 'publish': {
      if (!arg) throw new OttoError(USAGE);
      const file = path.resolve(arg);
      if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new OttoError(`no such file: ${arg}`);
      const form = new FormData();
      const session = process.env.CLAUDE_CODE_SESSION_ID;
      const fields: Record<string, unknown> = {
        title: a.title ?? a.t, description: a.description ?? a.d, artifact_id: a.artifact ?? a.a, note: a.note ?? a.n,
        source: `${session ? `claude-code ${session}` : 'otto'} on ${os.hostname()}`,
      };
      for (const [k, v] of Object.entries(fields)) if (v && v !== true) form.set(k, String(v));
      form.set('file', new Blob([fs.readFileSync(file)]), path.basename(file));
      // FormData as a body: fetch sets the multipart type and boundary itself.
      const r = await call(config, 'POST', '/api/artifacts', { body: form });
      if (r.preview === 'failed') process.stderr.write('warning: no preview (rendering service unreachable); the file is published\n');
      out(r.markdown);
      process.stderr.write(`artifact_id: ${r.artifact_id}  (pass --artifact ${r.artifact_id} to publish the next version)\n`);
      return;
    }
    case 'list': {
      const q = arg ? `?q=${encodeURIComponent(arg)}` : '';
      for (const x of await call(config, 'GET', `/api/artifacts${q}`)) {
        out(`${x.artifact_id}  v${x.versions}  ${String(x.type).padEnd(8)}${x.public ? ' shared' : ''}  ${x.title}`);
      }
      return;
    }
    case 'share':
    case 'unshare': {
      if (!arg) throw new OttoError(USAGE);
      const r = await call(config, 'PATCH', `/api/artifacts/${encodeURIComponent(arg)}`,
        { body: JSON.stringify({ public: cmd === 'share' }), type: 'application/json' });
      out(r?.latest?.share_url || `${arg} is private`);
      return;
    }
    case 'rm': {
      if (!arg) throw new OttoError(USAGE);
      out(JSON.stringify(await call(config, 'DELETE', `/api/artifacts/${encodeURIComponent(arg)}`)));
      return;
    }
    default:
      throw new OttoError(USAGE);
  }
}
