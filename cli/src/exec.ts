// `otto exec --device <name> [--cwd DIR] [--timeout S] -- <command>`: a command run on another of the user's machines,
// through the hub (the relay's /devices/<name>/exec, answered by that machine's otto-device). Its output comes back on
// stdout and stderr, and otto exits with its exit code. The machine logs every run (~/.local/state/otto/exec.log).
import { type Config, OttoError, relay } from './lib.js';

type Out = (s: string) => void;

const USAGE = 'otto exec --device <name> [--cwd DIR] [--timeout SECONDS] -- <command>';

export async function exec(config: Config, argv: string[], out: Out) {
  const opts: Record<string, string> = {};
  let i = 0;
  for (; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--') { i++; break; }
    const m = x.match(/^--(device|cwd|timeout)(?:=(.*))?$/s);
    if (!m) break; // the command starts here (no "--" before it)
    opts[m[1]] = m[2] ?? argv[++i];
  }
  const words = argv.slice(i);
  const command = words.length === 1 ? words[0] : words.map(quote).join(' ');
  if (!opts.device || !command.trim()) throw new OttoError(USAGE);

  const body: Record<string, unknown> = { command };
  if (opts.cwd) body.cwd = opts.cwd;
  if (opts.timeout) body.timeout = Number(opts.timeout);
  const r = await (await relay(config, 'POST', `/devices/${encodeURIComponent(opts.device)}/exec`, body)).json() as {
    code: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string; truncated: boolean; ms: number;
  };
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.truncated) process.stderr.write(`otto: the output was cut short (512 KB of each)\n`);
  if (r.timedOut) process.stderr.write(`otto: stopped after ${Math.round(r.ms / 1000)} s (--timeout to allow more, up to 600)\n`);
  else if (r.signal) process.stderr.write(`otto: ended by ${r.signal}\n`);
  process.exitCode = r.timedOut ? 124 : r.code ?? 1;
  void out;
}

/** A word as the shell would take it back: quoted when it has to be. */
function quote(w: string): string {
  return /^[\w@%+=:,./~-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
}
