// A command run on this machine for the hub (`otto exec --device <this> -- <command>`): bash -lc, in the home folder
// or the folder given, with a time limit, and its output (capped) and exit code given back. Every run is logged here,
// one JSON line each, in ~/.local/state/otto/exec.log: when, who asked (the relay says: a device's name, or "hub"),
// the command and folder, how it ended, and how long it took.
//
// [device] exec = false turns it off on this machine.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expand } from './config.js';

const CAP = 512 * 1024; // of stdout, and of stderr
export const MAX_S = 600;
const LOG = path.join(os.homedir(), '.local/state/otto/exec.log');

export interface ExecResult {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  ms: number;
  cwd: string;
}

export function run(command: string, cwd: string | undefined, timeoutS: number, from: string): Promise<ExecResult> {
  const dir = expand(cwd || '~');
  if (!fs.existsSync(dir)) return Promise.reject(new Error(`no folder ${dir} on this machine`));
  const limit = Math.min(Math.max(1, timeoutS || 60), MAX_S);
  const started = Date.now();
  return new Promise(resolve => {
    // Its own process group, so a time limit stops what it started too.
    const p = spawn('bash', ['-lc', command], { cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, OTTO_EXEC_FROM: from } });
    const out: Buffer[] = [], err: Buffer[] = [];
    let outN = 0, errN = 0, truncated = false, timedOut = false;
    const take = (into: Buffer[], n: number, c: Buffer): number => {
      if (n >= CAP) { truncated = true; return n; }
      const part = c.subarray(0, CAP - n);
      if (part.length < c.length) truncated = true;
      into.push(part);
      return n + part.length;
    };
    p.stdout.on('data', (c: Buffer) => { outN = take(out, outN, c); });
    p.stderr.on('data', (c: Buffer) => { errN = take(err, errN, c); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-p.pid!, 'SIGTERM'); } catch {}
      setTimeout(() => { try { process.kill(-p.pid!, 'SIGKILL'); } catch {} }, 3000).unref();
    }, limit * 1000);
    const done = (code: number | null, signal: string | null) => {
      clearTimeout(timer);
      const r: ExecResult = {
        code, signal, timedOut, truncated, ms: Date.now() - started, cwd: dir.replace(os.homedir(), '~'),
        stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'),
      };
      log({ at: new Date(started).toISOString(), from, command, cwd: r.cwd, code, signal, timedOut, ms: r.ms });
      resolve(r);
    };
    p.on('error', e => { err.push(Buffer.from(String(e.message))); done(null, null); });
    p.on('close', (code, signal) => done(code, signal));
  });
}

function log(entry: Record<string, unknown>) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch {}
}
