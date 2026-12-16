// A Linux desktop read and used as text (install/desktop/desktop-control): a display of its own (Xvnc or Xvfb), a D-Bus
// session with its accessibility bus, a window manager, and a small GTK app to look at. Skipped where those aren't
// installed. Nothing here touches the machine's own desktop.
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-dc-'));
process.env.OTTO_CONTROL_STATE = state; // before control.ts loads
const { linuxControl } = await import('../control-linux.js');

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../install/desktop/desktop-control');
const has = (cmd: string) => { try { execFileSync('/bin/sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }); return true; } catch { return false; } };
const missing = process.platform !== 'linux' ? 'not Linux' : (() => {
  const no = ['dbus-run-session', 'xfwm4', 'xdotool', 'wmctrl', 'xprop', 'xwininfo', 'xmodmap', 'import'].filter(c => !has(c));
  if (!has('Xvnc') && !has('Xvfb')) no.push('Xvnc or Xvfb');
  if (!fs.existsSync('/usr/libexec/at-spi2-registryd')) no.push('at-spi2-core');
  try { execFileSync('python3', ['-c', 'import gi; gi.require_version("Atspi", "2.0"); gi.require_version("Gtk", "3.0")'], { stdio: 'ignore' }); } catch { no.push('python3-gi, gir1.2-atspi-2.0, gir1.2-gtk-3.0'); }
  return no.length ? `needs ${no.join(', ')}` : '';
})();
const skip = missing || false;

const APP = `
import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk
w = Gtk.Window(title='Otto test window')
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
def add(x, name=None):
    if name: x.get_accessible().set_name(name)
    box.pack_start(x, False, False, 0); return x
bar = Gtk.MenuBar(); m = Gtk.MenuItem(label='Actions'); sub = Gtk.Menu(); one = Gtk.MenuItem(label='Rename window')
one.connect('activate', lambda *_: w.set_title('Renamed')); sub.append(one); m.set_submenu(sub); bar.append(m); add(bar)
said = add(Gtk.Label(label='Nothing yet'))
add(Gtk.Button(label='Press me')).connect('clicked', lambda *_: said.set_text('Pressed'))
add(Gtk.Button(label='Not now')).set_sensitive(False)
e = add(Gtk.Entry(), 'Name'); e.set_text('before'); e.connect('activate', lambda x: said.set_text('Sent ' + x.get_text()))
p = add(Gtk.Entry(), 'Secret'); p.set_visibility(False); p.set_text('hunter2')
add(Gtk.CheckButton(label='Agree'))
gone = add(Gtk.Button(label='Short-lived')); gone.connect('clicked', lambda x: x.destroy())
hidden = Gtk.Button(label='Hidden'); hidden.set_no_show_all(True); add(hidden)
store = Gtk.ListStore(str)
for i in range(400): store.append(['Row %d' % i])
tree = Gtk.TreeView(model=store); tree.append_column(Gtk.TreeViewColumn('Rows', Gtk.CellRendererText(), text=0))
tree.get_selection().connect('changed', lambda s: s.get_selected()[1] and said.set_text('Chose ' + store[s.get_selected()[1]][0]))
sw = Gtk.ScrolledWindow(); sw.add(tree); box.pack_start(sw, True, True, 0)
w.add(box); w.set_default_size(420, 560); w.connect('destroy', Gtk.main_quit); w.show_all(); Gtk.main()
`;

const dir = skip ? '' : fs.mkdtempSync(path.join(os.tmpdir(), 'otto-dc-')); // short: the buses' sockets are in it
const procs: ChildProcess[] = [];
const env: NodeJS.ProcessEnv = { ...process.env, XDG_RUNTIME_DIR: dir, NO_AT_BRIDGE: '0', GVFS_DISABLE_FUSE: '1', GIO_USE_VFS: 'local' };
for (const k of ['WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'AT_SPI_BUS_ADDRESS', 'XDG_SESSION_TYPE', 'GDK_BACKEND']) delete env[k];
const start = (cmd: string, args: string[]) => {
  const p = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
  procs.push(p);
  return p;
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** The helper, as box/device runs it: a line in, a line out. */
function helper(next = 1) {
  const p = start(SCRIPT, [env.DISPLAY!, String(next)]);
  const waiting: ((r: any) => void)[] = [];
  readline.createInterface({ input: p.stdout! }).on('line', l => waiting.shift()?.(JSON.parse(l)));
  return (cmd: string, args: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no answer to ${cmd}`)), 30_000);
    waiting.push(r => { clearTimeout(t); resolve(r); });
    p.stdin!.write(JSON.stringify({ id: 7, op: cmd, ...args }) + '\n');
  });
}
let ask: ReturnType<typeof helper>;
const ref = (dump: string, what: string) => dump.split('\n').find(l => l.includes(what))?.match(/\[ref=(e\d+)\]/)?.[1];
const said = async (what: string) => {
  let dump = '';
  for (let i = 0; i < 30; i++) {
    dump = (await ask('ui', { window: 'Otto test' })).text ?? '';
    if (dump.includes(`"${what}"`)) return;
    await sleep(100);
  }
  assert.fail(`the app never said "${what}":\n${dump}`);
};

before(async () => {
  if (skip) return;
  // The server picks a free display itself, and says which
  const x = has('Xvnc')
    ? spawn('Xvnc', ['-displayfd', '3', '-geometry', '1000x800', '-depth', '24', '-nolisten', 'tcp', '-localhost=1', '-rfbport', '-1', '-rfbunixpath', path.join(dir, 'vnc'), '-SecurityTypes', 'None'], { env, stdio: ['ignore', 'ignore', 'ignore', 'pipe'], detached: true })
    : spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1000x800x24', '-nolisten', 'tcp'], { env, stdio: ['ignore', 'ignore', 'ignore', 'pipe'], detached: true });
  procs.push(x);
  const n = await new Promise<string>((resolve, reject) => {
    let s = '';
    (x.stdio[3] as any).on('data', (d: Buffer) => { s += d; if (s.includes('\n')) resolve(s.trim()); });
    x.on('exit', () => reject(new Error('the X server did not start')));
  });
  env.DISPLAY = `:${n}`;
  fs.writeFileSync(path.join(dir, 'app.py'), APP);
  // The accessibility bus (asked for, which puts its address on the root window), its registry, then the app
  start('dbus-run-session', ['--', 'bash', '-c', `
    xfwm4 & gdbus call --session --dest org.a11y.Bus --object-path /org/a11y/bus --method org.a11y.Bus.GetAddress
    AT_SPI_BUS_ADDRESS=$(xprop -root AT_SPI_BUS | cut -d'"' -f2) /usr/libexec/at-spi2-registryd &
    sleep 0.5; python3 ${path.join(dir, 'app.py')} & wait`]);
  for (let i = 0; ; i++) {
    const up = (() => { try { return execFileSync('wmctrl', ['-l'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).includes('Otto test window'); } catch { return false; } })();
    if (up) break;
    if (i > 100) throw new Error('the test app never showed');
    await sleep(100);
  }
  await sleep(300);
  ask = helper();
});

after(() => {
  fs.rmSync(state, { recursive: true, force: true });
  for (const p of procs.reverse()) try { process.kill(-p.pid!, 'SIGTERM'); } catch {}
  if (dir) setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 300);
});

test('lists the windows', { skip }, async () => {
  const r = await ask('windows');
  assert.equal(r.id, 7);
  assert.match(r.text, /^.+ \S+ pid=\d+( front)?\n  w[0-9a-f]+ "Otto test window" \[\d+,\d+\]\[\d+,\d+\]/m);
});

test('reads a window: what shows, as lines with refs; hidden things, passwords and rows out of view are not', { skip }, async () => {
  const { text } = await ask('ui', { window: 'Otto test' });
  assert.match(text, /^# window .+ w[0-9a-f]+ "Otto test window" \[/);
  assert.match(text, /^Button "Press me" \[ref=e\d+\] \[\d+,\d+\]\[\d+,\d+\] click( focused)?$/m);
  assert.match(text, /^Button "Not now" .* disabled$/m);
  assert.match(text, /^TextField "Name" .* value="before" edit/m);
  assert.match(text, /^TextField "Secret" .*value="•••" edit password/m);
  assert.match(text, /^CheckBox "Agree" .* unchecked$/m);
  assert.match(text, /Cell "Row 3"/);
  assert.doesNotMatch(text, /hunter2|"Hidden"|Row 300/);
  assert.match((await ask('ui', { window: 'Otto test' })).text, new RegExp(`\\[ref=${ref(text, '"Press me"')}\\]`), 'an element keeps its ref');
});

test('presses, ticks and picks from a menu', { skip }, async () => {
  const { text } = await ask('ui', { window: 'Otto test' });
  assert.equal((await ask('click', { ref: ref(text, '"Press me"') })).text, 'clicked Button "Press me"');
  await said('Pressed');
  await ask('click', { text: 'Agree', window: 'Otto test' });
  for (let i = 0; i < 20 && !/"Agree" .* checked$/m.test((await ask('ui', { window: 'Otto test' })).text); i++) await sleep(100);
  assert.match((await ask('ui', { window: 'Otto test' })).text, /"Agree" .* checked$/m);
  assert.equal((await ask('click', { ref: ref(text, '"Not now"') })).status, 409);
  await ask('click', { text: 'Actions', window: 'Otto test' });
  await sleep(300);
  assert.match((await ask('ui', { window: 'Otto test' })).text, /MenuItem "Rename window"/);
  await ask('key', { key: 'Escape' });
  await ask('key', { key: 'Escape' });
});

test('types: replacing, adding, characters no key has, and Enter', { skip }, async () => {
  const q = { text: 'Name', window: 'Otto test' };
  assert.match((await ask('type', { ...q, value: 'héllo ✓' })).text, /it now reads "héllo ✓"$/);
  assert.match((await ask('type', { ...q, value: ' wörld', append: true })).text, /it now reads "héllo ✓ wörld"$/);
  const secret = await ask('type', { text: 'Secret', window: 'Otto test', value: 'open sesame' });
  assert.equal(secret.text, 'typed into TextField "Secret"');
  await ask('type', { ...q, value: 'it', submit: true });
  await said('Sent it');
});

test('clicks a row with the mouse, and one out of view once it is scrolled there', { skip }, async () => {
  await ask('click', { text: 'Row 2', window: 'Otto test' });
  await said('Chose Row 2');
  await ask('click', { text: 'Row 150', window: 'Otto test' });
  await said('Chose Row 150');
  await ask('scroll', { dir: 'down', n: 60, window: 'Otto test' });
  await sleep(300);
  assert.match((await ask('ui', { window: 'Otto test' })).text, /Cell "Row (2|3)\d\d"/);
});

test('clicks a place, and says what is there', { skip }, async () => {
  const b = (await ask('ui', { window: 'Otto test' })).text.match(/"Agree" .*\[(\d+),(\d+)\]\[\d+,(\d+)\]/)!.slice(1).map(Number);
  assert.match((await ask('click', { x: b[0] + 10, y: (b[1] + b[2]) >> 1 })).text, /: .+ "Otto test window"$/);
});

test('a ref whose element is gone says so, and is never another element', { skip }, async () => {
  const { text } = await ask('ui', { window: 'Otto test' });
  const r = ref(text, '"Short-lived"');
  await ask('click', { ref: r });
  await sleep(300);
  const gone = await ask('click', { ref: r });
  assert.equal(gone.status, 404);
  assert.match(gone.error, /is gone: run otto desktop ui again/);
  const next = gone.next;
  const again = helper(next);
  assert.ok(Number(ref((await again('ui', { window: 'Otto test' })).text, '"Press me"')!.slice(1)) >= next, 'a new helper goes on from the last ref');
  assert.equal((await again('click', { ref: 'e1' })).status, 404);
});

test('says what is wrong with a request', { skip }, async () => {
  assert.equal((await ask('ui', { window: 'no such window' })).status, 404);
  assert.equal((await ask('key', { key: 'nosuchkey' })).status, 400);
  assert.equal((await ask('click', { x: 9000, y: 5 })).status, 400);
  assert.equal((await ask('click', {})).status, 400);
  assert.equal((await ask('fly')).status, 400);
  assert.equal((await ask('type', { ref: '', value: 'x' })).status, 400, 'an empty ref is not "what has the focus"');
});

test('takes a picture of a window', { skip }, async () => {
  const r = await ask('screenshot', { window: 'Otto test' });
  const png = Buffer.from(r.png, 'base64');
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  const [, x1, , x2] = r.text.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/)!;
  assert.equal(png.readUInt32BE(16), x2 - x1);
});

test('the same through the device: control-linux.ts, from a VNC address', { skip }, async () => {
  const b = linuxControl({ vnc: `127.0.0.1:${5900 + Number(env.DISPLAY!.slice(1))}` });
  try {
    assert.match((await b.run('windows', {})).text, /"Otto test window"/);
    await assert.rejects(b.run('ui', { window: 'no such window' }), (e: any) => e.status === 404);
  } finally { b.stop(); }
});

const chrome = ['google-chrome', 'chromium', 'chromium-browser'].find(has);
const skipChrome = skip || (chrome ? false : 'needs Chrome');
const PROFILE = ['--password-store=basic', '--no-first-run', '--no-default-browser-check'];
test('Chrome started by the device (the app\'s Desktop bar) can be read', { skip: skipChrome }, async () => {
  const { windowAction } = await import('../windows.js');
  const apps = path.join(dir, 'apps'), page = path.join(dir, 'started.html');
  fs.mkdirSync(path.join(apps, 'applications'), { recursive: true });
  fs.writeFileSync(page, '<title>Otto started page</title><button>Started here</button>');
  fs.writeFileSync(path.join(apps, 'applications', 'web.desktop'), `[Desktop Entry]\nType=Application\nName=Web\nExec=${chrome} --user-data-dir=${path.join(dir, 'started')} ${PROFILE.join(' ')} file://${page} %U\n`);
  const was = { ...process.env };
  for (const k of Object.keys(was)) if (!(k in env)) delete process.env[k]; // above all, another display's
  Object.assign(process.env, env, { XDG_DATA_HOME: path.join(dir, 'none'), XDG_DATA_DIRS: apps });
  try { await windowAction({ vnc: `127.0.0.1:${5900 + Number(env.DISPLAY!.slice(1))}` }, 'launch', 'web.desktop'); } finally {
    for (const k of Object.keys(process.env)) if (!(k in was)) delete process.env[k];
    Object.assign(process.env, was);
  }
  let text = '';
  for (let i = 0; i < 40 && !text.includes('Button "Started here"'); i++) { text = (await ask('ui', { window: 'Otto started page' })).text ?? ''; await sleep(250); }
  assert.match(text, /Button "Started here"/);
  await ask('close', { window: 'Otto started page' });
});

test('closes a window', { skip }, async () => {
  assert.equal((await ask('close')).status, 400);
  assert.equal((await ask('close', { window: 'Otto test' })).text, 'closed "Otto test window"');
  assert.equal((await ask('windows')).text, 'no windows');
});

test('Chrome: read and used when started with its flag; without it, the dump says what is missing', { skip: skipChrome }, async () => {
  fs.writeFileSync(path.join(dir, 'page.html'), `<title>Otto web page</title><label>Nickname <input id=n></label>
    <button onclick="o.textContent='Saved '+n.value">Save it</button><p id=o>Nothing yet</p>`);
  const bus = execFileSync('xprop', ['-root', 'AT_SPI_BUS'], { env, encoding: 'utf8' }).match(/"([^"]+)"/)![1];
  const read = async (flags: string[], want: RegExp) => {
    const p = spawn(chrome!, [...flags, `--user-data-dir=${path.join(dir, `chrome${flags.length}`)}`, ...PROFILE, `file://${path.join(dir, 'page.html')}`],
      { env: { ...env, AT_SPI_BUS_ADDRESS: bus, QT_ACCESSIBILITY: '1' }, stdio: 'ignore', detached: true });
    procs.push(p);
    let r: any;
    for (let i = 0; i < 40; i++) {
      r = await ask('ui', { window: 'Otto web page' });
      if (want.test(r.text ?? '')) return { p, text: r.text as string };
      await sleep(250);
    }
    assert.fail(`never saw ${want}: ${JSON.stringify(r)}`);
  };
  const a = await read(['--force-renderer-accessibility'], /Button "Save it"/);
  assert.match((await ask('type', { ref: ref(a.text, 'TextField "Nickname"'), value: 'café' })).text, /café/);
  await ask('click', { ref: ref(a.text, 'Button "Save it"') });
  await sleep(300);
  assert.match((await ask('ui', { window: 'Otto web page' })).text, /Saved café/);
  process.kill(-a.p.pid!, 'SIGTERM');
  for (let i = 0; i < 40 && /Otto web page/.test((await ask('windows')).text); i++) await sleep(100);
  await read([], /says nothing about what is in it.*--force-renderer-accessibility/);
});
