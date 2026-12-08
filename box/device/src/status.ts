// The status component: how this machine is doing, as one JSON shape on every platform (GET /status), the shape the
// app's Status section draws:
//
//   {time, host, os, cpu: {pct, cores, load: [1, 5, 15 min]}, mem: {total, used, swap_used}, disks: [{mount, total,
//    used}], uptime_s, claude_chats, top: [{name, bytes, count}], battery: {pct, charging} | null,
//    temps: [{name, c}], history: [[time, cpu %, mem %], …]}   (bytes, seconds; history: the last 30 minutes)
//
// CPU comes from os.cpus() everywhere; memory from /proc/meminfo on Linux and vm_stat on macOS; the battery from
// /sys/class/power_supply or pmset; temperatures from /sys/class/thermal (Linux only). Sampled every 10 s.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

const SAMPLE_MS = 10_000;
const history: [number, number, number][] = [];
let cpuPct = 0;
let started = false;

const run = (cmd: string, args: string[]) => new Promise<string>(resolve =>
  execFile(cmd, args, { timeout: 5000, encoding: 'utf8', maxBuffer: 8 << 20 }, (e, out) => resolve(e ? '' : out)));

function cpuTimes() {
  let total = 0, idle = 0;
  for (const c of os.cpus()) { const t = c.times; total += t.user + t.nice + t.sys + t.idle + t.irq; idle += t.idle; }
  return { total, idle };
}

async function memory(): Promise<{ total: number; used: number; swap_used: number }> {
  const total = os.totalmem();
  if (process.platform === 'linux') {
    const m: Record<string, number> = {};
    for (const l of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
      const x = /^(\w+):\s+(\d+)/.exec(l);
      if (x) m[x[1]] = Number(x[2]) * 1024;
    }
    return { total, used: total - (m.MemAvailable ?? m.MemFree), swap_used: (m.SwapTotal ?? 0) - (m.SwapFree ?? 0) };
  }
  if (process.platform === 'darwin') {
    // Used = what Activity Monitor calls it: app memory (active + wired + compressed), less the reclaimable.
    const v = await run('vm_stat', []);
    const page = Number(/page size of (\d+)/.exec(v)?.[1]) || 16384;
    const n = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(v)?.[1] ?? 0) * page;
    const used = n('Pages active') + n('Pages wired down') + n('Pages occupied by compressor') - n('Pages purgeable');
    const sw = /used = ([\d.]+)M/.exec(await run('sysctl', ['-n', 'vm.swapusage']));
    return { total, used: Math.max(0, used), swap_used: sw ? Number(sw[1]) * 1048576 : 0 };
  }
  return { total, used: total - os.freemem(), swap_used: 0 };
}

function disks() {
  const out = [], seen = new Set<number>();
  for (const mount of ['/', os.homedir(), ...(process.platform === 'darwin' ? ['/System/Volumes/Data'] : [])]) {
    try {
      const s = fs.statfsSync(mount);
      const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
      if (seen.has(total)) continue; // the home on the root's disk
      seen.add(total);
      out.push({ mount, total, used: total - free });
    } catch {}
  }
  return out;
}

/** Memory by program, Claude chats grouped together, and how many chats there are. */
async function programs() {
  const groups = new Map<string, { bytes: number; count: number }>();
  let chats = 0;
  // The program's path: from its command line on Linux; on macOS from comm, the whole path, spaces and all
  // ("/Applications/Google Chrome.app/…"), which a command line can't be split back into.
  const paths = new Map<string, string>();
  if (process.platform === 'darwin') {
    for (const line of (await run('ps', ['-axo', 'pid=,comm='])).split('\n')) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (m) paths.set(m[1], m[2]);
    }
  }
  for (const line of (await run('ps', ['-axo', 'pid=,rss=,args='])).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const args = m[3], exe = paths.get(m[1]) ?? args.split(' ')[0];
    let name = exe.split('/').pop() || exe;
    if (exe.includes('/claude') || /(^|\/)claude( |$)/.test(args)) {
      name = 'claude';
      if (!args.includes('remote-control --name')) chats++;
    } else if (/chrom/i.test(exe)) name = 'chromium';
    const g = groups.get(name) ?? { bytes: 0, count: 0 };
    g.bytes += Number(m[2]) * 1024;
    g.count++;
    groups.set(name, g);
  }
  const top = [...groups].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 6).map(([name, g]) => ({ name, ...g }));
  return { chats, top };
}

async function battery(): Promise<{ pct: number; charging: boolean } | null> {
  if (process.platform === 'linux') {
    try {
      const b = fs.readdirSync('/sys/class/power_supply').find(d => d.startsWith('BAT'));
      if (!b) return null;
      const r = (f: string) => fs.readFileSync(`/sys/class/power_supply/${b}/${f}`, 'utf8').trim();
      return { pct: Number(r('capacity')), charging: r('status') !== 'Discharging' };
    } catch { return null; }
  }
  if (process.platform === 'darwin') {
    const m = /(\d+)%;\s*(\w+)/.exec(await run('pmset', ['-g', 'batt']));
    return m ? { pct: Number(m[1]), charging: m[2] !== 'discharging' } : null;
  }
  return null;
}

function temps() {
  if (process.platform !== 'linux') return [];
  const out: { name: string; c: number }[] = [];
  try {
    for (const z of fs.readdirSync('/sys/class/thermal').filter(d => d.startsWith('thermal_zone'))) {
      try {
        const c = Number(fs.readFileSync(`/sys/class/thermal/${z}/temp`, 'utf8')) / 1000;
        const name = fs.readFileSync(`/sys/class/thermal/${z}/type`, 'utf8').trim();
        if (c > 0 && c < 150) out.push({ name, c: Math.round(c) });
      } catch {}
    }
  } catch {}
  return out.sort((a, b) => b.c - a.c).slice(0, 4);
}

/** Starts sampling CPU and memory (once). */
export function startSampling() {
  if (started) return;
  started = true;
  let prev = cpuTimes();
  const sample = async () => {
    const cur = cpuTimes(), total = cur.total - prev.total, idle = cur.idle - prev.idle;
    prev = cur;
    cpuPct = total > 0 ? 100 * (total - idle) / total : 0;
    const m = await memory();
    history.push([Math.floor(Date.now() / 1000), round(cpuPct), round(100 * m.used / m.total)]);
    if (history.length > 180) history.shift();
  };
  setInterval(() => void sample().catch(() => {}), SAMPLE_MS).unref();
}

const round = (x: number) => Math.round(x * 10) / 10;

export async function status() {
  startSampling();
  const [mem, { chats, top }, bat] = await Promise.all([memory(), programs(), battery()]);
  return {
    time: Math.floor(Date.now() / 1000),
    host: os.hostname(),
    os: process.platform,
    cpu: { pct: round(cpuPct), cores: os.cpus().length, load: os.loadavg().map(round) },
    mem,
    disks: disks(),
    uptime_s: Math.floor(os.uptime()),
    claude_chats: chats,
    top,
    battery: bat,
    temps: temps(),
    history,
  };
}
