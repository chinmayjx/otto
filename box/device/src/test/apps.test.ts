// The installed apps a desktop offers to start (GET /desktop/apps, Linux): the .desktop entries its menu shows. Data
// folders of its own stand in for the machine's.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-apps-'));
const user = path.join(root, 'home'), system = path.join(root, 'usr');
const entry = (dir: string, file: string, lines: string) => {
  fs.mkdirSync(path.join(dir, 'applications', path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(dir, 'applications', file), `[Desktop Entry]\nType=Application\n${lines}\n[Desktop Action new]\nName=New window\nExec=nope\n`);
};
entry(system, 'mousepad.desktop', 'Name=Mousepad\nGenericName=Text Editor\nKeywords=text;editor;\nExec=mousepad %U');
entry(system, 'hidden.desktop', 'Name=Hidden\nExec=hidden\nNoDisplay=true');
entry(system, 'gnome-only.desktop', 'Name=GNOME Settings\nExec=gs\nOnlyShowIn=GNOME;');
entry(system, 'xfce-only.desktop', 'Name=Panel\nExec=panel\nOnlyShowIn=XFCE;');
entry(system, 'overridden.desktop', 'Name=Overridden\nExec=o');
entry(user, 'overridden.desktop', 'Name=Overridden\nExec=o\nHidden=true');
entry(system, 'vendor/sub.desktop', 'Name=In a folder\nExec=sub');
entry(system, 'link.desktop', 'Name=A link\nType=Link\nURL=https://x');

test('lists what the menu shows: hidden, other desktops\' and overridden entries left out', async () => {
  process.env.XDG_DATA_HOME = user;
  process.env.XDG_DATA_DIRS = system;
  const { listApps } = await import('../windows.js');
  const { apps } = listApps();
  if (process.platform === 'darwin') return; // the Mac lists .app bundles instead
  const names = apps.map(a => a.name);
  assert.ok(names.includes('Mousepad') && names.includes('Panel') && names.includes('In a folder'), names.join(', '));
  for (const gone of ['Hidden', 'GNOME Settings', 'Overridden', 'A link', 'New window']) assert.ok(!names.includes(gone), gone);
  assert.deepEqual(apps.find(a => a.name === 'Mousepad'), { id: 'mousepad.desktop', name: 'Mousepad', also: 'Text Editor text editor' });
  assert.equal(apps.find(a => a.name === 'In a folder')?.id, 'vendor-sub.desktop');
});

test('a Chromium browser starts with the flag that lets its windows be read; nothing else does', async () => {
  const { chromiumLine } = await import('../windows.js');
  assert.equal(chromiumLine('/usr/bin/google-chrome-stable %U'), 'exec /usr/bin/google-chrome-stable --force-renderer-accessibility');
  assert.equal(chromiumLine('"/opt/my apps/chromium" --incognito %u'), 'exec "/opt/my apps/chromium" --force-renderer-accessibility --incognito');
  for (const other of ['firefox %u', '/usr/share/code/code %F', 'flatpak run com.google.Chrome @@u %U @@', 'chromedriver', 'env A=1 google-chrome']) assert.equal(chromiumLine(other), null, other);
});
