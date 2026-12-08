// The terminal component: a terminal on this machine, attached to a tmux session, over a WebSocket (what the app's
// Terminal section speaks, web/terminal.js). Each connection is one tmux client on a pty of its own
// (`tmux new-session -A -s <session>`); closing the socket hangs up that client, and the session stays.
//
// Frames: binary is terminal bytes, both ways. Text frames: {"cols", "rows"} sets the size; {"op": "list"} and
// {"op": "select", "target": "session:@id"} list the tmux windows and switch this client to one, answered with
// {"op": "windows", windows: [{id, target, name, command, group, title, session}], current}.
//
// The pty comes from Python's pty module (a small helper, below), so nothing native has to be built: python3 and tmux
// are all it needs. [device] terminal = false turns it off; [device] terminal_session names the session ("phone").
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WebSocket } from 'ws';

// stdin → the pty, the pty → stdout, "cols rows" lines on fd 3 → its size. The tmux client's pid goes out first, on
// stderr, so its windows can be told apart from other clients'.
const HELPER = `
import os, pty, sys, select, fcntl, termios, struct, signal
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
os.write(2, b"pid %d\\n" % pid)
def size(c, r):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    try: os.kill(pid, signal.SIGWINCH)
    except OSError: pass
def put(f, d):
    while d:
        try: d = d[os.write(f, d):]
        except InterruptedError: pass
size(80, 24)
ins, ctl = [fd, 0, 3], b""
try:
    while True:
        r = select.select(ins, [], [])[0]
        if fd in r:
            try: d = os.read(fd, 65536)
            except OSError: break
            if not d: break
            put(1, d)
        if 0 in r:
            d = os.read(0, 65536)
            if not d: break
            put(fd, d)
        if 3 in r:
            d = os.read(3, 4096)
            if not d: ins.remove(3); continue
            ctl += d
            while b"\\n" in ctl:
                line, ctl = ctl.split(b"\\n", 1)
                try:
                    c, n = (int(x) for x in line.split())
                    if 2 <= c <= 500 and 1 <= n <= 500: size(c, n)
                except ValueError: pass
finally:
    os.close(fd)
    try:
        os.kill(pid, signal.SIGHUP)
        os.waitpid(pid, 0)
    except OSError: pass
`;

// Between the fields of tmux's -F output: printable, since tmux 3.5 and later turn a tab into "_".
const SEP = '|:|';

const tmux = (...args: string[]) => new Promise<string>((resolve, reject) =>
  execFile('tmux', args, { timeout: 3000, encoding: 'utf8' }, (e, out) => (e ? reject(e) : resolve(out.replace(/\n$/, '')))));

/** One terminal, for one WebSocket. */
export function attachTerminal(ws: WebSocket, session: string, log = console.log) {
  const env: NodeJS.ProcessEnv = { ...process.env, TERM: 'xterm-256color' };
  delete env.TMUX;
  delete env.TMUX_PANE;
  const p: ChildProcess = spawn('python3', ['-c', HELPER, 'tmux', 'new-session', '-A', '-s', session, '-c', os.homedir(),
    ';', 'set-option', '-t', session, 'mouse', 'on'], { cwd: os.homedir(), env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  const ctl = p.stdio[3] as NodeJS.WritableStream;
  let clientPid = 0, err = '';
  p.stderr!.on('data', (d: Buffer) => {
    err += d.toString();
    const m = /^pid (\d+)$/m.exec(err);
    if (m && !clientPid) clientPid = Number(m[1]);
  });
  p.stdout!.on('data', (d: Buffer) => { if (ws.readyState === ws.OPEN) ws.send(d, { binary: true }); });
  p.on('error', e => { log(`terminal: ${e.message}`); ws.close(1011, 'no terminal here'); });
  p.on('close', () => ws.close());
  ctl.on('error', () => {});
  p.stdin!.on('error', () => {});

  ws.on('message', async (data: Buffer, binary: boolean) => {
    if (binary) return void p.stdin!.write(data);
    let msg: any;
    try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.op === 'list' || msg.op === 'select') return void ws.send(JSON.stringify(await windows(clientPid, msg)));
    const cols = Number(msg.cols), rows = Number(msg.rows);
    if (Number.isInteger(cols) && Number.isInteger(rows)) ctl.write(`${cols} ${rows}\n`);
  });
  ws.on('close', () => { p.stdin!.end(); setTimeout(() => p.kill(), 2000).unref(); });
  // Keeps the hub's and tailscale's idle timers from dropping a quiet terminal.
  const ping = setInterval(() => { if (ws.readyState === ws.OPEN) ws.ping(); }, 30_000);
  ws.on('close', () => clearInterval(ping));
}

/** The tmux windows, for the app's picker; with select, this client switched to one first. */
async function windows(clientPid: number, msg: any) {
  try {
    const current = async () => {
      for (let i = 0; i < 20; i++) {
        const rows = (await tmux('list-clients', '-F', ['#{client_pid}', '#{client_tty}', '#{session_name}:#{window_id}'].join(SEP))).split('\n');
        const mine = rows.map(r => r.split(SEP)).find(r => Number(r[0]) === clientPid);
        if (mine) return { tty: mine[1], target: mine[2] };
        await new Promise(r => setTimeout(r, 50));
      }
      return null;
    };
    let cur = await current();
    const rows = await tmux('list-windows', '-a', '-F', ['#{session_name}', '#{window_id}', '#{window_name}', '#{pane_current_command}', '#{@ccm_session}'].join(SEP));
    const titles = new Map<string, string>();
    const list = rows.split('\n').filter(Boolean).map(line => {
      const [session, id, name, command, owner] = line.split(SEP);
      const group = owner ? `claude:${owner}` : session.startsWith('rcf-') ? 'remote' : `tmux:${session}`;
      if (!titles.has(group)) titles.set(group, owner ? chatTitle(owner) : group === 'remote' ? 'Claude remote control' : session);
      return { id, target: `${session}:${id}`, name, command, group, title: titles.get(group)!, session };
    });
    if (msg.op === 'select' && typeof msg.target === 'string' && cur && list.some(w => w.target === msg.target)) {
      await tmux('switch-client', '-c', cur.tty, '-t', msg.target);
      cur = { ...cur, target: msg.target };
    }
    return { op: 'windows', windows: list, current: list.find(w => w.target === cur?.target)?.target ?? '' };
  } catch {
    return { op: 'windows', error: 'Could not list terminals' };
  }
}

/** A Claude chat's title: its first prompt, cut at 40 characters. */
function chatTitle(session: string): string {
  if (!/^[\w-]+$/.test(session)) return 'Claude';
  const projects = path.join(os.homedir(), '.claude/projects');
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(projects); } catch { return 'Claude'; }
  for (const d of dirs) {
    let text: string;
    try { text = fs.readFileSync(path.join(projects, d, `${session}.jsonl`), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      const t = e.type === 'queue-operation' && e.operation === 'enqueue' ? e.content : e.type === 'user' ? e.message?.content : null;
      if (typeof t !== 'string' || t.trimStart().startsWith('<') || t.startsWith('This session is being continued')) continue;
      const first = t.split('\n').map(s => s.trim()).find(Boolean);
      if (first) return first.length > 40 ? first.slice(0, 40).replace(/\s+\S*$/, '') + '…' : first;
    }
  }
  return 'Claude';
}
