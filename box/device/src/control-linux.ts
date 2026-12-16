// The Linux backend of otto desktop (control.ts): so far, the VNC desktop's picture.
import { desktopShot, loadConfig } from '@otto/cli';
import { type Backend, failed } from './control.js';

export function linuxControl(desk: { vnc: string }): Backend {
  return {
    async run(op, args) {
      if (op !== 'screenshot' || args.app || args.window) throw failed(501, `otto desktop ${op} isn't there for Linux yet`);
      return { text: 'the desktop', png: desktopShot(loadConfig(), Number(args.max) || 0).toString('base64') };
    },
    stop() {},
  };
}
