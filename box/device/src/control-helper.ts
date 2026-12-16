// A backend's helper (control.ts): a process that stays up between requests, as its refs stand for things it holds. It's
// given the first ref to use as its last argument, and answers {id, op, …}, a line of JSON each, with {id, text, png?,
// next?} or {id, error, status}; next: the next ref not yet given out.
import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { type Answer, failed, firstRef, saveRef } from './control.js';

/** How long the helper is kept with nothing asked: its refs go with it. */
const IDLE_MS = 30 * 60_000;
const ANSWER_MS = 60_000;

/** The helper, started when first asked and ended when idle; one request at a time. */
export class Helper {
  private child: ChildProcess | null = null;
  private waiting = new Map<number, { resolve: (a: any) => void; reject: (e: Error) => void }>();
  private n = 0;
  private idle: NodeJS.Timeout | null = null;

  /** check throws when the command can't run here, saying what's missing. */
  constructor(private command: string, private check: () => void = () => {}, private args: string[] = []) {}

  async ask(op: string, q: Record<string, unknown> = {}): Promise<Answer> {
    const child = this.child ?? this.start();
    const id = ++this.n;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.child?.stdin!.end(), IDLE_MS);
    this.idle.unref();
    let timer: NodeJS.Timeout;
    const r = await new Promise<any>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      timer = setTimeout(() => {
        reject(failed(504, `no answer in ${ANSWER_MS / 1000} s: the app may be hung`));
        child.kill();
      }, ANSWER_MS);
      child.stdin!.write(JSON.stringify({ ...q, op, id }) + '\n');
    }).finally(() => { clearTimeout(timer); this.waiting.delete(id); });
    if (r.error) throw failed(r.status ?? 502, r.error);
    if (r.next) saveRef(r.next);
    return { text: r.text, ...(r.png ? { png: r.png } : {}) };
  }

  private start(): ChildProcess {
    this.check();
    const child = spawn(this.command, [...this.args, String(firstRef())], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.child = child;
    const name = path.basename(this.command);
    const gone = (why: string) => {
      if (this.child === child) this.child = null;
      for (const w of this.waiting.values()) w.reject(failed(502, why));
    };
    child.on('error', e => gone(`${name}: ${e.message}`));
    child.on('exit', (code, signal) => gone(`${name} ended (${signal ?? code}) before it answered: try again`));
    child.stdin!.on('error', () => {});
    readline.createInterface({ input: child.stdout! }).on('line', l => {
      try { const r = JSON.parse(l); this.waiting.get(r.id)?.resolve(r); } catch {}
    });
    return child;
  }

  end() { this.child?.stdin!.end(); }
}
