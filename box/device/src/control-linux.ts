// The Linux backend of otto desktop (control.ts): the desktop on the VNC display (:N for port 590N), over a helper,
// install/desktop/desktop-control. That reads windows' elements from AT-SPI, the accessibility bus of the display's own
// session, and acts by an element's own action where it has one, else with the mouse and keyboard there (xdotool).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Backend, failed } from './control.js';
import { Helper } from './control-helper.js';
import { xDisplay } from './windows.js';

const HELPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../install/desktop/desktop-control');

export function linuxControl(desk: { vnc: string }): Backend {
  const helper = new Helper(HELPER, () => {
    if (!fs.existsSync(HELPER)) throw failed(501, `${HELPER} is missing`);
  }, [xDisplay(desk)]);
  return { run: (op, args) => helper.ask(op, args), stop: () => helper.end() };
}
