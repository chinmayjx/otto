// A machine's desktop windows, for the app's Desktop bar: which apps and windows are open, which is in front, and
// bringing one to the front, maximizing it (again: back to its size) or closing it, as its title bar's buttons do.
// Each desktop through its own window manager's way in, not by clicking pixels:
//
// - Linux (XFCE, on its VNC display :N for port 590N): xfwm4 follows the freedesktop window-manager standard (EWMH),
//   so wmctrl lists the windows (a class and title each, the panel and the desktop left out), and asks the window
//   manager to activate, maximize or close one (closing as its × does: the app may ask to save first); xprop reads
//   which is active, whether one is maximized and its process. Quitting an app closes each of its process's windows.
// - macOS: System Events (osascript, JavaScript), the accessibility interface window managers such as Rectangle use.
//   The apps that are open and the one in front need no permission, nor does bringing an app to the front (open -b);
//   its windows, maximizing and closing need Accessibility for the process otto-device runs as (System Settings →
//   Privacy & Security → Accessibility), once. Without it the list is the apps alone, with a note saying so.
//   Maximize fills the screen's visible frame (the menu bar and Dock left free), not a full-screen Space. Quitting is
//   the app's own quit (NSRunningApplication terminate: it may ask to save), which needs no permission either.
//
//   GET  /desktop/windows   {platform, windows: [{id, app, title, active, maximized?}], active, can: {windows,
//                           maximize, close}, note?}
//   POST /desktop/windows   {op, id}: {ok: true}, or 404 for a window that's gone. op: focus (to the front), open (to
//                           the front, maximized: how the app opens one), maximize (again: back to its size), close
//                           (the window), quit (its app), launch (an installed app, by its id from /desktop/apps: its
//                           first new window comes maximized, as one opened from the app's list)
//   GET  /desktop/apps      {apps: [{id, name, also?}]}: the apps installed to start, as the desktop's own menu lists
//                           them (Linux: the .desktop entries it shows; Mac: the .app bundles in the Applications folders)
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Desk { vnc: string }
export interface Win { id: string; app: string; title: string; active: boolean; maximized?: boolean }
export interface Windows { platform: 'linux' | 'mac'; windows: Win[]; active: string | null; can: { windows: boolean; maximize: boolean; close: boolean }; note?: string }

class Gone extends Error { status = 404; }

function run(cmd: string, args: string[], env: Record<string, string> = {}, timeout = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env: { ...process.env, ...env }, timeout, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error(String(stderr || err.message).trim()), { code: (err as any).code }));
      else resolve(String(stdout));
    });
  });
}

const mac = process.platform === 'darwin';

export async function listWindows(desk: Desk): Promise<Windows> {
  return mac ? macList() : linuxList(desk);
}

const OPS = ['focus', 'open', 'maximize', 'close', 'quit', 'launch'];

export async function windowAction(desk: Desk, op: string, id: string): Promise<void> {
  if (!OPS.includes(op)) throw Object.assign(new Error(`op: ${OPS.join(', ')}`), { status: 400 });
  if (!id) throw Object.assign(new Error('id, please: the window'), { status: 400 });
  if (op === 'launch') return launch(desk, id);
  return mac ? macAct(op, id) : linuxAct(desk, op, id);
}

// Installed apps, to start one.

export interface App { id: string; name: string; also?: string }
interface Entry extends App { exec?: string; path?: string }

/** The installed apps, read again after a minute (one installed meanwhile shows up). */
let apps: { at: number; list: Entry[] } | null = null;
function installed(): Entry[] {
  if (!apps || Date.now() - apps.at > 60_000) apps = { at: Date.now(), list: mac ? macApps() : linuxApps() };
  return apps.list;
}

export function listApps(): { apps: App[] } {
  return { apps: installed().map(({ id, name, also }) => (also ? { id, name, also } : { id, name })) };
}

/** Linux: the .desktop entries the desktop's menu shows, the user's own first (they override one of the same id). */
function linuxApps(): Entry[] {
  const home = process.env.XDG_DATA_HOME || join(homedir(), '.local/share');
  const dirs = [home, ...(process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':'),
    join(homedir(), '.local/share/flatpak/exports/share'), '/var/lib/flatpak/exports/share', '/var/lib/snapd/desktop']
    .map(d => join(d, 'applications'));
  const byId = new Map<string, Entry>();
  for (const dir of [...new Set(dirs)]) {
    let files: string[];
    try { files = readdirSync(dir, { recursive: true }) as string[]; } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.desktop')) continue;
      const id = f.replaceAll('/', '-');
      if (byId.has(id)) continue;
      const e = desktopEntry(join(dir, f));
      byId.set(id, e ? { ...e, id } : { id, name: '' }); // a hidden one still hides the same id further down
    }
  }
  const seen = new Set<string>();
  return [...byId.values()].filter(e => e.name && !seen.has(e.name) && seen.add(e.name)).sort((a, b) => a.name.localeCompare(b.name));
}

/** One .desktop file's app, or null for one the menu doesn't show (hidden, not an app, another desktop's own). */
function desktopEntry(file: string): Omit<Entry, 'id'> | null {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const at = text.indexOf('[Desktop Entry]');
  if (at < 0) return null;
  const body = text.slice(at + 15).split(/^\[/m)[0];
  const kv: Record<string, string> = {};
  for (const l of body.split('\n')) { const m = l.match(/^([A-Za-z]+)\s*=\s*(.*)$/); if (m && !(m[1] in kv)) kv[m[1]] = m[2].trim(); }
  if (kv.Type !== 'Application' || kv.NoDisplay === 'true' || kv.Hidden === 'true' || !kv.Name || !kv.Exec) return null;
  if (kv.OnlyShowIn && !kv.OnlyShowIn.split(';').includes('XFCE')) return null;
  if (kv.NotShowIn?.split(';').includes('XFCE')) return null;
  const also = [kv.GenericName, kv.Keywords?.replace(/;/g, ' ')].filter(Boolean).join(' ').trim();
  return { name: kv.Name, ...(also ? { also } : {}), exec: kv.Exec, path: file };
}

/** Mac: the .app bundles in the Applications folders (and a folder's within them: Utilities, an app's own). */
function macApps(): Entry[] {
  const out: Entry[] = [];
  const seen = new Set<string>();
  const look = (dir: string, deep: boolean) => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (n.endsWith('.app')) {
        const name = n.slice(0, -4);
        if (!seen.has(name)) { seen.add(name); out.push({ id: join(dir, n), name }); }
      } else if (deep && !n.startsWith('.')) look(join(dir, n), false);
    }
  };
  for (const d of ['/Applications', join(homedir(), 'Applications'), '/System/Applications']) look(d, true);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The command line a .desktop Exec runs, its field codes (%f, %U: the files it's given) left out. */
function execLine(exec: string): string {
  return exec.replace(/%[fFuUdDnNvmik]/g, '').replace(/%c/g, '').replace(/%%/g, '%').trim();
}

/** A Chromium browser's command line with the flag it needs to say what's in its windows (otto desktop ui), or null for
 * any other app: QT_ACCESSIBILITY alone does for Electron, but leaves Chrome's windows empty. */
export function chromiumLine(exec: string): string | null {
  const m = execLine(exec).match(/^("[^"]+"|\S+)(.*)$/s);
  if (!m || !/^(google-chrome|chrome|chromium|brave|microsoft-edge|vivaldi)(-browser|-stable|-beta|-unstable|-dev)*$/.test(m[1].replace(/"/g, '').split('/').pop()!)) return null;
  return `exec ${m[1]} --force-renderer-accessibility${m[2]}`;
}

/** Starts an installed app (only one from its list), and maximizes its first new window, as one opened from the menu. */
async function launch(desk: Desk, id: string): Promise<void> {
  const app = installed().find(a => a.id === id);
  if (!app) throw new Gone('no such app here');
  if (mac) {
    const was = await macFronts().catch(() => null);
    await run('open', ['-a', app.id]);
    if (was) void macMaximizeNew(app.name, was).catch(() => {});
    return;
  }
  // Chrome, Electron, Qt and Firefox show what's in their windows (otto desktop ui) only when started so
  const env: Record<string, string> = { DISPLAY: xDisplay(desk), QT_ACCESSIBILITY: '1', GNOME_ACCESSIBILITY: '1' };
  // and on the desktop's accessibility bus: GTK 4 would take this process's session's
  const bus = (await run('xprop', ['-root', 'AT_SPI_BUS'], env).catch(() => '')).match(/"([^"]+)"/)?.[1];
  if (bus) env.AT_SPI_BUS_ADDRESS = bus;
  const ids = async () => new Set((await run('wmctrl', ['-l'], env)).split('\n').map(l => l.split(/\s+/)[0]).filter(Boolean).map(hex));
  const before = await ids();
  // gtk-launch starts it as the menu does (its terminal, its D-Bus activation); else its Exec line. It takes no flags for
  // the app, so a Chromium browser is its Exec line too.
  const chromium = app.exec ? chromiumLine(app.exec) : null;
  const [cmd, args] = chromium ? ['sh', ['-c', chromium]] : existsSync('/usr/bin/gtk-launch') ? ['gtk-launch', [id]] : ['sh', ['-c', execLine(app.exec!)]];
  const child = spawn(cmd, args as string[], { env: { ...process.env, ...env }, detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  // Its first new window (a few seconds: an app can take a while), maximized and in front
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 250));
    const now = (await run('wmctrl', ['-l'], env).catch(() => '')).split('\n').map(l => l.split(/\s+/)).filter(f => f[0] && f[1] !== '-1');
    const fresh = now.find(f => !before.has(hex(f[0])));
    if (!fresh) continue;
    await run('wmctrl', ['-i', '-r', fresh[0], '-b', 'add,maximized_vert,maximized_horz'], env).catch(() => {});
    await run('wmctrl', ['-i', '-a', fresh[0]], env).catch(() => {});
    return;
  }
}

/** Mac: each app's window count, to tell its new window (null without Accessibility). */
async function macFronts(): Promise<Record<string, number>> {
  return jxa(`const se = Application('System Events'); const all = se.processes.whose({ backgroundOnly: false });
    const names = all.name(); const out = {}; names.forEach((n, i) => { out[n] = all[i].windows.length; }); return JSON.stringify(out);`);
}

/** Mac: once the app has a window more than it had, its front one fills the screen's visible frame. */
async function macMaximizeNew(name: string, was: Record<string, number>): Promise<void> {
  await jxa(`
    ObjC.import('AppKit');
    const se = Application('System Events');
    for (let i = 0; i < 40; i++) {
      delay(0.25);
      const p = se.processes.whose({ name: A.name })();
      if (!p.length) continue;
      const ws = p[0].windows();
      if (ws.length <= (A.was[A.name] || 0)) continue;
      const full = $.NSScreen.screens.objectAtIndex(0).frame, vis = $.NSScreen.mainScreen.visibleFrame;
      ws[0].position = [vis.origin.x, full.size.height - vis.origin.y - vis.size.height];
      ws[0].size = [vis.size.width, vis.size.height];
      return JSON.stringify(true);
    }
    return JSON.stringify(false);`, { name, was });
}

// Linux: wmctrl and xprop on the VNC display.

/** The X display the VNC server serves: :N for port 590N. */
export function xDisplay(desk: Desk): string {
  const port = Number(desk.vnc.split(':').pop());
  return `:${port >= 5900 && port < 6000 ? port - 5900 : 0}`;
}

/** An app's name from its window class (instance, class): google-chrome, Google-chrome → Google Chrome; a second
 * profile's (Chrome started with its own --user-data-dir names its instance after it) with the profile after it. */
const NAMES: Record<string, string> = { 'xfce4-terminal': 'Terminal', thunar: 'Files', 'xfce4-settings-manager': 'Settings', mousepad: 'Mousepad', 'google-chrome': 'Google Chrome', code: 'VS Code', firefox: 'Firefox' };
function appName(inst: string, klass: string): string {
  const profile = inst.match(/\((.+)\)\s*$/)?.[1]?.split('/').pop()?.replace(/^\./, '');
  const base = inst.replace(/\s*\(.*\)\s*$/, '');
  const name = NAMES[base.toLowerCase()] ?? NAMES[klass.toLowerCase()] ?? klass.replace(/[-_]+/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase());
  return profile ? `${name} · ${profile}` : name;
}

const hex = (s: string) => parseInt(s, 16);

async function linuxList(desk: Desk): Promise<Windows> {
  const env = { DISPLAY: xDisplay(desk) };
  const [list, root] = await Promise.all([run('wmctrl', ['-l'], env), run('xprop', ['-root', '_NET_ACTIVE_WINDOW'], env).catch(() => '')]);
  const activeId = root.match(/#\s*(0x[0-9a-f]+)/i)?.[1];
  const windows: Win[] = [];
  for (const line of list.split('\n')) {
    // id, workspace, the client's host (one word), the title
    const m = line.match(/^(0x[0-9a-f]+)\s+(-?\d+)\s+\S+\s?(.*)$/i);
    if (!m || m[2] === '-1') continue; // on every workspace: the panel, the desktop
    windows.push({ id: m[1], app: '', title: m[3].trim(), active: !!activeId && hex(m[1]) === hex(activeId) });
  }
  await Promise.all(windows.map(async w => {
    const p = await run('xprop', ['-id', w.id, 'WM_CLASS', '_NET_WM_STATE'], env).catch(() => '');
    const [inst = '', klass = inst] = [...(p.match(/WM_CLASS\(STRING\) = (.*)/)?.[1] ?? '').matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(x => x[1]);
    w.app = inst || klass ? appName(inst, klass) : w.title;
    w.maximized = p.includes('_NET_WM_STATE_MAXIMIZED_VERT') && p.includes('_NET_WM_STATE_MAXIMIZED_HORZ');
  }));
  const active = windows.find(w => w.active)?.id ?? null;
  return { platform: 'linux', windows, active, can: { windows: true, maximize: true, close: true } };
}

async function linuxAct(desk: Desk, op: string, id: string): Promise<void> {
  if (!/^0x[0-9a-f]+$/i.test(id)) throw Object.assign(new Error('not a window id'), { status: 400 });
  const env = { DISPLAY: xDisplay(desk) };
  const ids = (await run('wmctrl', ['-l'], env)).split('\n').map(l => l.split(/\s+/)[0]).filter(Boolean);
  if (!ids.some(x => hex(x) === hex(id))) throw new Gone('that window is gone');
  if (op === 'quit') {
    // The app: each window of its process, closed as its × would (it may ask to save)
    const pid = (await run('xprop', ['-id', id, '_NET_WM_PID'], env).catch(() => '')).match(/= (\d+)/)?.[1];
    const mine = pid ? (await run('wmctrl', ['-l', '-p'], env)).split('\n').map(l => l.split(/\s+/)).filter(f => f[2] === pid).map(f => f[0]) : [id];
    for (const w of mine) await run('wmctrl', ['-i', '-c', w], env).catch(() => {});
    return;
  }
  if (op === 'close') return void await run('wmctrl', ['-i', '-c', id], env);
  if (op !== 'focus') {
    // maximize toggles, as the title bar's button; open only ever maximizes
    const how = op === 'open' ? 'add' : 'toggle';
    await run('wmctrl', ['-i', '-r', id, '-b', `${how},maximized_vert,maximized_horz`], env);
  }
  await run('wmctrl', ['-i', '-a', id], env); // and in front, as a click on its button would
}

// macOS: System Events through osascript (JavaScript for Automation).

/** Runs a JXA script with args (JSON), and returns what it printed, parsed. */
async function jxa(script: string, args: unknown = null): Promise<any> {
  const out = await run('osascript', ['-l', 'JavaScript', '-e', `function run(argv) { const A = JSON.parse(argv[0]); ${script} }`, JSON.stringify(args)], {}, 15_000);
  return JSON.parse(out.trim() || 'null');
}

const NO_ACCESS = /not allowed assistive access|-1719|-25211/;
export const MAC_NOTE = "To list, maximize and close the Mac's windows, allow Otto in System Settings → Privacy & Security → Accessibility (the app is node).";

async function macList(): Promise<Windows> {
  const r = await jxa(`
    ObjC.import('AppKit');
    const se = Application('System Events');
    const full = $.NSScreen.screens.objectAtIndex(0).frame, vis = $.NSScreen.mainScreen.visibleFrame;
    const want = [vis.origin.x, full.size.height - vis.origin.y - vis.size.height, vis.size.width, vis.size.height];
    const near = (a, b) => a.every((v, k) => Math.abs(v - b[k]) < 12);
    // Each property for all of them at once, in order: an element looked up one by one goes by its name, and two of
    // one app (a second Chrome) would both be the first
    const all = se.processes.whose({ backgroundOnly: false });
    const names = all.name(), pids = all.unixId(), fronts = all.frontmost(), shown = all.visible(), bundles = all.bundleIdentifier();
    const apps = [], wins = [];
    let denied = false;
    names.forEach((name, i) => {
      if (!shown[i]) return;
      const pid = pids[i], front = fronts[i];
      apps.push({ name, pid, front, bundle: bundles[i] });
      if (denied) return;
      try {
        const p = se.processes.whose({ unixId: pid })()[0];
        const ws = p.windows();
        ws.forEach((w, j) => {
          let sub = '';
          try { sub = w.subrole(); } catch (e) {}
          if (sub && sub !== 'AXStandardWindow') return;
          let title = '', main = false, min = false;
          try { title = w.name() || ''; } catch (e) {}
          try { main = w.attributes.byName('AXMain').value(); } catch (e) {}
          try { min = w.attributes.byName('AXMinimized').value(); } catch (e) {}
          let max = false;
          try { max = near([...w.position(), ...w.size()], want); } catch (e) {}
          wins.push({ pid, index: j, app: name, title, active: front && main && !min, minimized: min, maximized: max });
        });
      } catch (e) { if (/assistive|-1719|-25211/.test(String(e))) denied = true; }
    });
    return JSON.stringify({ apps, wins, denied });`);
  // Two of one app (a second Chrome with its own profile): each named by its profile, so they can be told apart
  const twice = new Set((r.apps as any[]).map(a => a.name).filter((n, i, all) => all.indexOf(n) !== i));
  const named = new Map<number, string>();
  await Promise.all((r.apps as any[]).filter(a => twice.has(a.name)).map(async a => {
    const cmd = await run('ps', ['-o', 'command=', '-p', String(a.pid)]).catch(() => '');
    const dir = cmd.match(/--user-data-dir=(\S+)/)?.[1];
    named.set(a.pid, dir ? `${a.name} · ${dir.split('/').pop()!.replace(/^\./, '')}` : a.name);
  }));
  const appRow = (a: any): Win => ({ id: `app:${a.pid}:${a.bundle || a.name}`, app: named.get(a.pid) ?? a.name, title: '', active: !!a.front });
  if (r.denied) {
    // The apps alone: bringing one to the front needs no permission (open -b)
    const windows = (r.apps as any[]).map(appRow);
    return { platform: 'mac', windows, active: windows.find(w => w.active)?.id ?? null, can: { windows: false, maximize: false, close: false }, note: MAC_NOTE };
  }
  const windows: Win[] = (r.wins as any[]).map(w => ({ id: `${w.pid}:${w.index}:${w.title}`, app: named.get(w.pid) ?? w.app, title: w.title, active: w.active, maximized: w.maximized }));
  // An app with no window of its own (Finder with none open) is still there to bring to the front
  for (const a of r.apps as any[]) if (!(r.wins as any[]).some(w => w.pid === a.pid)) windows.push(appRow(a));
  return { platform: 'mac', windows, active: windows.find(w => w.active)?.id ?? null, can: { windows: true, maximize: true, close: true } };
}

/** A window's size before it was maximized here, to put it back on the next maximize: by id. */
const before = new Map<string, { position: number[]; size: number[] }>();

async function macAct(op: string, id: string): Promise<void> {
  const pidOf = id.match(/^(?:app:)?(\d+):/)?.[1];
  if (op === 'quit') {
    if (!pidOf) throw Object.assign(new Error('not a window id'), { status: 400 });
    const ok = await jxa(`ObjC.import('AppKit'); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(A.pid);
      return JSON.stringify(a.isNil() ? null : a.terminate);`, { pid: Number(pidOf) });
    if (ok === null) throw new Gone('that app is gone');
    return;
  }
  if (id.startsWith('app:')) {
    if (op !== 'focus' && op !== 'open') throw Object.assign(new Error('that is an app, not a window'), { status: 400 });
    const [, pid, app] = id.match(/^app:(\d+):(.+)$/s) ?? [];
    if (!pid) throw Object.assign(new Error('not an app id'), { status: 400 });
    // That very process to the front (needs Accessibility), else the app by its bundle (any of its instances)
    const front = await jxa(`const se = Application('System Events'); const p = se.processes.whose({ unixId: A.pid })()[0];
      if (!p) return JSON.stringify(false); try { p.frontmost = true; } catch (e) {} delay(0.3); return JSON.stringify(p.frontmost());`, { pid: Number(pid) }).catch(() => false);
    if (!front) await run('open', app.includes('.') && !app.includes(' ') ? ['-b', app] : ['-a', app]);
    return;
  }
  const m = id.match(/^(\d+):(\d+):(.*)$/s);
  if (!m) throw Object.assign(new Error('not a window id'), { status: 400 });
  const saved = before.get(id);
  try {
    const r = await jxa(`
      ObjC.import('AppKit');
      const se = Application('System Events');
      const p = se.processes.whose({ unixId: A.pid })()[0];
      if (!p) return JSON.stringify({ gone: true });
      const ws = p.windows();
      // The same window: at its index with its title, else the one with its title
      let w = ws[A.index];
      if (!w || (w.name() || '') !== A.title) w = ws.find(x => (x.name() || '') === A.title);
      if (!w) return JSON.stringify({ gone: true });
      if (A.op === 'close') {
        const b = w.buttons.whose({ subrole: 'AXCloseButton' })();
        if (!b.length) return JSON.stringify({ error: "that window can't be closed" });
        b[0].click();
        return JSON.stringify({ ok: true });
      }
      p.frontmost = true;
      try { w.actions.byName('AXRaise').perform(); } catch (e) {}
      if (A.op === 'focus') return JSON.stringify({ ok: true });
      // Maximize: the screen's visible frame (Cocoa counts from the bottom; System Events from the top)
      const full = $.NSScreen.screens.objectAtIndex(0).frame, vis = $.NSScreen.mainScreen.visibleFrame;
      const want = { position: [vis.origin.x, full.size.height - vis.origin.y - vis.size.height], size: [vis.size.width, vis.size.height] };
      const now = { position: w.position(), size: w.size() };
      const close = (a, b) => Math.abs(a[0] - b[0]) < 12 && Math.abs(a[1] - b[1]) < 12;
      const filled = close(now.position, want.position) && close(now.size, want.size);
      if (A.op === 'open' && filled) return JSON.stringify({ ok: true });
      if (filled && A.saved) {
        w.position = A.saved.position; w.size = A.saved.size;
        return JSON.stringify({ ok: true, restored: true });
      }
      w.position = want.position; w.size = want.size;
      return JSON.stringify({ ok: true, was: now });`, { pid: Number(m[1]), index: Number(m[2]), title: m[3], op, saved: saved ?? null });
    if (r?.gone) throw new Gone('that window is gone');
    if (r?.error) throw Object.assign(new Error(r.error), { status: 409 });
    if (op === 'maximize' || op === 'open') { if (r.was) before.set(id, r.was); else if (r.restored) before.delete(id); }
  } catch (e: any) {
    if (NO_ACCESS.test(String(e.message))) throw Object.assign(new Error(MAC_NOTE), { status: 403 });
    throw e;
  }
}
